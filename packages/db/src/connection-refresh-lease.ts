import { sql } from "drizzle-orm";
import { withConnectionSubjectRls } from "./connection-metadata";
import type { ConnectionCredentialForBroker } from "./connection-token-resolver";
import { type Database, isTransactionHandle, rawRows } from "./database";

/** How long one claim stays exclusive unless it is settled earlier. */
export const CONNECTION_REFRESH_LEASE_MS = 60_000;

/**
 * The provider is never asked later than this after the claim began, and its
 * answer is not awaited longer. Well under the lease, so a claim that expired
 * has no request of its own left in flight.
 */
export const CONNECTION_REFRESH_EXCHANGE_DEADLINE_MS = 30_000;

/** Until when an answer that arrived but could not be stored is stored again. */
const RECORD_DEADLINE_MS = CONNECTION_REFRESH_LEASE_MS - 5_000;

const FIRST_POLL_MS = 100;
const MAX_POLL_MS = 1_000;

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

/** The attempt this request would have shared failed; the next use tries again. */
export class ConnectionRefreshNotAttemptedError extends Error {
  constructor() {
    super("Another refresh of this connection just failed");
    this.name = "ConnectionRefreshNotAttemptedError";
  }
}

/**
 * Exchange a rotating refresh token in one process at a time, holding no
 * database connection while the provider answers.
 *
 * The claim is one short transaction that writes an owner, a new generation
 * and an expiry on the connection's row. The provider is called after that
 * commits, and the answer is stored only while the row still carries this
 * owner and generation. Others poll in short transactions of their own, and
 * fail along with the attempt they waited for, so an outage never makes a
 * queue of requests ask the provider one after another.
 *
 * What happens to the lease afterwards:
 * - stored: cleared by the write itself;
 * - refused, no answer, or an unreadable one: released with a short pause
 *   (1, 2, 4, at most 8 seconds) before the token may be sent again. Without
 *   an answer nobody holds a successor of the token, so trying again can only
 *   save the sign-in;
 * - the answer could not be stored: tried again while the lease lasts, since
 *   only this process holds the new token;
 * - the process died: the lease expires and the next use claims it. The dead
 *   claim can no longer store anything (owner and generation) or be waiting
 *   for the provider (CONNECTION_REFRESH_EXCHANGE_DEADLINE_MS).
 *
 * `waitThroughPause: false` is for a caller whose access token still works: it
 * gets ConnectionRefreshNotAttemptedError during a pause instead of waiting.
 */
export async function withConnectionRefreshLease<R>(
  db: Database,
  credential: ConnectionCredentialForBroker,
  work: ConnectionRefreshLeaseWork<R>,
  options: { waitThroughPause?: boolean } = {},
): Promise<ConnectionRefreshLeaseResult> {
  if (isTransactionHandle(db)) {
    throw new Error("A connection token refresh cannot run inside a transaction");
  }
  let pollMs = FIRST_POLL_MS;
  // The failures counted when this request first found another attempt running.
  let failuresBefore: number | undefined;
  for (;;) {
    const startedAt = performance.now();
    const claim = await claimConnectionRefresh(db, credential, failuresBefore);
    if (claim.status === "changed") return claim;
    if (claim.status === "failed") throw new ConnectionRefreshNotAttemptedError();
    if (claim.status === "claimed") {
      return await settleClaim(db, credential, claim.lease, startedAt, work);
    }
    if (claim.status === "held") failuresBefore ??= claim.failures;
    else if (options.waitThroughPause === false) throw new ConnectionRefreshNotAttemptedError();
    await sleep(pollMs * (0.5 + Math.random() / 2));
    pollMs = Math.min(pollMs * 2, MAX_POLL_MS);
  }
}

async function settleClaim<R>(
  db: Database,
  credential: ConnectionCredentialForBroker,
  lease: ConnectionRefreshLease,
  startedAt: number,
  work: ConnectionRefreshLeaseWork<R>,
): Promise<ConnectionRefreshLeaseResult> {
  // Counted from before the claim, so never from later than the lease itself.
  const elapsed = () => performance.now() - startedAt;
  const signal = AbortSignal.timeout(
    Math.max(0, Math.floor(CONNECTION_REFRESH_EXCHANGE_DEADLINE_MS - elapsed())),
  );
  let exchanged: R;
  try {
    exchanged = await work.exchange(signal);
  } catch (error) {
    await releaseConnectionRefresh(db, credential, lease, "failed");
    throw error;
  }
  for (let waitMs = FIRST_POLL_MS; ; waitMs = Math.min(waitMs * 2, MAX_POLL_MS)) {
    let recorded: boolean;
    try {
      recorded = await work.record(lease, exchanged);
    } catch (error) {
      if (elapsed() + waitMs >= RECORD_DEADLINE_MS) throw error;
      await sleep(waitMs);
      continue;
    }
    // Refused because somebody signed in again: that credential needs no lease.
    if (!recorded) await releaseConnectionRefresh(db, credential, lease, "superseded");
    return { status: "completed", recorded };
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type ClaimOutcome =
  | { status: "claimed"; lease: ConnectionRefreshLease }
  /** Somebody is asking the provider now. */
  | { status: "held"; failures?: number }
  /** An attempt just failed; nobody asks again before the pause is over. */
  | { status: "paused" }
  /** The attempt this request waited for failed. */
  | { status: "failed" }
  | { status: "changed" };

async function claimConnectionRefresh(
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
      if (!row?.unchanged) return { status: "changed" };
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
            + ${CONNECTION_REFRESH_LEASE_MS} * interval '1 millisecond'
        where id = ${credential.id}::uuid and workspace_id = ${credential.workspaceId}::uuid
        returning refresh_lease_generation as generation`,
      );
      if (!claimed) return { status: "changed" };
      return {
        status: "claimed",
        lease: { owner, generation: Number(claimed.generation), credentialDigest: row.digest },
      };
    },
  );
}

/** If this write fails too, the lease simply runs out. */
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
  ).catch(() => undefined);
}
