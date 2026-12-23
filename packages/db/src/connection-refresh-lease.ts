import { sql } from "drizzle-orm";
import { withConnectionSubjectRls } from "./connection-metadata";
import type { ConnectionCredentialForBroker } from "./connection-token-resolver";
import {
  CONNECTION_REFRESH_TIMEOUT_MS,
  ConnectionRefreshHttpError,
  ConnectionRefreshUnansweredError,
  isPermanentRefreshError,
} from "./connection-token-resolver/oauth-refresh";
import { type Database, isTransactionHandle, rawRows } from "./database";

/**
 * How long one claim stays exclusive. Far above the token request's own
 * timeout, so an owner that is alive has always answered by then: a lease
 * that expires unsettled belongs to a process that died (or lost the database)
 * after it may have sent the refresh token.
 */
export const CONNECTION_REFRESH_LEASE_MS = 6 * CONNECTION_REFRESH_TIMEOUT_MS;

const FIRST_POLL_MS = 100;
const MAX_POLL_MS = 1_000;

/** One claim of the right to exchange a connection's refresh token. */
export type ConnectionRefreshLease = { owner: string; generation: number };

/** `lease` is absent only for a test adapter that does not claim one. */
export type ConnectionRefreshLeaseWork<R, T> = {
  /** The provider call. Runs outside any transaction. */
  exchange: () => Promise<R>;
  /** Stores the answer; must write only while the row still carries `lease`. */
  record: (lease: ConnectionRefreshLease | undefined, exchanged: R) => Promise<T>;
};

export type ConnectionRefreshLeaseResult<T> =
  | { status: "completed"; value: T }
  /** The connection no longer holds the credential the caller read. */
  | { status: "changed" };

/**
 * The refresh token may have been sent and no answer was saved (the provider
 * didn't answer, or the process that asked is gone), so nobody knows whether the provider already replaced it. Sending it again can make the
 * provider end the whole sign-in, so the person signs in again instead.
 */
export class ConnectionRefreshInterruptedError extends ConnectionRefreshHttpError {
  constructor() {
    super(
      400,
      "refresh_interrupted",
      "A sign-in renewal was interrupted before its answer was saved. Reconnect to restore access.",
    );
    this.name = "ConnectionRefreshInterruptedError";
  }
}

/**
 * Exchange a rotating refresh token at most once across processes, holding no
 * database connection while the provider answers.
 *
 * The claim is one short transaction that writes an owner, a new generation
 * and an expiry on the connection's row, together with the digest of the
 * credential it covers. The provider is called after that commits, and the
 * answer is stored only while the row still carries this owner and generation.
 * Others poll in short transactions of their own.
 *
 * What happens to the lease afterwards:
 * - stored: cleared by the write itself;
 * - the request never left, or the provider answered that it can't refresh
 *   now (5xx, 429): released here, and the next use tries again;
 * - the provider refused the grant: kept, so nobody sends the refused token
 *   again before the caller has moved the connection to needs_reauth;
 * - the answer could not be stored, or the process died: it expires. Nobody
 *   sends that token again (ConnectionRefreshInterruptedError) unless that is
 *   known to be safe: the credential has no refresh token (each exchange signs
 *   a new assertion), or the provider returned the same token last time
 *   instead of rotating it;
 * - the request was sent and got no answer: the same rule, at once.
 */
export async function withConnectionRefreshLease<R, T>(
  db: Database,
  credential: ConnectionCredentialForBroker,
  work: ConnectionRefreshLeaseWork<R, T>,
): Promise<ConnectionRefreshLeaseResult<T>> {
  if (isTransactionHandle(db)) {
    throw new Error("A connection token refresh cannot run inside a transaction");
  }
  let pollMs = FIRST_POLL_MS;
  for (;;) {
    const claim = await claimConnectionRefresh(db, credential);
    if (claim.status === "changed") return claim;
    if (claim.status === "interrupted") throw new ConnectionRefreshInterruptedError();
    if (claim.status === "claimed") {
      let exchanged: R;
      try {
        exchanged = await work.exchange();
      } catch (error) {
        if (error instanceof ConnectionRefreshUnansweredError && !claim.resendable) {
          throw new ConnectionRefreshInterruptedError();
        }
        if (!isPermanentRefreshError(error)) {
          await releaseConnectionRefresh(db, credential, claim.lease);
        }
        throw error;
      }
      return { status: "completed", value: await work.record(claim.lease, exchanged) };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs * (0.5 + Math.random() / 2)));
    pollMs = Math.min(pollMs * 2, MAX_POLL_MS);
  }
}

type ClaimOutcome =
  /** `resendable`: sending the token once more can't end the sign-in. */
  | { status: "claimed"; lease: ConnectionRefreshLease; resendable: boolean }
  | { status: "held" }
  | { status: "changed" }
  | { status: "interrupted" };

async function claimConnectionRefresh(
  db: Database,
  credential: ConnectionCredentialForBroker,
): Promise<ClaimOutcome> {
  return await withConnectionSubjectRls(
    db,
    credential.workspaceId,
    credential.subjectId,
    async (tx): Promise<ClaimOutcome> => {
      // The previous release refreshes under this transaction lock and holds it
      // through its provider call. Contract step: drop this together with the
      // connections_refresh_lease policy once no supported rollback uses it.
      const [previous] = await rawRows<{ free: boolean }>(
        tx,
        sql`select pg_try_advisory_xact_lock(hashtextextended(${`connection-refresh:${credential.id}`}, 0)) as free`,
      );
      if (!previous?.free) return { status: "held" };
      const [row] = await rawRows<{
        unchanged: boolean;
        covered: boolean;
        live: boolean;
        reused: boolean;
      }>(
        tx,
        sql`select
          version = ${credential.version} and status = 'active'
            and authority_generation = coalesce(${credential.authorityGeneration ?? null}::bigint, authority_generation)
            as unchanged,
          refresh_lease_owner is not null
            and refresh_lease_credential_digest = md5(credential_encrypted) as covered,
          coalesce(refresh_lease_expires_at > clock_timestamp(), false) as live,
          coalesce(refresh_token_reused, false) as reused
        from connections
        where id = ${credential.id}::uuid and workspace_id = ${credential.workspaceId}::uuid
        for no key update`,
      );
      if (!row?.unchanged) return { status: "changed" };
      // A lease on an earlier credential says nothing about this one.
      if (row.covered && row.live) return { status: "held" };
      const resendable = row.reused || !credential.credential.refresh_token;
      if (row.covered && !resendable) return { status: "interrupted" };
      const owner = crypto.randomUUID();
      const [claimed] = await rawRows<{ generation: number | string }>(
        tx,
        sql`update connections set
          refresh_lease_owner = ${owner}::uuid,
          refresh_lease_generation = refresh_lease_generation + 1,
          refresh_lease_expires_at = clock_timestamp()
            + ${CONNECTION_REFRESH_LEASE_MS} * interval '1 millisecond',
          refresh_lease_credential_digest = md5(credential_encrypted)
        where id = ${credential.id}::uuid and workspace_id = ${credential.workspaceId}::uuid
        returning refresh_lease_generation as generation`,
      );
      if (!claimed) return { status: "changed" };
      return {
        status: "claimed",
        lease: { owner, generation: Number(claimed.generation) },
        resendable,
      };
    },
  );
}

/** Lets the next request try again; a failure leaves the lease to expire. */
async function releaseConnectionRefresh(
  db: Database,
  credential: ConnectionCredentialForBroker,
  lease: ConnectionRefreshLease,
): Promise<void> {
  await withConnectionSubjectRls(
    db,
    credential.workspaceId,
    credential.subjectId,
    async (tx) =>
      await tx.execute(
        sql`update connections set refresh_lease_owner = null, refresh_lease_expires_at = null,
          refresh_lease_credential_digest = null
        where id = ${credential.id}::uuid and workspace_id = ${credential.workspaceId}::uuid
          and refresh_lease_owner = ${lease.owner}::uuid
          and refresh_lease_generation = ${lease.generation}`,
      ),
  ).catch(() => undefined);
}
