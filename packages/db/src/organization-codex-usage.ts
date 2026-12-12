import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import {
  CODEX_CLIENT_VERSION,
  CODEX_WHAM_BASE,
  CodexReloginRequired,
  codexSubscriptionHeaders,
  normalizeCodexUsage,
  refreshCodexToken,
  type CodexFetch,
  type CodexAuthHeaders,
  type CodexUsagePayload,
} from "@opengeni/codex";
import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "./environment-crypto";
import { buildCodexTokenResolver, type CodexAuthDeps } from "./codex-token-resolver";
import { organizationAdministeredConnection } from "./subscription-core/access";
import {
  persistSubscriptionCoreAdministratorRefresh,
  resolveSubscriptionConnectionId,
} from "./subscription-core-repository";
import { recordSubscriptionUsageReading } from "./subscription-core/usage-reading";
import { usageReadTransportJoin } from "./usage-read-transport";

type AdministratorScope = <T>(db: Database, use: (tx: Database) => Promise<T>) => Promise<T>;

const nativeUsageFetch: CodexFetch = fetch;
const CORE_USAGE_TIMEOUT_MS = 5_000;
const CORE_USAGE_MAX_BYTES = 1024 * 1024;

function remainingCoreUsageBudget(deadline: number): number {
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw new Error("Codex usage request deadline exceeded");
  return remaining;
}

/**
 * An injected core transport must cancel and join its local work for this exact
 * signal, including any deferred dispatch, before this promise resolves. Native
 * Fetch already provides abortable fetch/body custody. Arbitrary CodexFetch
 * callbacks do not, so they fail closed before receiving a bearer. Native fetch
 * behind the API's request tracing is still native fetch.
 */
export type OrganizationCodexUsageJoinedFetch = CodexFetch & {
  abortAndJoin: (signal: AbortSignal) => Promise<void>;
};

function joinedTransport(fetchImpl: CodexFetch) {
  return usageReadTransportJoin(
    fetchImpl,
    nativeUsageFetch,
    "Organization Codex usage requires an abort-and-join transport",
  );
}

/** No detached deadline: the read awaits local fetch/body teardown before it settles. */
async function fetchCoreUsageJoined(
  auth: CodexAuthHeaders,
  fetchImpl: CodexFetch,
  options: { signal?: AbortSignal; deadline: number },
): Promise<{ status: number; payload: unknown }> {
  const abortAndJoin = joinedTransport(fetchImpl);
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let teardown: Promise<unknown> = Promise.resolve();
  const abort = () => controller.abort(new Error("Codex usage request aborted"));
  const onAbort = () => {
    teardown = Promise.all([
      reader?.cancel().catch(() => undefined),
      Promise.resolve().then(() => abortAndJoin?.(controller.signal)),
    ]);
    // Observe immediately; the transaction still joins this exact promise below.
    void teardown.catch(() => undefined);
  };
  controller.signal.addEventListener("abort", onAbort, { once: true });
  options.signal?.throwIfAborted();
  options.signal?.addEventListener("abort", abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let complete = false;
  try {
    timer = setTimeout(abort, remainingCoreUsageBudget(options.deadline));
    controller.signal.throwIfAborted();
    // No await between this final expiry check and the physical invocation.
    remainingCoreUsageBudget(options.deadline);
    const response = await fetchImpl(`${CODEX_WHAM_BASE}/wham/usage`, {
      method: "GET",
      headers: codexSubscriptionHeaders(auth),
      redirect: "error",
      signal: controller.signal,
    });
    reader = response.body?.getReader();
    controller.signal.throwIfAborted();
    remainingCoreUsageBudget(options.deadline);
    if (Number(response.headers.get("content-length")) > CORE_USAGE_MAX_BYTES) {
      throw new Error("Codex usage response exceeded its byte limit");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      while (true) {
        const next = await reader.read();
        controller.signal.throwIfAborted();
        remainingCoreUsageBudget(options.deadline);
        if (next.done) break;
        size += next.value.byteLength;
        if (size > CORE_USAGE_MAX_BYTES)
          throw new Error("Codex usage response exceeded its byte limit");
        if (response.ok || response.status === 404) chunks.push(next.value);
      }
    }
    let payload: unknown = null;
    if (response.ok || response.status === 404) {
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // Preserve the existing usage normalization for invalid JSON, not body failures.
      }
    }
    remainingCoreUsageBudget(options.deadline);
    complete = true;
    return { status: response.status, payload };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
    if (!complete) abort();
    // A fetch that returns late after abort still has a body to cancel locally.
    if (controller.signal.aborted) await reader?.cancel().catch(() => undefined);
    await teardown;
    reader?.releaseLock();
  }
}

/**
 * Administrative usage inspection is independent of inference eligibility.
 * This path may refresh the exact account's bearer, but never changes quota,
 * allocation, model exclusions, credit consent, or workspace assignments.
 */
export async function readOrganizationCodexUsage(
  db: Database,
  settings: Settings,
  input: {
    organizationId: string;
    credentialId: string;
    signal?: AbortSignal;
    /** May shorten, never extend, the core admission-plus-request budget. */
    requestTimeoutMs?: number;
  },
  withAdministrator: AdministratorScope,
  fetchImpl: CodexFetch = fetch,
  refresh: CodexAuthDeps["refresh"] = refreshCodexToken,
): Promise<CodexUsagePayload> {
  const access = organizationCodexCredentialAccess(
    settings,
    input.organizationId,
    input.credentialId,
    withAdministrator,
    refresh,
  );
  const { deps, scoped } = access;
  let credentialId = input.credentialId;
  try {
    {
      input.signal?.throwIfAborted();
      joinedTransport(fetchImpl);
      // Resolve under current administrator authority, then freeze this exact
      // identity for reads, refresh locking and generation-fenced writes.
      const canonical = await scoped(db, (tx) =>
        resolveSubscriptionConnectionId(tx, {
          accountId: input.organizationId,
          provider: "codex",
          connectionId: input.credentialId,
        }),
      );
      if (!canonical) throw new CodexReloginRequired("Sign in to ChatGPT again");
      credentialId = canonical;
      access.setCredentialId(canonical);
    }
    const resolver = buildCodexTokenResolver(
      db,
      settings,
      input.organizationId,
      credentialId,
      deps,
    );
    {
      // Admission, the provider GET and the write are three steps. No
      // transaction, pooled connection or lock is held across the network
      // call: two short transactions bracket it, each under administrator
      // authority (the organization fence, shared) and this connection's
      // refresh lock. Admission reads the exact bearer of the expected
      // generation; the write re-checks authority, connection and generation
      // after the response and records nothing for a changed or removed
      // connection. As with the core's per-request reservations, a disconnect
      // that commits after admission can no longer stop the one admitted GET,
      // but it stops its write, its result and every later request.
      const underRefreshLock = <T>(use: (tx: Database) => Promise<T>, deadline?: number) =>
        scoped(db, async (tx) => {
          if (deadline !== undefined) remainingCoreUsageBudget(deadline);
          await tx.execute(sql`set local statement_timeout = '10s'`);
          await tx.execute(sql`set local lock_timeout = '5s'`);
          if (deadline !== undefined) remainingCoreUsageBudget(deadline);
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`subscription-refresh:${credentialId}`}, 0))`,
          );
          if (deadline !== undefined) remainingCoreUsageBudget(deadline);
          return await use(tx);
        });
      const probe = async (expectedGeneration: number) => {
        // Anchor before administrator/source-lock admission, not after its last
        // awaited credential read. A suspended worker must not restart this
        // budget: the GET only dispatches within it, checked synchronously
        // right before the request.
        const timeoutMs = Number.isFinite(input.requestTimeoutMs)
          ? Math.min(CORE_USAGE_TIMEOUT_MS, Math.max(1, input.requestTimeoutMs!))
          : CORE_USAGE_TIMEOUT_MS;
        const deadline = performance.now() + timeoutMs;
        const current = await underRefreshLock(async (tx) => {
          // Re-enter native administration/cutover checks AFTER the source lock.
          // Never send the resolver's previously cached bearer or return this one.
          const loaded = await deps.loadCredential(
            tx,
            settings,
            input.organizationId,
            credentialId,
          );
          remainingCoreUsageBudget(deadline);
          if (!loaded) throw new CodexReloginRequired("Sign in to ChatGPT again");
          return loaded.version === expectedGeneration ? loaded : null;
        }, deadline);
        if (!current) return null;
        const result = await fetchCoreUsageJoined(
          {
            accessToken: current.tokens.accessToken,
            chatgptAccountId: current.chatgptAccountId,
            isFedramp: current.isFedramp,
            clientVersion: CODEX_CLIENT_VERSION,
          },
          fetchImpl,
          {
            deadline,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        );
        const usage = normalizeCodexUsage(result.status, result.payload);
        const recorded = await underRefreshLock(async (tx) => {
          const latest = await deps.loadCredential(
            tx,
            settings,
            input.organizationId,
            credentialId,
          );
          if (!latest) throw new CodexReloginRequired("Sign in to ChatGPT again");
          // Rotated or replaced while the GET ran: check again with the new
          // generation rather than file this reading against it.
          if (latest.version !== expectedGeneration) return false;
          await recordSubscriptionUsageReading(tx, input.organizationId, credentialId, "codex", {
            observedAt: Date.parse(usage.fetchedAt),
            windows: [
              ["primary", usage.fiveHour],
              ["secondary", usage.weekly],
            ].flatMap(([id, window]) => {
              const reading = window as CodexUsagePayload["fiveHour"];
              return reading
                ? [
                    {
                      id: id as string,
                      usedPercent: reading.percent,
                      resetsAt: reading.resetAt ? Date.parse(reading.resetAt) : null,
                      status: "ok" as const,
                    },
                  ]
                : [];
            }),
          });
          return true;
        });
        return recorded ? result : null;
      };
      let generation = (await resolver.getToken()).credentialVersion;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let result = await probe(generation);
        if (!result) {
          generation = (await resolver.getToken()).credentialVersion;
          result = await probe(generation);
          if (!result) throw new Error("Codex account changed while checking usage");
        }
        if (result.status !== 401) return normalizeCodexUsage(result.status, result.payload);
        if (attempt === 1) {
          const marked = await deps.setStatus(db, input.organizationId, "needs_relogin", null, {
            id: credentialId,
            version: generation,
          });
          if (marked) throw new CodexReloginRequired("Sign in to ChatGPT again");
          throw new Error("Codex account changed while checking usage");
        }
        const latest = await deps.loadCredential(db, settings, input.organizationId, credentialId);
        if (!latest) throw new CodexReloginRequired("Sign in to ChatGPT again");
        generation = (
          latest.version !== generation ? await resolver.getToken() : await resolver.refresh()
        ).credentialVersion;
      }
      throw new Error("Codex usage retry exhausted");
    }
  } catch (error) {
    return {
      status: "error",
      planType: null,
      fiveHour: null,
      weekly: null,
      limitReached: false,
      fetchedAt: new Date().toISOString(),
      rateLimitResetCredits: null,
      ...(error instanceof CodexReloginRequired ? { reason: "needs_relogin" as const } : {}),
    };
  }
}

/**
 * An organization administrator's access to one organization-managed Codex
 * connection: its credential row, the per-connection refresh lock and the
 * generation-fenced refresh writes. Shared by usage inspection and usage
 * limit reset redemption; it never changes quota, allocation or assignments.
 */
function organizationCodexCredentialAccess(
  settings: Settings,
  organizationId: string,
  initialCredentialId: string,
  withAdministrator: AdministratorScope,
  refresh: CodexAuthDeps["refresh"],
) {
  const input = { organizationId };
  let credentialId = initialCredentialId;
  const condition = () =>
    sql`account_id = ${input.organizationId}::uuid and id = ${credentialId}::uuid
        and provider = 'codex' and kind = 'subscription' and ownership = 'shared'
        and ${organizationAdministeredConnection()} and disconnected_at is null`;
  const scoped = withAdministrator;
  const deps: CodexAuthDeps = {
    refreshKeyScope: `organization-usage:${input.organizationId}`,
    refresh,
    encrypt: encryptEnvironmentValue,
    keyBytes: environmentsEncryptionKeyBytes,
    loadCredential: (targetDb) =>
      scoped(targetDb, async (tx) => {
        const rows = await rawRows<Record<string, unknown>>(
          tx,
          sql`
          select id, refresh_generation as version, credential_encrypted, status, last_error,
            expires_at, last_refresh_at, plan_type,
            provider_account_id,
            coalesce((provider_state->>'isFedramp')::boolean, false) as is_fedramp
          from subscription_connections where ${condition()}
        `,
        );
        const row = rows[0];
        if (!row || row.status !== "active") return null;
        const key = environmentsEncryptionKeyBytes(settings);
        if (!key) throw new Error("Codex credential encryption is not configured");
        let tokens;
        try {
          const stored = JSON.parse(decryptEnvironmentValue(key, String(row.credential_encrypted)));
          if (
            ![stored.access_token, stored.refresh_token, stored.id_token].every(
              (v) => typeof v === "string",
            )
          ) {
            throw new Error("Invalid credential");
          }
          tokens = {
            accessToken: stored.access_token,
            refreshToken: stored.refresh_token,
            idToken: stored.id_token,
          };
        } catch {
          throw new Error("Could not read the Codex credential");
        }
        return {
          id: String(row.id),
          version: Number(row.version),
          workspaceId: input.organizationId,
          tokens,
          chatgptAccountId: row.provider_account_id as string | null,
          scopes: null,
          planType: row.plan_type as string | null,
          isFedramp: row.is_fedramp === true,
          expiresAt: row.expires_at ? new Date(String(row.expires_at)) : null,
          lastRefreshAt: row.last_refresh_at ? new Date(String(row.last_refresh_at)) : null,
          status: String(row.status),
          lastError: row.last_error as string | null,
          exhaustedUntil: null,
          exhaustedKind: null,
          exhaustedRevision: 0,
        };
      }),
    withRefreshLock: (targetDb, _scope, refreshCredentialId, use) =>
      scoped(targetDb, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '30s'`);
        const key = `subscription-refresh:${refreshCredentialId}`;
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
        return await use(tx);
      }),
    // OAuth can rotate a one-use refresh token. Once admitted under the refresh
    // lock, retain its outcome even if maintenance or quarantine starts during
    // the provider call. Generation CAS still fences a replacement credential;
    // fresh authority/health checks below decide whether usage may be fetched.
    recordRefresh: (targetDb, next) =>
      withAdministrator(targetDb, async (tx) => {
        // The shared refresh write (with the plan the new token reports), on
        // the row this administrator may refresh.
        const locked = await rawRows<Record<string, unknown>>(
          tx,
          sql`select id from subscription_connections where ${condition()} for update`,
        );
        if (locked.length === 0) return false;
        return await persistSubscriptionCoreAdministratorRefresh(tx, {
          provider: "codex",
          accountId: input.organizationId,
          connectionId: credentialId,
          expectedRefreshGeneration: next.version,
          credentialEncrypted: next.credentialEncrypted,
          expiresAt: next.expiresAt,
          lastRefreshAt: next.lastRefreshAt,
          planType: next.planType ?? null,
        });
      }),
    setStatus: (targetDb, _scope, status, _error, target) =>
      scoped(targetDb, async (tx) => {
        const rows = await rawRows<Record<string, unknown>>(
          tx,
          sql`
          update subscription_connections set status = ${status},
            last_error = 'Sign in to ChatGPT again', updated_at = clock_timestamp()
          where ${condition()} and refresh_generation = ${target.version} and status = 'active'
          returning id
        `,
        );
        return rows.length > 0;
      }),
  };
  return {
    deps,
    scoped,
    condition,
    setCredentialId: (next: string) => {
      credentialId = next;
    },
  };
}

/**
 * One active-or-not organization-managed Codex connection, by canonical id or
 * legacy alias, as an organization administrator sees it. Null when the id is
 * not an organization-managed shared Codex subscription.
 */
export async function findOrganizationCodexConnection(
  db: Database,
  settings: Settings,
  input: { organizationId: string; credentialId: string },
  withAdministrator: AdministratorScope,
): Promise<{ credentialId: string; status: string } | null> {
  const access = organizationCodexCredentialAccess(
    settings,
    input.organizationId,
    input.credentialId,
    withAdministrator,
    refreshCodexToken,
  );
  return await access.scoped(db, async (tx) => {
    const canonical = await resolveSubscriptionConnectionId(tx, {
      accountId: input.organizationId,
      provider: "codex",
      connectionId: input.credentialId,
    });
    if (!canonical) return null;
    access.setCredentialId(canonical);
    const [row] = await rawRows<{ status: string }>(
      tx,
      sql`select status from subscription_connections where ${access.condition()}`,
    );
    return row ? { credentialId: canonical, status: String(row.status) } : null;
  });
}

/**
 * The bearer of one organization-managed Codex connection (canonical id) for
 * an organization administrator, with the usage path's staleness refresh under
 * the same per-connection refresh lock and generation fence.
 */
export function buildOrganizationCodexConnectionTokenResolver(
  db: Database,
  settings: Settings,
  input: { organizationId: string; credentialId: string },
  withAdministrator: AdministratorScope,
  refresh: CodexAuthDeps["refresh"] = refreshCodexToken,
) {
  const access = organizationCodexCredentialAccess(
    settings,
    input.organizationId,
    input.credentialId,
    withAdministrator,
    refresh,
  );
  return buildCodexTokenResolver(
    db,
    settings,
    input.organizationId,
    input.credentialId,
    access.deps,
  );
}
