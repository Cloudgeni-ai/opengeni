/**
 * Operations outside chat on the shared subscription core, for any provider:
 * image generation, realtime and transcription, plus the connection-level
 * credential reads behind live usage and reset credits.
 *
 * Nothing here writes the chat session binding.
 *
 * Three caller contexts exist, each with an explicit owner/workspace tuple:
 * - `turn`: an operation inside an exact accepted chat turn (image). It runs
 *   under that turn's accepted authority, so a personal connection is
 *   usable only under the turn's frozen v2 entry, exactly as for chat.
 * - `session`: a session-bound operation with no turn (realtime). The actor
 *   is the core service with the session's recorded owner as its human
 *   (none for an ownerless session); it may use only shared organization- or
 *   workspace-scoped connections in the workspace's scope.
 * - `workspace`: a sessionless operation or connection read for the
 *   authenticated caller (transcription, usage, reset credits). It borrows
 *   no caller or creator personal authority: shared organization- or
 *   workspace-scoped connections only.
 *
 * Each operation holds its own `subscription_operation_leases` row, fenced on
 * the exact operation id, attempt, holder and generation; it never touches
 * the chat-turn lease. Every refresh claims the per-connection refresh lease
 * shared with chat refresh.
 */
import { sql } from "drizzle-orm";
import { recordSubscriptionUsageReading, withSubscriptionUsageReading } from "./usage-reading";

import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";

import {
  applyQuotaObservation,
  quotaAfterLimitsCleared,
  quotaBlockClaim,
  quotaCapacity,
  quotaLimitsClearedAt,
  storedQuotaDocument,
  type QuotaLimitsCleared,
  type StoredQuotaDocument,
  type SubscriptionQuota,
  type SubscriptionQuotaBlock,
} from "@opengeni/subscriptions";

import { rawRows, withRlsContext, withSessionRlsActorContext, type Database } from "../database";

import { withSubscriptionCoreAcceptedTurn } from "../subscription-core-placement-world";

import { subscriptionCoreTurns, type SubscriptionCoreTurnIdentity } from "./turns";

import { subscriptionCoreRequests } from "./requests";

import {
  decodeSubscriptionCoreCredential,
  rotateSubscriptionCoreCredential,
  type SubscriptionCoreCredentialRefreshAuthority,
  type SubscriptionCoreCredentialRotationOutcome,
} from "./credential-rotation";

import {
  memoByProvider,
  subscriptionCoreProviderId,
  type SubscriptionCoreProvider,
} from "./provider";

import {
  acquireSubscriptionOperationLease,
  releaseSubscriptionOperationLease,
  renewSubscriptionOperationLease,
  resolveSubscriptionConnectionId,
  type SubscriptionOperationKind,
  type SubscriptionOperationLeaseIdentity,
} from "../subscription-core-repository";
import { decodeSubscriptionQuota } from "./quota-codec";
import { claimSubscriptionRefresh } from "./refresh-lease";

const CORE_SUBSCRIPTION_SUBJECT = "service:subscription-core";

/** A provider HTTP call (the global `fetch` shape the provider clients accept). */
export type SubscriptionCoreFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

type SubscriptionCoreRequests = ReturnType<typeof subscriptionCoreRequests>;

/** Default lease for one operation; renewed before each provider dispatch. */
export const SUBSCRIPTION_CORE_OPERATION_LEASE_TTL_MS = 5 * 60 * 1000;

// These adapters return finite JSON/SDP, never model/SSE streams. In particular,
// do not bypass realtime's bounded SDP reader with an unbounded eager buffer.
const OPERATION_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

export type SubscriptionCoreOperationScope =
  | { kind: "turn"; identity: SubscriptionCoreTurnIdentity }
  | {
      kind: "session";
      accountId: string;
      workspaceId: string;
      sessionId: string;
      /** The session's recorded owner; null for an ownerless session. */
      sessionOwnerSubjectId: string | null;
    }
  | { kind: "workspace"; accountId: string; workspaceId: string; subjectId: string };

/** The exact operation lease that authorizes credential reads and refreshes. */
export type SubscriptionCoreOperationLeaseRef = {
  operationId: string;
  attemptId: string;
  operationKind: SubscriptionOperationKind;
  connectionId: string;
  holderId: string;
  generation: number;
};

function scopeTenant(scope: SubscriptionCoreOperationScope): {
  accountId: string;
  workspaceId: string;
} {
  return scope.kind === "turn"
    ? { accountId: scope.identity.accountId, workspaceId: scope.identity.workspaceId }
    : { accountId: scope.accountId, workspaceId: scope.workspaceId };
}

function isRlsRefusal(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const causeCode = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "42501" || causeCode === "42501";
}

export type SubscriptionCoreOperationLeaseResult =
  | { kind: "acquired"; leasedUntil: Date }
  /** Another live holder or generation owns this operation id. */
  | { kind: "busy" }
  /** The operation's scope is no longer visible (for example, the turn is no longer accepted). */
  | { kind: "not_visible" }
  /** The database refused the connection for this operation's authority. */
  | { kind: "refused" };

export type SubscriptionCoreConnectionCredential<Credential = unknown> = {
  connectionId: string;
  refreshGeneration: number;
  /** The decoded secret (the adapter's credential codec). */
  credential: Credential;
  providerAccountId: string | null;
  /** Provider-owned connection facts; only the provider's adapter interprets them. */
  providerState: Record<string, unknown>;
  planType: string | null;
  expiresAt: Date | null;
  lastRefreshAt: Date | null;
};

export type SubscriptionCoreConnectionCredentialLoad =
  | { kind: "loaded"; credential: SubscriptionCoreConnectionCredential }
  /** No live operation lease, or the connection is out of scope. */
  | { kind: "not_visible" }
  | { kind: "needs_relogin" }
  | { kind: "unavailable" };

export type SubscriptionCoreConnectionRefreshOutcome =
  | {
      kind: "refreshed";
      credential: unknown;
      refreshGeneration: number;
      /** The plan the rotated credential reported, already recorded. */
      planType?: string | null;
    }
  | Exclude<SubscriptionCoreCredentialRotationOutcome, { kind: "refreshed" }>;

export type { SubscriptionCoreCredentialRefreshAuthority };

export type SubscriptionCoreConnectionRefreshDeps = {
  now?: () => Date;
  /** False: fail at once instead of waiting for another refresh (refresh-lease.ts). */
  wait?: boolean;
};

/** A connection's credential columns, as a credential read returns them. */
export type SubscriptionCoreConnectionCredentialRow = {
  status: string;
  refresh_generation: number | string;
  credential_encrypted: string | null;
  expires_at: Date | string | null;
  last_refresh_at: Date | string | null;
  provider_account_id: string | null;
  plan_type: string | null;
  provider_state: Record<string, unknown> | null;
};

/** A stored quota row's columns (`subscription_connection_quota`). */
export type SubscriptionCoreStoredQuotaRow = {
  quota: unknown;
  quota_revision: number | string | null;
  quota_observed_refresh_generation: number | string | null;
  quota_updated_at: Date | string | null;
};

/** How one usage reading may change a stored quota beyond its windows. */
export type SubscriptionCoreUsageMergeOptions = {
  /**
   * The adapter's `usageReadConfirmsAvailability` for the response that was
   * decoded (undefined: the adapter has none). False: the reading never ends
   * a stored quota exhaustion.
   */
  confirmsAvailability?: boolean | undefined;
  /**
   * The adapter's `usageReadEndsClaimedBlock` for the response that was
   * decoded (undefined: no cooldown ends early, and an adapter that defines
   * the hook ends no quota exhaustion deadline either). Applied only with a
   * reading that may end a stored quota exhaustion, to each stored block
   * with its claim as the store holds it now (under the row lock).
   */
  endsClaimedBlock?: ((block: SubscriptionQuotaBlock) => boolean) | undefined;
  /** The adapter's `usageReadRequestedAt` for the response that was decoded. */
  requestedAt?: number | null | undefined;
  /** For a reading right after a settled limit reset: the adapter's `usageReadLimitsCleared`. */
  limitsCleared?: QuotaLimitsCleared | null | undefined;
};

/** The merge options one decoded `fetchUsage` response carries, from the adapter. */
export function subscriptionCoreUsageMergeOptions(
  adapter: SubscriptionCoreProvider["adapter"],
  response: unknown,
  afterLimitReset = false,
): SubscriptionCoreUsageMergeOptions {
  return {
    confirmsAvailability: adapter.usageReadConfirmsAvailability?.(response),
    endsClaimedBlock: adapter.usageReadEndsClaimedBlock?.(response),
    requestedAt: adapter.usageReadRequestedAt?.(response),
    ...(afterLimitReset ? { limitsCleared: adapter.usageReadLimitsCleared?.(response) } : {}),
  };
}

/**
 * A stored quota a usage re-read can end now: it is exhausted, or (for an
 * adapter whose reading can end claimed blocks) a model cooldown runs whose
 * claim still explains it. A cooldown without a claim runs to its own end,
 * so it never warrants a read.
 */
export function subscriptionCoreQuotaBlocksNow(
  adapter: SubscriptionCoreProvider["adapter"],
  quota: SubscriptionQuota | null,
  now: number,
): boolean {
  if (!quota) return false;
  if (quotaCapacity(quota, now).kind === "exhausted") return true;
  return (
    adapter.usageReadEndsClaimedBlock !== undefined &&
    Object.entries(quota.modelCooldowns).some(
      ([modelId, until]) => until > now && quotaBlockClaim(quota, modelId) !== null,
    )
  );
}

/** The quota write one usage observation makes. */
export type SubscriptionCoreUsageObservationWrite = {
  /** The quota document to store. */
  stored: StoredQuotaDocument;
  /** When it was observed (the row's `updated_at`). */
  observedAt: number;
  /** It ends a stored exhaustion (the caller wakes waiters after commit). */
  recovered: boolean;
};

/**
 * What one quota write makes of the stored row, given the connection's current
 * refresh generation: the write, or why there is none.
 */
export type SubscriptionCoreQuotaChange = (
  row: SubscriptionCoreStoredQuotaRow | null,
  refreshGeneration: number,
) => SubscriptionCoreUsageObservationWrite | SubscriptionCoreUsageRecord;

/**
 * Make one quota change on a shared connection's row, under its lock. The
 * caller's transaction has already checked that it may write this connection.
 */
export async function writeSubscriptionCoreSharedQuota(
  tx: Database,
  target: { accountId: string; connectionId: string; refreshGeneration: number },
  change: SubscriptionCoreQuotaChange,
): Promise<SubscriptionCoreUsageRecord> {
  const { accountId, connectionId, refreshGeneration } = target;
  const [row] = await rawRows<SubscriptionCoreStoredQuotaRow>(
    tx,
    sql`select quota, revision as quota_revision,
      observed_refresh_generation as quota_observed_refresh_generation,
      updated_at as quota_updated_at
    from subscription_connection_quota
    where account_id = ${accountId}::uuid and connection_id = ${connectionId}::uuid
    for update`,
  );
  const write = change(row ?? null, refreshGeneration);
  if (!("stored" in write)) return write;
  await tx.execute(
    sql`insert into subscription_connection_quota (
      account_id, connection_id, quota, observed_refresh_generation, revision, updated_at
    ) values (
      ${accountId}::uuid, ${connectionId}::uuid, ${JSON.stringify(write.stored)}::jsonb,
      ${refreshGeneration}, 1, ${new Date(write.observedAt).toISOString()}::timestamptz
    )
    on conflict (connection_id) do update
      set quota = excluded.quota,
          observed_refresh_generation = excluded.observed_refresh_generation,
          revision = subscription_connection_quota.revision + 1,
          updated_at = excluded.updated_at
      where subscription_connection_quota.account_id = excluded.account_id`,
  );
  return { applied: true, recovered: write.recovered };
}

/**
 * The change that records limits the provider confirmed as cleared
 * (`quotaAfterLimitsCleared`). Only a quota observed with the connection's
 * current refresh generation is rewritten.
 */
export function subscriptionCoreLimitsClearedChange(
  cleared: QuotaLimitsCleared,
): SubscriptionCoreQuotaChange {
  return (row, refreshGeneration) => {
    const current = row ? decodeSubscriptionQuota(row) : null;
    if (!current) return subscriptionCoreUsageNotRecorded("no_reading");
    if (current.observedRefreshGeneration !== refreshGeneration)
      return subscriptionCoreUsageNotRecorded("credential_changed");
    const next = quotaAfterLimitsCleared(current, cleared);
    return {
      stored: storedQuotaDocument(next),
      observedAt: next.observedAt ?? cleared.at,
      recovered: quotaBlockEnded(current, next, cleared.at),
    };
  };
}

/** Whether `next` no longer holds a block that `current` still ran at `at`. */
function quotaBlockEnded(current: SubscriptionQuota, next: SubscriptionQuota, at: number): boolean {
  return (
    Object.entries(current.modelCooldowns).some(
      ([modelId, until]) => until > at && next.modelCooldowns[modelId] === undefined,
    ) ||
    (quotaCapacity(current, at).kind === "exhausted" &&
      quotaCapacity(next, at).kind !== "exhausted")
  );
}

/**
 * Why a live usage reading changed nothing on the stored quota:
 *
 * - `no_reading`: the response carried no quota;
 * - `not_visible`: the connection is no longer readable in the scope;
 * - `credential_changed`: the credential was refreshed or replaced while the
 *   reading was in flight (the refresh-generation fence);
 * - `superseded`: the stored quota already holds a newer observation, so the
 *   reading succeeded and what is stored is at least as current;
 * - `contended`: other quota writes kept moving the row under the reading;
 * - `write_failed`: the write threw.
 */
export type SubscriptionCoreUsageNotApplied =
  | "no_reading"
  | "not_visible"
  | "credential_changed"
  | "superseded"
  | "contended"
  | "write_failed";

/** The outcome of recording one usage reading; `notApplied` says why it was not. */
export type SubscriptionCoreUsageRecord = {
  applied: boolean;
  recovered: boolean;
  notApplied?: SubscriptionCoreUsageNotApplied;
};

/** A reading that changed nothing, and why. */
export function subscriptionCoreUsageNotRecorded(
  notApplied: SubscriptionCoreUsageNotApplied,
): SubscriptionCoreUsageRecord {
  return { applied: false, recovered: false, notApplied };
}

/**
 * Why `mergeSubscriptionCoreUsageObservation` returned no write: the reading
 * was made with another credential generation, or the stored quota already
 * holds a newer observation.
 */
export function subscriptionCoreUsageMergeSkipped(
  refreshGeneration: number,
  observation: Pick<SubscriptionQuota, "observedRefreshGeneration">,
): SubscriptionCoreUsageRecord {
  return subscriptionCoreUsageNotRecorded(
    observation.observedRefreshGeneration === refreshGeneration
      ? "superseded"
      : "credential_changed",
  );
}

export const SUBSCRIPTION_MODEL_CATALOG_TTL_MS = 60_000;

/**
 * The session's recorded owner for a session-bound operation (realtime):
 * never the viewer or creator. `undefined` when the session is not visible.
 */
export async function readSubscriptionCoreSessionOwner(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<{ ownerSubjectId: string | null } | undefined> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const [row] = await rawRows<{ owner_subject_id: string | null }>(
        tx,
        sql`select owner_subject_id from sessions
          where account_id = ${input.accountId}::uuid
            and workspace_id = ${input.workspaceId}::uuid and id = ${input.sessionId}::uuid`,
      );
      return row ? { ownerSubjectId: row.owner_subject_id } : undefined;
    },
  );
}

/** The operations runtime bound to one provider (memoized per binding). */
export const subscriptionCoreOperations = memoByProvider((provider: SubscriptionCoreProvider) => {
  const providerId = subscriptionCoreProviderId(provider);
  /**
   * Run `operation` in the scope's exact RLS context. `null` means the turn is
   * no longer the accepted turn it claims to be (or is not visible).
   */
  async function withOperationScope<T>(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    operation: (tx: Database) => Promise<T>,
  ): Promise<{ value: T } | null> {
    if (scope.kind === "turn") {
      const access = await withSubscriptionCoreAcceptedTurn(db, scope.identity, async (tx) => {
        await subscriptionCoreTurns(provider).authorizeSubscriptionCoreFrozenPersonal(
          tx,
          scope.identity,
        );
        return await operation(tx);
      });
      return access.status === "completed" ? { value: access.value } : null;
    }
    const actor =
      scope.kind === "session"
        ? {
            subjectId: CORE_SUBSCRIPTION_SUBJECT,
            initiatingHumanSubjectId: scope.sessionOwnerSubjectId,
          }
        : { subjectId: scope.subjectId, initiatingHumanSubjectId: scope.subjectId };
    return {
      value: await withSessionRlsActorContext(actor, async () =>
        withRlsContext(db, scopeTenant(scope), operation),
      ),
    };
  }

  /**
   * Physical request custody for the finite JSON/SDP non-chat transports. An
   * operation lease is access authority, never permission to send another HTTP
   * request after disconnect. Each invocation commits a fresh native reservation
   * before fetch, and retains the already-loaded bearer only for that request.
   *
   * Buffer the complete response before returning it: headers, cancellation and
   * lease release are not EOF. Existing provider deadlines still bound the call;
   * a fetch implementation that ignores abort may finish later, but its aborted
   * reservation remains unknown and is never replayed here. Not for chat/SSE.
   */
  function buildSubscriptionCoreOperationFetch(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    ref: SubscriptionCoreOperationLeaseRef | null,
    connectionId: string,
    fetchImpl: SubscriptionCoreFetch = fetch,
    deps: {
      /** Reuse a durable logical identity when the caller has one (transcription). */
      requestId?: string;
      reserve?: SubscriptionCoreRequests["reserveSubscriptionCoreOperationRequest"];
      settle?: SubscriptionCoreRequests["settleSubscriptionCoreOperationRequest"];
    } = {},
  ): SubscriptionCoreFetch {
    const requestId = deps.requestId ?? crypto.randomUUID();
    let transportAttempt = 0;
    const reserve =
      deps.reserve ?? subscriptionCoreRequests(provider).reserveSubscriptionCoreOperationRequest;
    const settle =
      deps.settle ?? subscriptionCoreRequests(provider).settleSubscriptionCoreOperationRequest;
    return async (url, init) => {
      const signal = init?.signal;
      signal?.throwIfAborted();
      const { operationId } = await reserve(db, scope, ref, connectionId, {
        requestId,
        transportAttempt: ++transportAttempt,
      });
      let settled = false;
      const finish = async (outcome: "response_received" | "refused" | "unknown") => {
        if (settled) return;
        settled = true;
        // Settlement failure leaves the native nonsecret reservation unresolved;
        // it must not turn an observed response into a retry of the provider call.
        await settle(db, scope, { operationId, outcome }).catch(() => undefined);
      };
      if (signal?.aborted) {
        await finish("refused");
        signal.throwIfAborted();
      }
      const onAbort = () => void finish("unknown");
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        // Native redirect following would perform another physical request
        // without a reservation. These fixed provider endpoints do not redirect.
        const response = await fetchImpl(url, { ...init, redirect: "error" });
        const body = await readOperationResponse(response);
        await finish("response_received");
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      } catch (error) {
        await finish("unknown");
        throw error;
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    };
  }

  async function readOperationResponse(
    response: Response,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    if (!response.body) return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > OPERATION_RESPONSE_MAX_BYTES) {
          // Cancelling an oversized body is not remote completion. The caller
          // records unknown, and the provider operation is never replayed.
          void reader.cancel().catch(() => undefined);
          throw new Error(
            `${provider.adapter.displayName} operation response exceeded its byte limit`,
          );
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  function leaseIdentity(
    scope: SubscriptionCoreOperationScope,
    ref: SubscriptionCoreOperationLeaseRef,
  ): SubscriptionOperationLeaseIdentity {
    const tenant = scopeTenant(scope);
    return {
      ...tenant,
      operationId: ref.operationId,
      attemptId: ref.attemptId,
      operationKind: ref.operationKind,
      sessionId:
        scope.kind === "turn"
          ? scope.identity.sessionId
          : scope.kind === "session"
            ? scope.sessionId
            : null,
      turnId: scope.kind === "turn" ? scope.identity.turnId : null,
      provider: providerId,
      connectionId: ref.connectionId,
      holderId: ref.holderId,
      generation: ref.generation,
    };
  }

  /**
   * Take the per-operation lease. A retry of the same attempt, holder and
   * generation is idempotent; a newer generation replaces only an expired
   * lease. The chat-turn lease is never read or written.
   */
  async function acquireSubscriptionCoreOperationLease(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    ref: SubscriptionCoreOperationLeaseRef,
    ttlMs = SUBSCRIPTION_CORE_OPERATION_LEASE_TTL_MS,
  ): Promise<SubscriptionCoreOperationLeaseResult> {
    try {
      const access = await withOperationScope(
        db,
        scope,
        async (tx): Promise<SubscriptionCoreOperationLeaseResult> => {
          const lease = await acquireSubscriptionOperationLease(tx, {
            ...leaseIdentity(scope, ref),
            ttlMs,
          });
          return lease ? { kind: "acquired", leasedUntil: lease.leasedUntil } : { kind: "busy" };
        },
      );
      return access?.value ?? { kind: "not_visible" };
    } catch (error) {
      if (isRlsRefusal(error)) return { kind: "refused" };
      throw error;
    }
  }

  /** Renew only the exact, still-live operation lease. */
  async function renewSubscriptionCoreOperationLease(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    ref: SubscriptionCoreOperationLeaseRef,
    ttlMs = SUBSCRIPTION_CORE_OPERATION_LEASE_TTL_MS,
  ): Promise<Date | null> {
    const access = await withOperationScope(db, scope, async (tx) => {
      // Renewal touches only the expiry, so the lease guard does not rerun:
      // re-check the full operation authority (live turn attempt and chat
      // lease, scope, personal authority and settings) before extending it.
      const [current] = await rawRows<{ status: string }>(
        tx,
        sql`select status from opengeni_private.read_subscription_core_connection_credential(${providerId},
          ${routineArgs(scope, ref.connectionId, ref)}
        )`,
      );
      if (!current || current.status !== "active") return null;
      return await renewSubscriptionOperationLease(tx, { ...leaseIdentity(scope, ref), ttlMs });
    });
    return access?.value ?? null;
  }

  /** Release is fenced by operation, attempt, holder and generation. */
  async function releaseSubscriptionCoreOperationLease(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    ref: SubscriptionCoreOperationLeaseRef,
  ): Promise<boolean> {
    const access = await withOperationScope(db, scope, (tx) =>
      releaseSubscriptionOperationLease(tx, leaseIdentity(scope, ref)),
    );
    return access?.value === true;
  }

  function encryptionKey(settings: Settings): Uint8Array {
    const key = environmentsEncryptionKeyBytes(settings);
    if (!key) {
      throw new Error(
        `core ${provider.adapter.displayName} credential present but OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured`,
      );
    }
    return key;
  }

  function decodeCredential(key: Uint8Array, encrypted: string): unknown {
    return decodeSubscriptionCoreCredential(provider, key, encrypted);
  }

  function routineArgs(
    scope: SubscriptionCoreOperationScope,
    connectionId: string,
    ref: SubscriptionCoreOperationLeaseRef | null,
  ) {
    const tenant = scopeTenant(scope);
    return sql`${tenant.accountId}::uuid, ${tenant.workspaceId}::uuid, ${connectionId}::uuid,
    ${ref?.operationId ?? null}::uuid, ${ref?.attemptId ?? null}::uuid,
    ${ref?.holderId ?? null}::text, ${ref?.generation ?? null}::bigint`;
  }

  function assertRefMatches(
    connectionId: string,
    ref: SubscriptionCoreOperationLeaseRef | null,
  ): void {
    if (ref && ref.connectionId !== connectionId) {
      throw new Error(
        `A core ${provider.adapter.displayName} operation lease does not hold the requested connection`,
      );
    }
  }

  /**
   * Read one connection's credential for an exact operation lease (or, with
   * `ref = null`, for a `workspace`-scope connection read such as usage or
   * reset credits). Never reads a legacy table.
   */
  async function loadSubscriptionCoreConnectionCredential(
    db: Database,
    settings: Settings,
    scope: SubscriptionCoreOperationScope,
    connectionId: string,
    ref: SubscriptionCoreOperationLeaseRef | null,
  ): Promise<SubscriptionCoreConnectionCredentialLoad> {
    assertRefMatches(connectionId, ref);
    const key = encryptionKey(settings);
    const access = await withOperationScope(db, scope, async (tx) => {
      const [row] = await rawRows<SubscriptionCoreConnectionCredentialRow>(
        tx,
        sql`select status, refresh_generation, credential_encrypted, expires_at, last_refresh_at,
          provider_account_id, plan_type, provider_state
        from opengeni_private.read_subscription_core_connection_credential(${providerId},
          ${routineArgs(scope, connectionId, ref)}
        )`,
      );
      return row ?? null;
    });
    return connectionCredentialLoad(key, connectionId, access?.value ?? null);
  }

  /** A credential read's row as a credential load (decrypts and decodes the secret). */
  function connectionCredentialLoad(
    key: Uint8Array,
    connectionId: string,
    row: SubscriptionCoreConnectionCredentialRow | null,
  ): SubscriptionCoreConnectionCredentialLoad {
    if (!row) return { kind: "not_visible" };
    if (row.status === "needs_relogin") return { kind: "needs_relogin" };
    if (row.status !== "active" || !row.credential_encrypted) return { kind: "unavailable" };
    return {
      kind: "loaded",
      credential: {
        connectionId,
        refreshGeneration: Number(row.refresh_generation),
        credential: decodeCredential(key, row.credential_encrypted),
        providerAccountId: row.provider_account_id,
        providerState: row.provider_state ?? {},
        planType: row.plan_type,
        expiresAt: row.expires_at === null ? null : new Date(row.expires_at),
        lastRefreshAt: row.last_refresh_at === null ? null : new Date(row.last_refresh_at),
      },
    };
  }

  /** `connectionCredentialLoad` for a caller with its own credential read (the settings' key). */
  function subscriptionCoreConnectionCredentialLoad(
    settings: Settings,
    connectionId: string,
    row: SubscriptionCoreConnectionCredentialRow | null,
  ): SubscriptionCoreConnectionCredentialLoad {
    return connectionCredentialLoad(encryptionKey(settings), connectionId, row);
  }

  /**
   * Rotate the connection's refresh token. Authorization (live operation
   * lease and scope) happens when the refresh lease is claimed, before the
   * provider call; the rotated token is stored on that lease.
   */
  async function refreshSubscriptionCoreConnectionCredential(
    db: Database,
    settings: Settings,
    scope: SubscriptionCoreOperationScope,
    connectionId: string,
    ref: SubscriptionCoreOperationLeaseRef | null,
    observedRefreshGeneration: number,
    deps: SubscriptionCoreConnectionRefreshDeps = {},
  ): Promise<SubscriptionCoreConnectionRefreshOutcome> {
    assertRefMatches(connectionId, ref);
    encryptionKey(settings);
    const tenant = scopeTenant(scope);
    return await rotateSubscriptionCoreConnectionCredential(
      db,
      settings,
      {
        target: { ...tenant, connectionId },
        claim: async (request) => {
          const access = await withOperationScope(db, scope, (tx) =>
            claimSubscriptionRefresh(tx, request, async () => {
              const [credential] = await rawRows<{
                refresh_generation: number | string;
                credential_encrypted: string;
              }>(
                tx,
                sql`select refresh_generation, credential_encrypted
                from opengeni_private.begin_subscription_core_connection_refresh(${providerId},
                  ${routineArgs(scope, connectionId, ref)}
                )`,
              );
              return credential
                ? {
                    refreshGeneration: Number(credential.refresh_generation),
                    credentialEncrypted: credential.credential_encrypted,
                  }
                : null;
            }),
          );
          return access?.value ?? { status: "refused", reason: "refused" };
        },
      },
      observedRefreshGeneration,
      deps,
    );
  }

  /** One connection credential refresh under the caller's authority. */
  async function rotateSubscriptionCoreConnectionCredential(
    db: Database,
    settings: Settings,
    authority: SubscriptionCoreCredentialRefreshAuthority,
    observedRefreshGeneration: number,
    deps: SubscriptionCoreConnectionRefreshDeps = {},
  ): Promise<SubscriptionCoreConnectionRefreshOutcome> {
    return await rotateSubscriptionCoreCredential(
      db,
      provider,
      encryptionKey(settings),
      authority,
      observedRefreshGeneration,
      deps.now ?? (() => new Date()),
      { wait: deps.wait },
    );
  }

  /** Store a shared connection's successful catalog read without altering quota or admin policy. */
  async function recordSubscriptionCoreModelCatalog(
    db: Database,
    scope: Extract<SubscriptionCoreOperationScope, { kind: "workspace" }>,
    connectionId: string,
    observation: { slugs: readonly string[]; refreshGeneration: number; observedAt: number },
  ): Promise<boolean> {
    if (
      !Number.isSafeInteger(observation.refreshGeneration) ||
      observation.refreshGeneration < 1 ||
      !Number.isFinite(observation.observedAt)
    )
      return false;
    const access = await withOperationScope(db, scope, async (tx) => {
      // The existing credential seam rechecks live connection scope and refuses
      // personal accounts outside an exact accepted turn.
      const [connection] = await rawRows<{ refresh_generation: number | string }>(
        tx,
        sql`select refresh_generation from opengeni_private.read_subscription_core_connection_credential(${providerId},
        ${routineArgs(scope, connectionId, null)})`,
      );
      if (!connection || Number(connection.refresh_generation) !== observation.refreshGeneration)
        return false;
      const [written] = await rawRows<{ connection_id: string }>(
        tx,
        sql`insert into subscription_connection_quota (account_id, connection_id,
        model_catalog_slugs, model_catalog_refresh_generation, model_catalog_observed_at, model_catalog_expires_at)
        values (${scope.accountId}::uuid, ${connectionId}::uuid, ARRAY[${sql.join(
          observation.slugs.map((slug) => sql`${slug}`),
          sql`, `,
        )}]::text[],
          ${observation.refreshGeneration}, ${new Date(observation.observedAt).toISOString()}::timestamptz,
          ${new Date(observation.observedAt + SUBSCRIPTION_MODEL_CATALOG_TTL_MS).toISOString()}::timestamptz)
        on conflict (connection_id) do update set
          model_catalog_slugs = excluded.model_catalog_slugs,
          model_catalog_refresh_generation = excluded.model_catalog_refresh_generation,
          model_catalog_observed_at = excluded.model_catalog_observed_at,
          model_catalog_expires_at = excluded.model_catalog_expires_at
        where subscription_connection_quota.account_id = excluded.account_id and
          (subscription_connection_quota.model_catalog_refresh_generation is null
            or subscription_connection_quota.model_catalog_refresh_generation < excluded.model_catalog_refresh_generation
            or (subscription_connection_quota.model_catalog_refresh_generation = excluded.model_catalog_refresh_generation
              and subscription_connection_quota.model_catalog_observed_at < excluded.model_catalog_observed_at))
        returning connection_id::text`,
      );
      return !!written;
    });
    return access?.value ?? false;
  }

  /**
   * Record a live usage reading on the connection's quota, fenced on the
   * refresh generation of the bearer that read it (design 2.2). Reports
   * whether it ended a stored exhaustion, which the caller turns into a wake.
   */
  async function recordSubscriptionCoreUsageObservation(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    connectionId: string,
    observation: SubscriptionQuota,
    options: SubscriptionCoreUsageMergeOptions = {},
    ref: SubscriptionCoreOperationLeaseRef | null = null,
  ): Promise<SubscriptionCoreUsageRecord> {
    const { accountId } = scopeTenant(scope);
    const access = await withOperationScope(db, scope, async (tx) => {
      const [connection] = await rawRows<{ refresh_generation: number | string }>(
        tx,
        sql`select refresh_generation from opengeni_private.read_subscription_core_connection_credential(${providerId},
          ${routineArgs(scope, connectionId, ref)}
        )`,
      );
      if (!connection) return subscriptionCoreUsageNotRecorded("not_visible");
      // Preserve the fetched measurement even if generation/merge policy declines it.
      if (observation.source === "usage_endpoint" || observation.source === "response_headers")
        await recordSubscriptionUsageReading(tx, accountId, connectionId, providerId, observation);
      const refreshGeneration = Number(connection.refresh_generation);
      if (ref && observation.observedRefreshGeneration !== refreshGeneration)
        return subscriptionCoreUsageNotRecorded("credential_changed");
      return await writeSubscriptionCoreSharedQuota(
        tx,
        { accountId, connectionId, refreshGeneration },
        subscriptionCoreUsageChange(observation, options),
      );
    });
    return access?.value ?? subscriptionCoreUsageNotRecorded("not_visible");
  }

  /** Record limits the provider confirmed as cleared, before usage is read again. */
  async function recordSubscriptionCoreLimitsCleared(
    db: Database,
    scope: Extract<SubscriptionCoreOperationScope, { kind: "workspace" }>,
    connectionId: string,
    cleared: QuotaLimitsCleared,
  ): Promise<SubscriptionCoreUsageRecord> {
    const access = await withOperationScope(db, scope, async (tx) => {
      const [connection] = await rawRows<{ refresh_generation: number | string }>(
        tx,
        sql`select refresh_generation from opengeni_private.read_subscription_core_connection_credential(${providerId},
          ${routineArgs(scope, connectionId, null)}
        )`,
      );
      if (!connection) return subscriptionCoreUsageNotRecorded("not_visible");
      return await writeSubscriptionCoreSharedQuota(
        tx,
        {
          accountId: scope.accountId,
          connectionId,
          refreshGeneration: Number(connection.refresh_generation),
        },
        subscriptionCoreLimitsClearedChange(cleared),
      );
    });
    return access?.value ?? subscriptionCoreUsageNotRecorded("not_visible");
  }

  /** The change one usage observation makes (`mergeSubscriptionCoreUsageObservation`). */
  function subscriptionCoreUsageChange(
    observation: SubscriptionQuota,
    options?: SubscriptionCoreUsageMergeOptions,
  ): SubscriptionCoreQuotaChange {
    return (row, refreshGeneration) =>
      mergeSubscriptionCoreUsageObservation(row, refreshGeneration, observation, options) ??
      subscriptionCoreUsageMergeSkipped(refreshGeneration, observation);
  }

  /** Read-only quota evidence under the same exact live grant as credentials. */
  async function readSubscriptionCoreOperationQuota(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    ref: SubscriptionCoreOperationLeaseRef,
  ): Promise<{ quota: SubscriptionQuota | null } | null> {
    const { accountId } = scopeTenant(scope);
    const access = await withOperationScope(db, scope, async (tx) => {
      const [connection] = await rawRows<{ status: string }>(
        tx,
        sql`
        select status from opengeni_private.read_subscription_core_connection_credential(${providerId},
          ${routineArgs(scope, ref.connectionId, ref)})`,
      );
      if (connection?.status !== "active") return null;
      const [row] = await rawRows<SubscriptionCoreStoredQuotaRow>(
        tx,
        sql`
        select quota, revision as quota_revision, observed_refresh_generation as quota_observed_refresh_generation,
          updated_at as quota_updated_at from subscription_connection_quota
        where account_id = ${accountId}::uuid and connection_id = ${ref.connectionId}::uuid`,
      );
      return { quota: row ? decodeSubscriptionQuota(row) : null };
    });
    return access?.value ?? null;
  }

  /**
   * The quota write one usage observation makes on a connection's stored
   * quota (null: it changes nothing, or the refresh-generation fence refuses
   * it). The caller holds the stored row (locked, or fenced on its revision)
   * and writes `stored` with a bumped revision.
   */
  function mergeSubscriptionCoreUsageObservation(
    row: SubscriptionCoreStoredQuotaRow | null,
    refreshGeneration: number,
    observation: SubscriptionQuota,
    options: SubscriptionCoreUsageMergeOptions = {},
  ): SubscriptionCoreUsageObservationWrite | null {
    const stored = row ? decodeSubscriptionQuota(row) : null;
    // Requested before the provider cleared limits: it describes the state
    // before that, however late it arrived.
    const clearedAt = quotaLimitsClearedAt(stored);
    if (clearedAt !== null && options.requestedAt != null && options.requestedAt < clearedAt)
      return null;
    // Right after a settled limit reset, what the provider says is not spent
    // is cleared first; the reading then merges as any other.
    const current =
      stored && options.limitsCleared && stored.observedRefreshGeneration === refreshGeneration
        ? quotaAfterLimitsCleared(stored, options.limitsCleared)
        : stored;
    // A reading below the limit that does not confirm availability ends
    // nothing: it is merged as partial, so an exhausted window it omits keeps
    // running too. (A reading at the limit replaces the windows as usual.)
    const endsNothing =
      options.confirmsAvailability === false &&
      !observation.windows.some((window) => window.status === "exhausted");
    const observed = applyQuotaObservation({ refreshGeneration, quota: current }, observation, {
      usageReadingsComplete: provider.adapter.usageReadingsComplete === true && !endsNothing,
    });
    if (!observed || observed === current) return null;
    // An authoritative usage read below the limit ends a quota exhaustion
    // (adapter opt-in; the caller holds the row, and the write bumps its
    // revision). An at-limit read without a known reset is not below the limit,
    // and neither is a reading the adapter says does not confirm availability.
    const authoritative =
      provider.adapter.usageReadEndsQuotaExhaustion === true &&
      options.confirmsAvailability !== false &&
      observation.source === "usage_endpoint" &&
      observation.exhaustedUntil === null &&
      observation.exhaustedKind === null;
    // With the adapter's claim judgement, every block is judged from the
    // claim the store holds now (under the row lock), so a newer refusal
    // stored while the reading was in flight keeps its own block.
    const claimed = provider.adapter.usageReadEndsClaimedBlock !== undefined;
    const endsBlock = authoritative ? options.endsClaimedBlock : undefined;
    const ends = (modelId: string | null, until: number): boolean =>
      endsBlock?.({ modelId, until, claim: quotaBlockClaim(observed, modelId) }) ?? false;
    const endsExhaustion =
      authoritative &&
      observed.exhaustedKind === "quota" &&
      (!claimed || (observed.exhaustedUntil !== null && ends(null, observed.exhaustedUntil)));
    const ended: SubscriptionQuota = endsExhaustion
      ? { ...observed, exhaustedUntil: null, exhaustedKind: null, exhaustedClaim: null }
      : observed;
    // The same reading ends the stored model cooldowns whose claimed limits
    // it shows below the limit (a limit reset early that a refusal cooled
    // the model for); a cooldown the reading itself reports stands, and so
    // does one without a claim (an unrecognized limit, or a refusal without
    // usage evidence), until its own end.
    const next: SubscriptionQuota = endsBlock
      ? {
          ...ended,
          modelCooldowns: Object.fromEntries(
            Object.entries(ended.modelCooldowns).filter(
              ([modelId, until]) =>
                observation.modelCooldowns[modelId] !== undefined || !ends(modelId, until),
            ),
          ),
        }
      : ended;
    const observedAt = observation.observedAt ?? Date.now();
    return {
      stored: withSubscriptionUsageReading(storedQuotaDocument(next), observation),
      observedAt,
      recovered: stored !== null && quotaBlockEnded(stored, next, observedAt),
    };
  }

  /**
   * A route's account id (canonical, or a legacy id kept as an alias by
   * the drained migration) as the canonical core connection id visible in the
   * workspace context; null when neither resolves.
   */
  async function resolveSubscriptionCoreConnectionId(
    db: Database,
    input: { accountId: string; workspaceId: string; connectionId: string },
  ): Promise<string | null> {
    return await withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (tx) =>
        await resolveSubscriptionConnectionId(tx, {
          accountId: input.accountId,
          provider: providerId,
          connectionId: input.connectionId,
        }),
    );
  }

  return {
    withOperationScope,
    buildSubscriptionCoreOperationFetch,
    acquireSubscriptionCoreOperationLease,
    renewSubscriptionCoreOperationLease,
    releaseSubscriptionCoreOperationLease,
    loadSubscriptionCoreConnectionCredential,
    refreshSubscriptionCoreConnectionCredential,
    subscriptionCoreConnectionCredentialLoad,
    rotateSubscriptionCoreConnectionCredential,
    mergeSubscriptionCoreUsageObservation,
    recordSubscriptionCoreLimitsCleared,
    subscriptionCoreUsageChange,
    recordSubscriptionCoreModelCatalog,
    recordSubscriptionCoreUsageObservation,
    readSubscriptionCoreOperationQuota,
    resolveSubscriptionCoreConnectionId,
  };
});
