import type { ProviderId, RotationCall } from "@opengeni/subscriptions";
import { sql } from "drizzle-orm";

import { type Database, isTransactionHandle, rawRows, withRlsContext } from "../database";
import { nestedPostgresSqlState } from "../persistence-errors";
import { REFRESH_LEASE_MS, type RefreshLeaseClaim, runRefreshLease } from "../refresh-lease";
import {
  persistSubscriptionCoreRefreshWithPlan,
  releaseSubscriptionCoreRefresh,
  renewSubscriptionCoreRefresh,
} from "../subscription-core-repository";

/** What a claim asks for: this owner, for the refresh generation the caller read. */
export type SubscriptionRefreshClaimRequest = {
  owner: string;
  observedRefreshGeneration: number;
  failuresBefore: number | undefined;
  /** False: the caller's token still works, so it doesn't queue for the refresh lock either. */
  wait: boolean;
};

/** The stored credential to rotate, as the caller's authority may read it. */
export type SubscriptionRefreshCredential = {
  refreshGeneration: number;
  credentialEncrypted: string;
};

type SubscriptionRefreshLease = SubscriptionRefreshCredential & {
  owner: string;
  generation: number;
};

/** Another refresh or credential writer advanced the generation, or no access. */
export type SubscriptionRefreshRefusal = "changed" | "refused" | "lease_lost" | "not_visible";

export type SubscriptionRefreshClaimOutcome = RefreshLeaseClaim<
  SubscriptionRefreshLease,
  SubscriptionRefreshRefusal
>;

/** The connection, and the workspace context the refresh ran in (null: the organization route). */
export type SubscriptionRefreshTarget = {
  provider: ProviderId;
  accountId: string;
  workspaceId: string | null;
  connectionId: string;
};

export type RotatedSubscriptionCredential = {
  credentialEncrypted: string;
  expiresAt: Date | null;
  refreshedAt: Date;
  /** The plan the rotated credential reports; null keeps the recorded plan. */
  planType: string | null;
};

/** Writes under the lease; each says whether the row still carried it. */
export type SubscriptionRefreshSettlement = {
  persist: (input: RotatedSubscriptionCredential) => Promise<boolean>;
  /** Only a new sign-in recovers: mark the connection needs-relogin. */
  fail: (message: string) => Promise<boolean>;
};

/**
 * `runRefreshLease` for one subscription connection (migration 2162).
 *
 * `claim` is one transaction under the caller's own authority, through
 * `claimSubscriptionRefresh` or `claimSubscriptionRefreshAsAdministrator`.
 * The settling transactions need no such authority: the lease is the proof,
 * so a new token is never lost because a turn, an operation or an
 * administrator lost access while the provider answered.
 */
export async function withSubscriptionRefreshLease<R>(
  db: Database,
  target: SubscriptionRefreshTarget,
  observedRefreshGeneration: number,
  claim: (request: SubscriptionRefreshClaimRequest) => Promise<SubscriptionRefreshClaimOutcome>,
  work: {
    /** The provider call. Runs outside any transaction and keeps to `call`. */
    exchange: (credential: SubscriptionRefreshCredential, call: RotationCall) => Promise<R>;
    record: (settle: SubscriptionRefreshSettlement, exchanged: R) => Promise<boolean>;
  },
  /** `wait: false` as in `runRefreshLease`. */
  options: { wait?: boolean | undefined } = {},
): ReturnType<typeof runRefreshLease<SubscriptionRefreshLease, SubscriptionRefreshRefusal, R>> {
  if (isTransactionHandle(db)) {
    throw new Error("A subscription token refresh cannot run inside a transaction");
  }
  // The settling routines compare the context with their argument and store no
  // workspace; the organization route has none.
  const workspaceId = target.workspaceId ?? NO_WORKSPACE;
  const wait = options.wait !== false;
  const settling = <T>(
    lease: SubscriptionRefreshLease,
    use: (tx: Database) => Promise<T>,
    suffix = "",
  ) =>
    withRlsContext(db, { accountId: target.accountId, workspaceId }, async (tx) => {
      await tx.execute(
        sql`select set_config('opengeni.subscription_refresh_settle',
          ${`${lease.owner}:${lease.generation}${suffix}`}, true)`,
      );
      return await use(tx);
    });
  const steps: Parameters<
    typeof runRefreshLease<SubscriptionRefreshLease, SubscriptionRefreshRefusal, R>
  >[0] = {
    claim: async (failuresBefore) => {
      try {
        return await claim({
          owner: crypto.randomUUID(),
          observedRefreshGeneration,
          failuresBefore,
          wait,
        });
      } catch (error) {
        // The refresh lock is busy: a credential write, or the previous
        // release holding it through its provider call.
        if (nestedPostgresSqlState(error) === "55P03") return { status: "held" };
        throw error;
      }
    },
    exchange: (lease, signal, beforeSend) =>
      beforeDeadline(work.exchange(lease, { signal, beforeSend }), signal),
    renew: (lease) =>
      settling(
        lease,
        (tx) => renewSubscriptionCoreRefresh(tx, { ...target, workspaceId }),
        ":renew",
      ),
    record: (lease, exchanged) =>
      settling(lease, (tx) =>
        work.record(
          {
            persist: (input) =>
              persistSubscriptionCoreRefreshWithPlan(tx, {
                provider: target.provider,
                accountId: target.accountId,
                workspaceId,
                sessionId: null,
                turnId: null,
                connectionId: target.connectionId,
                expectedRefreshGeneration: lease.refreshGeneration,
                credentialEncrypted: input.credentialEncrypted,
                expiresAt: input.expiresAt,
                lastRefreshAt: input.refreshedAt,
                planType: input.planType,
              }),
            fail: async (message) => {
              const [marked] = await rawRows<{ marked: boolean }>(
                tx,
                sql`select opengeni_private.fail_subscription_core_connection_refresh(
                  ${target.provider}, ${target.accountId}::uuid, ${workspaceId}::uuid,
                  ${target.connectionId}::uuid, ${lease.refreshGeneration}::bigint, ${message}
                ) as marked`,
              );
              return marked?.marked === true;
            },
          },
          exchanged,
        ),
      ),
    // A no-op after a newer credential, which cleared the lease already.
    release: async (lease) => {
      await settling(lease, (tx) => releaseSubscriptionCoreRefresh(tx, { ...target, workspaceId }));
    },
  };
  return await runRefreshLease(steps, { wait });
}

const NO_WORKSPACE = "00000000-0000-0000-0000-000000000000";

/** An adapter that ignores its deadline must not outlive the lease here. */
async function beforeDeadline<R>(operation: Promise<R>, signal: AbortSignal): Promise<R> {
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** A claim waits this long for the refresh lock, then polls without a connection. */
const claimLockTimeout = (request: SubscriptionRefreshClaimRequest) =>
  request.wait ? "2s" : "100ms";

/**
 * Claim inside the caller's transaction: `begin` calls one of the begin_*
 * routines, which check the caller's access and then claim.
 */
export async function claimSubscriptionRefresh(
  tx: Database,
  request: SubscriptionRefreshClaimRequest,
  begin: () => Promise<SubscriptionRefreshCredential | null>,
): Promise<SubscriptionRefreshClaimOutcome> {
  await tx.execute(
    sql`select set_config('lock_timeout', ${claimLockTimeout(request)}, true),
      set_config('opengeni.subscription_refresh_claim_result', '', true),
      set_config('opengeni.subscription_refresh_claim',
        ${`${request.owner}:${request.observedRefreshGeneration}:${request.failuresBefore ?? ""}`}, true)`,
  );
  const credential = await begin();
  const [row] = await rawRows<{ result: string | null }>(
    tx,
    sql`select current_setting('opengeni.subscription_refresh_claim_result', true) as result`,
  );
  const [status, value] = (row?.result ?? "").split(":");
  switch (status) {
    case "claimed":
      if (!credential) throw new Error("A claimed subscription refresh returned no credential");
      return {
        status,
        lease: { ...credential, owner: request.owner, generation: Number(value) },
      };
    case "held":
      return { status, failures: Number(value) };
    case "paused":
    case "failed":
      return { status };
    case "changed":
      return { status: "refused", reason: "changed" };
    default:
      return { status: "refused", reason: "refused" };
  }
}

/** The transaction setting that says its reader knows refresh leases (migration 2162). */
export const knowsSubscriptionRefreshLeases = sql`set_config('opengeni.subscription_refresh_lease_v1', '1', true)`;

/**
 * The same claim for an organization administrator, whose authority is the
 * table's own row policies: the caller's transaction has set and checked it.
 * `condition` selects the one connection this administrator may refresh.
 */
export async function claimSubscriptionRefreshAsAdministrator(
  tx: Database,
  connectionId: string,
  request: SubscriptionRefreshClaimRequest,
  condition: ReturnType<typeof sql>,
): Promise<SubscriptionRefreshClaimOutcome> {
  await tx.execute(
    sql`select set_config('lock_timeout', ${claimLockTimeout(request)}, true), ${knowsSubscriptionRefreshLeases}`,
  );
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`subscription-refresh:${connectionId}`}, 0))`,
  );
  const [row] = await rawRows<{
    usable: boolean;
    refresh_generation: number | string;
    credential_encrypted: string;
    owned: boolean;
    live: boolean;
    failures: number;
  }>(
    tx,
    sql`select connection.status = 'active' and connection.credential_encrypted <> '' as usable,
      connection.refresh_generation, connection.credential_encrypted,
      connection.refresh_lease_owner is not null as owned,
      coalesce(connection.refresh_lease_expires_at > clock_timestamp(), false) as live,
      connection.refresh_lease_failures as failures
    from subscription_connections connection where ${condition} for no key update`,
  );
  if (!row?.usable) return { status: "refused", reason: "refused" };
  const refreshGeneration = Number(row.refresh_generation);
  if (refreshGeneration !== request.observedRefreshGeneration)
    return { status: "refused", reason: "changed" };
  if (request.failuresBefore !== undefined && row.failures > request.failuresBefore)
    return { status: "failed" };
  if (row.live)
    return row.owned ? { status: "held", failures: row.failures } : { status: "paused" };
  const [claimed] = await rawRows<{ generation: number | string }>(
    tx,
    sql`update subscription_connections as connection set
      refresh_lease_owner = ${request.owner}::uuid,
      refresh_lease_generation = connection.refresh_lease_generation + 1,
      refresh_lease_expires_at = clock_timestamp() + ${REFRESH_LEASE_MS} * interval '1 millisecond'
    where ${condition} returning connection.refresh_lease_generation as generation`,
  );
  if (!claimed) return { status: "refused", reason: "refused" };
  return {
    status: "claimed",
    lease: {
      owner: request.owner,
      generation: Number(claimed.generation),
      refreshGeneration,
      credentialEncrypted: row.credential_encrypted,
    },
  };
}
