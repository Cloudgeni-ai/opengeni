import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireOwnerMigratedTestDatabase,
  foldUsageAllowances,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createDb,
  grantWorkspaceCredits,
  maintainWorkspaceAllowances,
  setWorkspaceAllowance,
  withRlsContext,
  type DbClient,
} from "../src/index";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// 2020 queues allowance debits and folds them later. The same random
// sequences of debits, video debits and refunds, unbilled usage, grants,
// policy edits, grant expiry and a period rollover run through the previous
// triggers on one set of workspaces and, after 2020, through the queue with
// folds at random points on another. Every read in between and every
// counter, grant, video allocation, period and policy row afterwards must be
// the same. A transaction that counted a debit with the old trigger stays
// open across the migration (a rolling deploy).

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const SHIPPED = join(dirname(fileURLToPath(import.meta.url)), "../drizzle");
const SEEDS = [1, 2, 3, 4];

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let directory: string | null = null;
let shippedFiles: string[] = [];
let ours = -1;

async function linkThrough(last: number) {
  for (const file of shippedFiles.slice(0, last + 1)) {
    await symlink(join(SHIPPED, file), join(directory!, file)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
  }
}

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("migration-2020-allowance-lockfree");
  if (!owned) {
    if (requireRealDatabase) throw new Error("PostgreSQL fixture is unavailable");
    return;
  }
  directory = await mkdtemp(join(tmpdir(), "og-migration-2020-"));
  shippedFiles = (await readdir(SHIPPED)).filter((file) => file.endsWith(".sql")).sort();
  ours = shippedFiles.findIndex((file) => file.endsWith("_usage_allowance_lockfree_debits.sql"));
  if (ours < 0) throw new Error("the allowance queue migration is missing");
  await linkThrough(ours - 1);
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 8, rlsStrategy: "force" });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 120_000);

type Scope = { accountId: string; workspaceId: string; actorSubjectId: string; subjectId: string };

async function workspace(label: string): Promise<Scope> {
  const subjectId = `user:${label}:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "allowance-lockfree-migration",
    accountExternalId: crypto.randomUUID(),
    accountName: label,
    workspaceExternalSource: "allowance-lockfree-migration",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: label,
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const admin = owned!.admin;
  const personalId = crypto.randomUUID();
  await admin`insert into workspaces(id,account_id,name) values(${personalId},${grant.accountId},'Personal')`;
  await admin`insert into organization_memberships(account_id,subject_id,role,status,personal_workspace_id)
    values(${grant.accountId},${subjectId},'owner','active',${personalId})`;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    actorSubjectId: subjectId,
    subjectId,
  };
}

type Human = 0 | 1 | 2;
type Op =
  | { k: "debit"; amount: number; human: Human }
  | { k: "video"; amount: number; human: Human }
  | { k: "refund"; video: number }
  | { k: "unbilled"; amount: number; human: Human }
  | { k: "grant"; id: string; credits: number; expires: boolean }
  | { k: "set"; included: number; listPrice: boolean }
  | { k: "read"; action: "usage" | "check"; member: boolean }
  | { k: "fold" };
type Phase = Op[];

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

/** Three phases: before a grant expiry, before a period end, after it. */
function sequence(seed: number): Phase[] {
  const next = random(seed);
  const pick = (n: number) => Math.floor(next() * n);
  let videos = 0;
  let grants = 0;
  const phase = (length: number, first: Op[]): Phase => {
    const ops = [...first];
    for (let i = 0; i < length; i += 1) {
      const roll = next();
      const human = pick(3) as Human;
      if (roll < 0.3) ops.push({ k: "debit", amount: 1 + pick(60), human });
      else if (roll < 0.42) {
        ops.push({ k: "video", amount: 5 + pick(80), human });
        videos += 1;
      } else if (roll < 0.5 && videos > 0) ops.push({ k: "refund", video: pick(videos) });
      else if (roll < 0.6) ops.push({ k: "unbilled", amount: 1 + pick(40), human });
      else if (roll < 0.66)
        ops.push({
          k: "grant",
          id: `g${(grants += 1)}`,
          credits: 10 + pick(120),
          expires: next() < 0.5,
        });
      else if (roll < 0.7)
        ops.push({ k: "set", included: 50 + pick(250), listPrice: next() < 0.7 });
      else if (roll < 0.85)
        ops.push({ k: "read", action: next() < 0.5 ? "usage" : "check", member: next() < 0.5 });
      else ops.push({ k: "fold" });
    }
    return ops;
  };
  return [
    phase(30, [
      { k: "set", included: 100 + pick(100), listPrice: true },
      { k: "grant", id: "g0", credits: 60, expires: true },
    ]),
    phase(20, [{ k: "read", action: "usage", member: true }]),
    phase(20, [{ k: "read", action: "usage", member: true }]),
  ];
}

type Run = {
  scope: Scope;
  version: number;
  videos: Array<{ operationId: string; amount: number; refunded: boolean }>;
  reads: unknown[];
  t2: Date | null;
};

async function usage(scope: Scope, action: string, withMember: boolean) {
  return await withRlsContext(client!.db, scope, async (tx) => {
    const rows = await tx.execute(
      sql`select usage_allowance_command(${JSON.stringify({
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        action,
        ...(withMember ? { subjectId: scope.subjectId } : {}),
      })}::jsonb) as r`,
    );
    return (rows as unknown as Array<{ r: Record<string, unknown> }>)[0]!.r;
  });
}

function normalizedRead(run: Run, read: Record<string, unknown>) {
  const period = read.period as { start: string | null; end: string | null };
  const t2 = run.t2?.getTime();
  const end =
    period.end === null ? null : new Date(period.end).getTime() === t2 ? "T2" : period.end;
  return member(run, { ...read, period: { start: period.start, end } });
}

/** Each run has its own member; compare them by role. */
function member<T>(run: Run, value: T): T {
  return JSON.parse(JSON.stringify(value).replaceAll(run.scope.subjectId, "MEMBER")) as T;
}

async function apply(run: Run, op: Op, folds: boolean, dataSchema: string) {
  const admin = owned!.admin;
  const { scope } = run;
  const humanId = (human: Human) =>
    human === 1 ? scope.subjectId : human === 2 ? "user:outsider" : null;
  switch (op.k) {
    case "debit": {
      const sourceType = op.human ? "scheduled_task_run" : "test";
      const sourceId = op.human ? `run:${op.human}` : crypto.randomUUID();
      await admin`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
          source_type,source_id,idempotency_key)
        values (${scope.accountId},${scope.workspaceId},'model_usage_debit',${-op.amount},
          ${sourceType},${sourceId},${crypto.randomUUID()})`;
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
      const video = run.videos[op.video];
      if (!video || video.refunded) return;
      video.refunded = true;
      // The plan refund trigger checks the account scope, so refund as the app.
      await withRlsContext(client!.db, scope, async (tx) => {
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
        ${humanId(op.human)},${op.amount},${dataSchema})`;
      return;
    case "grant":
      // Expiring grants expire between the first two phases (see expireGrants).
      await grantWorkspaceCredits(client!.db, {
        ...scope,
        operationId: op.id,
        credits: op.credits,
        expiresAt: op.expires ? "2090-01-01T00:00:00Z" : null,
      });
      return;
    case "set":
      await setWorkspaceAllowance(client!.db, {
        ...scope,
        includedCredits: op.included,
        period: "monthly",
        unbilledUsage: op.listPrice ? "list_price" : "ignore",
        expectedVersion: run.version,
      });
      run.version += 1;
      return;
    case "read":
      run.reads.push(normalizedRead(run, await usage(scope, op.action, op.member)));
      return;
    case "fold":
      if (folds) await foldUsageAllowances(admin, scope.workspaceId);
      return;
  }
}

const TURN_MEMBER = "00000000-0000-4000-8000-000000000001";
const TURN_OUTSIDER = "00000000-0000-4000-8000-000000000002";

async function receipts(scope: Scope) {
  const admin = owned!.admin;
  for (const [source, human] of [
    ["run:1", scope.subjectId],
    ["run:2", "user:outsider"],
  ] as const) {
    await admin`insert into opengeni_private.usage_allowance_attribution_receipts
      (account_id,workspace_id,source_kind,source_id,attribution)
      values (${scope.accountId},${scope.workspaceId},'schedule',${source},
        ${admin.json({ kind: "human", initiatingHumanSubjectId: human })})`;
  }
  for (const [turn, human] of [
    [TURN_MEMBER, scope.subjectId],
    [TURN_OUTSIDER, "user:outsider"],
  ] as const) {
    await admin`insert into opengeni_private.usage_allowance_attribution_receipts
      (account_id,workspace_id,source_kind,source_id,session_id,attribution)
      values (${scope.accountId},${scope.workspaceId},'turn',${turn},${crypto.randomUUID()},
        ${admin.json({ kind: "turn", turnId: turn, initiatingHumanSubjectId: human })})`;
  }
}

/**
 * How far off the second phase's period end is set; it only grows (see
 * runSequence), from 1 s to at most 16 s, so all runs together start over
 * at most 4 times.
 */
let periodLead = 1_000;
const MAX_RESTARTS = 4;

/**
 * Runs the three phases on a new workspace, or on the next one of `pool`.
 * Every step of the second phase must run before the period end it sets,
 * or the run compares a different sequence; a loaded machine can run them
 * past it. Such a run starts over on another workspace (the pool's next
 * one, so a run after 2020 still uses a workspace made before it), with
 * the end twice as far off for it and every later run.
 */
async function runSequence(
  label: string,
  phases: Phase[],
  folds: boolean,
  dataSchema: string,
  pool?: Scope[],
): Promise<Run> {
  for (let attempt = 0; ; attempt += 1) {
    let scope: Scope;
    if (pool) {
      scope = pool.shift()!;
      expect(scope).toBeDefined();
    } else {
      scope = await workspace(`${label}-${attempt}`);
      await receipts(scope);
    }
    const run: Run = { scope, version: 0, videos: [], reads: [], t2: null };
    if (await runPhases(run, phases, folds, dataSchema)) return run;
    if (periodLead >= 16_000) {
      throw new Error(`the second phase ran past its period end ${MAX_RESTARTS + 1} times`);
    }
    periodLead *= 2;
  }
}

/** False if the second phase ran past its period end (what it queued is folded). */
async function runPhases(run: Run, phases: Phase[], folds: boolean, dataSchema: string) {
  const admin = owned!.admin;
  const [first, second, third] = phases as [Phase, Phase, Phase];
  for (const op of first) await apply(run, op, folds, dataSchema);
  // Grants granted to expire in 2090 expire now, after the first phase's
  // debits settled: unfolded debits must still spend them.
  const expiry = new Date(Date.now() + 200);
  await admin`update opengeni_private.workspace_allowance_grants set expires_at=${expiry}
    where workspace_id=${run.scope.workspaceId} and expires_at='2090-01-01T00:00:00Z'`;
  await Bun.sleep(Math.max(0, expiry.getTime() - Date.now() + 100));
  await apply(run, second[0]!, folds, dataSchema);
  // The active window becomes an old month that ends during the next phase.
  // Folded first, as everything before it happened under the old window.
  if (folds) await foldUsageAllowances(admin, run.scope.workspaceId);
  run.t2 = new Date(Date.now() + periodLead);
  await admin`update opengeni_private.workspace_usage_allowances set active_period_key='2000-01',
    active_start_at='2000-01-01',active_end_at=${run.t2} where workspace_id=${run.scope.workspaceId}`;
  for (const op of second.slice(1)) await apply(run, op, folds, dataSchema);
  const [ahead] = await admin`select clock_timestamp()<${run.t2} as early`;
  if (!ahead!.early) {
    if (folds) await foldUsageAllowances(admin, run.scope.workspaceId);
    return false;
  }
  await Bun.sleep(Math.max(0, run.t2.getTime() - Date.now() + 100));
  for (const op of third) await apply(run, op, folds, dataSchema);
  if (folds) await foldUsageAllowances(admin, run.scope.workspaceId);
  return true;
}

async function tables(run: Run) {
  const admin = owned!.admin;
  const w = run.scope.workspaceId;
  const t2 = run.t2!.getTime();
  const at = (value: Date | null) =>
    value === null ? null : value.getTime() === t2 ? "T2" : value.toISOString();
  const videoIndex = new Map(run.videos.map((video, index) => [video.operationId, index]));
  const [saved] = await admin`select active_period_key,active_start_at,active_end_at,version,config
    from opengeni_private.workspace_usage_allowances where workspace_id=${w}`;
  return member(run, {
    saved: {
      ...saved,
      active_start_at: at(saved!.active_start_at),
      active_end_at: at(saved!.active_end_at),
    },
    counters: [
      ...(await admin`select period_key,subject_id,used::int,included_used::int,grants_used::int
        from opengeni_private.workspace_allowance_counters where workspace_id=${w}
        order by period_key,subject_id`),
    ],
    grants: [
      ...(await admin`select operation_id,credits::int,remaining::int
        from opengeni_private.workspace_allowance_grants where workspace_id=${w} order by operation_id`),
    ],
    allocations: (
      await admin`select operation_id::text,period_key,human_subject_id,amount::int,included_used::int,
          grants_used::int,grant_allocations,reversed_by_ledger_id is not null as reversed
        from opengeni_private.workspace_video_allowance_allocations where workspace_id=${w}`
    )
      .map(({ operation_id, ...row }) => ({ video: videoIndex.get(operation_id), ...row }))
      .sort((a, b) => a.video! - b.video!),
    periods: (
      await admin`select period_key,config,start_at,end_at,grants_remaining::int,member_count,
          grants_snapshot,member_rules,closed_at
        from opengeni_private.workspace_allowance_periods where workspace_id=${w} order by period_key`
    ).map((row) => ({
      ...row,
      start_at: at(row.start_at),
      end_at: at(row.end_at),
      closed_at: at(row.closed_at),
      grants_snapshot: (row.grants_snapshot as Array<{ remaining: number }>)
        .map((grant) => grant.remaining)
        .sort((a, b) => a - b),
    })),
  });
}

test("2020 gives the previous triggers' results row for row and stays exact across a rolling deploy", async () => {
  if (!owned || !client) return;
  const admin = owned.admin;
  const [{ data_schema: dataSchema }] = (await admin`select n.nspname as data_schema from pg_class c
    join pg_namespace n on n.oid=c.relnamespace where c.oid='workspaces'::regclass`) as unknown as [
    { data_schema: string },
  ];
  const phases = SEEDS.map((seed) => sequence(seed));

  // The triggers before 2020.
  const before: Run[] = [];
  for (const [index] of SEEDS.entries()) {
    before.push(await runSequence(`old-${index}`, phases[index]!, false, dataSchema));
  }
  // Workspaces made before 2020 for the runs after it, with one spare for
  // each time a run can start over.
  const made: Scope[] = [];
  for (let index = 0; index < SEEDS.length + MAX_RESTARTS; index += 1) {
    const scope = await workspace(`made-${index}`);
    await receipts(scope);
    made.push(scope);
  }

  // Rolling deploy: a debit counted by the old trigger is still uncommitted
  // when 2020 applies and new debits queue.
  const rolling = await workspace("rolling");
  await setWorkspaceAllowance(client.db, {
    ...rolling,
    includedCredits: 100,
    period: "monthly",
    unbilledUsage: "list_price",
    expectedVersion: 0,
  });
  await grantWorkspaceCredits(client.db, { ...rolling, operationId: "bought", credits: 1_000 });
  // Policy maintenance waits for an old writer as before, so it runs first.
  await maintainWorkspaceAllowances(client.db, { limit: 100 });
  const counted = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  // Unbilled usage, because an open ledger write would also hold the
  // account's credit-total lock (1576), which every ledger write waits on.
  const oldWriter = admin.begin(async (tx) => {
    await tx`select count_unbilled_allowance_usage(${rolling.accountId}::uuid,
      ${rolling.workspaceId}::uuid,null,70,${dataSchema})`;
    counted.resolve();
    await commit.promise;
  });
  oldWriter.catch(() => counted.resolve());
  await counted.promise;
  try {
    await linkThrough(ours);
    await migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory! });
    for (const amount of [40, 25]) {
      await admin.begin(async (tx) => {
        await tx`set local lock_timeout='1s'`;
        await tx`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,source_type,
          source_id,idempotency_key)
        values (${rolling.accountId},${rolling.workspaceId},'model_usage_debit',${-amount},'test',
          ${crypto.randomUUID()},${crypto.randomUUID()})`;
      });
    }
    // The uncommitted debit is not visible yet; the queued ones are.
    expect(await usage(rolling, "usage", false)).toMatchObject({
      used: 65,
      includedUsed: 65,
      grantsUsed: 0,
      grantsRemaining: 1_000,
    });
    // The fold skips a workspace whose old writer still holds the lock.
    await maintainWorkspaceAllowances(client.db, { limit: 100 });
    const [queued] =
      await admin`select count(*)::int as n from opengeni_private.usage_allowance_pending
    where workspace_id=${rolling.workspaceId}`;
    expect(queued!.n).toBe(2);
  } finally {
    commit.resolve();
  }
  await oldWriter;
  expect(await usage(rolling, "usage", false)).toMatchObject({
    used: 135,
    includedUsed: 100,
    grantsUsed: 35,
    grantsRemaining: 965,
  });
  await maintainWorkspaceAllowances(client.db, { limit: 100 });
  const counters = await admin`select used::int,included_used::int,grants_used::int
    from opengeni_private.workspace_allowance_counters where workspace_id=${rolling.workspaceId} and subject_id=''`;
  expect([...counters]).toEqual([{ used: 135, included_used: 100, grants_used: 35 }]);

  // The same sequences through the queue, folded at random points.
  const after: Run[] = [];
  for (const [index] of SEEDS.entries()) {
    after.push(await runSequence(`new-${index}`, phases[index]!, true, dataSchema, made));
  }
  for (const [index, run] of after.entries()) {
    expect({ seed: SEEDS[index], reads: run.reads }).toEqual({
      seed: SEEDS[index],
      reads: before[index]!.reads,
    });
    expect({ seed: SEEDS[index], ...(await tables(run)) }).toEqual({
      seed: SEEDS[index],
      ...(await tables(before[index]!)),
    });
  }
  // The sequences reach the paths they are meant to compare.
  const shapes = (await Promise.all(
    before.map(async (run) => await tables(run)),
  )) as unknown as Array<{
    periods: unknown[];
    allocations: Array<{ reversed: boolean; grants_used: number }>;
    counters: Array<{ grants_used: number }>;
  }>;
  expect(shapes.every((shape) => shape.periods.length >= 2)).toBe(true);
  expect(shapes.some((shape) => shape.allocations.some((row) => row.reversed))).toBe(true);
  expect(shapes.some((shape) => shape.allocations.some((row) => Number(row.grants_used) > 0))).toBe(
    true,
  );
  expect(shapes.some((shape) => shape.counters.some((row) => Number(row.grants_used) > 0))).toBe(
    true,
  );
  const [left] =
    await admin`select count(*)::int as n from opengeni_private.usage_allowance_pending`;
  expect(left!.n).toBe(0);
}, 600_000);
