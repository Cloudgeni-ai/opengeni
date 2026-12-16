import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireSharedTestDatabase,
  foldUsageAllowances,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import {
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  checkWorkspaceAllowance,
  createDb,
  grantWorkspaceCredits,
  maintainWorkspaceAllowances,
  setWorkspaceAllowance,
  withRlsContext,
} from "../src/index";

// 2020: recording a debit or unbilled usage appends one queue row and takes
// no lock or row that the workspace's other writers share; the fold applies
// the queue later and usage/check add what is not folded yet.

setDefaultTimeout(120_000);
let shared: SharedTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("usage-allowance-lockfree");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  app = createDb(shared.appUrl, { max: 40 });
}, 180_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
});

type Scope = { accountId: string; workspaceId: string; actorSubjectId: string; subjectId: string };

async function fixture(included = 1_000, grants: Array<[string, number]> = []): Promise<Scope> {
  const subjectId = `user:lockfree:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "allowance-lockfree",
    accountExternalId: crypto.randomUUID(),
    accountName: "Lock-free",
    workspaceExternalSource: "allowance-lockfree",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Lock-free",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const personalId = crypto.randomUUID();
  await shared.admin`insert into workspaces(id,account_id,name) values(${personalId},${grant.accountId},'Personal')`;
  await shared.admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
    values(${grant.accountId},${subjectId},'owner','active',${personalId})`;
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    actorSubjectId: subjectId,
    subjectId,
  };
  fixtures.push(scope.workspaceId);
  await setWorkspaceAllowance(app.db, {
    ...scope,
    includedCredits: included,
    period: "monthly",
    unbilledUsage: "list_price",
    expectedVersion: 0,
  });
  for (const [operationId, credits] of grants) {
    await grantWorkspaceCredits(app.db, { ...scope, operationId, credits });
  }
  // A schedule receipt names the workspace's member as the debit's human.
  await shared.admin`insert into opengeni_private.usage_allowance_attribution_receipts
    (account_id,workspace_id,source_kind,source_id,attribution)
    values (${scope.accountId},${scope.workspaceId},'schedule',${`run:${scope.workspaceId}`},
      ${shared.admin.json({ kind: "human", initiatingHumanSubjectId: subjectId })})`;
  return scope;
}

function debitInput(scope: Scope, micros: number, human = false) {
  return {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    type: human ? "scheduled_task_debit" : "model_usage_debit",
    amountMicros: -micros,
    sourceType: human ? "scheduled_task_run" : "test",
    sourceId: human ? `run:${scope.workspaceId}` : crypto.randomUUID(),
    idempotencyKey: crypto.randomUUID(),
  };
}

async function rawUsage(scope: Scope, db = app.db, period?: string) {
  return await withRlsContext(db, scope, async (tx) => {
    const rows = await tx.execute(
      sql`select usage_allowance_command(${JSON.stringify({
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        subjectId: scope.subjectId,
        action: "usage",
        ...(period ? { period } : {}),
      })}::jsonb) as r`,
    );
    return (rows as unknown as Array<{ r: RawUsage }>)[0]!.r;
  });
}

/** The full usage read of an earlier period: every member, no subject filter. */
async function periodUsage(scope: Scope, period: string) {
  return await withRlsContext(app.db, scope, async (tx) => {
    const rows = await tx.execute(
      sql`select usage_allowance_command(${JSON.stringify({
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        action: "usage",
        period,
      })}::jsonb) as r`,
    );
    return (rows as unknown as Array<{ r: Record<string, unknown> }>)[0]!.r;
  });
}

/** Holds the workspace's allowance fence (the 'usage-allowance:' lock) until released. */
async function holdFence(scope: Scope) {
  return await hold(
    async (tx) =>
      await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${scope.workspaceId}`}, 0))`,
  );
}
type RawUsage = {
  used: number;
  includedUsed: number;
  grantsUsed: number;
  grantsRemaining: number;
  members: Array<{ subjectId: string; used: number }>;
};

/** Holds `statement` open in its own transaction until released. */
async function hold(statement: (tx: typeof shared.admin) => Promise<unknown>) {
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = shared.admin.begin(async (tx) => {
    await statement(tx as unknown as typeof shared.admin);
    held.resolve();
    await release.promise;
  });
  done.catch(held.reject);
  await held.promise;
  const end = async () => {
    openHolds.delete(end);
    release.resolve();
    await done;
  };
  openHolds.add(end);
  return end;
}

type AppDb = Parameters<typeof grantWorkspaceCredits>[0];

/** Holds `work` open in its own transaction in the workspace's app context until released. */
async function holdApp(scope: Scope, work: (tx: AppDb) => Promise<unknown>) {
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const done = withRlsContext(app.db, scope, async (tx) => {
    await work(tx);
    held.resolve();
    await release.promise;
  });
  done.catch(held.reject);
  await held.promise;
  const end = async () => {
    openHolds.delete(end);
    release.resolve();
    await done;
  };
  openHolds.add(end);
  return end;
}

/** Unbilled usage of `amount` that settles now and commits when released, without waiting for anyone. */
async function holdUsage(scope: Scope, amount: number) {
  return await hold(async (tx) => {
    await within(
      5_000,
      tx`select count_unbilled_allowance_usage(${scope.accountId}::uuid,${scope.workspaceId}::uuid,
        ${scope.subjectId},${amount},'public')`,
    );
  });
}

async function until(at: Date) {
  await Bun.sleep(Math.max(0, at.getTime() - Date.now() + 100));
}

/** Thrown by `reach` when the steps that had to come before a deadline ran past it. */
class RanPastDeadline extends Error {}

/** The releases of the transactions `hold` and `holdApp` keep open, so a restart can end them. */
const openHolds = new Set<() => Promise<void>>();

/** Every workspace `fixture` made, so a restart can fold what an abandoned attempt queued. */
const fixtures: string[] = [];

/**
 * Checks that the clock is before `at`, a deadline from `lead` (see
 * `deadlineTest`): every step before this call had to happen before it. If
 * the clock is already past it (a loaded machine), the test would check
 * something else, so this throws for the test to start over.
 */
async function stillBefore(at: Date) {
  const [row] = await shared.admin`select clock_timestamp()<${at} as early`;
  return row!.early as boolean;
}

async function inTime(at: Date) {
  if (!(await stillBefore(at))) {
    throw new RanPastDeadline(`the steps before ${at.toISOString()} ran past it`);
  }
}

/** Checks `inTime(at)`, then waits until `margin` ms past `at`. */
async function reach(at: Date, margin = 100) {
  await inTime(at);
  await Bun.sleep(Math.max(0, at.getTime() - Date.now() + margin));
}

/**
 * A test whose steps must happen before a deadline it sets `ms` from now
 * with `lead(ms)`. If they ran past it (see `inTime`), it runs again from
 * the start, on new fixtures, with every deadline twice as far off: at most
 * 4 attempts, at 1, 2, 4 and 8 times each lead. What the abandoned attempt
 * queued is folded first, so later passes don't inherit it. Either way, a
 * failed attempt's transactions still held commit before it ends.
 */
function deadlineTest(
  name: string,
  body: (lead: (ms: number) => Date) => Promise<void>,
  timeout?: number,
) {
  test(
    name,
    async () => {
      for (let scale = 1; ; scale *= 2) {
        const made = fixtures.length;
        try {
          await body((ms) => new Date(Date.now() + ms * scale));
          return;
        } catch (error) {
          await Promise.allSettled([...openHolds].map(async (release) => await release()));
          if (!(error instanceof RanPastDeadline) || scale >= 8) throw error;
          for (const workspaceId of fixtures.slice(made)) {
            await foldUsageAllowances(shared.admin, workspaceId);
          }
        }
      }
    },
    timeout,
  );
}

async function pendingRows(workspaceId: string) {
  const [row] = await shared.admin`select count(*)::int as n
    from opengeni_private.usage_allowance_pending where workspace_id=${workspaceId}`;
  return row!.n as number;
}

/** Queues `rows` debits of one credit each, settled now, without the trigger. */
async function queueDirect(scope: Scope, rows: number) {
  await shared.admin`insert into opengeni_private.usage_allowance_pending
    (data_schema,account_id,workspace_id,kind,amount,settled_at,transaction_at)
    select 'public',${scope.accountId},${scope.workspaceId},'debit',1,now(),now()
    from generate_series(1, ${rows}::int)`;
}

/**
 * Reads of the queue table counted on this backend, by any scan. They can
 * include earlier transactions' reads not flushed to the shared statistics
 * yet, so a statement's reads are the difference across it.
 */
async function queueReads(tx: typeof shared.admin) {
  const [stats] = await tx`select (coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::int as read
    from pg_stat_xact_user_tables
    where schemaname='opengeni_private' and relname='usage_allowance_pending'`;
  return (stats?.read as number | undefined) ?? 0;
}

/**
 * Rows this transaction has read so far from `tables`, by sequential scans
 * and from their indexes (index-only scans included): the work a pass did,
 * which a loaded machine does not change.
 */
async function tuplesRead(tx: typeof shared.admin, tables: string[]) {
  const [row] =
    await tx`select coalesce(sum(pg_stat_get_xact_tuples_returned(relation)),0)::bigint as read
    from (select oid as relation from pg_class where oid=any(${tables}::regclass[])
      union all select indexrelid from pg_index where indrelid=any(${tables}::regclass[])) read`;
  return Number(row!.read);
}

/**
 * One round of concurrent checks while the test holds the workspace's
 * allowance lock (the checks must not wait for it, so they finish while it
 * is held: a check that waited would hang until the lock is released), then
 * rounds of concurrent checks while a background pass runs every 150 ms, as
 * the worker's does, until the queue is empty or `passes` passes have run
 * (counted in passes, not rounds of checks or time: a loaded machine makes
 * passes slower, not fewer); returns each round's slowest check and the
 * queue after it. Fails at once if a backend waits for a lock meanwhile.
 */
async function concurrentChecks(
  scope: Scope,
  passes: number,
  readers: number,
  maintain = () => maintainWorkspaceAllowances(app.db, { limit: 100 }),
) {
  const slowest: number[] = [];
  const pending: number[] = [];
  const queued = await pendingRows(scope.workspaceId);
  expect(queued).toBeGreaterThan(0);
  const release = await holdFence(scope);
  const heldChecks = Array.from(
    { length: readers },
    async () => await checkWorkspaceAllowance(app.db, scope),
  );
  try {
    // A check that waited for the lock would hang until it is released.
    await withoutWaiting(Promise.all(heldChecks));
    // Still under the lock, nothing has folded: the checks read the full
    // queue rather than an already drained one.
    expect(await pendingRows(scope.workspaceId)).toBe(queued);
  } finally {
    // Release the fence before joining even a reader that waited for it.
    try {
      await release();
    } finally {
      await Promise.allSettled(heldChecks);
    }
  }
  const state = { done: false, passes: 0 };
  const background = (async () => {
    while (!state.done) {
      await maintain();
      state.passes += 1;
      await Bun.sleep(150);
    }
  })();
  // Observe rejection immediately. Stop after the in-flight round; the
  // finally below awaits the original promise and propagates its error.
  void background.catch(() => {
    state.done = true;
  });
  let checks: Promise<number>[] = [];
  try {
    while (!state.done) {
      const ran = state.passes;
      checks = Array.from({ length: readers }, async () => {
        const started = performance.now();
        await checkWorkspaceAllowance(app.db, scope);
        return performance.now() - started;
      });
      const times = await withoutWaiting(Promise.all(checks));
      if (state.done) break;
      slowest.push(Math.max(...times));
      pending.push(await pendingRows(scope.workspaceId));
      if (pending.at(-1) === 0) break;
      if (ran >= passes) {
        const [fold] = await shared.admin`select watermark::text, fold_error, fold_failed_at::text
          from opengeni_private.usage_allowance_fold_state where workspace_id=${scope.workspaceId}`;
        throw new Error(
          `${ran} passes left ${pending.at(-1)} of ${queued} rows queued: ${JSON.stringify({ pending, fold })}`,
        );
      }
    }
  } finally {
    state.done = true;
    await Promise.allSettled(checks);
    await background;
  }
  return { slowest, pending };
}

/** Moves the workspace's active window (and its snapshot and counters) to '2000-01', ending at `end`. */
async function oldWindowEndingAt(scope: Scope, end: Date) {
  const [saved] =
    await shared.admin`select active_period_key from opengeni_private.workspace_usage_allowances
    where workspace_id=${scope.workspaceId}`;
  await shared.admin.begin(async (tx) => {
    await tx`update opengeni_private.workspace_usage_allowances set active_period_key='2000-01',
      active_start_at='2000-01-01',active_end_at=${end} where workspace_id=${scope.workspaceId}`;
    await tx`update opengeni_private.workspace_allowance_periods set period_key='2000-01'
      where workspace_id=${scope.workspaceId}`;
    await tx`update opengeni_private.workspace_allowance_counters set period_key='2000-01'
      where workspace_id=${scope.workspaceId} and period_key=${saved!.active_period_key}`;
    // The latest snapshot's roster stamp follows it (the column is absent
    // before round 3, so the same file runs against the older migration).
    const [stamped] = await tx`select count(*)::int as n from information_schema.columns
      where table_schema='opengeni_private' and table_name='usage_allowance_fold_state'
        and column_name='roster_period_key'`;
    if (stamped!.n > 0) {
      await tx`update opengeni_private.usage_allowance_fold_state set roster_period_key='2000-01'
        where workspace_id=${scope.workspaceId} and roster_period_key=${saved!.active_period_key}`;
    }
  });
}

async function snapshot(scope: Scope, periodKey: string) {
  const [row] =
    await shared.admin`select member_count::int,member_rules,closed_at is not null as closed
    from opengeni_private.workspace_allowance_periods
    where workspace_id=${scope.workspaceId} and period_key=${periodKey}`;
  return row as { member_count: number; member_rules: Record<string, unknown>; closed: boolean };
}

/** Adds `subjectId` as an active member of the scope's workspace. */
async function addMember(scope: Scope, subjectId: string) {
  const personalId = crypto.randomUUID();
  await shared.admin`insert into workspaces(id,account_id,name) values(${personalId},${scope.accountId},'Personal')`;
  await shared.admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
    values(${scope.accountId},${subjectId},'member','active',${personalId})`;
  await shared.admin`insert into workspace_memberships(account_id,workspace_id,subject_id)
    values(${scope.accountId},${scope.workspaceId},${subjectId})`;
}

/** Two hours pass for a workspace's stored rosters. */
async function ageRosters(scope: Scope) {
  await shared.admin`update opengeni_private.usage_allowance_rosters
    set created_at=created_at-interval '2 hours' where workspace_id=${scope.workspaceId}`;
  // And for when they were marked superseded (or, in round 6, the drop
  // scheduled from them), so the same file runs against older migrations.
  const columns = await shared.admin`select table_name::text as name from information_schema.columns
    where table_schema='opengeni_private' and ((table_name='usage_allowance_fold_state'
      and column_name='roster_prune_at') or (table_name='usage_allowance_rosters'
      and column_name='superseded_at'))`;
  const present = new Set(columns.map((column) => column.name as string));
  if (present.has("usage_allowance_rosters")) {
    await shared.admin`update opengeni_private.usage_allowance_rosters
      set superseded_at=superseded_at-interval '2 hours' where workspace_id=${scope.workspaceId}`;
  }
  if (present.has("usage_allowance_fold_state")) {
    await shared.admin`update opengeni_private.usage_allowance_fold_state
      set roster_prune_at=roster_prune_at-interval '2 hours' where workspace_id=${scope.workspaceId}`;
  }
}

/** Maintenance looks for rosters behind a membership change at its next pass (absent before round 7). */
async function restartRosterSweep() {
  const [table] =
    await shared.admin`select to_regclass('opengeni_private.usage_allowance_roster_sweeps') is not null as present`;
  if (table!.present) {
    await shared.admin`update opengeni_private.usage_allowance_roster_sweeps
      set next_at='-infinity'`;
  }
}

/** A membership change of the account, as `arm_usage_allowances_for_membership` records it. */
async function changeMembership(accountId: string) {
  await shared.admin`update opengeni_private.usage_allowance_membership_changes
    set revision=revision+1,changed_at=clock_timestamp()
    where data_schema='public' and account_id=${accountId}`;
}

/** Reads of the roster table counted on this backend, as `queueReads`. */
async function rosterReads(tx: typeof shared.admin) {
  const [stats] = await tx`select (coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::int as read
    from pg_stat_xact_user_tables
    where schemaname='opengeni_private' and relname='usage_allowance_rosters'`;
  return (stats?.read as number | undefined) ?? 0;
}

/** Resolves once `pass` has finished or some backend is waiting for a lock in it. */
async function untilWaitingOrDone(pass: Promise<unknown>, marker: string) {
  const state = { settled: false };
  void pass.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );
  for (let i = 0; i < 400 && !state.settled; i += 1) {
    const [waiting] = await shared.admin`select count(*)::int as n from pg_stat_activity
      where wait_event_type='Lock' and query like ${`%${marker}%`} and pid<>pg_backend_pid()`;
    if (waiting!.n > 0) return;
    await Bun.sleep(25);
  }
}

/** Roster rows one cleanup pass may read per roster: a linear pass reads about 6. */
const BOUND_PER_ROSTER = 20;

/** Rejects if `work` takes longer than `ms`. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Awaits `work`, failing as soon as another client of this database waits
 * for a lock meanwhile: what `work` must not do while the test holds one
 * (or holds a transaction open). Autovacuum, waits to extend a table, and
 * object locks (including commit-time NOTIFY for maintenance's due-time
 * wakes, 1714) don't count: no transaction holds
 * them for allowance work, only for a moment. A loaded machine only makes
 * `work` slower, so this has no time bound; a fixed one (10 s) failed
 * under load on a pass folding 20,000 rows.
 */
async function withoutWaiting<T>(work: Promise<T>): Promise<T> {
  const state = { settled: false };
  void work.then(
    () => (state.settled = true),
    () => (state.settled = true),
  );
  while (!state.settled) {
    const waiting =
      await shared.admin`select a.pid, a.state, l.locktype, l.mode, l.relation::regclass::text as relation,
        left(a.query, 300) as query, pg_blocking_pids(a.pid) as blockers
      from pg_stat_activity a join pg_locks l on l.pid=a.pid and not l.granted
      where a.datname=current_database() and a.backend_type='client backend' and a.pid<>pg_backend_pid()
        and l.locktype in ('advisory','transactionid','tuple','relation')`;
    if (waiting.length > 0) {
      const blockers =
        await shared.admin`select pid, backend_type, state, wait_event_type, wait_event, left(query, 300) as query
        from pg_stat_activity where pid = any(${waiting.flatMap((row) => row.blockers as number[])}::int[])`;
      throw new Error(`a backend waited for a lock: ${JSON.stringify({ waiting, blockers })}`);
    }
    await Bun.sleep(25);
  }
  return await work;
}

describe("allowance writes take no workspace-wide lock (2020)", () => {
  test("a debit and unbilled usage complete while the allowance fence and its rows are held", async () => {
    // Fails before 2020: the debit waits for the fence and the rows.
    const scope = await fixture(100, [["bought", 50]]);
    await applyCreditLedgerEntry(app.db, debitInput(scope, 10));
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    // What a policy edit, refund or fold holds, and every row the old
    // trigger updated: the policy row, the period counter and the grants.
    const release = await hold(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${scope.workspaceId}`},0))`;
      await tx`select 1 from opengeni_private.workspace_usage_allowances where workspace_id=${scope.workspaceId} for update`;
      await tx`select 1 from opengeni_private.workspace_allowance_counters where workspace_id=${scope.workspaceId} for update`;
      await tx`select 1 from opengeni_private.workspace_allowance_grants where workspace_id=${scope.workspaceId} for update`;
    });
    try {
      await withRlsContext(app.db, scope, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        await applyCreditLedgerEntry(tx, debitInput(scope, 120, true));
      });
      await shared.admin.begin(async (tx) => {
        await tx`set local lock_timeout = '1s'`;
        await tx`select count_unbilled_allowance_usage(${scope.accountId}::uuid,${scope.workspaceId}::uuid,
          ${scope.subjectId},7,'public')`;
      });
      // Admission reads past the held fence and counts what is queued.
      const usage = await withRlsContext(app.db, scope, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        return await rawUsage(scope, tx);
      });
      expect(usage).toMatchObject({
        used: 137,
        includedUsed: 100,
        grantsUsed: 37,
        grantsRemaining: 13,
      });
      expect(usage.members.find((member) => member.subjectId === scope.subjectId)?.used).toBe(127);
    } finally {
      await release();
    }
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    const [counter] = await shared.admin`select used::int,included_used::int,grants_used::int
      from opengeni_private.workspace_allowance_counters where workspace_id=${scope.workspaceId} and subject_id=''`;
    expect(counter).toEqual({ used: 137, included_used: 100, grants_used: 37 });
    expect(await rawUsage(scope)).toMatchObject({ used: 137, includedUsed: 100, grantsUsed: 37 });
  });

  test("concurrent writers, folds and readers: every snapshot is exact and nothing is lost or doubled", async () => {
    const included = 40_000;
    const scope = await fixture(included, [
      ["first", 30_000],
      ["second", 1_000_000],
    ]);
    const writers = 32;
    const perWriter = 25;
    const state = { writing: true };
    const checks: string[] = [];
    const folder = (async () => {
      let folds = 0;
      while (state.writing) {
        if (folds % 2 === 0) await maintainWorkspaceAllowances(app.db, { limit: 100 });
        else await foldUsageAllowances(shared.admin, scope.workspaceId);
        folds += 1;
        await Bun.sleep(5);
      }
      return folds;
    })();
    const reader = (async () => {
      let reads = 0;
      while (state.writing) {
        // One snapshot for the allowance read and the ledger it must match.
        await withRlsContext(
          app.db,
          scope,
          async (tx) => {
            const usage = await rawUsage(scope, tx);
            const rows = await tx.execute(sql`select
                coalesce(sum(-amount_micros),0)::bigint as total,
                coalesce(sum(-amount_micros) filter (where source_type='scheduled_task_run'),0)::bigint as human
              from credit_ledger_entries where workspace_id=${scope.workspaceId}::uuid and amount_micros<0`);
            const ledger = (rows as unknown as Array<{ total: string; human: string }>)[0]!;
            const total = Number(ledger.total);
            const includedUsed = Math.min(total, included);
            const grantsUsed = Math.min(total - includedUsed, 1_030_000);
            const expected = {
              used: total,
              includedUsed,
              grantsUsed,
              grantsRemaining: 1_030_000 - grantsUsed,
              member: Number(ledger.human),
            };
            const actual = {
              used: usage.used,
              includedUsed: usage.includedUsed,
              grantsUsed: usage.grantsUsed,
              grantsRemaining: usage.grantsRemaining,
              member: usage.members.find((m) => m.subjectId === scope.subjectId)?.used ?? 0,
            };
            if (JSON.stringify(actual) !== JSON.stringify(expected))
              checks.push(`${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
          },
          { isolationLevel: "repeatable read" },
        );
        reads += 1;
      }
      return reads;
    })();
    let expectedTotal = 0;
    let expectedHuman = 0;
    const amounts = Array.from({ length: writers }, (_writer, w) =>
      Array.from({ length: perWriter }, (_amount, i) => 1 + ((w * 7919 + i * 104_729) % 997)),
    );
    await Promise.all(
      amounts.map(async (list, w) => {
        for (const [i, micros] of list.entries()) {
          const human = (w + i) % 3 === 0;
          const input = debitInput(scope, micros, human);
          if (i % 10 === 9) {
            // A rolled-back debit leaves nothing behind.
            await withRlsContext(app.db, scope, async (tx) => {
              await applyCreditLedgerEntry(tx, input);
              throw new Error("roll back");
            }).catch(() => undefined);
            continue;
          }
          await applyCreditLedgerEntry(app.db, input);
          // The same idempotency key again is not a second debit.
          if (i % 7 === 3) await applyCreditLedgerEntry(app.db, input);
          expectedTotal += micros;
          if (human) expectedHuman += micros;
        }
      }),
    );
    state.writing = false;
    const [folds, reads] = await Promise.all([folder, reader]);
    expect(checks).toEqual([]);
    expect(folds).toBeGreaterThan(0);
    expect(reads).toBeGreaterThan(0);
    const before = await rawUsage(scope);
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    expect(await rawUsage(scope)).toEqual(before);
    const [pending] = await shared.admin`select count(*)::int as n
      from opengeni_private.usage_allowance_pending where workspace_id=${scope.workspaceId}`;
    expect(pending!.n).toBe(0);
    const counters =
      await shared.admin`select subject_id,used::int,included_used::int,grants_used::int
      from opengeni_private.workspace_allowance_counters where workspace_id=${scope.workspaceId} order by subject_id`;
    const includedUsed = Math.min(expectedTotal, included);
    expect([...counters]).toEqual([
      {
        subject_id: "",
        used: expectedTotal,
        included_used: includedUsed,
        grants_used: expectedTotal - includedUsed,
      },
      { subject_id: scope.subjectId, used: expectedHuman, included_used: 0, grants_used: 0 },
    ]);
    // Grants are spent in expiry-then-creation order: the first one fully.
    const grants = await shared.admin`select operation_id,remaining::int
      from opengeni_private.workspace_allowance_grants where workspace_id=${scope.workspaceId} order by operation_id`;
    expect([...grants]).toEqual([
      { operation_id: "first", remaining: 0 },
      { operation_id: "second", remaining: 1_030_000 - (expectedTotal - includedUsed) },
    ]);
  });

  test("a fold that rolls back is applied once later; a deleted workspace's queue is dropped", async () => {
    const scope = await fixture(100);
    await applyCreditLedgerEntry(app.db, debitInput(scope, 30, true));
    await expect(
      shared.admin.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${scope.workspaceId}`},0))`;
        await tx`select fold_usage_allowance_pending(${scope.accountId}::uuid,${scope.workspaceId}::uuid,null)`;
        throw new Error("fold lost");
      }),
    ).rejects.toThrow("fold lost");
    expect(await rawUsage(scope)).toMatchObject({ used: 30, includedUsed: 30 });
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    expect(await rawUsage(scope)).toMatchObject({ used: 30, includedUsed: 30 });
    const [counter] =
      await shared.admin`select used::int from opengeni_private.workspace_allowance_counters
      where workspace_id=${scope.workspaceId} and subject_id=''`;
    expect(counter!.used).toBe(30);

    await applyCreditLedgerEntry(app.db, debitInput(scope, 5));
    await shared.admin`delete from workspaces where id=${scope.workspaceId}`;
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    const [left] = await shared.admin`select count(*)::int as n
      from opengeni_private.usage_allowance_pending where workspace_id=${scope.workspaceId}`;
    expect(left!.n).toBe(0);
  });

  test("overlapping maintenance passes skip busy workspaces instead of waiting or deadlocking", async () => {
    const scopes = [await fixture(1_000), await fixture(1_000), await fixture(1_000)];
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    for (const scope of scopes) await applyCreditLedgerEntry(app.db, debitInput(scope, 10));
    // Every workspace is due for maintenance as well as folding.
    await shared.admin`update opengeni_private.workspace_usage_allowances set maintenance_next_at=now()
      where workspace_id in ${shared.admin(scopes.map((scope) => scope.workspaceId))}`;
    // An edit or refund holds the third workspace for the whole test.
    const releaseThird = await hold(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${scopes[2]!.workspaceId}`},0))`;
    });
    try {
      // Two passes, each holding a workspace the other wants, both finish
      // without waiting: they skip what is busy.
      const passes = await Promise.all(
        [0, 1].map((index) =>
          shared.admin.begin(async (tx) => {
            await tx`set local lock_timeout = '2s'`;
            await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${scopes[index]!.workspaceId}`},0))`;
            const [row] = await tx`select maintain_usage_allowances(100, 100) as n`;
            return row!.n as number;
          }),
        ),
      );
      // Neither waited out its lock timeout or deadlocked; between them they
      // did the work of the two free workspaces.
      expect(passes.reduce((sum, n) => sum + n, 0)).toBeGreaterThanOrEqual(2);
      // A busy workspace with a long queue keeps no other workspace from folding.
      const [busy, other] = scopes;
      await shared.admin`insert into opengeni_private.usage_allowance_pending
        (data_schema,account_id,workspace_id,kind,amount,settled_at,transaction_at)
        select 'public',${busy!.accountId},${busy!.workspaceId},'debit',1,now(),now()
        from generate_series(1, 12000)`;
      await applyCreditLedgerEntry(app.db, debitInput(other!, 3));
      const releaseBusy = await hold(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${busy!.workspaceId}`},0))`;
      });
      try {
        await maintainWorkspaceAllowances(app.db, { limit: 100 });
      } finally {
        await releaseBusy();
      }
      const [queued] = await shared.admin`select count(*)::int as n
        from opengeni_private.usage_allowance_pending where workspace_id=${other!.workspaceId}`;
      expect(queued!.n).toBe(0);
    } finally {
      await releaseThird();
    }
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    for (const [index, scope] of scopes.entries()) {
      const [counter] =
        await shared.admin`select used::int from opengeni_private.workspace_allowance_counters
        where workspace_id=${scope.workspaceId} and subject_id=''`;
      expect(counter!.used).toBe(index === 0 ? 12_010 : index === 1 ? 13 : 10);
    }
  });

  test("a pass never waits for a held workspace row, so another workspace's edit is not held behind it", async () => {
    const [held, edited] = [await fixture(1_000), await fixture(1_000)];
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    // The edited workspace's row is older, so a pass folds it first and
    // holds its key while it moves on to the held workspace.
    await applyCreditLedgerEntry(app.db, debitInput(edited!, 5));
    await applyCreditLedgerEntry(app.db, debitInput(held!, 7));
    const releaseHeld = await hold(async (tx) => {
      await tx`select 1 from workspaces where id=${held!.workspaceId} for update`;
    });
    const pass = maintainWorkspaceAllowances(app.db, { limit: 100 });
    pass.catch(() => undefined);
    try {
      await untilWaitingOrDone(pass, "maintain_usage_allowances");
      // Before: the pass waits for the held row while holding the edited
      // workspace's key, and the edit waits for that key.
      await within(
        10_000,
        grantWorkspaceCredits(app.db, { ...edited!, operationId: "during-pass", credits: 50 }),
      );
      await within(10_000, pass);
    } finally {
      await releaseHeld();
      await pass.catch(() => undefined);
    }
    expect(await pendingRows(held!.workspaceId)).toBe(1);
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    expect(await pendingRows(held!.workspaceId)).toBe(0);
    expect((await rawUsage(held!)).used).toBe(7);
    expect(await rawUsage(edited!)).toMatchObject({ used: 5, grantsRemaining: 50 });
  });

  test("a pass and a transaction that holds one workspace and deletes another do not deadlock", async () => {
    const [held, deleted] = [await fixture(1_000), await fixture(1_000)];
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    await applyCreditLedgerEntry(app.db, debitInput(deleted!, 5));
    await applyCreditLedgerEntry(app.db, debitInput(held!, 7));
    const deleting = Promise.withResolvers<void>();
    const holder = shared.admin.begin(async (tx) => {
      await tx`set local lock_timeout = '5s'`;
      await tx`select 1 from workspaces where id=${held!.workspaceId} for update`;
      await deleting.promise;
      await tx`delete from workspaces where id=${deleted!.workspaceId}`;
    });
    holder.catch(() => undefined);
    await Bun.sleep(100);
    const pass = maintainWorkspaceAllowances(app.db, { limit: 100 });
    pass.catch(() => undefined);
    await untilWaitingOrDone(pass, "maintain_usage_allowances");
    deleting.resolve();
    // Before: the pass holds the deleted workspace's row and waits for the
    // held one, the holder waits for the deleted one: 40P01 for one side
    // (the pass records it as a failed fold and backs the workspace off).
    const outcomes = await Promise.allSettled([holder, pass]);
    expect(
      outcomes.map((outcome) =>
        outcome.status === "fulfilled" ? "ok" : (outcome.reason as { code?: string }).code,
      ),
    ).toEqual(["ok", "ok"]);
    const [state] = await shared.admin`select fold_error
      from opengeni_private.usage_allowance_fold_state where workspace_id=${held!.workspaceId}`;
    expect(state?.fold_error ?? null).toBeNull();
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    expect(await pendingRows(deleted!.workspaceId)).toBe(0);
    expect(await pendingRows(held!.workspaceId)).toBe(0);
    expect((await rawUsage(held!)).used).toBe(7);
  });

  test("four maintenance callers, due workspaces and writers at once: no pass fails, every debit counts once", async () => {
    const scopes = await Promise.all(Array.from({ length: 8 }, () => fixture(1_000_000)));
    const ids = scopes.map((scope) => scope.workspaceId);
    const run = { writing: true };
    const failures: string[] = [];
    let passes = 0;
    const caller = async () => {
      while (run.writing) {
        // Every workspace due, as at a monthly rollover (one row per
        // statement, so this harness takes no row locks out of order).
        for (const id of ids) {
          await shared.admin`update opengeni_private.workspace_usage_allowances
            set maintenance_next_at=now() where workspace_id=${id}`;
        }
        await maintainWorkspaceAllowances(app.db, { limit: 100 }).then(
          () => (passes += 1),
          (error: Error) => failures.push(error.message),
        );
      }
    };
    const callers = Array.from({ length: 4 }, caller);
    const expected = new Map(ids.map((id) => [id, 0]));
    await Promise.all(
      scopes.map(async (scope, w) => {
        for (let i = 0; i < 30; i += 1) {
          const amount = 1 + ((w * 31 + i * 17) % 50);
          await applyCreditLedgerEntry(app.db, debitInput(scope, amount));
          expected.set(scope.workspaceId, expected.get(scope.workspaceId)! + amount);
        }
      }),
    );
    run.writing = false;
    await Promise.all(callers);
    expect(failures).toEqual([]);
    expect(passes).toBeGreaterThan(4);
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    for (const scope of scopes) {
      expect((await rawUsage(scope)).used).toBe(expected.get(scope.workspaceId)!);
      const [counter] =
        await shared.admin`select used::int from opengeni_private.workspace_allowance_counters
        where workspace_id=${scope.workspaceId} and subject_id='' and period_key=(select active_period_key
          from opengeni_private.workspace_usage_allowances where workspace_id=${scope.workspaceId})`;
      expect(counter!.used).toBe(expected.get(scope.workspaceId)!);
    }
  });

  test("a failing background fold is recorded on its workspace and backed off; the others still fold", async () => {
    const [failing, healthy] = [await fixture(1_000), await fixture(1_000)];
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    await applyCreditLedgerEntry(app.db, debitInput(failing!, 11));
    await applyCreditLedgerEntry(app.db, debitInput(healthy!, 7));
    await shared.admin
      .unsafe(`create function allowance_test_fail() returns trigger language plpgsql as $$
      begin if new.workspace_id = '${failing!.workspaceId}' then raise exception 'boom' using errcode = 'P0001'; end if;
      return new; end $$;
      create trigger allowance_test_fail before insert or update on opengeni_private.workspace_allowance_counters
        for each row execute function allowance_test_fail();`);
    try {
      await maintainWorkspaceAllowances(app.db, { limit: 100 });
      const [state] = await shared.admin`select fold_error,fold_failed_at is not null as failed
        from opengeni_private.usage_allowance_fold_state where workspace_id=${failing!.workspaceId}`;
      expect(state).toEqual({ fold_error: "P0001", failed: true });
      const [queued] = await shared.admin`select
          count(*) filter (where workspace_id=${failing!.workspaceId})::int as failing,
          count(*) filter (where workspace_id=${healthy!.workspaceId})::int as healthy
        from opengeni_private.usage_allowance_pending`;
      expect(queued).toEqual({ failing: 1, healthy: 0 });
      // Reads stay exact while the fold is failing.
      expect((await rawUsage(failing!)).used).toBe(11);
    } finally {
      await shared.admin
        .unsafe(`drop trigger allowance_test_fail on opengeni_private.workspace_allowance_counters;
        drop function allowance_test_fail();`);
    }
    // Backed off: the next pass skips it until the minute is over.
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    const [still] =
      await shared.admin`select count(*)::int as n from opengeni_private.usage_allowance_pending
      where workspace_id=${failing!.workspaceId}`;
    expect(still!.n).toBe(1);
    await shared.admin`update opengeni_private.usage_allowance_fold_state
      set fold_failed_at=now()-interval '2 minutes' where workspace_id=${failing!.workspaceId}`;
    await maintainWorkspaceAllowances(app.db, { limit: 100 });
    const [cleared] =
      await shared.admin`select fold_error from opengeni_private.usage_allowance_fold_state
      where workspace_id=${failing!.workspaceId}`;
    expect(cleared!.fold_error).toBeNull();
    const [counter] =
      await shared.admin`select used::int from opengeni_private.workspace_allowance_counters
      where workspace_id=${failing!.workspaceId} and subject_id=''`;
    expect(counter!.used).toBe(11);

    // A failure is also cleared when an edit or refund folds the queue.
    await applyCreditLedgerEntry(app.db, debitInput(failing!, 4));
    await shared.admin`update opengeni_private.usage_allowance_fold_state
      set fold_error='P0001',fold_failed_at=now() where workspace_id=${failing!.workspaceId}`;
    await foldUsageAllowances(shared.admin, failing!.workspaceId);
    const [afterEdit] =
      await shared.admin`select fold_error,fold_failed_at from opengeni_private.usage_allowance_fold_state
      where workspace_id=${failing!.workspaceId}`;
    expect(afterEdit).toEqual({ fold_error: null, fold_failed_at: null });
  });

  deadlineTest(
    "a queue spanning a period end is read exactly without writing, then folded into both periods",
    async (lead) => {
      const scope = await fixture(100, [["bought", 1_000]]);
      await applyCreditLedgerEntry(app.db, debitInput(scope, 10, true));
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      // The active window is an old month that ends a moment from now.
      const end = lead(1_500);
      await oldWindowEndingAt(scope, end);
      await applyCreditLedgerEntry(app.db, debitInput(scope, 80, true));
      await reach(end, 200);
      await applyCreditLedgerEntry(app.db, debitInput(scope, 300, true));
      // The 80 belongs to the old window and the 300 to the new one; the read
      // runs the fold in memory and writes nothing.
      expect(await pendingRows(scope.workspaceId)).toBe(2);
      expect(await rawUsage(scope)).toMatchObject({
        used: 300,
        includedUsed: 100,
        grantsUsed: 200,
        grantsRemaining: 800,
        members: [{ subjectId: scope.subjectId, used: 300 }],
      });
      expect(await checkWorkspaceAllowance(app.db, scope)).toBeNull();
      expect(await pendingRows(scope.workspaceId)).toBe(2);
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      expect(await pendingRows(scope.workspaceId)).toBe(0);
      expect(await rawUsage(scope)).toMatchObject({
        used: 300,
        includedUsed: 100,
        grantsUsed: 200,
        grantsRemaining: 800,
        members: [{ subjectId: scope.subjectId, used: 300 }],
      });
      const counters =
        await shared.admin`select period_key,subject_id,used::int,included_used::int,grants_used::int
      from opengeni_private.workspace_allowance_counters where workspace_id=${scope.workspaceId}
      order by period_key,subject_id`;
      const current = counters.find((row) => row.period_key !== "2000-01")!.period_key;
      expect([...counters]).toEqual([
        { period_key: "2000-01", subject_id: "", used: 90, included_used: 90, grants_used: 0 },
        {
          period_key: "2000-01",
          subject_id: scope.subjectId,
          used: 90,
          included_used: 0,
          grants_used: 0,
        },
        { period_key: current, subject_id: "", used: 300, included_used: 100, grants_used: 200 },
        {
          period_key: current,
          subject_id: scope.subjectId,
          used: 300,
          included_used: 0,
          grants_used: 0,
        },
      ]);
      const [closed] = await shared.admin`select closed_at=${end}::timestamptz as at_end
      from opengeni_private.workspace_allowance_periods
      where workspace_id=${scope.workspaceId} and period_key='2000-01'`;
      expect(closed!.at_end).toBe(true);
    },
  );

  test("concurrent checks propagate a failed pass even with the queue still pending", async () => {
    const scope = await fixture();
    await queueDirect(scope, 1);
    const failure = new Error("injected maintenance failure");
    const queued = await pendingRows(scope.workspaceId);
    await expect(
      concurrentChecks(scope, 6, 4, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await pendingRows(scope.workspaceId)).toBe(queued);
  });

  // Reads used to fold a queue that spans a grant expiry or a period end
  // under the workspace lock: rolled back (round 1) the queue never drained;
  // committed (round 2) a check refused inside its caller's transaction
  // still rolled it back and held the key the background pass needs.
  deadlineTest(
    "concurrent checks after a grant expires stay fast while the background pass drains the queue",
    async (lead) => {
      const scope = await fixture(1_000_000);
      await grantWorkspaceCredits(app.db, {
        ...scope,
        operationId: "expiring",
        credits: 1_000,
        expiresAt: lead(3_000).toISOString(),
      });
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      await queueDirect(scope, 40_000);
      const [grant] = await shared.admin`select extract(epoch from expires_at)*1000 as at
      from opengeni_private.workspace_allowance_grants where workspace_id=${scope.workspaceId}`;
      await reach(new Date(Number(grant!.at)), 200);
      const { pending } = await concurrentChecks(scope, 6, 4);
      expect(pending.at(-1)).toBe(0);
      expect(await rawUsage(scope)).toMatchObject({
        used: 40_000,
        includedUsed: 40_000,
        grantsUsed: 0,
        grantsRemaining: 0,
      });
    },
  );

  deadlineTest(
    "concurrent checks across a period end stay fast while the background pass drains the queue",
    async (lead) => {
      const scope = await fixture(1_000_000);
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      const end = lead(3_000);
      await oldWindowEndingAt(scope, end);
      await queueDirect(scope, 40_000);
      await reach(end, 200);
      await applyCreditLedgerEntry(app.db, debitInput(scope, 25));
      // The read across the period end takes no lock either: it finishes while
      // the test holds the workspace's allowance lock.
      expect(await pendingRows(scope.workspaceId)).toBe(40_001);
      const release = await holdFence(scope);
      try {
        expect(await withoutWaiting(rawUsage(scope))).toMatchObject({ used: 25, includedUsed: 25 });
        expect(await pendingRows(scope.workspaceId)).toBe(40_001);
      } finally {
        await release();
      }
      const { pending } = await concurrentChecks(scope, 6, 4);
      expect(pending.at(-1)).toBe(0);
      expect(await rawUsage(scope)).toMatchObject({ used: 25, includedUsed: 25 });
      const [old] =
        await shared.admin`select used::int from opengeni_private.workspace_allowance_counters
      where workspace_id=${scope.workspaceId} and period_key='2000-01' and subject_id=''`;
      expect(old!.used).toBe(40_000);
    },
  );

  deadlineTest(
    "a check refused inside its caller's transaction holds nothing the background pass needs",
    async (lead) => {
      const scope = await fixture(100);
      await grantWorkspaceCredits(app.db, {
        ...scope,
        operationId: "expiring",
        credits: 1_000,
        expiresAt: lead(3_000).toISOString(),
      });
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      await queueDirect(scope, 40_000);
      const [grant] = await shared.admin`select extract(epoch from expires_at)*1000 as at
      from opengeni_private.workspace_allowance_grants where workspace_id=${scope.workspaceId}`;
      await reach(new Date(Number(grant!.at)), 200);
      const rejected = new Error("admission refused");
      const drained: number[] = [];
      // As Send/Steer and prepaid image/video admission do: check inside a
      // larger transaction, keep it open, then throw on exhaustion.
      const outcome = withRlsContext(app.db, scope, async (tx) => {
        const refusal = await checkWorkspaceAllowance(tx, scope);
        expect(refusal?.code).toBe("allowance_exhausted");
        for (let pass = 0; pass < 6 && (drained.at(-1) ?? 1) > 0; pass += 1) {
          await withoutWaiting(maintainWorkspaceAllowances(app.db, { limit: 100 }));
          drained.push(await pendingRows(scope.workspaceId));
        }
        throw rejected;
      });
      await expect(outcome).rejects.toBe(rejected);
      expect(drained.at(-1)).toBe(0);
      expect(await pendingRows(scope.workspaceId)).toBe(0);
      // Rows settled before the expiry spent the grant.
      expect(await rawUsage(scope)).toMatchObject({
        used: 40_000,
        includedUsed: 100,
        grantsUsed: 1_000,
        grantsRemaining: 0,
      });
      expect((await checkWorkspaceAllowance(app.db, scope))?.code).toBe("allowance_exhausted");
    },
  );

  deadlineTest("a delayed fold keeps the roster a closed period's debits saw", async (lead) => {
    // Recorded on the period's snapshot before the window ends; the member
    // leaves after the end, before the fold.
    const scope = await fixture(1_000);
    const second = `user:lockfree:${crypto.randomUUID()}`;
    await addMember(scope, second);
    await applyCreditLedgerEntry(app.db, debitInput(scope, 10, true));
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    const end = lead(1_500);
    await oldWindowEndingAt(scope, end);
    const before = await snapshot(scope, "2000-01");
    expect(Object.keys(before.member_rules)).toContain(second);
    await applyCreditLedgerEntry(app.db, debitInput(scope, 20, true));
    await reach(end, 200);
    await shared.admin`delete from workspace_memberships
      where workspace_id=${scope.workspaceId} and subject_id=${second}`;
    await applyCreditLedgerEntry(app.db, debitInput(scope, 30, true));
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    expect(await snapshot(scope, "2000-01")).toEqual({ ...before, closed: true });
    const [current] =
      await shared.admin`select period_key from opengeni_private.workspace_allowance_periods
      where workspace_id=${scope.workspaceId} and period_key<>'2000-01'`;
    const now = await snapshot(scope, current!.period_key);
    expect(now.member_count).toBe(before.member_count - 1);
    expect(Object.keys(now.member_rules)).not.toContain(second);
  });

  deadlineTest(
    "a delayed fold keeps a roster that changed after the period's last capture",
    async (lead) => {
      // The member joins after the snapshot was taken, so the debit records the
      // roster itself; the member leaves after the end, before the fold.
      const scope = await fixture(1_000);
      await applyCreditLedgerEntry(app.db, debitInput(scope, 10, true));
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      const end = lead(1_500);
      await oldWindowEndingAt(scope, end);
      const alone = await snapshot(scope, "2000-01");
      const second = `user:lockfree:${crypto.randomUUID()}`;
      await addMember(scope, second);
      await applyCreditLedgerEntry(app.db, debitInput(scope, 20, true));
      await reach(end, 200);
      await shared.admin`delete from workspace_memberships
      where workspace_id=${scope.workspaceId} and subject_id=${second}`;
      await applyCreditLedgerEntry(app.db, debitInput(scope, 30, true));
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      const closed = await snapshot(scope, "2000-01");
      expect(closed.closed).toBe(true);
      expect(closed.member_count).toBe(alone.member_count + 1);
      expect(Object.keys(closed.member_rules).sort()).toEqual(
        [...Object.keys(alone.member_rules), second].sort(),
      );
    },
  );

  test("a fold right after the debit captures the same roster (control)", async () => {
    const scope = await fixture(1_000);
    const second = `user:lockfree:${crypto.randomUUID()}`;
    await addMember(scope, second);
    await applyCreditLedgerEntry(app.db, debitInput(scope, 10, true));
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    const [saved] =
      await shared.admin`select active_period_key from opengeni_private.workspace_usage_allowances
      where workspace_id=${scope.workspaceId}`;
    const captured = await snapshot(scope, saved!.active_period_key);
    expect(Object.keys(captured.member_rules)).toContain(second);
    expect(captured.member_count).toBe(Object.keys(captured.member_rules).length);
  });

  test("debits after a membership change store one roster per revision; superseded rosters are dropped", async () => {
    const scope = await fixture(1_000_000);
    // 60 more members: a roster copied onto each queued row would be kilobytes.
    await shared.admin`with personal as (
        insert into workspaces(id,account_id,name)
        select gen_random_uuid(),${scope.accountId},'Personal' from generate_series(1,60)
        returning id),
      members as (
        insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
        select ${scope.accountId},'user:lockfree:bulk:'||id,'member','active',id from personal
        returning subject_id)
      insert into workspace_memberships(account_id,workspace_id,subject_id)
      select ${scope.accountId},${scope.workspaceId},subject_id from members`;
    const second = `user:lockfree:${crypto.randomUUID()}`;
    await addMember(scope, second);
    for (let i = 0; i < 20; i += 1) await applyCreditLedgerEntry(app.db, debitInput(scope, 1));
    // Each queued row references the roster; none carries a copy.
    const [size] =
      await shared.admin`select count(*)::int as n,max(pg_column_size(q.*))::int as widest
      from opengeni_private.usage_allowance_pending q where q.workspace_id=${scope.workspaceId}`;
    expect(size!.n).toBe(20);
    expect(size!.widest).toBeLessThan(400);
    const rosters = async () =>
      await shared.admin`select revision::int,members from opengeni_private.usage_allowance_rosters
        where workspace_id=${scope.workspaceId} order by revision`;
    const [revision] =
      await shared.admin`select c.revision::int from opengeni_private.usage_allowance_membership_changes c
      where c.account_id=${scope.accountId}`;
    const first = await rosters();
    expect(first).toHaveLength(1);
    expect(first[0]!.revision).toBe(revision!.revision);
    expect(first[0]!.members).toContain(second);
    const [queued] =
      await shared.admin`select count(*)::int as n,count(distinct member_revision)::int as revisions,
        min(member_revision)::int as revision
      from opengeni_private.usage_allowance_pending where workspace_id=${scope.workspaceId}`;
    expect(queued).toEqual({ n: 20, revisions: 1, revision: revision!.revision });
    await shared.admin`delete from workspace_memberships
      where workspace_id=${scope.workspaceId} and subject_id=${second}`;
    await applyCreditLedgerEntry(app.db, debitInput(scope, 1));
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    // The earlier revision was superseded a moment ago: a debit still
    // committing may need it.
    expect((await rosters()).map((row) => row.revision)).toEqual([
      revision!.revision,
      revision!.revision + 1,
    ]);
    // An hour after the later revision's roster was written, it isn't.
    await ageRosters(scope);
    await applyCreditLedgerEntry(app.db, debitInput(scope, 1));
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    const last = await rosters();
    expect(last.map((row) => row.revision)).toEqual([revision!.revision + 1]);
    expect(last[0]!.members).not.toContain(second);
    expect(await rawUsage(scope)).toMatchObject({ used: 22 });
  });

  test("while the account's members change more often than hourly, a roster is dropped an hour after a later one", async () => {
    const scope = await fixture(1_000_000);
    const member = `user:lockfree:${crypto.randomUUID()}`;
    const revisions = async () =>
      (
        await shared.admin`select revision::int from opengeni_private.usage_allowance_rosters
          where workspace_id=${scope.workspaceId} order by revision`
      ).map((row) => row.revision as number);
    // A membership change, then a debit (which stores the new roster) and a fold.
    const churn = async (step: number) => {
      if (step === 0) await addMember(scope, member);
      else if (step % 2 === 1)
        await shared.admin`delete from workspace_memberships
          where workspace_id=${scope.workspaceId} and subject_id=${member}`;
      else
        await shared.admin`insert into workspace_memberships(account_id,workspace_id,subject_id)
          values(${scope.accountId},${scope.workspaceId},${member})`;
      await applyCreditLedgerEntry(app.db, debitInput(scope, 1));
      await foldUsageAllowances(shared.admin, scope.workspaceId);
    };
    for (let step = 0; step < 5; step += 1) await churn(step);
    const written = await revisions();
    // Every later roster is younger than an hour: a debit still committing
    // may need any of them.
    expect(written).toHaveLength(5);
    // Two hours pass, and the members change again (the account's latest
    // change is always recent).
    await ageRosters(scope);
    await churn(5);
    const kept = await revisions();
    expect(kept).toHaveLength(2);
    expect(kept[0]).toBe(written[4]!);
    expect(kept[1]!).toBeGreaterThan(written[4]!);
    expect(await rawUsage(scope)).toMatchObject({ used: 6 });
  });

  test("a workspace's rosters go with it, also after its queue has drained", async () => {
    const scope = await fixture(1_000);
    await applyCreditLedgerEntry(app.db, debitInput(scope, 1));
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    const left = async () => {
      const [row] = await shared.admin`select
          (select count(*)::int from opengeni_private.usage_allowance_rosters
            where workspace_id=${scope.workspaceId}) as rosters,
          (select count(*)::int from opengeni_private.usage_allowance_pending
            where workspace_id=${scope.workspaceId}) as queued`;
      return row;
    };
    expect(await left()).toEqual({ rosters: 1, queued: 0 });
    await shared.admin`delete from workspaces where id=${scope.workspaceId}`;
    await shared.admin`select maintain_usage_allowances(100, 100)`;
    expect(await left()).toEqual({ rosters: 0, queued: 0 });
  });

  test("a member removed after the last debit leaves no roster an hour later, with or without a policy", async () => {
    const scope = await fixture(1_000);
    // A second workspace of the account without an allowance policy.
    const bare: Scope = { ...scope, workspaceId: crypto.randomUUID() };
    await shared.admin`insert into workspaces(id,account_id,name) values(${bare.workspaceId},${scope.accountId},'No policy')`;
    const second = `user:lockfree:${crypto.randomUUID()}`;
    await addMember(scope, second);
    await shared.admin`insert into workspace_memberships(account_id,workspace_id,subject_id)
      values(${scope.accountId},${bare.workspaceId},${scope.subjectId}),(${scope.accountId},${bare.workspaceId},${second})`;
    for (const target of [scope, bare]) {
      await applyCreditLedgerEntry(app.db, debitInput(target, 1));
      await foldUsageAllowances(shared.admin, target.workspaceId);
    }
    const state = async () => {
      const [row] = await shared.admin`select
          count(*)::int as rosters,
          count(*) filter (where ${second}=any(members))::int as with_second,
          (select count(*)::int from opengeni_private.usage_allowance_pending q
            where q.account_id=${scope.accountId}) as queued
        from opengeni_private.usage_allowance_rosters where account_id=${scope.accountId}`;
      return row;
    };
    expect(await state()).toEqual({ rosters: 2, with_second: 2, queued: 0 });
    // Removing the member is the last thing that happens in the account.
    await shared.admin`delete from workspace_memberships
      where account_id=${scope.accountId} and subject_id=${second}`;
    // Within the hour a debit still committing may need the roster.
    await restartRosterSweep();
    for (let pass = 0; pass < 3; pass += 1) {
      await shared.admin`select maintain_usage_allowances(100, 100)`;
    }
    expect(await state()).toEqual({ rosters: 2, with_second: 2, queued: 0 });
    // Nothing else happens; an hour on, background passes drop both.
    await ageRosters(scope);
    await ageRosters(bare);
    for (let pass = 0; pass < 3; pass += 1) {
      await shared.admin`select maintain_usage_allowances(100, 100)`;
    }
    expect(await state()).toEqual({ rosters: 0, with_second: 0, queued: 0 });
    expect(await rawUsage(scope)).toMatchObject({ used: 1 });
    // The next debit stores the current members again.
    await applyCreditLedgerEntry(app.db, debitInput(scope, 1));
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    expect(await state()).toEqual({ rosters: 1, with_second: 0, queued: 0 });
    expect(await rawUsage(scope)).toMatchObject({ used: 2 });
  });

  test("a pass skips a roster round another pass holds, without waiting, and a later pass runs it", async () => {
    const scope = await fixture(1_000);
    // A workspace without a policy or queue: only the sweep marks its rosters.
    const bare: Scope = { ...scope, workspaceId: crypto.randomUUID() };
    await shared.admin`insert into workspaces(id,account_id,name) values(${bare.workspaceId},${scope.accountId},'No policy')`;
    const [live] = await shared.admin`select coalesce((select revision
      from opengeni_private.usage_allowance_membership_changes
      where data_schema='public' and account_id=${scope.accountId}),0)::int as revision`;
    expect(live!.revision).toBeGreaterThan(0);
    await shared.admin`insert into opengeni_private.usage_allowance_rosters
      (data_schema,workspace_id,account_id,revision,members)
      values('public',${bare.workspaceId},${scope.accountId},${live!.revision},'{}')`;
    await changeMembership(scope.accountId);
    const current = async () =>
      (
        await shared.admin`select count(*)::int as n from opengeni_private.usage_allowance_rosters
          where workspace_id=${bare.workspaceId} and superseded_at is null`
      )[0]!.n;
    await restartRosterSweep();
    const release = await hold(
      async (tx) =>
        await tx`select 1 from opengeni_private.usage_allowance_roster_sweeps where data_schema='public' for update`,
    );
    try {
      await shared.admin.begin(async (tx) => {
        await tx`set local lock_timeout = '2s'`;
        await tx`select maintain_usage_allowances(100, 100)`;
      });
      expect(await current()).toBe(1);
    } finally {
      await release();
    }
    await shared.admin`select maintain_usage_allowances(100, 100)`;
    expect(await current()).toBe(0);
  });

  test("a roster sweep passes over rosters other transactions hold and marks the rest in the same pass", async () => {
    const scope = await fixture(1_000);
    // A workspace without a policy or queue: only the sweep marks its rosters.
    const bare: Scope = { ...scope, workspaceId: crypto.randomUUID() };
    await shared.admin`insert into workspaces(id,account_id,name) values(${bare.workspaceId},${scope.accountId},'No policy')`;
    const [live] = await shared.admin`select coalesce((select revision
      from opengeni_private.usage_allowance_membership_changes
      where data_schema='public' and account_id=${scope.accountId}),0)::int as revision`;
    expect(live!.revision).toBeGreaterThan(0);
    await shared.admin`insert into opengeni_private.usage_allowance_rosters
        (data_schema,workspace_id,account_id,revision,members)
      select 'public',${bare.workspaceId},${scope.accountId},${live!.revision},'{}'
      from generate_series(1,2000)`;
    await changeMembership(scope.accountId);
    // Only these rosters are behind.
    await shared.admin`update opengeni_private.usage_allowance_rosters r set superseded_at=clock_timestamp()
      from opengeni_private.usage_allowance_membership_changes c
      where c.data_schema=r.data_schema and c.account_id=r.account_id and r.workspace_id<>${bare.workspaceId}
        and r.data_schema='public' and r.superseded_at is null and r.revision<c.revision`;
    // Other transactions hold the 1,000 behind rosters an unordered read
    // finds first (round 20's sweep marked only those).
    const first = await shared.admin`select r.id from opengeni_private.usage_allowance_rosters r
      join opengeni_private.usage_allowance_membership_changes c
        on c.data_schema='public' and c.account_id=r.account_id
      where r.data_schema='public' and r.superseded_at is null and r.revision<c.revision
      limit 1000`;
    const held = first.map((row) => String(row.id));
    expect(held).toHaveLength(1_000);
    const current = async () => {
      const [row] = await shared.admin`select count(*)::int as current,
          count(*) filter (where id=any(${held}::bigint[]))::int as held
        from opengeni_private.usage_allowance_rosters
        where workspace_id=${bare.workspaceId} and superseded_at is null`;
      return row;
    };
    await restartRosterSweep();
    const release = await hold(
      async (tx) =>
        await tx`select 1 from opengeni_private.usage_allowance_rosters
          where id=any(${held}::bigint[]) for update`,
    );
    try {
      await shared.admin`select maintain_usage_allowances(100, 100)`;
      expect(await current()).toEqual({ current: 1_000, held: 1_000 });
      // A full batch: the next pass is due at once, finds only held rosters,
      // and looks again a few seconds later rather than a minute.
      await shared.admin`select maintain_usage_allowances(100, 100)`;
      expect(await current()).toEqual({ current: 1_000, held: 1_000 });
      const [timer] = await shared.admin`select next_at>clock_timestamp() as later,
          next_at<=clock_timestamp()+interval '5 seconds' as soon
        from opengeni_private.usage_allowance_roster_sweeps where data_schema='public'`;
      expect(timer).toEqual({ later: true, soon: true });
    } finally {
      await release();
    }
    await restartRosterSweep();
    await shared.admin`select maintain_usage_allowances(100, 100)`;
    expect(await current()).toEqual({ current: 0, held: 0 });
  });

  test("a roster sweep moves on past accounts whose rosters are held and keeps their signals until they are marked", async () => {
    // 1,500 accounts first in account order, each with a roster behind that
    // another transaction holds, then 500 with a roster behind that nobody
    // holds. A sweep that checked the first 1,000 signalled accounts every
    // pass would not reach the 500 while the holds last.
    const accounts = Array.from({ length: 2_000 }, () => crypto.randomUUID()).sort();
    const held = accounts.slice(0, 1_500);
    try {
      await shared.admin.begin(async (tx) => {
        // Rosters of workspaces that are not there: only the sweep reads them.
        await tx`set local session_replication_role = replica`;
        await tx`insert into opengeni_private.usage_allowance_rosters
            (data_schema,workspace_id,account_id,revision,members)
          select 'public',gen_random_uuid(),account,1,'{}' from unnest(${accounts}::uuid[]) account`;
      });
      // One membership change of each account: one signal each.
      await shared.admin`insert into opengeni_private.usage_allowance_membership_changes
          (data_schema,account_id,revision)
        select 'public',account,2 from unnest(${accounts}::uuid[]) account`;
      const state = async () => {
        const [row] = await shared.admin`select
            (select count(*) from opengeni_private.usage_allowance_rosters
              where account_id=any(${held}::uuid[]) and superseded_at is null)::int as "heldBehind",
            (select count(*) from opengeni_private.usage_allowance_roster_signals
              where account_id=any(${held}::uuid[]))::int as "heldSignals",
            (select count(*) from opengeni_private.usage_allowance_rosters
              where account_id=any(${accounts}::uuid[]) and not account_id=any(${held}::uuid[])
                and superseded_at is null)::int as "freeBehind",
            (select count(*) from opengeni_private.usage_allowance_roster_signals
              where account_id=any(${accounts}::uuid[]) and not account_id=any(${held}::uuid[]))::int as "freeSignals"`;
        return row;
      };
      expect(await state()).toEqual({
        heldBehind: 1_500,
        heldSignals: 1_500,
        freeBehind: 500,
        freeSignals: 500,
      });
      const release = await hold(
        async (tx) =>
          await tx`select 1 from opengeni_private.usage_allowance_rosters
            where account_id=any(${held}::uuid[]) for update`,
      );
      try {
        for (let pass = 0; pass < 3; pass += 1) {
          await restartRosterSweep();
          await shared.admin`select maintain_usage_allowances(100, 100)`;
        }
        // The free accounts are marked and their signals gone; the held ones
        // keep their signals, so they are marked once the holds end.
        expect(await state()).toEqual({
          heldBehind: 1_500,
          heldSignals: 1_500,
          freeBehind: 0,
          freeSignals: 0,
        });
      } finally {
        await release();
      }
      for (let pass = 0; pass < 3; pass += 1) {
        await restartRosterSweep();
        await shared.admin`select maintain_usage_allowances(100, 100)`;
      }
      expect(await state()).toEqual({
        heldBehind: 0,
        heldSignals: 0,
        freeBehind: 0,
        freeSignals: 0,
      });
    } finally {
      await shared.admin`delete from opengeni_private.usage_allowance_rosters where account_id=any(${accounts}::uuid[])`;
      await shared.admin`delete from opengeni_private.usage_allowance_roster_signals where account_id=any(${accounts}::uuid[])`;
      await shared.admin`delete from opengeni_private.usage_allowance_membership_changes where account_id=any(${accounts}::uuid[])`;
    }
  });

  test("a roster sweep pass reads its batch of signalled accounts, not the backlog, so a backlog drains in linear time whatever the statistics say", async () => {
    // 20,000 accounts with a membership change and no rosters (most
    // signals), in random order: round 23 read every signal in each pass.
    const accounts = Array.from({ length: 20_000 }, () => crypto.randomUUID());
    // Reads of the signals and their indexes only: the rest of the pass (its
    // folds and the due check from 1990) is not what this test is about.
    const tables = ["opengeni_private.usage_allowance_roster_signals"];
    const emptied = Array.from({ length: 2_000 }, () => crypto.randomUUID());
    const oldSnapshot = { release: () => {}, held: Promise.resolve() as Promise<unknown> };
    try {
      // As after a burst that a pass cleared and VACUUM then found empty: the
      // signal table's pages are recorded as holding no rows (and stay so,
      // with autovacuum off here), so its statistics say the backlog below
      // is empty. Plans made from them read it by sequential scan.
      await shared.admin`alter table opengeni_private.usage_allowance_roster_signals set (autovacuum_enabled=false)`;
      await shared.admin`insert into opengeni_private.usage_allowance_membership_changes
          (data_schema,account_id,revision)
        select 'public',account,2 from unnest(${emptied}::uuid[]) account`;
      await shared.admin`delete from opengeni_private.usage_allowance_roster_signals where account_id=any(${emptied}::uuid[])`;
      await shared.admin`delete from opengeni_private.usage_allowance_membership_changes where account_id=any(${emptied}::uuid[])`;
      await shared.admin`vacuum (truncate false) opengeni_private.usage_allowance_roster_signals`;
      const [stale] =
        await shared.admin`select reltuples::int as rows, relpages::int as pages from pg_class
        where oid='opengeni_private.usage_allowance_roster_signals'::regclass`;
      expect(stale!.rows).toBeLessThan(100);
      expect(stale!.pages).toBeGreaterThanOrEqual(10);
      await shared.admin`insert into opengeni_private.usage_allowance_membership_changes
          (data_schema,account_id,revision)
        select 'public',account,2 from unnest(${accounts}::uuid[]) account`;
      // An older snapshot stays open through the drain, as a long query's
      // would, so no scan can mark the deleted signals' index entries dead: a
      // pass that scanned from the first account read all of this lap's.
      const taken = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      oldSnapshot.release = () => done.resolve();
      oldSnapshot.held = shared.admin.begin("isolation level repeatable read", async (tx) => {
        await tx`select 1 from opengeni_private.usage_allowance_roster_signals limit 1`;
        taken.resolve();
        await done.promise;
      });
      await Promise.race([taken.promise, oldSnapshot.held]);
      const left = async () =>
        (
          await shared.admin`select count(*)::int as n from opengeni_private.usage_allowance_roster_signals
            where account_id=any(${accounts}::uuid[])`
        )[0]!.n;
      const perPass: number[] = [];
      // Start the lap at the first account. The pass that ends a lap reads
      // the index entries of the signals deleted earlier in it (once a lap),
      // so where another test left the cursor would otherwise decide which
      // pass reads them.
      await shared.admin`update opengeni_private.usage_allowance_roster_sweeps set after_account=null`;
      for (let pass = 0; pass < 30 && (await left()) > 0; pass += 1) {
        await restartRosterSweep();
        perPass.push(
          await shared.admin.begin(async (tx) => {
            const t = tx as unknown as typeof shared.admin;
            const settings = () =>
              t`select current_setting('enable_seqscan') as seq, current_setting('enable_bitmapscan') as bitmap`;
            const [original] = await settings();
            const before = await tuplesRead(t, tables);
            await t`select maintain_usage_allowances(100, 100)`;
            const read = (await tuplesRead(t, tables)) - before;
            const [restored] = await settings();
            expect(restored).toEqual(original);
            return read;
          }),
        );
      }
      expect(await left()).toBe(0);
      console.info(
        `roster sweep drain of 20,000 signals: ${perPass.length} passes, at most ${Math.max(...perPass)} signal rows read in one`,
      );
      // About 1,000 accounts a pass (other tests' signals may add a pass).
      expect(perPass.length).toBeLessThanOrEqual(21);
      // Each pass reads its 1,000 accounts' signals a few times (the window,
      // the clearing's lookup and the delete); round 23 read every signal
      // left in each pass; with the statistics above, a pass that planned
      // from them read every signal left; with the snapshot, one that looked
      // for signals from the first account read 1,000 more each pass.
      expect(Math.max(...perPass)).toBeLessThan(8_000);
      expect(perPass.reduce((sum, read) => sum + read, 0)).toBeLessThan(150_000);
    } finally {
      oldSnapshot.release();
      await oldSnapshot.held;
      await shared.admin`alter table opengeni_private.usage_allowance_roster_signals reset (autovacuum_enabled)`;
      await shared.admin`delete from opengeni_private.usage_allowance_roster_signals where account_id=any(${emptied}::uuid[])`;
      await shared.admin`delete from opengeni_private.usage_allowance_membership_changes where account_id=any(${emptied}::uuid[])`;
      await shared.admin`delete from opengeni_private.usage_allowance_roster_signals where account_id=any(${accounts}::uuid[])`;
      await shared.admin`delete from opengeni_private.usage_allowance_membership_changes where account_id=any(${accounts}::uuid[])`;
    }
  });

  test("a due roster sweep reads no roster without a membership change, and only the changed account's with one", async () => {
    const scope = await fixture(1_000);
    const bare: Scope = { ...scope, workspaceId: crypto.randomUUID() };
    await shared.admin`insert into workspaces(id,account_id,name) values(${bare.workspaceId},${scope.accountId},'No policy')`;
    const other = await fixture(1_000);
    const otherBare: Scope = { ...other, workspaceId: crypto.randomUUID() };
    await shared.admin`insert into workspaces(id,account_id,name) values(${otherBare.workspaceId},${other.accountId},'No policy')`;
    const sweptRead = () =>
      shared.admin.begin(async (tx) => {
        const t = tx as unknown as typeof shared.admin;
        const before = await rosterReads(t);
        await t`select maintain_usage_allowances(100, 100)`;
        return (await rosterReads(t)) - before;
      });
    try {
      // Earlier membership changes are checked by these passes.
      await restartRosterSweep();
      for (let pass = 0; pass < 3; pass += 1) {
        await shared.admin`select maintain_usage_allowances(100, 100)`;
      }
      const [live] = await shared.admin`select coalesce((select revision
        from opengeni_private.usage_allowance_membership_changes
        where data_schema='public' and account_id=${scope.accountId}),0)::int as revision`;
      await shared.admin`insert into opengeni_private.usage_allowance_rosters
          (data_schema,workspace_id,account_id,revision,members)
        select 'public',${bare.workspaceId},${scope.accountId},${live!.revision},'{}'
        from generate_series(1,10000)`;
      // With statistics, as in production (without them the due-roster
      // cleanup may scan the table, whatever the sweep does).
      await shared.admin`analyze opengeni_private.usage_allowance_rosters`;
      // Each pass a new look: round 20 read every current roster on the
      // first due pass of a connection, and again every minute.
      for (let pass = 0; pass < 3; pass += 1) {
        await restartRosterSweep();
        // Due rosters of idle workspaces left by earlier tests may be read.
        expect(await sweptRead()).toBeLessThan(1_000);
      }
      // Another account's change: the pass marks that account's roster and
      // looks up only its rosters (round 21's first version read the table).
      const [otherLive] = await shared.admin`select revision::int as revision
        from opengeni_private.usage_allowance_membership_changes
        where data_schema='public' and account_id=${other.accountId}`;
      const [behind] = await shared.admin`insert into opengeni_private.usage_allowance_rosters
          (data_schema,workspace_id,account_id,revision,members)
        values('public',${otherBare.workspaceId},${other.accountId},${otherLive!.revision},'{}')
        returning id`;
      await changeMembership(other.accountId);
      await restartRosterSweep();
      expect(await sweptRead()).toBeLessThan(1_000);
      const [marked] = await shared.admin`select superseded_at is not null as marked
        from opengeni_private.usage_allowance_rosters where id=${behind!.id}`;
      expect(marked!.marked).toBe(true);
    } finally {
      await shared.admin`delete from workspaces where id in (${bare.workspaceId},${otherBare.workspaceId})`;
    }
  });

  test("cleaning up after 3,600 recent membership revisions takes one linear pass", async () => {
    // A bulk member sync: one roster per revision within the hour, none due.
    const scope = await fixture(1_000);
    const rosters = 3_600;
    await shared.admin`insert into opengeni_private.usage_allowance_rosters
        (data_schema,workspace_id,account_id,revision,members,created_at)
      select 'public',${scope.workspaceId},${scope.accountId},revision,
        array(select 'user:bulk:'||member from generate_series(1,20) member),
        now()-interval '50 minutes'+revision*interval '0.5 seconds'
      from generate_series(1,${rosters}::int) revision`;
    await shared.admin`update opengeni_private.usage_allowance_membership_changes
      set revision=${rosters + 1} where account_id=${scope.accountId}`;
    const timed = async () => {
      const started = performance.now();
      const read = await shared.admin.begin(async (tx) => {
        const t = tx as unknown as typeof shared.admin;
        const before = await tuplesRead(t, ["opengeni_private.usage_allowance_rosters"]);
        await t`select usage_allowance_prune_rosters(${scope.accountId}::uuid,${scope.workspaceId}::uuid)`;
        return (await tuplesRead(t, ["opengeni_private.usage_allowance_rosters"])) - before;
      });
      return { ms: performance.now() - started, read };
    };
    const first = await timed();
    const again = await timed();
    console.info(
      `roster cleanup over ${rosters} rosters: ${first.ms.toFixed(0)} ms (${first.read} rows read), then ${again.ms.toFixed(0)} ms (${again.read})`,
    );
    // One linear pass: a few reads per roster (a pass per roster would read
    // millions). Counted, not timed, so a loaded machine cannot fail it.
    expect(Math.max(first.read, again.read)).toBeLessThan(BOUND_PER_ROSTER * rosters);
    // Every roster is younger than an hour: a debit still committing may need it.
    const [kept] =
      await shared.admin`select count(*)::int as n from opengeni_private.usage_allowance_rosters
      where workspace_id=${scope.workspaceId}`;
    expect(kept!.n).toBe(rosters);
  });

  test("dropping expired rosters reads a large queue once", async () => {
    // 100,000 queued rows (none referencing the rosters) and 1,000 expired
    // rosters, with too little work_mem to hash the queue's rows.
    const scope = await fixture(1_000);
    await queueDirect(scope, 100_000);
    await shared.admin`insert into opengeni_private.usage_allowance_rosters
        (data_schema,workspace_id,account_id,revision,members,created_at,superseded_at)
      select 'public',${scope.workspaceId},${scope.accountId},revision,array['user:expired'],
        '2000-01-01','2000-01-01'
      from generate_series(1,1000) revision`;
    // As autovacuum would: the planner knows the queue is large.
    await shared.admin`analyze opengeni_private.usage_allowance_pending`;
    try {
      const started = performance.now();
      const read = await shared.admin.begin(async (tx) => {
        await tx`set local work_mem='64kB'`;
        const t = tx as unknown as typeof shared.admin;
        const before = await queueReads(t);
        await tx`select usage_allowance_prune_rosters(${scope.accountId}::uuid,${scope.workspaceId}::uuid)`;
        return (await queueReads(t)) - before;
      });
      const elapsed = performance.now() - started;
      console.info(
        `expired roster cleanup over a 100,000-row queue: ${elapsed.toFixed(0)} ms, ${read} queue rows read`,
      );
      // The queue once (a pass per roster would read it 1,000 times). Counted,
      // not timed, so a loaded machine cannot fail it.
      expect(read).toBeLessThan(2 * 100_000);
      const [left] =
        await shared.admin`select count(*)::int as n from opengeni_private.usage_allowance_rosters
        where workspace_id=${scope.workspaceId}`;
      expect(left!.n).toBe(0);
    } finally {
      await shared.admin`delete from opengeni_private.usage_allowance_pending
        where workspace_id=${scope.workspaceId}`;
    }
  });

  test("a busy workspace with many due rosters does not keep the others from being cleaned up", async () => {
    const busy = await fixture(1_000);
    const other = await fixture(1_000);
    const due = async (scope: Scope, at: string, count: number) =>
      await shared.admin`insert into opengeni_private.usage_allowance_rosters
          (data_schema,workspace_id,account_id,revision,members,created_at,superseded_at)
        select 'public',${scope.workspaceId},${scope.accountId},revision,array['user:expired'],
          ${at}::timestamptz,${at}::timestamptz
        from generate_series(1,${count}::int) revision`;
    const left = async (scope: Scope) => {
      const [row] =
        await shared.admin`select count(*)::int as n from opengeni_private.usage_allowance_rosters
        where workspace_id=${scope.workspaceId}`;
      return row!.n as number;
    };
    // The busy workspace's rosters are due first, and outnumber the pass's limit.
    await due(busy, "2000-01-01", 5);
    await due(other, "2000-01-02", 1);
    const release = await holdFence(busy);
    try {
      await shared.admin`select maintain_usage_allowances(3, 100)`;
      expect(await left(other)).toBe(0);
      expect(await left(busy)).toBe(5);
    } finally {
      await release();
    }
    await shared.admin`select maintain_usage_allowances(3, 100)`;
    expect(await left(busy)).toBe(0);
  });

  test("a read of an earlier period leaves a queue it cannot affect alone, and takes no fence", async () => {
    // Debits queued in the current window, then a grant with credit left
    // expires: a current read replays them, an earlier period is unaffected.
    const scope = await fixture(100);
    await grantWorkspaceCredits(app.db, {
      ...scope,
      operationId: "expiring",
      credits: 500,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    for (let i = 0; i < 3; i += 1) await applyCreditLedgerEntry(app.db, debitInput(scope, 200));
    await shared.admin`update opengeni_private.workspace_allowance_grants set expires_at=clock_timestamp()
      where workspace_id=${scope.workspaceId} and operation_id='expiring'`;
    expect(await pendingRows(scope.workspaceId)).toBe(3);
    const release = await holdFence(scope);
    try {
      const old = await within(5_000, periodUsage(scope, "2000-01"));
      expect(old).toMatchObject({ used: 0, period: { start: null, end: null } });
      expect(await pendingRows(scope.workspaceId)).toBe(3);
      // The current read replays the expiry without the fence too.
      expect(await within(5_000, rawUsage(scope))).toMatchObject({
        used: 600,
        includedUsed: 100,
        grantsUsed: 500,
        grantsRemaining: 0,
      });
    } finally {
      await release();
    }
    expect(await pendingRows(scope.workspaceId)).toBe(3);
  });

  deadlineTest(
    "a read of an earlier period whose rows are still queued reads what the fold leaves, without folding",
    async (lead) => {
      // A member is in the workspace when the period's last debit settles and
      // leaves after the period ends, before anything folds.
      const scope = await fixture(1_000);
      const second = `user:lockfree:${crypto.randomUUID()}`;
      await addMember(scope, second);
      await applyCreditLedgerEntry(app.db, debitInput(scope, 10, true));
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      const end = lead(1_500);
      await oldWindowEndingAt(scope, end);
      await applyCreditLedgerEntry(app.db, debitInput(scope, 20, true));
      await reach(end, 200);
      await shared.admin`delete from workspace_memberships
      where workspace_id=${scope.workspaceId} and subject_id=${second}`;
      await applyCreditLedgerEntry(app.db, debitInput(scope, 30, true));
      expect(await pendingRows(scope.workspaceId)).toBe(2);
      const release = await holdFence(scope);
      let replayed: Record<string, unknown>;
      try {
        replayed = await within(5_000, periodUsage(scope, "2000-01"));
      } finally {
        await release();
      }
      expect(await pendingRows(scope.workspaceId)).toBe(2);
      expect(replayed).toMatchObject({ used: 30, memberCount: 2 });
      expect((replayed.members as Array<{ subjectId: string }>).map((m) => m.subjectId)).toContain(
        second,
      );
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      expect(await periodUsage(scope, "2000-01")).toEqual(replayed);
    },
  );

  test("unbilled usage settling while an edit turns list-price accounting on counts once the edit commits", async () => {
    for (const [from, to, counted] of [
      ["ignore", "list_price", 100],
      ["list_price", "ignore", 0],
    ] as const) {
      const scope = await fixture(1_000);
      await setWorkspaceAllowance(app.db, {
        ...scope,
        includedCredits: 1_000,
        period: "monthly",
        unbilledUsage: from,
        expectedVersion: 1,
      });
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      const edited = Promise.withResolvers<void>();
      const commitEdit = Promise.withResolvers<void>();
      const edit = withRlsContext(app.db, scope, async (tx) => {
        await setWorkspaceAllowance(tx, {
          ...scope,
          includedCredits: 1_000,
          period: "monthly",
          unbilledUsage: to,
          expectedVersion: 2,
        });
        edited.resolve();
        await commitEdit.promise;
      });
      edit.catch(edited.reject);
      await edited.promise;
      // The usage settles while the edit is open and commits after it, as a
      // writer that waited for the edit's lock did.
      const commitUsage = await hold(async (tx) => {
        await within(
          5_000,
          tx`select count_unbilled_allowance_usage(${scope.accountId}::uuid,${scope.workspaceId}::uuid,
            ${scope.subjectId},100,'public')`,
        );
      });
      commitEdit.resolve();
      await edit;
      await commitUsage();
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      expect({ to, usage: await rawUsage(scope) }).toMatchObject({
        to,
        usage: {
          used: counted,
          includedUsed: counted,
          members: [{ subjectId: scope.subjectId, used: counted }],
        },
      });
    }
  });

  // Round 9: a queued row counts no earlier than the commit of an edit it
  // raced, as main's trigger counted after waiting for the edit's lock. The
  // check's replay before the fold reads what the fold then leaves.
  deadlineTest(
    "usage that settles while a grant is open across its expiry never spends it",
    async (lead) => {
      // Main: a grant committed after its expiry gives the waiting usage
      // nothing; one committed before it gives what it has; usage in flight
      // across an expiry with no edit open counts at its settlement and spends it.
      for (const [grantCommits, spent] of [
        ["after its expiry", 0],
        ["before its expiry", 100],
        ["before the usage settles", 100],
      ] as const) {
        const scope = await fixture(1);
        const expiresAt = lead(grantCommits === "before its expiry" ? 60_000 : 1_500);
        const grant = (db: AppDb) =>
          grantWorkspaceCredits(db, {
            ...scope,
            operationId: "expiring",
            credits: 100,
            expiresAt: expiresAt.toISOString(),
          });
        let commitGrant = async () => {};
        if (grantCommits === "before the usage settles") await grant(app.db);
        else commitGrant = await holdApp(scope, grant);
        const commitUsage = await holdUsage(scope, 101);
        if (grantCommits !== "before its expiry") await reach(expiresAt);
        await commitGrant();
        await commitUsage();
        if (grantCommits === "before its expiry") await inTime(expiresAt);
        const expected = { used: 101, includedUsed: 1, grantsUsed: spent, grantsRemaining: 0 };
        const read = await rawUsage(scope);
        await foldUsageAllowances(shared.admin, scope.workspaceId);
        expect({ grantCommits, read, folded: await rawUsage(scope) }).toMatchObject({
          grantCommits,
          read: expected,
          folded: expected,
        });
      }
    },
  );

  deadlineTest(
    "usage that raced a grant, both committing before its expiry, keeps spending it however late the first fold",
    async (lead) => {
      // Main: the usage waited for the grant's lock and counted right after
      // its commit, while the grant was valid.
      const scope = await fixture(1);
      const stamp = async () => {
        const [row] = await shared.admin`select edit_xid::text as xid, edit_committed_at as at
        from opengeni_private.usage_allowance_fold_state where workspace_id=${scope.workspaceId}`;
        return row as { xid: string | null; at: Date | null };
      };
      // A rolled-back edit stamps nothing and leaves the last edit as it was.
      const before = await stamp();
      await expect(
        withRlsContext(app.db, scope, async (tx) => {
          await setWorkspaceAllowance(tx, {
            ...scope,
            includedCredits: 1,
            period: "monthly",
            unbilledUsage: "list_price",
            expectedVersion: 1,
          });
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
      expect(await stamp()).toEqual(before);
      const expiresAt = lead(2_000);
      const commitGrant = await holdApp(scope, (tx) =>
        grantWorkspaceCredits(tx, {
          ...scope,
          operationId: "expiring",
          credits: 100,
          expiresAt: expiresAt.toISOString(),
        }),
      );
      const commitUsage = await holdUsage(scope, 101);
      const committing = Date.now();
      await commitGrant();
      const committed = Date.now();
      await commitUsage();
      // The edit stamped its own commit, before any fold.
      const edit = await stamp();
      expect(edit.xid).not.toBeNull();
      expect(edit.at).not.toBeNull();
      expect(edit.at!.getTime()).toBeGreaterThanOrEqual(committing - 5);
      expect(edit.at!.getTime()).toBeLessThanOrEqual(committed + 5);
      const expected = { used: 101, includedUsed: 1, grantsUsed: 100, grantsRemaining: 0 };
      const beforeExpiry = await rawUsage(scope);
      await reach(expiresAt);
      const afterExpiry = await rawUsage(scope);
      expect(await pendingRows(scope.workspaceId)).toBe(1);
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      expect({ beforeExpiry, afterExpiry, folded: await rawUsage(scope) }).toMatchObject({
        beforeExpiry: expected,
        afterExpiry: { used: 101, includedUsed: 1, grantsUsed: 100 },
        folded: { used: 101, includedUsed: 1, grantsUsed: 100 },
      });
    },
  );

  deadlineTest(
    "usage that settles while a refund restores credit to a grant expiring before the refund commits does not spend it",
    async (lead) => {
      const scope = await fixture(1);
      const expiresAt = lead(2_000);
      await grantWorkspaceCredits(app.db, {
        ...scope,
        operationId: "expiring",
        credits: 100,
        expiresAt: expiresAt.toISOString(),
      });
      const operationId = crypto.randomUUID();
      await shared.admin`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
        source_type,source_id,idempotency_key)
      values (${scope.accountId},${scope.workspaceId},'video_generation_debit',-50,
        'video_generation_operation',${operationId},${`credit:video_generation_debit:${operationId}`})`;
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      expect(await rawUsage(scope)).toMatchObject({
        used: 50,
        includedUsed: 1,
        grantsUsed: 49,
        grantsRemaining: 51,
      });
      const commitRefund = await holdApp(scope, async (tx) => {
        await tx.execute(sql`insert into credit_ledger_entries (account_id,workspace_id,type,
          amount_micros,source_type,source_id,idempotency_key)
        values (${scope.accountId},${scope.workspaceId},'video_generation_refund',50,
          'video_generation_operation',${operationId},${`credit:video_generation_refund:${operationId}`})`);
      });
      const commitUsage = await holdUsage(scope, 60);
      await reach(expiresAt);
      await commitRefund();
      await commitUsage();
      // Main: the usage waited for the refund and counted after the grant expired.
      const expected = { used: 60, includedUsed: 1, grantsUsed: 0, grantsRemaining: 0 };
      const read = await rawUsage(scope);
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      expect({ read, folded: await rawUsage(scope) }).toMatchObject({
        read: expected,
        folded: expected,
      });
    },
  );

  deadlineTest(
    "usage committing between two edits of one transaction counts after that transaction commits",
    async (lead) => {
      // Two video refunds in one transaction (video-generation.ts), or a refund
      // and a grant: the second edit folds while the first is uncommitted. The
      // usage did not see the first edit, so, as when it waited for the edit's
      // lock on main, it counts after the commit, when the grant has expired.
      for (const second of ["refund", "grant", "rolled back"] as const) {
        const scope = await fixture(1);
        const expiresAt = lead(2_500);
        await grantWorkspaceCredits(app.db, {
          ...scope,
          operationId: "expiring",
          credits: 100,
          expiresAt: expiresAt.toISOString(),
        });
        const videos = [
          { operationId: crypto.randomUUID(), credits: 50 },
          { operationId: crypto.randomUUID(), credits: 10 },
        ] as const;
        for (const { operationId, credits } of videos) {
          await shared.admin`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
            source_type,source_id,idempotency_key)
          values (${scope.accountId},${scope.workspaceId},'video_generation_debit',${-credits},
            'video_generation_operation',${operationId},${`credit:video_generation_debit:${operationId}`})`;
        }
        await foldUsageAllowances(shared.admin, scope.workspaceId);
        expect(await rawUsage(scope)).toMatchObject({
          used: 60,
          includedUsed: 1,
          grantsUsed: 59,
          grantsRemaining: 41,
        });
        const refund = async (tx: AppDb, video: (typeof videos)[number]) =>
          await tx.execute(sql`insert into credit_ledger_entries (account_id,workspace_id,type,
            amount_micros,source_type,source_id,idempotency_key)
          values (${scope.accountId},${scope.workspaceId},'video_generation_refund',${video.credits},
            'video_generation_operation',${video.operationId},
            ${`credit:video_generation_refund:${video.operationId}`})`);
        const firstEdit = Promise.withResolvers<void>();
        const usageCommitted = Promise.withResolvers<void>();
        const secondEdit = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const edits = withRlsContext(app.db, scope, async (tx) => {
          await refund(tx, videos[0]);
          firstEdit.resolve();
          await usageCommitted.promise;
          if (second === "grant") {
            await grantWorkspaceCredits(tx, { ...scope, operationId: "second", credits: 1 });
          } else await refund(tx, videos[1]);
          secondEdit.resolve();
          await release.promise;
          if (second === "rolled back") throw new Error("rolled back");
        });
        const outcome = edits.then(
          () => "committed",
          (error: Error) => error.message,
        );
        void outcome.then(() => {
          firstEdit.reject(new Error("ended early"));
          secondEdit.reject(new Error("ended early"));
        });
        // Ends the edits' transaction, also when the attempt stops early.
        const endEdits = async () => {
          openHolds.delete(endEdits);
          usageCommitted.resolve();
          release.resolve();
          await outcome;
        };
        openHolds.add(endEdits);
        await firstEdit.promise;
        const commitUsage = await holdUsage(scope, 60);
        await commitUsage();
        usageCommitted.resolve();
        await secondEdit.promise;
        if (second !== "rolled back") await reach(expiresAt);
        await endEdits();
        // After a rollback the usage counts before the expiry, so all of it,
        // the rollback included, had to happen before.
        if (second === "rolled back") await inTime(expiresAt);
        expect(await outcome).toBe(second === "rolled back" ? "rolled back" : "committed");
        // Main: the usage waited for the edits and counted after the grant
        // expired; after a rollback it counted then, before the expiry.
        const expected = {
          refund: { used: 60, includedUsed: 1, grantsUsed: 0, grantsRemaining: 0 },
          grant: { used: 70, includedUsed: 1, grantsUsed: 11, grantsRemaining: 0 },
          "rolled back": { used: 120, includedUsed: 1, grantsUsed: 100, grantsRemaining: 0 },
        }[second];
        const read = await rawUsage(scope);
        await foldUsageAllowances(shared.admin, scope.workspaceId);
        expect({ second, read, folded: await rawUsage(scope) }).toMatchObject({
          second,
          read: expected,
          folded: expected,
        });
      }
    },
  );

  deadlineTest(
    "usage committing while a second edit of one transaction reads the queue is never folded by that edit",
    async (lead) => {
      // The second edit's fold reads the first queued row that missed the
      // transaction's own first edit, and the rows it takes. Usage committing
      // between those two reads must not be taken. A queue of dead rows makes
      // the reads long, and another connection holding the second refund's
      // ledger key (without triggers) holds that refund just before its fold,
      // so the usage commits while the fold is reading. The usage settles
      // and commits in one statement after the refund is released: a
      // settlement already open when the refund starts is one it waits for
      // (up to 500 ms), so it would always commit before the fold reads.
      // Where the reads fall after the release varies, so the usage starts
      // after a sweep of delays, one workspace each; each workspace's steps
      // must end before its own grant expires (a workspace that ran late is
      // set aside and its delay tried again on a new one with twice the
      // lead), and the transactions stay open until every grant has expired.
      // The dead rows are vacuumed afterwards, so later tests don't walk them.
      const side = postgres(shared.adminUrl, { max: 3, onnotice: () => undefined });
      const raced: Array<{
        delay: number;
        scope: Scope;
        release: () => Promise<void>;
        inTime: boolean;
      }> = [];
      const delays = [0, 5, 10, 20];
      let lastExpiry = Date.now();
      /** One workspace; false if its steps ran past its grant expiry. */
      const trial = async (delay: number, times: number) => {
        const scope = await fixture(1);
        const expiresAt = lead(3_000 * times);
        lastExpiry = Math.max(lastExpiry, expiresAt.getTime());
        await grantWorkspaceCredits(app.db, {
          ...scope,
          operationId: "expiring",
          credits: 100,
          expiresAt: expiresAt.toISOString(),
        });
        const videos = [crypto.randomUUID(), crypto.randomUUID()];
        for (const [index, operationId] of videos.entries()) {
          await shared.admin`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
              source_type,source_id,idempotency_key)
            values (${scope.accountId},${scope.workspaceId},'video_generation_debit',${index === 0 ? -50 : -10},
              'video_generation_operation',${operationId},${`credit:video_generation_debit:${operationId}`})`;
        }
        await foldUsageAllowances(shared.admin, scope.workspaceId);
        const refund = async (tx: AppDb, index: number) =>
          await tx.execute(sql`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
              source_type,source_id,idempotency_key)
            values (${scope.accountId},${scope.workspaceId},'video_generation_refund',${index === 0 ? 50 : 10},
              'video_generation_operation',${videos[index]!},${`credit:video_generation_refund:${videos[index]!}`})`);
        const firstEdit = Promise.withResolvers<{ pid: number }>();
        const go = Promise.withResolvers<void>();
        const secondEdit = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const edits = withRlsContext(app.db, scope, async (tx) => {
          await refund(tx, 0);
          const rows = await tx.execute(sql`select pg_backend_pid() as pid`);
          firstEdit.resolve((rows as unknown as Array<{ pid: number }>)[0]!);
          await go.promise;
          await refund(tx, 1);
          secondEdit.resolve();
          await release.promise;
        });
        edits.catch((error: unknown) => {
          firstEdit.reject(error);
          secondEdit.reject(error);
        });
        const holdRelease = Promise.withResolvers<void>();
        const entry = {
          delay,
          scope,
          // Also when the trial stopped early: the holder rolls back, so
          // the second refund can run, and the edits commit.
          release: async () => {
            holdRelease.resolve();
            go.resolve();
            release.resolve();
            await edits;
          },
          inTime: false,
        };
        raced.push(entry);
        const edit = await firstEdit.promise;
        // Dead rows the fold's reads walk: deleted after the transaction
        // began, so no reader may skip them yet.
        const [span] = await shared.admin`with added as (
            insert into opengeni_private.usage_allowance_pending
              (data_schema,account_id,workspace_id,kind,amount,settled_at,transaction_at)
            select 'public',${scope.accountId},${scope.workspaceId},'debit',1,now(),now()
            from generate_series(1, 100000) returning id)
          select min(id)::text as low, max(id)::text as high from added`;
        await shared.admin`delete from opengeni_private.usage_allowance_pending
          where workspace_id=${scope.workspaceId} and id between ${span!.low} and ${span!.high}`;
        const holding = Promise.withResolvers<void>();
        const holder = side
          .begin(async (tx) => {
            await tx`set local session_replication_role = replica`;
            await tx`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
                source_type,source_id,idempotency_key)
              values (${scope.accountId},${scope.workspaceId},'video_generation_refund',10,
                'video_generation_operation',${videos[1]!},${`credit:video_generation_refund:${videos[1]!}`})`;
            holding.resolve();
            await holdRelease.promise;
            throw new Error("release");
          })
          .catch(() => undefined);
        await holding.promise;
        go.resolve();
        for (;;) {
          const [state] =
            await side`select wait_event_type from pg_stat_activity where pid=${edit.pid}`;
          if (state?.wait_event_type === "Lock") break;
          await Bun.sleep(2);
        }
        holdRelease.resolve();
        await holder;
        if (delay > 0) await Bun.sleep(delay);
        await side`select count_unbilled_allowance_usage(${scope.accountId}::uuid,${scope.workspaceId}::uuid,
            ${scope.subjectId},60,'public')`;
        await secondEdit.promise;
        // This workspace's usage and second edit had to come before its
        // own grant expiry, not only the last workspace's.
        entry.inTime = await stillBefore(expiresAt);
        return entry.inTime;
      };
      try {
        for (const delay of delays) {
          for (let times = 1; !(await trial(delay, times)); times *= 2) {
            if (times >= 8)
              throw new RanPastDeadline(`the workspace with delay ${delay} kept running late`);
          }
        }
        await reach(new Date(lastExpiry));
        for (const { release } of raced) await release();
      } finally {
        await Promise.allSettled(raced.map(async ({ release }) => await release()));
        await side.end();
        await shared.admin`vacuum opengeni_private.usage_allowance_pending`;
      }
      const expected = { used: 60, includedUsed: 1, grantsUsed: 0, grantsRemaining: 0 };
      const totals = ({ used, includedUsed, grantsUsed, grantsRemaining }: RawUsage) => ({
        used,
        includedUsed,
        grantsUsed,
        grantsRemaining,
      });
      const outcomes = [];
      for (const { delay, scope, inTime: counted } of raced) {
        const read = totals(await rawUsage(scope));
        await foldUsageAllowances(shared.admin, scope.workspaceId);
        if (counted) outcomes.push({ delay, read, folded: totals(await rawUsage(scope)) });
      }
      expect(outcomes).toEqual(
        delays.map((delay) => ({ delay, read: expected, folded: expected })),
      );
    },
    300_000,
  );

  test("a refund of a debit still queued behind its own transaction's earlier edit cancels it", async () => {
    const scope = await fixture(1_000);
    const operationId = crypto.randomUUID();
    const granted = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const edits = withRlsContext(app.db, scope, async (tx) => {
      await grantWorkspaceCredits(tx, { ...scope, operationId: "first-edit", credits: 10 });
      granted.resolve();
      await queued.promise;
      // The fold before this refund leaves the debit queued: it did not see
      // the grant.
      await tx.execute(sql`insert into credit_ledger_entries (account_id,workspace_id,type,
          amount_micros,source_type,source_id,idempotency_key)
        values (${scope.accountId},${scope.workspaceId},'video_generation_refund',30,
          'video_generation_operation',${operationId},${`credit:video_generation_refund:${operationId}`})`);
    });
    edits.catch(granted.reject);
    await granted.promise;
    await shared.admin`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
        source_type,source_id,idempotency_key)
      values (${scope.accountId},${scope.workspaceId},'video_generation_debit',-30,
        'video_generation_operation',${operationId},${`credit:video_generation_debit:${operationId}`})`;
    queued.resolve();
    await edits;
    const expected = { used: 0, includedUsed: 0, grantsUsed: 0, grantsRemaining: 10 };
    const read = await rawUsage(scope);
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    expect({
      read,
      folded: await rawUsage(scope),
      queued: await pendingRows(scope.workspaceId),
    }).toMatchObject({
      read: expected,
      folded: expected,
      queued: 0,
    });
  });

  deadlineTest(
    "usage that settles while an edit is open across a period end counts in the new period",
    async (lead) => {
      const scope = await fixture(1_000);
      const end = lead(1_500);
      await oldWindowEndingAt(scope, end);
      const commitGrant = await holdApp(scope, (tx) =>
        grantWorkspaceCredits(tx, { ...scope, operationId: "across-end", credits: 10 }),
      );
      const commitUsage = await holdUsage(scope, 40);
      await reach(end);
      await commitGrant();
      await commitUsage();
      // Main: the usage waited for the grant and counted after the period ended.
      const read = { current: await rawUsage(scope), old: await periodUsage(scope, "2000-01") };
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      const folded = { current: await rawUsage(scope), old: await periodUsage(scope, "2000-01") };
      const expected = { current: { used: 40, includedUsed: 40 }, old: { used: 0 } };
      expect({ read, folded }).toMatchObject({ read: expected, folded: expected });
    },
  );

  // Round 13: main's settling writer held the allowance lock until it
  // committed, so maintenance skipped the workspace and no write moved past
  // a boundary the settlement had settled before. A pass, or a fold of usage
  // settling later, must not either.
  deadlineTest(
    "usage settling before a grant expires, still open when a pass runs after it, spends the grant",
    async (lead) => {
      for (const later of [false, true]) {
        const scope = await fixture(1);
        const expiresAt = lead(1_500);
        await grantWorkspaceCredits(app.db, {
          ...scope,
          operationId: "expiring",
          credits: 100,
          expiresAt: expiresAt.toISOString(),
        });
        const commitUsage = await holdUsage(scope, 101);
        await reach(expiresAt);
        // With `later`, usage settling after the expiry commits and folds first.
        if (later) {
          await shared.admin`select count_unbilled_allowance_usage(${scope.accountId}::uuid,
          ${scope.workspaceId}::uuid,${scope.subjectId},5,'public')`;
        }
        // Nothing waits for the open settlement: passes, a fold, a debit, a check.
        await within(10_000, maintainWorkspaceAllowances(app.db, { limit: 100 }));
        await within(10_000, foldUsageAllowances(shared.admin, scope.workspaceId));
        await within(10_000, maintainWorkspaceAllowances(app.db, { limit: 100 }));
        await within(10_000, applyCreditLedgerEntry(app.db, debitInput(scope, 2)));
        await within(10_000, checkWorkspaceAllowance(app.db, scope));
        await commitUsage();
        const used = 101 + 2 + (later ? 5 : 0);
        const expected = { used, includedUsed: 1, grantsUsed: 100, grantsRemaining: 0 };
        const read = await rawUsage(scope);
        await foldUsageAllowances(shared.admin, scope.workspaceId);
        await maintainWorkspaceAllowances(app.db, { limit: 100 });
        expect({ later, read, folded: await rawUsage(scope) }).toMatchObject({
          later,
          read: expected,
          folded: expected,
        });
        expect(await pendingRows(scope.workspaceId)).toBe(0);
      }
    },
  );

  deadlineTest(
    "usage settling before a period ends, still open when a pass runs after it, counts in that period",
    async (lead) => {
      const scope = await fixture(1_000);
      const end = lead(1_500);
      await oldWindowEndingAt(scope, end);
      const commitUsage = await holdUsage(scope, 40);
      await reach(end);
      await within(10_000, maintainWorkspaceAllowances(app.db, { limit: 100 }));
      await within(10_000, foldUsageAllowances(shared.admin, scope.workspaceId));
      // The pass left the period open for the settlement.
      const closedWhileOpen = (await snapshot(scope, "2000-01")).closed;
      await commitUsage();
      const read = { current: await rawUsage(scope), old: await periodUsage(scope, "2000-01") };
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      await maintainWorkspaceAllowances(app.db, { limit: 100 });
      const folded = { current: await rawUsage(scope), old: await periodUsage(scope, "2000-01") };
      const expected = { current: { used: 0 }, old: { used: 40 } };
      expect({ closedWhileOpen, read, folded }).toMatchObject({
        closedWhileOpen: false,
        read: expected,
        folded: expected,
      });
      // Once it committed, the next pass closed the period.
      expect((await snapshot(scope, "2000-01")).closed).toBe(true);
    },
  );

  deadlineTest(
    "usage settling before a grant expires, committing while a pass folds, spends the grant",
    async (lead) => {
      const scope = await fixture(2);
      const expiresAt = lead(1_500);
      await grantWorkspaceCredits(app.db, {
        ...scope,
        operationId: "expiring",
        credits: 100,
        expiresAt: expiresAt.toISOString(),
      });
      await shared.admin`select count_unbilled_allowance_usage(${scope.accountId}::uuid,
      ${scope.workspaceId}::uuid,${scope.subjectId},1,'public')`;
      const commitUsage = await holdUsage(scope, 101);
      await reach(expiresAt);
      // The pass folds the committed row and, before it decides whether to
      // roll the workspace over, the open settlement commits. A recorded fold
      // failure keeps the pass's first stage off the workspace, so the fold
      // that clears it is the one inside the rollover stage; a trigger on that
      // clearing waits for the test.
      const key = 913_013;
      await shared.admin`update opengeni_private.usage_allowance_fold_state
      set fold_error='test hook',fold_failed_at=now() where workspace_id=${scope.workspaceId}`;
      await shared.admin
        .unsafe(`create or replace function public.lockfree_test_fold_hook() returns trigger
      language plpgsql as $$ begin perform pg_advisory_xact_lock_shared(${key}); return null; end $$`);
      await shared.admin.unsafe(`create trigger lockfree_test_fold_hook
      after update on opengeni_private.usage_allowance_fold_state for each row
      when (new.workspace_id='${scope.workspaceId}' and old.fold_error is not null and new.fold_error is null)
      execute function public.lockfree_test_fold_hook()`);
      const gate = await shared.admin.reserve();
      try {
        await gate`select pg_advisory_lock(${key})`;
        const pass = maintainWorkspaceAllowances(app.db, { limit: 100 });
        const deadline = Date.now() + 5_000;
        for (;;) {
          const [row] = await shared.admin`select count(*)::int as n from pg_locks
          where locktype='advisory' and not granted and objid=${key}`;
          if (row!.n > 0) break;
          if (Date.now() > deadline) throw new Error("the pass never reached the hook");
          await Bun.sleep(10);
        }
        await commitUsage();
        await gate`select pg_advisory_unlock(${key})`;
        await within(5_000, pass);
      } finally {
        gate.release();
        await shared.admin.unsafe(
          "drop trigger if exists lockfree_test_fold_hook on opengeni_private.usage_allowance_fold_state",
        );
        await shared.admin.unsafe("drop function if exists public.lockfree_test_fold_hook()");
      }
      // Main: the settling writer held the lock, so the pass skipped the
      // workspace and the usage counted before the expiry.
      const expected = { used: 102, includedUsed: 2, grantsUsed: 100, grantsRemaining: 0 };
      const read = await rawUsage(scope);
      await foldUsageAllowances(shared.admin, scope.workspaceId);
      await maintainWorkspaceAllowances(app.db, { limit: 100 });
      expect({ read, folded: await rawUsage(scope) }).toMatchObject({
        read: expected,
        folded: expected,
      });
      expect(await pendingRows(scope.workspaceId)).toBe(0);
    },
  );

  // Round 14: a workspace whose fold stops before its first row (a
  // settlement still open before a boundary its oldest visible row is past)
  // folds nothing; counted as folded, it used up a pass's limit, and the
  // workspaces after it stayed queued until that settlement ended.
  deadlineTest(
    "a workspace held back by an open settlement leaves a pass's limit to the others",
    async (lead) => {
      // Workspaces other tests left queued would be folded first.
      for (let i = 0; i < 5; i += 1) await shared.admin`select maintain_usage_allowances(100, 100)`;
      const held = await fixture(1);
      const expiresAt = lead(1_500);
      await grantWorkspaceCredits(app.db, {
        ...held,
        operationId: "expiring",
        credits: 100,
        expiresAt: expiresAt.toISOString(),
      });
      const commitUsage = await holdUsage(held, 101);
      await reach(expiresAt);
      // Committed after the expiry: the held workspace's oldest visible row.
      await shared.admin`select count_unbilled_allowance_usage(${held.accountId}::uuid,
      ${held.workspaceId}::uuid,${held.subjectId},5,'public')`;
      const healthy = await fixture(1_000);
      await applyCreditLedgerEntry(app.db, debitInput(healthy, 10));
      const others =
        await shared.admin`select count(*)::int as n from opengeni_private.usage_allowance_pending
      where workspace_id not in (${held.workspaceId},${healthy.workspaceId})`;
      expect(others[0]!.n).toBe(0);
      let passes = 0;
      try {
        for (; passes < 3; passes += 1) {
          await within(10_000, shared.admin`select maintain_usage_allowances(1, 100)`);
        }
        expect({
          healthy: await pendingRows(healthy.workspaceId),
          held: await pendingRows(held.workspaceId),
        }).toEqual({ healthy: 0, held: 1 });
      } finally {
        await commitUsage();
      }
      // Once the settlement commits, the held workspace folds too and keeps
      // the grant for the usage that settled before its expiry.
      await shared.admin`select maintain_usage_allowances(1, 100)`;
      expect({
        queued: await pendingRows(held.workspaceId),
        read: await rawUsage(held),
      }).toMatchObject({
        queued: 0,
        read: { used: 106, includedUsed: 1, grantsUsed: 100 },
      });
    },
  );

  // Round 16: a fold held back that way read its whole batch (up to 20,000
  // rows) before stopping at the first; it now tests that row alone. Round
  // 17: once the queue had planner statistics, that row's read walked the
  // primary key over every older queued row of the table.
  deadlineTest(
    "a fold held back by an open settlement reads one queued row, not its batch, with or without statistics",
    async (lead) => {
      // Older queued rows of another workspace, which a walk of the primary
      // key would read first.
      const other = await fixture(1_000_000);
      await queueDirect(other, 10_000);
      // Autovacuum must not analyze the queue during the case without statistics.
      await shared.admin`alter table opengeni_private.usage_allowance_pending set (autovacuum_enabled=false)`;
      const reads: Record<string, number> = {};
      try {
        for (const analyzed of [false, true]) {
          const held = await fixture(1);
          const expiresAt = lead(1_500);
          await grantWorkspaceCredits(app.db, {
            ...held,
            operationId: "expiring",
            credits: 100,
            expiresAt: expiresAt.toISOString(),
          });
          const commitUsage = await holdUsage(held, 101);
          try {
            await reach(expiresAt);
            await queueDirect(held, 2_000);
            if (analyzed) {
              await shared.admin`analyze opengeni_private.usage_allowance_pending`;
            } else {
              await shared.admin`delete from pg_statistic
              where starelid='opengeni_private.usage_allowance_pending'::regclass`;
              await shared.admin`update pg_class set reltuples=-1,relpages=0,relallvisible=0
              where oid='opengeni_private.usage_allowance_pending'::regclass`;
            }
            const { rows, read } = await shared.admin.begin(async (tx) => {
              await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${held.workspaceId}`}, 0))`;
              const before = await queueReads(tx as unknown as typeof shared.admin);
              const [fold] = await tx`select fold_usage_allowance_pending(${held.accountId}::uuid,
              ${held.workspaceId}::uuid, 20000) as n`;
              const foldRead = (await queueReads(tx as unknown as typeof shared.admin)) - before;
              return { rows: fold!.n as number, read: foldRead };
            });
            expect({ analyzed, rows, queued: await pendingRows(held.workspaceId) }).toEqual({
              analyzed,
              rows: 0,
              queued: 2_000,
            });
            reads[analyzed ? "analyzed" : "unanalyzed"] = read;
          } finally {
            await commitUsage();
          }
          await foldUsageAllowances(shared.admin, held.workspaceId);
          expect({
            analyzed,
            queued: await pendingRows(held.workspaceId),
            read: await rawUsage(held),
          }).toMatchObject({
            analyzed,
            queued: 0,
            read: { used: 2_101, includedUsed: 1, grantsUsed: 100 },
          });
        }
      } finally {
        await shared.admin`alter table opengeni_private.usage_allowance_pending reset (autovacuum_enabled)`;
        await foldUsageAllowances(shared.admin, other.workspaceId);
      }
      // Before round 16, the batch (2,000) or more; on round 16 after
      // ANALYZE, the 10,000 older rows of the other workspace and more.
      expect({
        unanalyzed: reads.unanalyzed! < 10,
        analyzed: reads.analyzed! < 10,
        reads,
      }).toMatchObject({ unanalyzed: true, analyzed: true });
    },
  );

  // Round 18: the pre-check filtered on the data schema in the scan, so a
  // workspace with nothing queued walked every later row of another data
  // schema sharing the database (maintenance folds due workspaces at a
  // grant expiry or period end, which usually have nothing queued).
  deadlineTest(
    "a fold at a boundary with nothing queued reads no other data schema's rows, with or without statistics",
    async (lead) => {
      const otherSchema = `lockfree_other_${crypto.randomUUID().slice(0, 8)}`;
      // Queued rows of another data schema at the end of the (workspace_id, id) order.
      await shared.admin`insert into opengeni_private.usage_allowance_pending
      (data_schema,account_id,workspace_id,kind,amount,settled_at,transaction_at)
      select ${otherSchema},gen_random_uuid(),'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,'debit',1,now(),now()
      from generate_series(1, 10000)`;
      await shared.admin`alter table opengeni_private.usage_allowance_pending set (autovacuum_enabled=false)`;
      const reads: Record<string, number> = {};
      try {
        for (const analyzed of [false, true]) {
          const due = await fixture(1);
          const expiresAt = lead(1_500);
          await grantWorkspaceCredits(app.db, {
            ...due,
            operationId: "expiring",
            credits: 100,
            expiresAt: expiresAt.toISOString(),
          });
          await reach(expiresAt);
          expect(await pendingRows(due.workspaceId)).toBe(0);
          if (analyzed) {
            await shared.admin`analyze opengeni_private.usage_allowance_pending`;
          } else {
            await shared.admin`delete from pg_statistic
            where starelid='opengeni_private.usage_allowance_pending'::regclass`;
            await shared.admin`update pg_class set reltuples=-1,relpages=0,relallvisible=0
            where oid='opengeni_private.usage_allowance_pending'::regclass`;
          }
          const { rows, read } = await shared.admin.begin(async (tx) => {
            await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${due.workspaceId}`}, 0))`;
            const before = await queueReads(tx as unknown as typeof shared.admin);
            const [fold] = await tx`select fold_usage_allowance_pending(${due.accountId}::uuid,
            ${due.workspaceId}::uuid, 20000) as n`;
            const foldRead = (await queueReads(tx as unknown as typeof shared.admin)) - before;
            return { rows: fold!.n as number, read: foldRead };
          });
          expect({ analyzed, rows }).toEqual({ analyzed, rows: 0 });
          reads[analyzed ? "analyzed" : "unanalyzed"] = read;
        }
      } finally {
        await shared.admin`alter table opengeni_private.usage_allowance_pending reset (autovacuum_enabled)`;
        await shared.admin`delete from opengeni_private.usage_allowance_pending where data_schema=${otherSchema}`;
      }
      // On round 17, the 10,000 rows of the other data schema.
      expect({
        unanalyzed: reads.unanalyzed! < 10,
        analyzed: reads.analyzed! < 10,
        reads,
      }).toMatchObject({ unanalyzed: true, analyzed: true });
    },
  );

  // Round 18: after a few folds in one session, the batch statement could
  // switch to a cached generic plan that walks the primary key over the
  // whole queue, so folding a workspace with nothing queued read every
  // queued row (the maintenance drain is many folds in one session).
  test("a fold in a session that switched to generic plans reads only its own workspace's rows", async () => {
    const busy = await fixture(1_000_000);
    const otherBusy = await fixture(1_000_000);
    const idle = await fixture(1_000_000);
    await queueDirect(busy, 4_000);
    await queueDirect(otherBusy, 4_000);
    await shared.admin`analyze opengeni_private.usage_allowance_pending`;
    // One backend, so the folds share its plan cache; generic plans from the
    // first execution, as a session switches to after five.
    const session = postgres(shared.adminUrl, { max: 1, onnotice: () => undefined });
    try {
      await session`set plan_cache_mode=force_generic_plan`;
      const fold = async (scope: Scope, limit: number) =>
        await session.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${scope.workspaceId}`}, 0))`;
          const before = await queueReads(tx as unknown as typeof shared.admin);
          const [row] = await tx`select fold_usage_allowance_pending(${scope.accountId}::uuid,
            ${scope.workspaceId}::uuid, ${limit}::int) as n`;
          const read = (await queueReads(tx as unknown as typeof shared.admin)) - before;
          return { rows: row!.n as number, read };
        });
      for (let i = 0; i < 6; i += 1) {
        expect((await fold(busy, 100)).rows).toBe(100);
      }
      const empty = await fold(idle, 20_000);
      expect({ rows: empty.rows, readFew: empty.read < 10, read: empty.read }).toMatchObject({
        rows: 0,
        readFew: true,
      });
    } finally {
      await session.end();
    }
    await foldUsageAllowances(shared.admin, busy.workspaceId);
    await foldUsageAllowances(shared.admin, otherBusy.workspaceId);
    expect([await pendingRows(busy.workspaceId), await pendingRows(otherBusy.workspaceId)]).toEqual(
      [0, 0],
    );
  });

  test("an edit waits for a settlement already open, so it counts before the edit", async () => {
    // The order the test needs: the grant, the settlement before the grant
    // expires, the edit after it while the settlement is still open, and the
    // settlement's commit while the edit polls for it. The edit polls for at
    // most 500 ms, so the settlement commits from its own backend the moment
    // it sees the edit polling: a client noticing the poll and sending the
    // commit could miss that window on a loaded machine. Without the poll the
    // edit finishes first, and the settlement fails instead of committing.
    const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const settleUntilEditPolls = (scope: Scope, expiresAt: Date) => {
      const tenancy = literal(`session-tenancy:${scope.workspaceId}`);
      return shared.admin.unsafe(`do $settle$
        declare
          key bigint := hashtextextended(${tenancy},0);
          deadline timestamptz := clock_timestamp()+interval '20 seconds';
        begin
          perform count_unbilled_allowance_usage(${literal(scope.accountId)}::uuid,
            ${literal(scope.workspaceId)}::uuid,${literal(scope.subjectId)},101,'public');
          if clock_timestamp()>=${literal(expiresAt.toISOString())}::timestamptz then
            raise exception 'settled after the expiry';
          end if;
          loop
            -- pg_stat_activity is a snapshot per transaction until cleared.
            perform pg_stat_clear_snapshot();
            -- The edit's own backend: in this database, holding this
            -- workspace's session-tenancy lock (which an allowance mutation
            -- takes before its command), and sleeping in the command's poll.
            exit when exists (select 1 from pg_stat_activity a
              where a.datname=current_database() and a.wait_event='PgSleep'
                and a.query like '%usage_allowance_command%' and a.pid<>pg_backend_pid()
                and exists (select 1 from pg_locks l where l.pid=a.pid and l.locktype='advisory'
                  and l.granted and l.database=(select oid from pg_database where datname=current_database())
                  and l.objsubid=1 and l.classid=((key>>32)&4294967295)::oid
                  and l.objid=(key&4294967295)::oid));
            if exists (select 1 from opengeni_private.workspace_allowance_grants
                where workspace_id=${literal(scope.workspaceId)}::uuid and operation_id='after-expiry') then
              raise exception 'the edit finished without waiting for the settlement';
            end if;
            if clock_timestamp()>deadline then
              raise exception 'the edit neither polled nor finished in 20 s';
            end if;
            perform pg_sleep(0.001);
          end loop;
          commit;
        end $settle$`);
    };
    // The grant expires a moment after it is made; if a loaded machine takes
    // longer than that to settle the usage, the scenario starts again with a
    // longer moment (the outcome is the same, only the setup was late).
    for (let lead = 1_500; ; lead *= 2) {
      const scope = await fixture(1);
      const expiresAt = new Date(Date.now() + lead);
      await grantWorkspaceCredits(app.db, {
        ...scope,
        operationId: "expiring",
        credits: 100,
        expiresAt: expiresAt.toISOString(),
      });
      const settling = settleUntilEditPolls(scope, expiresAt);
      const watch = { done: false };
      const settled = await within(
        30_000,
        Promise.race([
          settling.then(() => "committed"),
          (async () => {
            // Settled before the expiry and waiting for the edit.
            while (!watch.done) {
              const [waiting] = await shared.admin`select count(*)::int as n from pg_stat_activity
                where datname=current_database() and wait_event='PgSleep'
                  and query like ${`%count_unbilled_allowance_usage(${literal(scope.accountId)}%`}
                  and pid<>pg_backend_pid()`;
              if (waiting!.n > 0) return "open";
              await Bun.sleep(5);
            }
            return "stopped";
          })(),
        ]),
      )
        .catch((error: Error) => error.message)
        .finally(() => {
          watch.done = true;
        });
      if (settled === "settled after the expiry" && lead < 12_000) continue;
      expect(settled).toBe("open");
      await until(expiresAt);
      const editing = grantWorkspaceCredits(app.db, {
        ...scope,
        operationId: "after-expiry",
        credits: 5,
      });
      // The settlement committed while the edit was polling for it, and the
      // edit then finished.
      const [outcome, edited] = await Promise.allSettled([
        within(30_000, settling),
        within(30_000, editing),
      ]);
      expect(outcome).toEqual({ status: "fulfilled", value: expect.anything() });
      expect(edited.status).toBe("fulfilled");
      // Main: the grant waited for the settlement's lock, so the usage counted
      // at its settlement, before the expiry, and left the new grant alone.
      expect(await rawUsage(scope)).toMatchObject({
        used: 101,
        includedUsed: 1,
        grantsUsed: 100,
        grantsRemaining: 5,
      });
      return;
    }
  });

  test("whether a policy counts unbilled usage is one owner-only helper's decision", async () => {
    const [shape] = await shared.admin`select p.prosecdef as definer,p.provolatile as volatility,
        has_function_privilege('opengeni_app',p.oid,'EXECUTE') as runtime_execute
      from pg_proc p where p.oid='usage_allowance_counts_unbilled(uuid,uuid,jsonb)'::regprocedure`;
    expect(shape).toEqual({ definer: false, volatility: "s", runtime_execute: false });
    const cases: Array<[string | null, boolean]> = [
      [null, false],
      ["{}", false],
      ['{"unbilledUsage":null}', false],
      ['{"unbilledUsage":"ignore"}', false],
      ['{"unbilledUsage":"list_price"}', true],
      ['{"unbilledUsage":"LIST_PRICE"}', false],
      ['{"unbilledUsage":["list_price"]}', false],
      ['{"period":"monthly","includedCredits":100,"unbilledUsage":"list_price"}', true],
    ];
    for (const [config, counts] of cases) {
      const [row] = await shared.admin`select usage_allowance_counts_unbilled(
        ${crypto.randomUUID()}::uuid,${crypto.randomUUID()}::uuid,${config}::text::jsonb) as counts`;
      expect([config, row!.counts]).toEqual([config, counts]);
    }
  });

  test("a queue of only unbilled usage the policy ignores folds away without a failure", async () => {
    const scope = await fixture(1_000);
    await setWorkspaceAllowance(app.db, {
      ...scope,
      includedCredits: 1_000,
      period: "monthly",
      unbilledUsage: "ignore",
      expectedVersion: 1,
    });
    const unbilled = async () => {
      for (let i = 0; i < 3; i += 1) {
        await shared.admin`select count_unbilled_allowance_usage(${scope.accountId}::uuid,
          ${scope.workspaceId}::uuid,${scope.subjectId},10,'public')`;
      }
    };
    const state = async () => {
      const [row] = await shared.admin`select
          (select count(*)::int from opengeni_private.usage_allowance_pending
            where workspace_id=${scope.workspaceId}) as queued,
          (select fold_error from opengeni_private.usage_allowance_fold_state
            where workspace_id=${scope.workspaceId}) as error`;
      return row;
    };
    // Every path that folds: the background pass, an edit (a grant) and a direct fold.
    await unbilled();
    await shared.admin`select maintain_usage_allowances(100, 100)`;
    expect(await state()).toEqual({ queued: 0, error: null });
    await unbilled();
    await grantWorkspaceCredits(app.db, { ...scope, operationId: "after-ignored", credits: 5 });
    expect(await state()).toEqual({ queued: 0, error: null });
    await unbilled();
    await foldUsageAllowances(shared.admin, scope.workspaceId);
    expect(await state()).toEqual({ queued: 0, error: null });
    expect(await rawUsage(scope)).toMatchObject({ used: 0, grantsRemaining: 5 });
  });
});
