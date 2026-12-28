import { sql } from "drizzle-orm";
import { withConnectionSubjectRls } from "./connection-metadata";
import type { ConnectionCredentialForBroker } from "./connection-token-resolver";
import { type Database, isTransactionHandle, rawRows } from "./database";
import { REFRESH_LEASE_MS, type RefreshLeaseClaim, runRefreshLease } from "./refresh-lease";

export {
  ConnectionRefreshNotAttemptedError,
  REFRESH_LEASE_MS as CONNECTION_REFRESH_LEASE_MS,
} from "./refresh-lease";

/** One claim of the right to exchange a connection's refresh token. */
export type ConnectionRefreshLease = {
  owner: string;
  generation: number;
  /** md5 of the stored ciphertext the claim read: never overwrite a newer sign-in. */
  credentialDigest: string;
};

/** `lease` is absent only for a test adapter that does not claim one. */
export type ConnectionRefreshLeaseWork<R> = {
  /** The provider call. Runs outside any transaction and must stop on `signal`. */
  exchange: (signal: AbortSignal) => Promise<R>;
  /** Stores the answer only while the row still carries `lease`; says whether it did. */
  record: (lease: ConnectionRefreshLease | undefined, exchanged: R) => Promise<boolean>;
};

export type ConnectionRefreshLeaseResult =
  | { status: "completed"; recorded: boolean }
  /** The connection no longer holds the credential the caller read. */
  | { status: "changed" };

/** `runRefreshLease` for one integration connection's OAuth token. */
export async function withConnectionRefreshLease<R>(
  db: Database,
  credential: ConnectionCredentialForBroker,
  work: ConnectionRefreshLeaseWork<R>,
  options: { wait?: boolean } = {},
): Promise<ConnectionRefreshLeaseResult> {
  if (isTransactionHandle(db)) {
    throw new Error("A connection token refresh cannot run inside a transaction");
  }
  const result = await runRefreshLease<ConnectionRefreshLease, "changed", R>(
    {
      claim: (failuresBefore) => claimConnectionRefresh(db, credential, failuresBefore),
      exchange: (_lease, signal) => work.exchange(signal),
      renew: (lease) => renewConnectionRefresh(db, credential, lease),
      record: work.record,
      release: (lease, outcome) => releaseConnectionRefresh(db, credential, lease, outcome),
    },
    options,
  );
  return result.status === "refused"
    ? { status: result.reason }
    : { status: "completed", recorded: result.recorded };
}

type ClaimOutcome = RefreshLeaseClaim<ConnectionRefreshLease, "changed">;

/** One try at claiming, in a transaction of its own. */
export async function claimConnectionRefresh(
  db: Database,
  credential: ConnectionCredentialForBroker,
  failuresBefore: number | undefined,
): Promise<ClaimOutcome> {
  return await withConnectionSubjectRls(
    db,
    credential.workspaceId,
    credential.subjectId,
    async (tx): Promise<ClaimOutcome> => {
      // The previous release refreshes under this transaction lock and holds it
      // through its provider call. The setting tells the policy of migration
      // 2147 that this holder of the lock knows leases. Contract step: drop
      // both with the policy once no supported rollback takes the lock.
      const [previous] = await rawRows<{ free: boolean }>(
        tx,
        sql`select set_config('opengeni.connection_refresh_lease_v1', '1', true),
          pg_try_advisory_xact_lock(hashtextextended(${`connection-refresh:${credential.id}`}, 0)) as free`,
      );
      if (!previous?.free) return { status: "held" };
      const [row] = await rawRows<{
        unchanged: boolean;
        owned: boolean;
        live: boolean;
        failures: number;
        digest: string;
      }>(
        tx,
        sql`select
          version = ${credential.version} and status = 'active'
            and authority_generation = coalesce(${credential.authorityGeneration ?? null}::bigint, authority_generation)
            as unchanged,
          refresh_lease_owner is not null as owned,
          coalesce(refresh_lease_expires_at > clock_timestamp(), false) as live,
          refresh_lease_failures as failures,
          md5(credential_encrypted) as digest
        from connections
        where id = ${credential.id}::uuid and workspace_id = ${credential.workspaceId}::uuid
        for no key update`,
      );
      if (!row?.unchanged) return { status: "refused", reason: "changed" };
      if (failuresBefore !== undefined && row.failures > failuresBefore) {
        return { status: "failed" };
      }
      if (row.live)
        return row.owned ? { status: "held", failures: row.failures } : { status: "paused" };
      const owner = crypto.randomUUID();
      const [claimed] = await rawRows<{ generation: number | string }>(
        tx,
        sql`update connections set
          refresh_lease_owner = ${owner}::uuid,
          refresh_lease_generation = refresh_lease_generation + 1,
          refresh_lease_expires_at = clock_timestamp()
            + ${REFRESH_LEASE_MS} * interval '1 millisecond'
        where id = ${credential.id}::uuid and workspace_id = ${credential.workspaceId}::uuid
        returning refresh_lease_generation as generation`,
      );
      if (!claimed) return { status: "refused", reason: "changed" };
      return {
        status: "claimed",
        lease: { owner, generation: Number(claimed.generation), credentialDigest: row.digest },
      };
    },
  );
}

async function renewConnectionRefresh(
  db: Database,
  credential: ConnectionCredentialForBroker,
  lease: ConnectionRefreshLease,
): Promise<boolean> {
  return await withConnectionSubjectRls(
    db,
    credential.workspaceId,
    credential.subjectId,
    async (tx) => {
      const renewed = await rawRows(
        tx,
        sql`update connections set refresh_lease_expires_at = clock_timestamp()
            + ${REFRESH_LEASE_MS} * interval '1 millisecond'
        where id = ${credential.id}::uuid and workspace_id = ${credential.workspaceId}::uuid
          and refresh_lease_owner = ${lease.owner}::uuid
          and refresh_lease_generation = ${lease.generation}
        returning id`,
      );
      return renewed.length > 0;
    },
  );
}

async function releaseConnectionRefresh(
  db: Database,
  credential: ConnectionCredentialForBroker,
  lease: ConnectionRefreshLease,
  outcome: "failed" | "superseded",
): Promise<void> {
  const next =
    outcome === "failed"
      ? sql`refresh_lease_failures = refresh_lease_failures + 1,
          refresh_lease_expires_at = clock_timestamp()
            + power(2, least(refresh_lease_failures, 3)) * interval '1 second'`
      : sql`refresh_lease_failures = 0, refresh_lease_expires_at = null`;
  await withConnectionSubjectRls(
    db,
    credential.workspaceId,
    credential.subjectId,
    async (tx) =>
      await tx.execute(
        sql`update connections set refresh_lease_owner = null, ${next}
        where id = ${credential.id}::uuid and workspace_id = ${credential.workspaceId}::uuid
          and refresh_lease_owner = ${lease.owner}::uuid
          and refresh_lease_generation = ${lease.generation}`,
      ),
  );
}
