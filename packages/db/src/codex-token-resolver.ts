// Shared, id-addressed, REFRESHING Codex token resolver (P2).
//
// Hoisted here from apps/worker/src/activities/codex-auth.ts so BOTH the worker
// (turn-time bearer for the streamed run) AND the api (the /wham/usage quota-bar
// reads) drive ONE resolver — no duplicated refresh/CAS/single-flight logic. The
// worker re-exports buildCodexTokenResolver from @opengeni/db for back-compat, so
// the agent-turn.ts call site is unchanged.
//
// Why @opengeni/db is the right home: the resolver only orchestrates accessors
// this package already owns (the credential row, its refresh lease,
// encryptEnvironmentValue) plus pure @opengeni/codex refresh helpers and the
// @opengeni/config key — keeping the lease + RLS invariants co-located with the
// rows they protect.
//
// CROSS-PROCESS SAFETY: the process-module `inflight` map coalesces local callers,
// while the connection's refresh lease (subscription-core/refresh-lease.ts) lets one
// API or worker replica ask the provider at a time, with no database connection
// held meanwhile. A waiter re-reads the row and skips its refresh when the version
// moved. The (id,version) compare-and-set remains the final stale-family fence.

import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import {
  accessTokenExpiry,
  CODEX_REFRESH_FALLBACK_MS,
  CODEX_REFRESH_WINDOW_MS,
  CodexReloginRequired,
  type CodexTokenSnapshot,
  type CodexRateLimitResetCreditsDetails,
  type ResetCreditFetchFailureReason,
  parseIdToken,
  refreshCodexToken,
} from "@opengeni/codex";
import { fetchWithinRotation, type RotationCall } from "@opengeni/subscriptions";
import { encryptEnvironmentValue } from "./environment-crypto";
import type { CodexPlanEntitlementExclusion } from "./codex-plan-entitlement";
import type { Database } from "./database";
import { ConnectionRefreshNotAttemptedError } from "./refresh-lease";
import { refreshInBackground } from "./subscription-core/background-refresh";
import type {
  RotatedSubscriptionCredential,
  SubscriptionRefreshSettlement,
  withSubscriptionRefreshLease,
} from "./subscription-core/refresh-lease";

export type CodexCredentialTokens = {
  accessToken: string;
  refreshToken: string;
  idToken: string;
};

export type CodexCredentialCooldownKind = "quota" | "rate_limit";

export type CodexCredentialForRun = {
  id: string;
  version: number;
  workspaceId: string;
  tokens: CodexCredentialTokens;
  chatgptAccountId: string | null;
  scopes: string | null;
  planType: string | null;
  /** Plan before the most recent recorded plan change (see migration 0524). */
  planPreviousType?: string | null;
  planChangedAt?: Date | null;
  /** Models the recorded plan was proven not to include, expired or not. */
  planEntitlementExclusion?: CodexPlanEntitlementExclusion | null;
  isFedramp: boolean;
  expiresAt: Date | null;
  lastRefreshAt: Date | null;
  status: string;
  lastError: string | null;
  exhaustedUntil: Date | null;
  exhaustedKind: CodexCredentialCooldownKind | null;
  exhaustedRevision: number;
};

export type CodexAccountUsageSnapshot = {
  primaryUsedPercent?: number | null;
  primaryResetAt?: Date | null;
  secondaryUsedPercent?: number | null;
  secondaryResetAt?: Date | null;
  checkedAt?: Date;
  resetCreditAvailableCount?: number | null;
  resetCreditsCheckedAt?: Date | null;
  /**
   * Provider-reported current ChatGPT plan (`plan_type`). Persisted with
   * `planCheckedAt`; a changed plan retires any plan entitlement exclusion.
   */
  planType?: string | null;
  planCheckedAt?: Date;
  /**
   * Clear only a quota cooldown with this exact revision. Set solely after a
   * live provider response proves allowance is open; a concurrent refusal
   * advances the revision and makes this observation stale.
   */
  clearQuotaCooldownRevision?: number;
};

// Single-flight per CREDENTIAL INSTANCE (row id + version), process-module scope.
// Keying by the loaded credential's id+version — NOT by workspaceId alone (P1-b) —
// is what makes a disconnect→reconnect safe: a post-reconnect getToken loads a
// DIFFERENT row (new uuid id) and so gets a distinct key, instead of coalescing
// onto the OLD in-flight refresh and writing stale rotated tokens over the freshly
// connected credential. Concurrent calls for the SAME credential still coalesce,
// so the one-time refresh token is never double-spent.
export type CodexCredentialTokenSnapshot = CodexTokenSnapshot & {
  /** Exact credential-row version whose bearer is about to reach the provider. */
  credentialVersion: number;
  /** Plan recorded for that version (from the id_token of the latest refresh). */
  planType?: string | null;
};

const inflight = new Map<string, Promise<CodexCredentialTokenSnapshot>>();
const CODEX_TOKEN_REFRESH_TIMEOUT_MS = 6_000;

export type CodexTokenDeadlineClock = {
  setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout: (handle: ReturnType<typeof globalThis.setTimeout>) => void;
};

export type CodexTokenDeadlineOptions = {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  clock?: CodexTokenDeadlineClock | undefined;
};

const systemCodexTokenDeadlineClock: CodexTokenDeadlineClock = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

/**
 * Bound a refresh promise without abandoning its rejection handler when the
 * deadline or cancellation wins. The provider promise is observed exactly
 * once, while the observer itself always fulfills, so a late provider failure
 * cannot become an unhandled rejection or replace the authoritative outcome.
 */
export async function withCodexTokenDeadline<T>(
  operation: Promise<T>,
  options: CodexTokenDeadlineOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? CODEX_TOKEN_REFRESH_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Codex token refresh timeout must be positive");
  }
  const clock = options.clock ?? systemCodexTokenDeadlineClock;
  const signal = options.signal;

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;

    const cleanup = (): void => {
      if (timeout !== undefined) {
        clock.clearTimeout(timeout);
        timeout = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const settle = (
      outcome: { kind: "resolve"; value: T } | { kind: "reject"; error: unknown },
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (outcome.kind === "resolve") {
        resolve(outcome.value);
      } else {
        reject(outcome.error);
      }
    };

    const onAbort = (): void => {
      settle({
        kind: "reject",
        error: signal?.reason ?? new Error("Codex token refresh cancelled"),
      });
    };

    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
      timeout = clock.setTimeout(
        () => settle({ kind: "reject", error: new Error("Codex token refresh timed out") }),
        timeoutMs,
      );
    }

    // Do not use Promise.race here. Its derived promise can obscure which
    // branch owns settlement, while this fulfillment-only observer makes the
    // losing provider branch explicitly consumed after timeout/cancellation.
    void Promise.resolve(operation).then(
      (value) => settle({ kind: "resolve", value }),
      (error) => settle({ kind: "reject", error }),
    );
  });
}

type ExchangedCodexTokens =
  | ({ kind: "rotated"; accessToken: string } & RotatedSubscriptionCredential)
  | { kind: "relogin"; error: CodexReloginRequired };

/** One provider refresh, up to the values to store. Any other failure throws. */
export async function exchangeCodexTokens(
  tokens: CodexCredentialTokens,
  call: RotationCall,
  deps: {
    refresh: typeof refreshCodexToken;
    encrypt: (plaintext: string) => string;
    now?: () => Date;
  },
): Promise<ExchangedCodexTokens> {
  let next: Awaited<ReturnType<typeof refreshCodexToken>>;
  try {
    // Bounds injected refresh implementations that ignore abort signals too.
    next = await withCodexTokenDeadline(
      deps.refresh(tokens.refreshToken, fetchWithinRotation(globalThis.fetch, call)),
      { signal: call.signal },
    );
  } catch (error) {
    if (error instanceof CodexReloginRequired) return { kind: "relogin", error };
    throw error;
  }
  const accessToken = next.accessToken ?? tokens.accessToken;
  // A rotated id_token carries the account's CURRENT ChatGPT plan; an
  // unreadable one keeps the recorded plan and never costs the new tokens.
  let planType: string | null = null;
  try {
    planType = next.idToken ? (parseIdToken(next.idToken).planType ?? null) : null;
  } catch {
    planType = null;
  }
  return {
    kind: "rotated",
    accessToken,
    credentialEncrypted: deps.encrypt(
      JSON.stringify({
        access_token: accessToken,
        refresh_token: next.refreshToken ?? tokens.refreshToken,
        id_token: next.idToken ?? tokens.idToken,
      }),
    ),
    expiresAt: accessTokenExpiry(accessToken),
    refreshedAt: deps.now?.() ?? new Date(),
    planType,
  };
}

// Dependencies are injectable so the lifecycle logic (single-flight, staleness,
// needs_relogin transition) is unit-testable without a database. Production uses
// the root composition wrapper supplies the real db + codex functions.
export type CodexAuthDeps = {
  loadCredential: (
    db: Database,
    settings: Settings,
    workspaceId: string,
    credentialId: string,
  ) => Promise<CodexCredentialForRun | null>;
  refresh: typeof refreshCodexToken;
  encrypt: typeof encryptEnvironmentValue;
  keyBytes: typeof environmentsEncryptionKeyBytes;
  /**
   * `withSubscriptionRefreshLease` for the credential the caller loaded. It
   * refuses when that version is no longer the stored one.
   */
  withRefreshLease: <R>(
    db: Database,
    credential: Pick<CodexCredentialForRun, "id" | "version">,
    work: {
      exchange: (call: RotationCall) => Promise<R>;
      record: (settle: SubscriptionRefreshSettlement, exchanged: R) => Promise<boolean>;
    },
    options: { wait: boolean },
  ) => ReturnType<typeof withSubscriptionRefreshLease<R>>;
  recordUsage?: (
    db: Database,
    workspaceId: string,
    credentialId: string,
    snapshot: CodexAccountUsageSnapshot,
  ) => Promise<boolean>;
  /**
   * A token refresh observed a different plan on a credential that carried a
   * plan exclusion, which that write retired. Called after the write
   * committed so capacity waiters blocked by the exclusion can re-evaluate.
   */
  onPlanExclusionRetired?: (
    db: Database,
    workspaceId: string,
    credentialId: string,
  ) => Promise<void>;
  /**
   * Separates local refresh single-flight between resolvers that load the same
   * row under different authorities (for example Codex Apps versus inference),
   * so one caller never adopts another authority's outcome. The database refresh
   * lease still serializes them; the second re-reads the version and skips the
   * provider refresh.
   */
  refreshKeyScope?: string;
};

export function buildCodexTokenResolver(
  db: Database,
  settings: Settings,
  workspaceId: string,
  // The RESOLVED effective credential id (pin > workspace active), threaded from
  // the worker. A mid-turn switch loads a DIFFERENT row id, gets a distinct
  // single-flight key, and the (id, version) CAS of the refresh write matches
  // 0 rows against the now-inactive row — so a refresh racing a switch can never
  // clobber the newly-active account. The single-flight map needs zero change.
  credentialId: string,
  deps: CodexAuthDeps,
): {
  getToken: () => Promise<CodexCredentialTokenSnapshot>;
  refresh: () => Promise<CodexCredentialTokenSnapshot>;
} {
  const snapshot = (cred: CodexCredentialForRun): CodexCredentialTokenSnapshot => ({
    accessToken: cred.tokens.accessToken,
    chatgptAccountId: cred.chatgptAccountId,
    isFedramp: cred.isFedramp,
    credentialVersion: cred.version,
    planType: cred.planType,
  });

  const performRefresh = async (
    cred: CodexCredentialForRun,
    wait: boolean,
  ): Promise<CodexCredentialTokenSnapshot> => {
    const key = deps.keyBytes(settings);
    if (!key) {
      throw new Error("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured");
    }
    const result = await deps.withRefreshLease(
      db,
      cred,
      {
        exchange: (call) =>
          exchangeCodexTokens(cred.tokens, call, {
            refresh: deps.refresh,
            encrypt: (plaintext) => deps.encrypt(key, plaintext),
          }),
        // Both writes compare the loaded (id, version): a credential from a
        // disconnect→reconnect mid-refresh is neither overwritten with our
        // now-defunct tokens nor marked needs_relogin for the old family.
        record: (settle, exchanged) =>
          exchanged.kind === "rotated"
            ? settle.persist(exchanged)
            : settle.fail(exchanged.error.message),
      },
      { wait },
    );
    if (result.status === "completed" && result.exchanged.kind === "relogin")
      throw result.exchanged.error;
    if (result.status === "refused" || !result.recorded || result.exchanged.kind !== "rotated") {
      // The row changed before or under us. Fall back to whatever is connected
      // NOW (another refresh or a reconnect leaves an active row). If nothing
      // active remains, a relogin is genuinely required.
      const current = await deps.loadCredential(db, settings, workspaceId, credentialId);
      if (current?.status === "active") return snapshot(current);
      throw new CodexReloginRequired(
        "Codex credential changed during token refresh; reconnect required.",
      );
    }
    const { accessToken, planType } = result.exchanged;
    if (
      planType &&
      cred.planEntitlementExclusion &&
      (cred.planType ?? "").toLowerCase() !== planType.toLowerCase()
    ) {
      await deps.onPlanExclusionRetired?.(db, workspaceId, cred.id).catch(() => undefined);
    }
    return {
      accessToken,
      chatgptAccountId: cred.chatgptAccountId,
      isFedramp: cred.isFedramp,
      credentialVersion: cred.version + 1,
      planType: planType ?? cred.planType,
    };
  };

  // ALL refreshes — whether proactive or a 401 retry — coalesce locally and then
  // serialize globally before any rotating refresh token reaches the provider.
  const doRefresh = (
    cred: CodexCredentialForRun,
    wait = true,
  ): Promise<CodexCredentialTokenSnapshot> => {
    const waiting = `${deps.refreshKeyScope ?? "default"}:${cred.id}:${cred.version}`;
    // A refresh that must happen never joins one that gives up instead of waiting.
    const key = wait ? waiting : `${waiting}:ahead`;
    if (!wait && (inflight.has(waiting) || inflight.has(key)))
      return Promise.reject(new ConnectionRefreshNotAttemptedError());
    const existing = inflight.get(key);
    if (existing) {
      return existing;
    }
    const promise = performRefresh(cred, wait).finally(() => {
      if (inflight.get(key) === promise) {
        inflight.delete(key);
      }
    });
    inflight.set(key, promise);
    return promise;
  };

  const resolve = async (force: boolean): Promise<CodexCredentialTokenSnapshot> => {
    const cred = await deps.loadCredential(db, settings, workspaceId, credentialId);
    if (!cred) {
      throw new CodexReloginRequired("No Codex subscription is connected for this workspace.");
    }
    const exp = cred.expiresAt ?? accessTokenExpiry(cred.tokens.accessToken);
    const stale =
      force ||
      (exp
        ? exp.getTime() <= Date.now() + CODEX_REFRESH_WINDOW_MS
        : cred.lastRefreshAt
          ? cred.lastRefreshAt.getTime() < Date.now() - CODEX_REFRESH_FALLBACK_MS
          : true);
    if (!stale) return snapshot(cred);
    if (force || (exp?.getTime() ?? 0) <= Date.now()) return await doRefresh(cred);
    // The stored token still works: no need to wait for the provider, another
    // request's refresh or the pause after a failed one.
    refreshInBackground(cred.id, async () => {
      await doRefresh(cred, false).catch((error) => {
        // Marked on the connection, which the next use reads.
        if (!(error instanceof CodexReloginRequired)) throw error;
      });
    });
    return snapshot(cred);
  };

  return { getToken: () => resolve(false), refresh: () => resolve(true) };
}

export type CodexRateLimitResetCreditsAccountResult =
  | { ok: true; status: number; details: CodexRateLimitResetCreditsDetails }
  | {
      ok: false;
      status: number;
      reason: ResetCreditFetchFailureReason | "needs_relogin";
    };
