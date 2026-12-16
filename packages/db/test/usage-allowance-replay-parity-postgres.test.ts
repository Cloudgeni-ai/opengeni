import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireSharedTestDatabase,
  foldUsageAllowances,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import {
  bootstrapWorkspace,
  createDb,
  grantWorkspaceCredits,
  setWorkspaceAllowance,
  withRlsContext,
} from "../src/index";

// 2020: while queued rows span a grant expiry or a period end, usage and
// check replay the fold in memory (usage_allowance_read) instead of folding,
// and a read of the earlier period replays the fold's capture of it too.
// Random sequences of debits, video debits and refunds, unbilled usage,
// grants, policy edits, membership changes and folds run across a grant
// expiry and a period end on many workspaces at once. At random points, and
// after each phase, every read (usage with and without a member, check, and
// usage of the earlier period with and without a member) must equal the same
// read after folding the queue for real in the same transaction, field for
// field; the fold is then rolled back so the sequence goes on.
// At the expiry, a grant held open across it races debits and unbilled usage
// that settle while it is open and commit after it, so the rows count no
// earlier than the grant's commit (round 9).

setDefaultTimeout(240_000);
const SEEDS = Array.from({ length: 12 }, (_, index) => index + 1);
const TURN_MEMBER = "00000000-0000-4000-8000-000000000001";
const TURN_OUTSIDER = "00000000-0000-4000-8000-000000000002";

let shared: SharedTestDatabase;
let app: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("usage-allowance-replay-parity");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  app = createDb(shared.appUrl, { max: 24 });
}, 180_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
});

type Scope = { accountId: string; workspaceId: string; actorSubjectId: string; subjectId: string };
type Human = 0 | 1 | 2;
type Op =
  | { k: "debit"; amount: number; human: Human }
  | { k: "video"; amount: number; human: Human }
  | { k: "refund"; video: number }
  | { k: "unbilled"; amount: number; human: Human }
  | { k: "grant"; credits: number; expires: boolean }
  | { k: "set"; included: number; listPrice: boolean }
  | { k: "member" }
  | { k: "fold" }
  | { k: "parity" };
type Run = {
  seed: number;
  scope: Scope;
  version: number;
  grants: number;
  videos: Array<{ operationId: string; amount: number; refunded: boolean }>;
  /** A second member whom membership changes add and remove. */
  member: { subjectId: string; joined: boolean };
  /** Checkpoints whose reads replayed rows across a boundary. */
  replayed: number;
  /** Checkpoints whose read of the earlier period replayed rows queued in it. */
  historical: number;
  checkpoints: number;
  /**
   * No checkpoint starts (by the database clock) this close before a
   * boundary: the two reads must see one window.
   */
  quietUntil: number;
  /** The boundary still ahead, if any; a checkpoint must end before it. */
  boundary: number;
  /** A checkpoint ran into `boundary`; its reads were not compared, and the scenario starts over. */
  straddled: boolean;
};

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A phase of `length` operations; `folds` is the share of operations that fold the queue. */
function phase(next: () => number, length: number, folds: number): Op[] {
  const pick = (n: number) => Math.floor(next() * n);
  const ops: Op[] = [];
  for (let i = 0; i < length; i += 1) {
    const human = pick(3) as Human;
    const roll = next();
    if (roll < folds) {
      const which = next();
      if (which < 0.25) ops.push({ k: "fold" });
      else if (which < 0.45) ops.push({ k: "refund", video: pick(8) });
      else if (which < 0.65)
        ops.push({ k: "grant", credits: 10 + pick(120), expires: next() < 0.6 });
      else if (which < 0.8) ops.push({ k: "member" });
      else ops.push({ k: "set", included: 50 + pick(250), listPrice: next() < 0.7 });
    } else if (roll < folds + 0.4) ops.push({ k: "debit", amount: 1 + pick(60), human });
    else if (roll < folds + 0.55) ops.push({ k: "video", amount: 5 + pick(80), human });
    else if (roll < folds + 0.7) ops.push({ k: "unbilled", amount: 1 + pick(40), human });
    else ops.push({ k: "parity" });
  }
  return ops;
}

async function workspace(seed: number): Promise<Run> {
  const subjectId = `user:parity:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "allowance-replay-parity",
    accountExternalId: crypto.randomUUID(),
    accountName: "Replay parity",
    workspaceExternalSource: "allowance-replay-parity",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Replay parity",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const admin = shared.admin;
  const personalId = crypto.randomUUID();
  await admin`insert into workspaces(id,account_id,name) values(${personalId},${grant.accountId},'Personal')`;
  await admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
    values(${grant.accountId},${subjectId},'owner','active',${personalId})`;
  const memberId = `user:parity:member:${crypto.randomUUID()}`;
  const memberPersonalId = crypto.randomUUID();
  await admin`insert into workspaces(id,account_id,name) values(${memberPersonalId},${grant.accountId},'Personal')`;
  await admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
    values(${grant.accountId},${memberId},'member','active',${memberPersonalId})`;
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    actorSubjectId: subjectId,
    subjectId,
  };
  for (const [source, human] of [
    ["run:1", subjectId],
    ["run:2", "user:outsider"],
  ] as const) {
    await admin`insert into opengeni_private.usage_allowance_attribution_receipts
      (account_id,workspace_id,source_kind,source_id,attribution)
      values (${scope.accountId},${scope.workspaceId},'schedule',${source},
        ${admin.json({ kind: "human", initiatingHumanSubjectId: human })})`;
  }
  for (const [turn, human] of [
    [TURN_MEMBER, subjectId],
    [TURN_OUTSIDER, "user:outsider"],
  ] as const) {
    await admin`insert into opengeni_private.usage_allowance_attribution_receipts
      (account_id,workspace_id,source_kind,source_id,session_id,attribution)
      values (${scope.accountId},${scope.workspaceId},'turn',${turn},${crypto.randomUUID()},
        ${admin.json({ kind: "turn", turnId: turn, initiatingHumanSubjectId: human })})`;
  }
  const next = random(seed * 7919);
  await setWorkspaceAllowance(app.db, {
    ...scope,
    includedCredits: 50 + Math.floor(next() * 200),
    period: "monthly",
    unbilledUsage: next() < 0.7 ? "list_price" : "ignore",
    expectedVersion: 0,
  });
  const run: Run = {
    seed,
    scope,
    version: 1,
    grants: 0,
    videos: [],
    member: { subjectId: memberId, joined: false },
    replayed: 0,
    historical: 0,
    checkpoints: 0,
    quietUntil: 0,
    boundary: Number.POSITIVE_INFINITY,
    straddled: false,
  };
  await apply(run, { k: "grant", credits: 40 + Math.floor(next() * 80), expires: true });
  return run;
}

async function apply(run: Run, op: Op) {
  const admin = shared.admin;
  const { scope } = run;
  const humanId = (human: Human) =>
    human === 1 ? scope.subjectId : human === 2 ? "user:outsider" : null;
  switch (op.k) {
    case "debit": {
      await admin`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
          source_type,source_id,idempotency_key)
        values (${scope.accountId},${scope.workspaceId},'model_usage_debit',${-op.amount},
          ${op.human ? "scheduled_task_run" : "test"},${op.human ? `run:${op.human}` : crypto.randomUUID()},
          ${crypto.randomUUID()})`;
      return;
    }
    case "video": {
      const operationId = crypto.randomUUID();
      const metadata = op.human ? { turnId: op.human === 1 ? TURN_MEMBER : TURN_OUTSIDER } : {};
      await admin`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
          source_type,source_id,idempotency_key,metadata)
        values (${scope.accountId},${scope.workspaceId},'video_generation_debit',${-op.amount},
          'video_generation_operation',${operationId},${`credit:video_generation_debit:${operationId}`},
          ${admin.json(metadata)})`;
      run.videos.push({ operationId, amount: op.amount, refunded: false });
      return;
    }
    case "refund": {
      const video = run.videos[op.video % Math.max(1, run.videos.length)];
      if (!video || video.refunded) return;
      video.refunded = true;
      await withRlsContext(app.db, scope, async (tx) => {
        await tx.execute(sql`insert into credit_ledger_entries (account_id,workspace_id,type,
            amount_micros,source_type,source_id,idempotency_key)
          values (${scope.accountId},${scope.workspaceId},'video_generation_refund',${video.amount},
            'video_generation_operation',${video.operationId},
            ${`credit:video_generation_refund:${video.operationId}`})`);
      });
      return;
    }
    case "unbilled":
      await admin`select count_unbilled_allowance_usage(${scope.accountId}::uuid,${scope.workspaceId}::uuid,
        ${humanId(op.human)},${op.amount},'public')`;
      return;
    case "grant":
      // Expiring grants expire together at the expiry boundary.
      await grantWorkspaceCredits(app.db, {
        ...scope,
        operationId: `g${(run.grants += 1)}`,
        credits: op.credits,
        expiresAt: op.expires ? "2090-01-01T00:00:00Z" : null,
      });
      return;
    case "set":
      await setWorkspaceAllowance(app.db, {
        ...scope,
        includedCredits: op.included,
        period: "monthly",
        unbilledUsage: op.listPrice ? "list_price" : "ignore",
        expectedVersion: run.version,
      });
      run.version += 1;
      return;
    case "member":
      if (run.member.joined) {
        await admin`delete from workspace_memberships
          where workspace_id=${scope.workspaceId} and subject_id=${run.member.subjectId}`;
      } else {
        await admin`insert into workspace_memberships(account_id,workspace_id,subject_id)
          values(${scope.accountId},${scope.workspaceId},${run.member.subjectId})`;
      }
      run.member.joined = !run.member.joined;
      return;
    case "fold":
      await foldUsageAllowances(admin, scope.workspaceId);
      return;
    case "parity":
      if (Date.now() < run.quietUntil) await parity(run, { gated: true });
      return;
  }
}

const rollback = new Error("roll the fold back");

/**
 * Opens a grant expiring at `expiresAt` and holds it open, then settles a
 * debit and unbilled usage in a transaction of `racer` held open too. Returns
 * the commit: the grant first, then the usage.
 * With `editsTwice`, the usage commits at once and the grant's transaction
 * then grants again before it is held, so that second edit folds while the
 * first is uncommitted and must leave the usage queued.
 * With `commitsEarly`, both commit at once, before the expiry, and the usage
 * read right after is returned: reads after the expiry, before any fold,
 * must not change it.
 */
async function grantOpenAcross(
  run: Run,
  expiresAt: Date,
  racer: postgres.Sql,
  editsTwice: boolean,
  commitsEarly = false,
) {
  const { scope } = run;
  const opened = Promise.withResolvers<void>();
  const raced = Promise.withResolvers<void>();
  const edited = Promise.withResolvers<void>();
  const releaseGrant = Promise.withResolvers<void>();
  const grant = withRlsContext(app.db, scope, async (tx) => {
    await grantWorkspaceCredits(tx, {
      ...scope,
      operationId: `g${(run.grants += 1)}`,
      credits: 60,
      expiresAt: expiresAt.toISOString(),
    });
    opened.resolve();
    if (editsTwice) {
      await raced.promise;
      await grantWorkspaceCredits(tx, {
        ...scope,
        operationId: `g${(run.grants += 1)}`,
        credits: 5,
        expiresAt: null,
      });
      edited.resolve();
    }
    await releaseGrant.promise;
  });
  grant.catch((error: unknown) => {
    opened.reject(error);
    edited.reject(error);
  });
  await opened.promise;
  const settled = Promise.withResolvers<void>();
  const releaseUsage = Promise.withResolvers<void>();
  const usage = racer.begin(async (tx) => {
    await tx`select count_unbilled_allowance_usage(${scope.accountId}::uuid,${scope.workspaceId}::uuid,
      ${scope.subjectId},25,'public')`;
    await tx`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
        source_type,source_id,idempotency_key)
      values (${scope.accountId},${scope.workspaceId},'model_usage_debit',-30,'test',
        ${crypto.randomUUID()},${crypto.randomUUID()})`;
    settled.resolve();
    if (!editsTwice) await releaseUsage.promise;
  });
  usage.catch(settled.reject);
  await settled.promise;
  if (editsTwice) {
    await usage;
    raced.resolve();
    await edited.promise;
  }
  const commit = async () => {
    releaseGrant.resolve();
    await grant;
    releaseUsage.resolve();
    await usage;
  };
  if (!commitsEarly) return { commit, early: undefined };
  await commit();
  return { commit, early: { run, read: await usageRead(run) } };
}

/**
 * Grants credit expiring at `expiresAt`, then settles a debit larger than
 * the included credits in a transaction of `racer` held open across the
 * expiry. Returns the commit and what the usage read inside that
 * transaction, before the expiry: once it commits, after passes and folds
 * that ran past the expiry while it was open, the read must not change
 * (round 13; main's writer held the lock, so those passes skipped it).
 */
async function settlementOpenAcross(run: Run, expiresAt: Date, racer: postgres.Sql) {
  const { scope } = run;
  await grantWorkspaceCredits(app.db, {
    ...scope,
    operationId: `g${(run.grants += 1)}`,
    credits: 60,
    expiresAt: expiresAt.toISOString(),
  });
  const settled = Promise.withResolvers<ReturnType<typeof shapeRead>>();
  const release = Promise.withResolvers<void>();
  const usage = racer.begin(async (tx) => {
    await tx`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
        source_type,source_id,idempotency_key)
      values (${scope.accountId},${scope.workspaceId},'model_usage_debit',-5000,'test',
        ${crypto.randomUUID()},${crypto.randomUUID()})`;
    const [row] =
      await tx`select usage_allowance_read(${tx.json({ action: "usage", accountId: scope.accountId, workspaceId: scope.workspaceId })}::jsonb,
        ${scope.accountId}::uuid,${scope.workspaceId}::uuid) as r`;
    settled.resolve(shapeRead(row!.r as RawRead));
    await release.promise;
  });
  usage.catch(settled.reject);
  const inside = await settled.promise;
  return {
    run,
    inside,
    commit: async () => {
      release.resolve();
      await usage;
    },
  };
}

type RawRead = {
  used: number;
  includedUsed: number;
  grantsUsed: number;
  members: Array<{ subjectId: string; used: number }>;
};

function shapeRead(read: RawRead) {
  return {
    used: read.used,
    includedUsed: read.includedUsed,
    grantsUsed: read.grantsUsed,
    members: read.members.map(({ subjectId, used }) => ({ subjectId, used })),
  };
}

/**
 * What the workspace's usage read says was spent, without the lock (the
 * credit left on grants falls at their expiry by itself).
 */
async function usageRead(run: Run) {
  const { accountId, workspaceId } = run.scope;
  const [row] =
    await shared.admin`select usage_allowance_read(${shared.admin.json({ action: "usage", accountId, workspaceId })}::jsonb,
      ${accountId}::uuid,${workspaceId}::uuid) as r`;
  return shapeRead(row!.r as RawRead);
}

/**
 * Reads, folds and reads again in one rolled-back transaction, and compares.
 * `gated`: only if the database clock is still before `quietUntil` once the
 * transaction holds the lock. A checkpoint that ends at or after `boundary`
 * (a loaded machine) read both sides of it: it is not compared, and the run
 * is marked `straddled`.
 */
async function parity(run: Run, { gated = false }: { gated?: boolean } = {}) {
  const { accountId, workspaceId, subjectId } = run.scope;
  const inputs = [
    { action: "usage", subjectId },
    { action: "usage" },
    { action: "check", subjectId, limit: 1 },
    { action: "usage", period: "2000-01", subjectId },
    { action: "usage", period: "2000-01" },
  ];
  const before: unknown[] = [];
  const after: unknown[] = [];
  let queued = 0;
  let spans = false;
  let early = false;
  let skipped = false;
  await shared.admin
    .begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${workspaceId}`}, 0))`;
      if (gated && Number.isFinite(run.quietUntil)) {
        const [start] = await tx`select clock_timestamp()<${new Date(run.quietUntil)} as quiet`;
        if (!start!.quiet) {
          skipped = true;
          throw rollback;
        }
      }
      for (const input of inputs) {
        const [row] =
          await tx`select usage_allowance_read(${tx.json({ ...input, accountId, workspaceId })}::jsonb,
          ${accountId}::uuid,${workspaceId}::uuid) as r`;
        before.push(row!.r);
      }
      const [state] = await tx`select count(*)::int as n,
          bool_or(q.settled_at<coalesce(p.active_end_at,'infinity') and clock_timestamp()>=p.active_end_at) as period_end,
          bool_or(exists (select 1 from opengeni_private.workspace_allowance_grants g
            where g.workspace_id=q.workspace_id and g.remaining>0 and g.expires_at>q.settled_at
              and g.expires_at<=clock_timestamp())) as expiry
        from opengeni_private.usage_allowance_pending q
        join opengeni_private.workspace_usage_allowances p on p.workspace_id=q.workspace_id
        where q.workspace_id=${workspaceId}`;
      queued = state!.n;
      spans = Boolean(state!.period_end) || Boolean(state!.expiry);
      early = Boolean(state!.period_end);
      await tx`select fold_usage_allowance_pending(${accountId}::uuid,${workspaceId}::uuid,null)`;
      for (const input of inputs) {
        const [row] =
          await tx`select usage_allowance_read(${tx.json({ ...input, accountId, workspaceId })}::jsonb,
          ${accountId}::uuid,${workspaceId}::uuid) as r`;
        after.push(row!.r);
      }
      if (Number.isFinite(run.boundary)) {
        const [end] = await tx`select clock_timestamp()>=${new Date(run.boundary)} as late`;
        if (end!.late) {
          run.straddled = true;
          skipped = true;
        }
      }
      throw rollback;
    })
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
  if (skipped) return;
  run.checkpoints += 1;
  if (queued > 0 && spans) run.replayed += 1;
  if (queued > 0 && early) run.historical += 1;
  expect({ seed: run.seed, queued, reads: before }).toEqual({
    seed: run.seed,
    queued,
    reads: after,
  });
}

async function each(runs: Run[], work: (run: Run) => Promise<void>) {
  await Promise.all(runs.map(async (run) => await work(run)));
}

/**
 * Every workspace's checkpoint, ungated: each one must compare. (Passed to
 * `map` directly, `parity` once took the index as its gate, and 11 of 12
 * workspaces skipped these checkpoints.)
 */
async function checkEvery(runs: Run[]) {
  const before = runs.map((run) => run.checkpoints);
  await each(runs, async (run) => await parity(run));
  expect(
    runs.map((run, index) => ({ seed: run.seed, compared: run.checkpoints - before[index]! })),
  ).toEqual(runs.map((run) => ({ seed: run.seed, compared: 1 })));
}

/** Whether the clock is past `at`: the steps that had to precede it ran late. */
async function ranPast(at: Date) {
  const [row] = await shared.admin`select clock_timestamp()>=${at} as late`;
  return row!.late as boolean;
}

test("the check's in-memory replay reads exactly what the fold leaves, field for field (randomized)", async () => {
  // A loaded machine can run a phase's steps past the expiry or period end
  // they must precede; the scenario then starts over on new workspaces with
  // both twice as far off: at most 4 attempts, at 1, 2, 4 and 8 times each lead.
  for (let scale = 1; !(await replayScenario(scale)); scale *= 2) {
    if (scale >= 8) throw new Error("the steps before the expiry or period end kept running late");
  }
});

/**
 * False if a phase ran past the expiry or period end it had to precede;
 * what the abandoned workspaces queued is then folded.
 */
async function replayScenario(scale: number) {
  const runs = await Promise.all(SEEDS.map(async (seed) => await workspace(seed)));
  const abandon = async () => {
    for (const { scope } of runs) await foldUsageAllowances(shared.admin, scope.workspaceId);
    return false;
  };
  const plans = runs.map((run) => {
    const next = random(run.seed);
    return {
      beforeExpiry: phase(next, 14, 0.25),
      afterExpiry: phase(next, 12, 0.1),
      beforeEnd: phase(next, 10, 0.1),
      afterEnd: phase(next, 14, 0.1),
    };
  });
  const play = async (ops: (plan: (typeof plans)[number]) => Op[]) =>
    await each(runs, async (run) => {
      for (const op of ops(plans[runs.indexOf(run)]!)) await apply(run, op);
    });

  for (const run of runs) run.quietUntil = Number.POSITIVE_INFINITY;
  await play((plan) => plan.beforeExpiry);
  // Every grant granted to expire in 2090 expires now, after the first
  // phase's debits settled: unfolded debits must still spend them.
  const expiry = new Date(Date.now() + 1_500 * scale);
  for (const run of runs) {
    run.quietUntil = expiry.getTime() - 1_350 * scale;
    run.boundary = expiry.getTime();
  }
  await shared.admin`update opengeni_private.workspace_allowance_grants set expires_at=${expiry}
    where workspace_id in ${shared.admin(runs.map((run) => run.scope.workspaceId))}
      and expires_at='2090-01-01T00:00:00Z'`;
  // On every other workspace, a grant open across the expiry, with usage
  // settling while it is open (the grant folds the queue first, so the
  // others keep their queued rows across the expiry). Every race holds a
  // connection of its own until it commits. On every fourth, the usage
  // commits while the grant is open and the grant's transaction edits again.
  // On two of the others, both commit before the expiry: what they read then
  // stays what they read after it, however late the first fold.
  const racing = runs.filter((run) => run.seed % 2 === 0);
  // On three of the others, a settlement open across the expiry, while
  // passes and folds run after it (round 13).
  const open = runs.filter((run) => run.seed % 4 === 1);
  const racer = postgres(shared.adminUrl, {
    max: racing.length + open.length,
    onnotice: () => undefined,
  });
  const races = await Promise.all(
    racing.map((run) =>
      grantOpenAcross(run, expiry, racer, run.seed % 4 === 0, run.seed % 8 === 2),
    ),
  );
  const settlements = await Promise.all(
    open.map((run) => settlementOpenAcross(run, expiry, racer)),
  );
  if ((await ranPast(expiry)) || runs.some((run) => run.straddled)) {
    for (const { commit } of races) await commit();
    for (const { commit } of settlements) await commit();
    await racer.end();
    return await abandon();
  }
  await Bun.sleep(Math.max(0, expiry.getTime() - Date.now() + 100));
  for (const run of runs) run.boundary = Number.POSITIVE_INFINITY;
  for (let pass = 0; pass < 2; pass += 1) {
    await shared.admin`select maintain_usage_allowances(100, 100)`;
    for (const { run } of settlements)
      await foldUsageAllowances(shared.admin, run.scope.workspaceId);
  }
  for (const { commit } of races) await commit();
  for (const { commit } of settlements) await commit();
  await racer.end();
  // Each settlement spent the expiring credit it read before the expiry.
  expect(settlements.length).toBe(3);
  for (const { run, inside } of settlements) {
    expect(inside.grantsUsed).toBeGreaterThan(0);
    expect({ seed: run.seed, read: await usageRead(run) }).toEqual({
      seed: run.seed,
      read: inside,
    });
  }
  const committedEarly = races.flatMap(({ early }) => (early ? [early] : []));
  expect(committedEarly.length).toBeGreaterThanOrEqual(1);
  for (const { run, read } of committedEarly) {
    expect({ seed: run.seed, read: await usageRead(run) }).toEqual({ seed: run.seed, read });
  }
  // Each race held open across the expiry queued its debit and usage
  // without seeing the grant committed (the passes above folded the races
  // that committed before it).
  const heldOpen = racing.filter((run) => run.seed % 8 !== 2);
  const [raced] = await shared.admin`select count(*)::int as n
    from opengeni_private.usage_allowance_pending q
    join opengeni_private.usage_allowance_fold_state s on s.workspace_id=q.workspace_id
    where q.workspace_id in ${shared.admin(heldOpen.map((run) => run.scope.workspaceId))}
      and q.edit_xid is distinct from s.edit_xid`;
  expect(raced!.n).toBeGreaterThanOrEqual(heldOpen.length * 2);
  await checkEvery(runs);
  for (const run of runs) run.quietUntil = Number.POSITIVE_INFINITY;
  await play((plan) => plan.afterExpiry);
  await checkEvery(runs);

  // The active window becomes an old month that ends during the next phase;
  // queued rows stay queued, so they span it.
  const end = new Date(Date.now() + 2_500 * scale);
  for (const run of runs) {
    run.quietUntil = end.getTime() - 300 * scale;
    run.boundary = end.getTime();
  }
  await each(runs, async ({ scope }) => {
    const [saved] =
      await shared.admin`select active_period_key from opengeni_private.workspace_usage_allowances
      where workspace_id=${scope.workspaceId}`;
    await shared.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`usage-allowance:${scope.workspaceId}`}, 0))`;
      await tx`update opengeni_private.workspace_usage_allowances set active_period_key='2000-01',
        active_start_at='2000-01-01',active_end_at=${end} where workspace_id=${scope.workspaceId}`;
      await tx`update opengeni_private.workspace_allowance_periods set period_key='2000-01'
        where workspace_id=${scope.workspaceId} and period_key=${saved!.active_period_key}`;
      await tx`update opengeni_private.workspace_allowance_counters set period_key='2000-01'
        where workspace_id=${scope.workspaceId} and period_key=${saved!.active_period_key}`;
      // A video debited before the move is refunded against the moved counters.
      await tx`update opengeni_private.workspace_video_allowance_allocations set period_key='2000-01'
        where workspace_id=${scope.workspaceId} and period_key=${saved!.active_period_key}`;
      await tx`update opengeni_private.usage_allowance_fold_state set roster_period_key='2000-01'
        where workspace_id=${scope.workspaceId} and roster_period_key=${saved!.active_period_key}`;
    });
  });
  await play((plan) => plan.beforeEnd);
  if ((await ranPast(end)) || runs.some((run) => run.straddled)) return await abandon();
  await Bun.sleep(Math.max(0, end.getTime() - Date.now() + 100));
  for (const run of runs) {
    run.quietUntil = Number.POSITIVE_INFINITY;
    run.boundary = Number.POSITIVE_INFINITY;
  }
  await play((plan) => plan.afterEnd);
  await checkEvery(runs);

  const replayed = runs.reduce((sum, run) => sum + run.replayed, 0);
  const historical = runs.reduce((sum, run) => sum + run.historical, 0);
  const checkpoints = runs.reduce((sum, run) => sum + run.checkpoints, 0);
  // Most checkpoints read rows across a boundary, through the replay.
  expect(replayed).toBeGreaterThanOrEqual(SEEDS.length * 2);
  expect(checkpoints).toBeGreaterThan(replayed);
  // Reads of the earlier period replayed its queued rows too.
  expect(historical).toBeGreaterThanOrEqual(SEEDS.length);
  return true;
}
