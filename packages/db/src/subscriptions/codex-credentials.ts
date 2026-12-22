import { CodexAppsCredentialUnavailable, isCodexBilledModel } from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import { type Database, rlsContextForWorkspace } from "../database";
import { listSubscriptionCoreCodexServingConnections } from "../subscription-core-codex-catalog";

export type CodexAppsSettings = {
  credentialId: string | null;
  version: number;
  designatedAt: Date | null;
};

/** A specific designated-credential unavailability observed at request time. */
export class CodexAppsAuthorizationRevokedError extends CodexAppsCredentialUnavailable {
  constructor() {
    super("Codex Apps authorization is no longer active");
    this.name = "CodexAppsAuthorizationRevokedError";
  }
}

/**
 * Single source of truth for "this workspace has an ACTIVE ChatGPT/Codex
 * subscription connected AND the feature is enabled for this deployment."
 *
 * This is the SAME condition `settingsWithCodexCredential` (worker) uses to
 * decide whether to inject the synthetic codex-subscription provider, so billing
 * and provider-injection cannot drift. Metadata-only read (never the secret).
 *
 * Asks the shared core whether a connection can serve new work of
 * `context.subjectId` here (shared capacity only without a human subject).
 */
export async function workspaceCodexSubscriptionActive(
  db: Database,
  settings: Pick<Settings, "codexSubscriptionEnabled">,
  workspaceId: string,
  acceptedTurnId?: string,
  context: { accountId?: string | null; subjectId?: string | null } = {},
): Promise<boolean> {
  if (!settings.codexSubscriptionEnabled) {
    return false;
  }
  return await withCodexActiveReadRetry(async () => {
    const accountId =
      context.accountId ?? (await rlsContextForWorkspace(db, workspaceId)).accountId;
    const serving = await listSubscriptionCoreCodexServingConnections(db, {
      accountId,
      workspaceId,
      subjectId: context.subjectId ?? null,
    });
    return serving.length > 0;
  });
}

async function withCodexActiveReadRetry(read: () => Promise<boolean>): Promise<boolean> {
  // Bounded re-read. A TRANSIENT read failure (a pooled-connection blip or a
  // lost RLS GUC — now thrown loud by withRlsContext's read-back guard rather
  // than silently returning zero rows) must never permanently decide a
  // genuinely-active subscription is disconnected, which would throw the
  // fail-loud CodexSubscriptionUnavailableError at model resolution and fail the
  // turn. Retry only on a THROWN error (the transient signature); a cleanly
  // returned status — a row (any status) or a confirmed absent row (null) — is
  // authoritative and resolves immediately, so the common no-subscription turn
  // pays no extra latency.
  let lastError: unknown;
  for (let attempt = 0; attempt < CODEX_ACTIVE_READ_ATTEMPTS; attempt++) {
    try {
      return await read();
    } catch (error) {
      lastError = error;
      if (attempt < CODEX_ACTIVE_READ_ATTEMPTS - 1) {
        await new Promise((resolve) =>
          setTimeout(resolve, CODEX_ACTIVE_READ_RETRY_MS * (attempt + 1)),
        );
      }
    }
  }
  // Every attempt threw: this is a real, persistent read outage, not a one-off
  // blip. Surface the underlying error (truthful + retryable) instead of
  // silently denying an active subscription.
  console.error("workspace Codex subscription credential read failed after retries", {
    errorClass: "CredentialReadOperationError",
    errorCode: "codex_active_credential_read_failed",
    origin: "db",
  });
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

// Bounded re-read tuning for the codex active-credential check. A handful of
// attempts with a short linear backoff rides out a transient pooler/RLS blip
// without materially delaying a genuine outage's failure.
const CODEX_ACTIVE_READ_ATTEMPTS = 3;

const CODEX_ACTIVE_READ_RETRY_MS = 50;

/**
 * CANONICAL "is this a Codex-billed turn?" predicate.
 *
 * True iff: the turn's model is a `codex/<slug>` id (`isCodexBilledModel`) AND
 * the deployment flag is on AND the workspace has an ACTIVE credential. A true
 * result means the turn is paid by the USER's ChatGPT/Codex plan and MUST consume
 * ZERO Opengeni credits: callers skip the credit-balance / model-cost / token
 * gates and skip Opengeni pricing + credit debit.
 *
 * The prefix ALONE never returns true: an unconnected user typing `codex/...`
 * gets the normal gates (and the worker fails the turn for a missing credential),
 * so there is no free/uncapped-run bypass.
 */
export async function isCodexBilledTurn(input: {
  db: Database;
  settings: Pick<Settings, "codexSubscriptionEnabled">;
  workspaceId: string;
  model: string | null | undefined;
  /** The organization, when the caller holds it (saves one lookup). */
  accountId?: string | null;
  /**
   * The accepted work's causal human. On the shared core their own personal
   * Codex connection in their Personal workspace also funds the turn.
   */
  subjectId?: string | null;
  /**
   * Precomputed `workspaceCodexSubscriptionActive` result (P2-b). When the caller
   * already resolved the active flag for provider injection, pass it here so the
   * billed-turn predicate and the routing overlay read the credential ONCE and
   * cannot disagree across a concurrent disconnect/reconnect — a drift that would
   * either wrongly debit Opengeni credits for a ChatGPT-paid turn or the inverse.
   */
  active?: boolean;
  /** Exact durable work; required for personal funding outside a Personal workspace. */
  acceptedTurn?: { sessionId: string; turnId: string };
}): Promise<boolean> {
  if (!isCodexBilledModel(input.model)) {
    return false; // cheap; no db hit on the common path
  }
  if (!input.settings.codexSubscriptionEnabled) return false;
  if (input.acceptedTurn) {
    const accountId =
      input.accountId ?? (await rlsContextForWorkspace(input.db, input.workspaceId)).accountId;
    const { subscriptionCoreAcceptedCodexTurnIsFunded } =
      await import("../subscription-core-codex");
    return subscriptionCoreAcceptedCodexTurnIsFunded(input.db, {
      accountId,
      workspaceId: input.workspaceId,
      ...input.acceptedTurn,
      productModelId: input.model!,
    });
  }
  if (input.active !== undefined) {
    return input.active;
  }
  return workspaceCodexSubscriptionActive(input.db, input.settings, input.workspaceId, undefined, {
    accountId: input.accountId ?? null,
    subjectId: input.subjectId ?? null,
  });
}

// ---------------------------------------------------------------------------
// Multi-account (P1) metadata accessors. All metadata-only — NEVER decrypt.
// ---------------------------------------------------------------------------

export class CodexCredentialLeaseAttemptFencedError extends Error {
  readonly code = "codex_credential_lease_attempt_fenced";

  constructor() {
    super("Codex credential lease acquisition lost exact attempt ownership");
    this.name = "CodexCredentialLeaseAttemptFencedError";
  }
}

export class CodexCredentialFailoverExhaustedError extends Error {
  readonly code = "codex_credential_failover_exhausted";

  constructor(
    readonly failoverCount: number,
    readonly maxFailovers: number,
  ) {
    super("Codex credential failover budget was already exhausted");
    this.name = "CodexCredentialFailoverExhaustedError";
  }
}

/**
 * Five minutes is deliberately much longer than the one-minute heartbeat and
 * much shorter than a five-hour allowance window. A killed worker therefore
 * stops biasing selection promptly, while a transient heartbeat write failure
 * cannot duplicate a live holder immediately.
 */
export const CODEX_CREDENTIAL_LEASE_TTL_MS = 5 * 60_000;

export function codexMetadataDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  return value instanceof Date ? value : new Date(value);
}
