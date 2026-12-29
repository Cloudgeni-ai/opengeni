import { Param, type SQL, and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withWorkspaceRls } from "../database";
import { nestedPostgresSqlState } from "../persistence-errors";
import type { LeaseRow, LeaseSnapshot } from "../sandbox/lease-types";
import { makeConnectedStopsOfConnectionDue } from "../session-background-commands/connected-claims";
import { type EnrollmentRecord, mapEnrollment } from "./enrollment-rows";
import { enrollmentConnectionClock } from "./enrollments";

// CREATE a compute sandbox's enrollment. Opengeni makes it itself, before the
// control service create, under the id the sandbox's init names as its agent id. It is
// active at once, kind 'sandbox', bound to the sandbox group, with no public
// key and no bearer: the agent inside holds no credential and is reached only
// through its host's link to the agent gateway. It gets no sandboxes row and
// is never a machine; its use is authorized by its lease. Repeating the create
// for the same id and group is a no-op.
export class SandboxEnrollmentConflictError extends Error {
  constructor() {
    super("The enrollment id is taken by another enrollment");
    this.name = "SandboxEnrollmentConflictError";
  }
}

export async function createSandboxEnrollment(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    sandboxGroupId: string;
    hasDisplay: boolean;
    workspaceRoot: string;
  },
): Promise<EnrollmentRecord> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .insert(schema.enrollments)
        .values({
          id: input.enrollmentId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          kind: "sandbox",
          sandboxGroupId: input.sandboxGroupId,
          pubkey: null,
          exposure: "whole-machine",
          hasDisplay: input.hasDisplay,
          // Opengeni owns the sandbox; screen control needs no human consent.
          allowScreenControl: true,
          workspaceRoot: input.workspaceRoot,
          status: "active",
        })
        .onConflictDoNothing({ target: schema.enrollments.id });
      const [row] = await scopedDb
        .select()
        .from(schema.enrollments)
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
          ),
        )
        .limit(1);
      if (
        !row ||
        row.kind !== "sandbox" ||
        row.sandboxGroupId !== input.sandboxGroupId ||
        row.status !== "active"
      ) {
        throw new SandboxEnrollmentConflictError();
      }
      return mapEnrollment(row);
    },
  );
}

/** Why the agent gateway refuses or ends a sandbox's link session. */
export type SandboxAgentLinkRefusal = "unknown_agent" | "revoked" | "stale_epoch" | "duplicate";

export type SandboxAgentLinkEnd = "revoked" | "superseded" | "lost";

type SandboxAgentLinkInput = {
  workspaceId: string;
  agentId: string;
  /** The owner epoch from the sandbox's ticket. */
  epoch: number;
  connectionInstanceId: string;
};

function assertSandboxAgentLinkInput(input: SandboxAgentLinkInput, leaseMs?: number): void {
  if (!input.connectionInstanceId || input.connectionInstanceId.length > 128) {
    throw new Error("connection instance id must be 1-128 characters");
  }
  if (!Number.isSafeInteger(input.epoch) || input.epoch < 0) {
    throw new Error("link epoch must be a non-negative integer");
  }
  if (leaseMs !== undefined && (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000)) {
    throw new Error("connection lease must be at least one second");
  }
}

async function lockSandboxEnrollment(scopedDb: Database, workspaceId: string, agentId: string) {
  const [row] = await scopedDb
    .select()
    .from(schema.enrollments)
    .where(and(eq(schema.enrollments.workspaceId, workspaceId), eq(schema.enrollments.id, agentId)))
    .for("update")
    .limit(1);
  return row;
}

/**
 * OPEN a sandbox's link session at the agent gateway: fence it by the control service's
 * owner epoch, then claim the agent's connection instance. Under the row lock:
 * an epoch below the highest recorded is refused (`stale_epoch`); a higher one
 * is recorded and takes the claim from any other instance, since the control service
 * has fenced the sandbox's previous owner; an equal one claims exactly as the
 * NATS callout does for a Connected Machine (`duplicate` while another
 * instance's lease is live). The claim's lease is the database clock's.
 */
export async function openSandboxAgentLink(
  db: Database,
  input: SandboxAgentLinkInput & { leaseMs: number },
): Promise<
  | { opened: true; connectionGeneration: number; superseded: boolean }
  | { opened: false; code: SandboxAgentLinkRefusal }
> {
  assertSandboxAgentLinkInput(input, input.leaseMs);
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const row = await lockSandboxEnrollment(scopedDb, input.workspaceId, input.agentId);
    if (!row || row.kind !== "sandbox") return { opened: false, code: "unknown_agent" };
    if (row.status !== "active") return { opened: false, code: "revoked" };
    const recordedEpoch = row.linkEpoch === null ? null : Number(row.linkEpoch);
    if (recordedEpoch !== null && input.epoch < recordedEpoch) {
      return { opened: false, code: "stale_epoch" };
    }
    const now = await enrollmentConnectionClock(scopedDb);
    const sameInstance = row.connectionInstanceId === input.connectionInstanceId;
    const newerEpoch = recordedEpoch === null || input.epoch > recordedEpoch;
    const claimAvailable =
      newerEpoch ||
      sameInstance ||
      row.connectionInstanceId === null ||
      row.connectionLeaseExpiresAt === null ||
      row.connectionLeaseExpiresAt.getTime() <= now.getTime();
    if (!claimAvailable) {
      await scopedDb
        .update(schema.enrollments)
        .set({
          connectionDuplicateDeniedCount: sql`${schema.enrollments.connectionDuplicateDeniedCount} + 1`,
          connectionDuplicateDeniedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.agentId),
          ),
        );
      return { opened: false, code: "duplicate" };
    }
    const connectionGeneration = Number(row.connectionGeneration) + (sameInstance ? 0 : 1);
    await scopedDb
      .update(schema.enrollments)
      .set({
        linkEpoch: input.epoch,
        connectionInstanceId: input.connectionInstanceId,
        connectionGeneration,
        connectionLeaseExpiresAt: new Date(now.getTime() + input.leaseMs),
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.enrollments.workspaceId, input.workspaceId),
          eq(schema.enrollments.id, input.agentId),
        ),
      );
    return {
      opened: true,
      connectionGeneration,
      superseded: newerEpoch && recordedEpoch !== null,
    };
  });
}

/**
 * RENEW an open link session's claim. The gateway calls this every few seconds
 * while the session is open, whether the sandbox runs or sleeps, so a sleeping
 * sandbox stays reachable. It ends the session when the enrollment was revoked,
 * a later epoch opened elsewhere (`superseded`), or another instance holds the
 * claim (`lost`).
 */
export async function renewSandboxAgentLink(
  db: Database,
  input: SandboxAgentLinkInput & { leaseMs: number },
): Promise<{ renewed: true } | { renewed: false; code: SandboxAgentLinkEnd }> {
  assertSandboxAgentLinkInput(input, input.leaseMs);
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    // Lock first, then sample time: clock_timestamp() in the locking SELECT's
    // projection would run before a contended row lock is acquired. Materialize
    // the locked row before the clock/decision, preserving the old lock order
    // and refusal precedence without two extra database round trips.
    const [result] = await rawRows<{ renewed: boolean; code: SandboxAgentLinkEnd }>(
      scopedDb,
      sql`
        with locked as materialized (
          select id, kind, status, link_epoch, connection_instance_id, connection_lease_expires_at
          from enrollments
          where workspace_id = ${input.workspaceId} and id = ${input.agentId}
          for update
        ), checked as materialized (
          select locked.*,
            case
              when kind <> 'sandbox' or status <> 'active' then 'revoked'
              when link_epoch > ${input.epoch} then 'superseded'
              when connection_instance_id is distinct from ${input.connectionInstanceId} then 'lost'
              else null
            end as refusal,
            date_trunc('milliseconds', clock_timestamp()) as renewed_at
          from locked
        ), updated as (
          update enrollments e set
            connection_lease_expires_at = greatest(
              case when isfinite(checked.connection_lease_expires_at)
                -- Match Date's upper bound after its millisecond truncation.
                and date_trunc('milliseconds', checked.connection_lease_expires_at)
                  <= '275760-09-13 00:00:00+00'::timestamptz
                then date_trunc('milliseconds', checked.connection_lease_expires_at)
                else null end,
              checked.renewed_at + ${input.leaseMs} * interval '1 millisecond'
            ),
            updated_at = checked.renewed_at
          from checked
          where e.id = checked.id and e.workspace_id = ${input.workspaceId}
            and checked.refusal is null
          returning e.id
        )
        select exists(select 1 from updated) as renewed,
          coalesce((select refusal from checked), 'revoked') as code
      `,
    );
    return result?.renewed
      ? { renewed: true }
      : { renewed: false, code: result?.code ?? "revoked" };
  });
}

/** The most claims one batched renewal statement takes. */
export const SANDBOX_AGENT_LINK_RENEW_BATCH_MAX = 500;

/** One claim's answer from a batched renewal: renewed, refused for good, or
 * `busy` when another transaction held its row, which counts as one missed
 * renewal; the next tick renews it again. */
export type SandboxAgentLinkRenewal =
  | { renewed: true }
  | { renewed: false; code: SandboxAgentLinkEnd }
  | { renewed: false; busy: true };

/**
 * RENEW many open link sessions' claims in one workspace with one statement,
 * the batched form of {@link renewSandboxAgentLink} with the same decision per
 * claim. The gateway renews every open session every few seconds; one
 * transaction per session made a fleet of sleeping sandboxes the largest
 * write load on the database. Rows are locked in id order and a row another
 * transaction holds (an open, release, power write or revoke) is skipped and
 * answered `busy`, so a batch never waits on one contended row while it holds
 * the others, and two overlapping batches cannot deadlock. Results come back
 * in the order of `claims`.
 */
export async function renewSandboxAgentLinks(
  db: Database,
  input: {
    workspaceId: string;
    leaseMs: number;
    claims: ReadonlyArray<Omit<SandboxAgentLinkInput, "workspaceId">>;
  },
): Promise<SandboxAgentLinkRenewal[]> {
  if (input.claims.length === 0) return [];
  if (input.claims.length > SANDBOX_AGENT_LINK_RENEW_BATCH_MAX) {
    throw new Error(`at most ${SANDBOX_AGENT_LINK_RENEW_BATCH_MAX} claims per renewal batch`);
  }
  const seen = new Set<string>();
  for (const claim of input.claims) {
    assertSandboxAgentLinkInput({ ...claim, workspaceId: input.workspaceId }, input.leaseMs);
    const agentId = claim.agentId.toLowerCase();
    if (seen.has(agentId)) throw new Error("a renewal batch names an agent twice");
    seen.add(agentId);
  }
  const agentIds = input.claims.map((claim) => claim.agentId);
  const epochs = input.claims.map((claim) => claim.epoch);
  const instances = input.claims.map((claim) => claim.connectionInstanceId);
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    // As in renewSandboxAgentLink: lock first, then sample time per row, so a
    // contended lock never shortens the lease it grants.
    const rows = await rawRows<{
      ordinal: string | number;
      renewed: boolean;
      busy: boolean;
      code: SandboxAgentLinkEnd;
    }>(
      scopedDb,
      sql`
        with claim as materialized (
          select agent_id, epoch, connection_instance_id, ordinal
          from unnest(
            ${new Param(agentIds)}::uuid[],
            ${new Param(epochs)}::bigint[],
            ${new Param(instances)}::text[]
          ) with ordinality as claim(agent_id, epoch, connection_instance_id, ordinal)
        ), locked as materialized (
          select e.id, e.kind, e.status, e.link_epoch, e.connection_instance_id,
            e.connection_lease_expires_at
          from enrollments e
          join claim on claim.agent_id = e.id
          where e.workspace_id = ${input.workspaceId}
          order by e.id
          for no key update of e skip locked
        ), present as materialized (
          -- Rows this statement's snapshot sees; one present but not locked
          -- was held by another transaction and is answered busy.
          select e.id from enrollments e
          join claim on claim.agent_id = e.id
          where e.workspace_id = ${input.workspaceId}
        ), checked as materialized (
          select claim.agent_id, claim.ordinal, locked.id as locked_id,
            locked.connection_lease_expires_at,
            (locked.id is null and present.id is not null) as busy,
            case
              when locked.id is null then 'revoked'
              when locked.kind <> 'sandbox' or locked.status <> 'active' then 'revoked'
              when locked.link_epoch > claim.epoch then 'superseded'
              when locked.connection_instance_id is distinct from claim.connection_instance_id
                then 'lost'
              else null
            end as refusal,
            date_trunc('milliseconds', clock_timestamp()) as renewed_at
          from claim
          left join locked on locked.id = claim.agent_id
          left join present on present.id = claim.agent_id
        ), updated as (
          update enrollments e set
            connection_lease_expires_at = greatest(
              case when isfinite(checked.connection_lease_expires_at)
                -- Match Date's upper bound after its millisecond truncation.
                and date_trunc('milliseconds', checked.connection_lease_expires_at)
                  <= '275760-09-13 00:00:00+00'::timestamptz
                then date_trunc('milliseconds', checked.connection_lease_expires_at)
                else null end,
              checked.renewed_at + ${input.leaseMs} * interval '1 millisecond'
            ),
            updated_at = checked.renewed_at
          from checked
          where e.id = checked.locked_id and e.workspace_id = ${input.workspaceId}
            and checked.refusal is null
          returning e.id
        )
        select checked.ordinal,
          (updated.id is not null) as renewed,
          checked.busy,
          coalesce(checked.refusal, 'revoked') as code
        from checked
        left join updated on updated.id = checked.agent_id
      `,
    );
    const byOrdinal = new Map(rows.map((row) => [Number(row.ordinal), row]));
    return input.claims.map((_claim, index): SandboxAgentLinkRenewal => {
      const row = byOrdinal.get(index + 1);
      if (row?.renewed) return { renewed: true };
      if (row?.busy) return { renewed: false, busy: true };
      return { renewed: false, code: row?.code ?? "revoked" };
    });
  });
}

/** How long after its host reported a hand-off of a compute sandbox it may
 * still be refusing wakes. A host with room for them refuses them for at most
 * two minutes of a hand-off; a wake later than that cancels the hand-off and
 * the sandbox runs again. The extra minute covers clocks and a report still in
 * flight.
 *
 * A host being emptied of sandboxes in use too refuses them for ten minutes.
 * That rare drain is not covered: a finished hand-off is not reported, so
 * the stamp stays until the next wake, and a longer time would show every
 * sandbox handed off as reconnecting for as long. An agent that does not
 * answer after these three minutes of such a drain is first woken, which
 * waits for the hand-off, and only then a restart is asked for. The host
 * refuses that as busy, and so does the compute service once the hand-off is
 * over and no host has the sandbox yet: nothing is restarted, and the command
 * says that the machine is being moved. */
export const COMPUTE_HAND_OFF_UNWAKEABLE_MS = 3 * 60_000;

/** Whether the host of a compute lease's sandbox reported handing it off
 * recently enough that it may be refusing wakes: commands cannot start for
 * now, and its agent not answering is no failure of the agent. */
export function computeHostHandingOff(
  lease: Pick<LeaseSnapshot, "backend" | "computeHandingOffSince"> | null,
  nowMs = Date.now(),
): boolean {
  const since = lease?.backend === "compute" ? lease.computeHandingOffSince : null;
  return Boolean(since && nowMs - since.getTime() < COMPUTE_HAND_OFF_UNWAKEABLE_MS);
}

/**
 * RECORD that a compute sandbox went to sleep or woke, as its host reports it
 * through the agent gateway. Warm time accrues only while the sandbox is awake:
 * asleep stamps `compute_asleep_since` (no tick accrues past it), and awake
 * moves the meter cursor forward by exactly the time asleep, so the awake time
 * before the sleep is still billed and the sleep is not. Only the exact
 * current claim speaks for the sandbox: the enrollment must be active with this
 * epoch and connection instance and a live claim lease, so a report delayed
 * past a newer epoch's open, or one sent after a revocation, is refused
 * (`accepted: false`). Only the lease whose current box is this sandbox
 * changes; anything else is a no-op. `handingOff` stamps or clears
 * `compute_handing_off_since`: its host is handing it off and may refuse
 * wakes for a short while, which is not its agent failing. Waking also makes
 * the background-command stops pending on this agent connection due at once,
 * so the reconciler delivers them while the sandbox runs.
 */
export async function recordComputeSandboxPower(
  db: Database,
  input: SandboxAgentLinkInput & { sandboxId: string; asleep: boolean; handingOff?: boolean },
): Promise<{ accepted: boolean; changed: boolean }> {
  assertSandboxAgentLinkInput(input);
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) =>
    scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      // The enrollment row first, as the link's open and renewal lock it: a
      // newer epoch's open or a revocation commits wholly before or after.
      const enrollment = await lockSandboxEnrollment(tx, input.workspaceId, input.agentId);
      const now = await enrollmentConnectionClock(tx);
      if (
        !enrollment ||
        enrollment.kind !== "sandbox" ||
        enrollment.status !== "active" ||
        enrollment.linkEpoch === null ||
        Number(enrollment.linkEpoch) !== input.epoch ||
        enrollment.connectionInstanceId !== input.connectionInstanceId ||
        !enrollment.connectionLeaseExpiresAt ||
        enrollment.connectionLeaseExpiresAt <= now
      ) {
        return { accepted: false, changed: false };
      }
      const rows = await tx.execute<LeaseRow>(sql`
        select lease.* from sandbox_leases lease
        join enrollments e
          on e.workspace_id = lease.workspace_id
         and e.sandbox_group_id = lease.sandbox_group_id
        where lease.workspace_id = ${input.workspaceId}
          and e.id = ${input.agentId}
          and e.kind = 'sandbox'
          and lease.backend = 'compute'
          and lease.instance_id = ${input.sandboxId}
        for update of lease
      `);
      const row = rows[0];
      if (!row) return { accepted: true, changed: false };
      const handingOff = input.handingOff === true;
      const handOffChanged = handingOff !== Boolean(row.compute_handing_off_since);
      if (handOffChanged) {
        await tx.execute(sql`
          update sandbox_leases set
            compute_handing_off_since = ${handingOff ? sql`clock_timestamp()` : sql`null`},
            updated_at = now()
          where id = ${row.id}
        `);
      }
      const asleepSince = row.compute_asleep_since ? new Date(row.compute_asleep_since) : null;
      if (input.asleep) {
        if (asleepSince) return { accepted: true, changed: handOffChanged };
        await tx.execute(sql`
          update sandbox_leases set compute_asleep_since = clock_timestamp(), updated_at = now()
          where id = ${row.id}
        `);
        return { accepted: true, changed: true };
      }
      if (!asleepSince) return { accepted: true, changed: handOffChanged };
      // The cursor accrual starts from: the last tick, else the warm instant.
      const recovery = row.resume_state?.opengeniRecovery as
        | { restore?: { completedAt?: unknown } }
        | undefined;
      const warmStartMs =
        typeof recovery?.restore?.completedAt === "string"
          ? Date.parse(recovery.restore.completedAt)
          : Number.NaN;
      const cursorMs = row.last_meter_at ? new Date(row.last_meter_at).getTime() : Number.NaN;
      const startMs = Number.isFinite(warmStartMs)
        ? Math.max(Number.isFinite(cursorMs) ? cursorMs : 0, warmStartMs)
        : cursorMs;
      if (Number.isFinite(startMs) && startMs <= asleepSince.getTime()) {
        // Shift the unbilled awake interval [start, asleep) to end now.
        await tx.execute(sql`
          update sandbox_leases set
            last_meter_at = ${new Date(startMs).toISOString()}::timestamptz
              + (clock_timestamp() - compute_asleep_since),
            compute_asleep_since = null,
            updated_at = now()
          where id = ${row.id}
        `);
      } else {
        await tx.execute(sql`
          update sandbox_leases set compute_asleep_since = null, updated_at = now()
          where id = ${row.id}
        `);
      }
      // It runs again: stops pending on its agent connection are delivered by
      // the next reconciliation pass, while it runs. Best effort, in its own
      // savepoint, so the power record above never depends on it.
      await tx
        .transaction(async (savepoint) =>
          makeConnectedStopsOfConnectionDue(savepoint as unknown as Database, {
            workspaceId: input.workspaceId,
            enrollmentId: input.agentId,
            connectionInstanceId: input.connectionInstanceId,
          }),
        )
        .catch(() => undefined);
      return { accepted: true, changed: true };
    }),
  );
}

/** RELEASE a link session's claim when its host closes it, so the agent's next
 * instance can open at once. Only the exact epoch and instance release. */
export async function releaseSandboxAgentLink(
  db: Database,
  input: SandboxAgentLinkInput,
): Promise<{ released: boolean }> {
  assertSandboxAgentLinkInput(input);
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const now = await enrollmentConnectionClock(scopedDb);
    const rows = await scopedDb
      .update(schema.enrollments)
      .set({ connectionLeaseExpiresAt: now, updatedAt: now })
      .where(
        and(
          eq(schema.enrollments.workspaceId, input.workspaceId),
          eq(schema.enrollments.id, input.agentId),
          eq(schema.enrollments.kind, "sandbox"),
          eq(schema.enrollments.linkEpoch, input.epoch),
          eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
        ),
      )
      .returning({ id: schema.enrollments.id });
    return { released: rows.length > 0 };
  });
}

/**
 * A deadline (and optional stop signal) for maintenance work such as the
 * compute orphan sweep. A bounded call runs in one transaction whose every
 * statement the server itself ends by the deadline: before each one the work
 * sets the statement timeout to the time left (`limit`), so a lock wait (the
 * workspace tenancy lock included) or a slow statement is cancelled by
 * PostgreSQL at the deadline, whatever the pool's state, and nothing else is
 * ever cancelled. PostgreSQL never times out COMMIT, so the work runs its
 * commit-time work (deferred triggers) itself, under the same limit, just
 * before it; COMMIT then only makes the work durable. A call whose deadline
 * has passed, or that waited for a pooled connection until then, does nothing.
 * The call itself always settles by the deadline (or the stop), even when
 * COMMIT or a statement's answer is held up on the way.
 *
 * How a bounded call ends says what happened to its work:
 * - it returns: the work committed;
 * - {@link DatabaseWorkDeadlineError}, the stop signal's reason or any other
 *   error: the work rolled back, because COMMIT was never sent or the server
 *   refused it;
 * - {@link DatabaseWorkOutcomeUnknownError}: the deadline passed, the call
 *   was stopped, or it lost its connection, while COMMIT was in flight, so the
 *   work may or may not have committed. Read the state again before relying on
 *   either.
 */
export type DatabaseWorkBound = { deadlineAtMs: number; signal?: AbortSignal | undefined };

export class DatabaseWorkDeadlineError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The maintenance deadline passed; the database work was rolled back.", options);
    this.name = "DatabaseWorkDeadlineError";
  }
}

export class DatabaseWorkOutcomeUnknownError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(
      "The maintenance work was interrupted while it committed; it may or may not have committed.",
      options,
    );
    this.name = "DatabaseWorkOutcomeUnknownError";
  }
}

/** Give the next statements of bounded work at most the time left. */
type LimitToDeadline = (db: Database) => Promise<void>;

const QUERY_CANCELED_SQLSTATE = "57014";

export async function withinWorkBound<T>(
  db: Database,
  bound: DatabaseWorkBound | undefined,
  fn: (db: Database, limit: LimitToDeadline) => Promise<T>,
): Promise<T> {
  if (!bound) return await fn(db, async () => {});
  const { deadlineAtMs, signal } = bound;
  const limit: LimitToDeadline = async (handle) => {
    signal?.throwIfAborted();
    const remainingMs = Math.floor(deadlineAtMs - Date.now());
    if (remainingMs <= 0) throw new DatabaseWorkDeadlineError();
    await handle.execute(
      sql`select pg_catalog.set_config('statement_timeout', ${`${remainingMs}ms`}, true)`,
    );
  };
  signal?.throwIfAborted();
  if (Date.now() >= deadlineAtMs) throw new DatabaseWorkDeadlineError();
  // Set once COMMIT may be on its way; until then every failure rolls back.
  let committing = false;
  // Set when the deadline or the stop signal ends the call; checked in the
  // same step that lets COMMIT go, so the two never both happen.
  let ended = false;
  const work = (async () => {
    try {
      return await db.transaction(async (tx) => {
        const scoped = tx as unknown as Database;
        await limit(scoped);
        const value = await fn(scoped, limit);
        // Run the deferred work COMMIT would run, while the deadline can still
        // end it: PostgreSQL applies no statement timeout to COMMIT.
        await limit(scoped);
        await scoped.execute(sql`set constraints all immediate`);
        // Checked in the same step that lets COMMIT go: a stop or deadline
        // seen here rolls back, and any later one finds `committing` set.
        signal?.throwIfAborted();
        if (ended || Date.now() >= deadlineAtMs) throw new DatabaseWorkDeadlineError();
        committing = true;
        return value;
      });
    } catch (error) {
      if (error instanceof DatabaseWorkDeadlineError) throw error;
      const sqlState = nestedPostgresSqlState(error);
      // The server cancelled a statement at the deadline: the transaction
      // rolled back.
      if (sqlState === QUERY_CANCELED_SQLSTATE)
        throw new DatabaseWorkDeadlineError({ cause: error });
      // A COMMIT the server refused rolled back. One whose answer was lost
      // (the connection failed, or the server ended the session or shut
      // down, which can happen just after the commit) may have committed.
      if (committing && (sqlState === null || /^(08|57P)/.test(sqlState)))
        throw new DatabaseWorkOutcomeUnknownError({ cause: error });
      throw error;
    }
  })();
  // The call settles by its deadline whatever the connection does, COMMIT
  // included: PostgreSQL bounds the statements, and this bounds the wait for
  // a pooled connection's answers and for COMMIT's.
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    const end = (reason: unknown) => {
      if (ended) return;
      ended = true;
      reject(committing ? new DatabaseWorkOutcomeUnknownError({ cause: reason }) : reason);
    };
    timer = setTimeout(
      () => end(new DatabaseWorkDeadlineError()),
      Math.max(0, deadlineAtMs - Date.now()),
    );
    if (signal) {
      onAbort = () => end(signal.reason ?? new Error("The maintenance work was stopped."));
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  stopped.catch(() => {});
  try {
    return await Promise.race([work, stopped]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

// REVOKE a compute sandbox's enrollment when the sandbox is deleted, which
// ends its link session at the gateway. Idempotent; never touches a machine.
// A deleted workspace took the enrollment with it, which is success too.
export async function revokeSandboxEnrollment(
  db: Database,
  input: { workspaceId: string; enrollmentId: string; now?: Date },
  bound?: DatabaseWorkBound,
): Promise<{ revoked: boolean }> {
  const now = input.now ?? new Date();
  const scoped = withinWorkBound(db, bound, (boundedDb, limit) =>
    withWorkspaceRls(boundedDb, input.workspaceId, async (scopedDb) => {
      // The tenancy lock is held: the statement below gets only the time left.
      await limit(scopedDb);
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          status: "revoked",
          revokedAt: now,
          connectionInstanceId: null,
          connectionLeaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.kind, "sandbox"),
            eq(schema.enrollments.status, "active"),
          ),
        )
        .returning({ id: schema.enrollments.id });
      return { revoked: rows.length > 0 };
    }),
  );
  try {
    return await scoped;
  } catch (error) {
    if (error instanceof Error && error.message === `Workspace not found: ${input.workspaceId}`) {
      return { revoked: false };
    }
    throw error;
  }
}

/**
 * The rule of {@link computeSandboxNamed}, shared by the exact check and the
 * sweep's batch read: values for one sandbox, or columns of a candidate row
 * (for which `offset 0` rules out a second plan that hashes the workspace).
 */
export function computeSandboxNamedSql(input: {
  workspaceId: string;
  sandboxGroupId: string | SQL;
  enrollmentId: string | SQL;
  sandboxId: string | SQL;
}): SQL {
  return sql`exists (
          select 1
          from enrollments e
          join sandbox_leases lease
            on lease.workspace_id = e.workspace_id
           and lease.sandbox_group_id = e.sandbox_group_id
          where e.workspace_id = ${input.workspaceId}
            and e.id = ${input.enrollmentId}::uuid
            and e.kind = 'sandbox'
            and e.status = 'active'
            and e.sandbox_group_id = ${input.sandboxGroupId}
            and (
              lease.liveness = 'warming'
              or lease.instance_id = ${input.sandboxId}
              or lease.resume_state #>> '{sessionState,providerState,sandboxId}' =
                ${input.sandboxId}
              or lease.resume_state #>> '{sessionState,providerState,enrollmentId}' =
                ${input.enrollmentId}
            )
          offset 0
        )`;
}

/**
 * Whether Opengeni's records still name one compute sandbox, for the orphan
 * sweep: its enrollment is active, and its group's lease either holds this box
 * (by sandbox id or enrollment) or is warming, which means a creator still owns
 * the group and may be about to commit it. A deleted workspace, a revoked
 * enrollment or a lease that moved on all answer false.
 */
export async function computeSandboxNamed(
  db: Database,
  input: { workspaceId: string; sandboxGroupId: string; enrollmentId: string; sandboxId: string },
  bound?: DatabaseWorkBound,
): Promise<boolean> {
  const scoped = withinWorkBound(db, bound, (boundedDb, limit) =>
    withWorkspaceRls(boundedDb, input.workspaceId, async (scopedDb) => {
      // The tenancy lock is held: the statement below gets only the time left.
      await limit(scopedDb);
      const rows = await rawRows<{ named: boolean }>(
        scopedDb,
        sql`select ${computeSandboxNamedSql(input)} as named`,
      );
      return rows[0]?.named === true;
    }),
  );
  try {
    return await scoped;
  } catch (error) {
    // A deleted workspace took its enrollments and leases with it.
    if (error instanceof Error && error.message === `Workspace not found: ${input.workspaceId}`) {
      return false;
    }
    throw error;
  }
}

/**
 * The compute sandbox an active sandbox enrollment runs in, as its group's
 * lease names it (its envelope's provider state, else the lease's instance),
 * or null for any other enrollment: a Connected Machine's, a revoked one, or
 * one no lease names. With a bound, the read ends by its deadline.
 */
export async function computeSandboxOfEnrollment(
  db: Database,
  input: { workspaceId: string; enrollmentId: string },
  bound?: DatabaseWorkBound,
): Promise<string | null> {
  const scoped = withinWorkBound(db, bound, (boundedDb, limit) =>
    withWorkspaceRls(boundedDb, input.workspaceId, async (scopedDb) => {
      // The tenancy lock is held: the statement below gets only the time left.
      await limit(scopedDb);
      const rows = await rawRows<{ sandbox_id: string | null }>(
        scopedDb,
        sql`
        select coalesce(
          lease.resume_state #>> '{sessionState,providerState,sandboxId}',
          lease.instance_id
        ) as sandbox_id
        from enrollments e
        join sandbox_leases lease
          on lease.workspace_id = e.workspace_id
         and lease.sandbox_group_id = e.sandbox_group_id
        where e.workspace_id = ${input.workspaceId}
          and e.id::text = ${input.enrollmentId}
          and e.kind = 'sandbox'
          and e.status = 'active'
          and lease.resume_state #>> '{sessionState,providerState,enrollmentId}' =
            ${input.enrollmentId}
        limit 1
      `,
      );
      return rows[0]?.sandbox_id ?? null;
    }),
  );
  try {
    return await scoped;
  } catch (error) {
    // A deleted workspace took its enrollments and leases with it.
    if (error instanceof Error && error.message === `Workspace not found: ${input.workspaceId}`) {
      return null;
    }
    throw error;
  }
}

/** The most entries one page of the stale compute enrollment inventory holds. */
export const STALE_COMPUTE_ENROLLMENT_PAGE_SIZE = 100;

/**
 * Compute sandbox enrollments nothing can use any more: active, created more
 * than ten minutes ago (the create settle window), and their group's lease
 * neither names them (in its envelope, sessionState.providerState.enrollmentId)
 * nor is warming a new box, nor holds a live compute box whose envelope does
 * not say which enrollment it runs. These are enrollments whose
 * sandbox is already gone (a delete whose revoke failed, a create that never
 * made one), which no listing from the control service shows the orphan sweep. The
 * cross-workspace inventory (migration 0862) returns ids only, one page in
 * enrollment-id order after `after` (from the start without it), with `more`
 * when the inventory may go on past the page; revoke each with
 * {@link revokeStaleComputeSandboxEnrollment}.
 */
export async function listStaleComputeSandboxEnrollments(
  db: Database,
  after: string | undefined,
  bound?: DatabaseWorkBound,
): Promise<{ candidates: { workspaceId: string; enrollmentId: string }[]; more: boolean }> {
  const rows = await withinWorkBound(
    db,
    bound,
    async (boundedDb) =>
      await rawRows<{ workspace_id: string; enrollment_id: string }>(
        boundedDb,
        sql`
          select workspace_id, enrollment_id
          from opengeni_private.list_stale_compute_sandbox_enrollments(${after ?? null}::uuid)
          order by enrollment_id
        `,
      ),
  );
  return {
    candidates: rows.map((row) => ({
      workspaceId: row.workspace_id,
      enrollmentId: row.enrollment_id,
    })),
    more: rows.length >= STALE_COMPUTE_ENROLLMENT_PAGE_SIZE,
  };
}

/**
 * Revoke one enrollment the stale inventory listed, under its workspace's RLS.
 * The revoke re-checks the inventory's condition, so an enrollment a lease
 * names in the meantime stays active (false). A deleted workspace took the
 * enrollment with it, which is false too. With a bound, the work ends by its
 * deadline or stop and then commits nothing.
 */
export async function revokeStaleComputeSandboxEnrollment(
  db: Database,
  candidate: { workspaceId: string; enrollmentId: string },
  bound?: DatabaseWorkBound,
): Promise<boolean> {
  const scoped = withinWorkBound(db, bound, (boundedDb, limit) =>
    withWorkspaceRls(boundedDb, candidate.workspaceId, async (scopedDb) => {
      // The tenancy lock is held: the statement below gets only the time left.
      await limit(scopedDb);
      const rows = await rawRows<{ id: string }>(
        scopedDb,
        sql`
        update enrollments e
        set status = 'revoked',
            revoked_at = now(),
            connection_instance_id = null,
            connection_lease_expires_at = null,
            updated_at = now()
        where e.workspace_id = ${candidate.workspaceId}
          and e.id = ${candidate.enrollmentId}
          and e.kind = 'sandbox'
          and e.status = 'active'
          and e.created_at < now() - interval '10 minutes'
          and not exists (
            select 1 from sandbox_leases lease
            where lease.workspace_id = e.workspace_id
              and lease.sandbox_group_id = e.sandbox_group_id
              and (
                lease.liveness = 'warming'
                or (
                  lease.backend = 'compute'
                  and lease.liveness in ('warm', 'draining')
                  and lease.instance_id is not null
                  and lease.resume_state #>> '{sessionState,providerState,enrollmentId}' is null
                )
                or lease.resume_state #>> '{sessionState,providerState,enrollmentId}' = e.id::text
              )
          )
        returning e.id
      `,
      );
      return rows.length > 0;
    }),
  );
  try {
    return await scoped;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === `Workspace not found: ${candidate.workspaceId}`
    ) {
      return false;
    }
    throw error;
  }
}
