// opengeni:test-bounds-tolerate-load: the time limits are 2 s for under 0.2 s of work; the rest count rows, scans and blocks
import { expect, test } from "bun:test";
import { InsightsUsageQuery } from "@opengeni/contracts/insights-usage";
import { sql as drizzleSql } from "drizzle-orm";
import postgres from "postgres";
import {
  createDb,
  createChannel,
  createWorkspace,
  readInsightsUsage,
  transitionSessionVisibility,
  withSessionRlsActorContext,
} from "../src";
import {
  lcg,
  shared,
  client,
  owner,
  maintainOnce,
  maintain,
  rollupDifference,
  queued,
  forgetDayRollups,
  expectRollupsExact,
  MINUTE,
  HOUR,
  DAY,
  type Grant,
  workspace,
  chat,
  schedule,
  call,
  debit,
  dayReader,
  useChargeRollupsDatabase,
} from "./insights-usage-charge-rollups-fixture";

// The charge rollup tests that measure time, rows read, locks or concurrent
// writers, or set the app role's time zone. CI runs this file on its own; the
// day-buckets and reads files hold the other tests, and the fixture holds the
// shared setup, helpers and the suite's overview.

useChargeRollupsDatabase();

test("rolled-back Spend backfill steps return numeric zero and still back off", async () => {
  await maintain();
  const first = await workspace();
  const second = await workspace();
  const outcomes: Array<number | null> = [];
  for (const failure of ["helper", "cleanup", "timeout"]) {
    const rollback = new Error("discard fault injection");
    await expect(
      shared.admin.begin(async (tx) => {
        await tx`insert into opengeni_private.insights_usage_charge_rollup_scopes(account_id,workspace_id)
        values (${first.accountId},${first.workspaceId})`;
        if (failure === "timeout") {
          // Either scope can be picked. A timeout must stop after the first.
          await tx`insert into opengeni_private.insights_usage_charge_rollup_scopes(account_id,workspace_id)
          values (${second.accountId},${second.workspaceId})`;
        }
        await tx`create function pg_temp.fail_step() returns trigger language plpgsql as $$
        begin raise exception 'Skipped Spend backfill step' using errcode=TG_ARGV[0]; end $$`;
        if (failure === "cleanup") {
          // The helper has returned true by the time the capability is deleted.
          await tx`create trigger fail_step before delete on opengeni_private.insights_fact_read_runtime_capabilities
          for each row execute function pg_temp.fail_step('P0001')`;
        } else if (failure === "helper") {
          // Even the sentinel's exact SQLSTATE and message are not a skip here.
          await tx`create trigger fail_step before update on opengeni_private.insights_usage_charge_rollup_scopes
          for each row execute function pg_temp.fail_step('OG316')`;
        } else {
          await tx`create trigger fail_step before update on opengeni_private.insights_usage_charge_rollup_scopes
          for each row execute function pg_temp.fail_step('57014')`;
        }
        await tx`set local role opengeni_app`;
        const [row] =
          await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000,true) as units`;
        await tx`reset role`;
        const failures = await tx`select failures from opengeni_private.insights_usage_fold_backoff
        where account_id in (${first.accountId},${second.accountId})`;
        expect(failures.map((entry) => entry.failures)).toEqual([1]);
        expect(
          await tx`select 1 from opengeni_private.insights_usage_charge_rollup_scopes
        where workspace_id in (${first.workspaceId},${second.workspaceId}) and ready`,
        ).toHaveLength(0);
        outcomes.push(row!.units);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  }
  expect(outcomes).toEqual([0, 0, 0]);
}, 300_000);

test("charge backfill yields to either large queue without penalizing folds or other scopes", async () => {
  await maintain();
  for (const queue of ["debits", "calls"]) {
    const hot = await workspace();
    const other = await workspace();
    const { accountId, workspaceId } = hot;
    const sessionId = await chat(hot);
    await maintain();
    await shared.admin`insert into opengeni_private.insights_usage_charge_rollup_scopes
      (account_id,workspace_id) values (${accountId},${workspaceId}),(${other.accountId},${other.workspaceId})
      on conflict (account_id,workspace_id) do update set ready=false, backfilled_from=null`;
    if (queue === "debits") {
      await shared.admin`insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,
          source_type,source_id,idempotency_key,occurred_at,metadata)
        select ${accountId},${workspaceId},'model_usage_debit',-1,'model_response',gen_random_uuid()::text,
          gen_random_uuid()::text,now(),'{}' from generate_series(1,5001)`;
    } else {
      await shared.admin`insert into model_call_facts (account_id,workspace_id,session_id,turn_id,
          source_key,provider,provider_api,model,billing_path,priced_cost_micros,occurred_at)
        select ${accountId},${workspaceId},${sessionId},gen_random_uuid(),'response:'||gen_random_uuid(),
          'openai','responses','m-a','opengeni_credits',1,now() from generate_series(1,5001)`;
    }
    const ready = async (id: string) =>
      (
        await shared.admin`select ready from opengeni_private.insights_usage_charge_rollup_scopes
        where workspace_id=${id}`
      )[0]!.ready;
    const step = async () =>
      (
        await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000,true) as advanced`
      )[0]!.advanced;
    const backoff = () => shared.admin`select 1 from opengeni_private.insights_usage_fold_backoff
      where account_id=${accountId}`;
    // Let the other scope and any level step advance in either order. A
    // zero-work pass must visit the still-unready charge scope and yield.
    expect(await step()).toBe(1);
    if ((await step()) === 1) expect(await step()).toBe(0);
    expect(await ready(other.workspaceId)).toBe(true);
    expect(await ready(workspaceId)).toBe(false);
    expect(await backoff()).toHaveLength(0);
    // Keep the zero-work worker's transaction open. The scope was locked
    // before checking its queues; another worker must already be able to fold.
    await owner.begin(async (tx) => {
      const [skip] =
        await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000,true) as advanced`;
      expect(skip!.advanced).toBe(0);
      const [fold] =
        await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000,false) as units`;
      expect(fold!.units).toBeGreaterThan(0);
      expect(
        await tx`select 1 from pg_locks where pid=pg_backend_pid() and locktype='advisory'`,
      ).toHaveLength(0);
    });
    // Folding calls can also make a level step eligible. Either may win first.
    await step();
    if (!(await ready(workspaceId))) await step();
    expect(await ready(workspaceId)).toBe(true);
    const pending =
      queue === "calls"
        ? await shared.admin`select 1 from opengeni_private.insights_usage_charge_call_changes where account_id=${accountId}`
        : await shared.admin`select 1 from opengeni_private.insights_usage_charge_pending where account_id=${accountId}`;
    expect(pending).toHaveLength(1);
    expect(await backoff()).toHaveLength(0);
    await expectRollupsExact(accountId, [workspaceId]);
  }
}, 300_000);

test("a long queue folds 20,000 at a time for the workers' usual batch, less for a smaller one or after a failure", async () => {
  await maintain();
  const hot = await workspace();
  const small = await workspace();
  const { accountId, workspaceId } = hot;
  const sessionId = await chat(hot);
  await chat(small);
  await maintain();
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  // One debit per call, so each queue holds 24,000 rows.
  // In small transactions: each updates its totals once per row.
  for (let added = 0; added < 24_000; added += 1_000) {
    await shared.admin`with calls as (
        insert into model_call_facts (account_id,workspace_id,session_id,turn_id,source_key,provider,
          provider_api,model,billing_path,priced_cost_micros,occurred_at)
        select ${accountId},${workspaceId},${sessionId},gen_random_uuid(),'response:'||gen_random_uuid(),
          'openai','responses','m-a','opengeni_credits',1,${at}::timestamptz from generate_series(1,1000)
        returning turn_id, source_key)
      insert into credit_ledger_entries (account_id,workspace_id,type,amount_micros,source_type,source_id,
        idempotency_key,occurred_at,metadata)
      select ${accountId},${workspaceId},'model_usage_debit',-1,'model_response',turn_id||':'||source_key,
        gen_random_uuid()::text,${at}::timestamptz,'{}' from calls`;
  }
  await shared.admin`insert into opengeni_private.insights_usage_attr_changes (account_id,workspace_id,session_id)
    select ${accountId},${workspaceId},${sessionId} from generate_series(1,6000)`;
  // As autovacuum does on a live database; without statistics each call's
  // ledger lookup reads all of the account's debits.
  await shared.admin`analyze model_call_facts, credit_ledger_entries,
    opengeni_private.insights_usage_charge_pending, opengeni_private.insights_usage_charge_call_changes,
    opengeni_private.insights_usage_attr_changes`;
  const left = async () => {
    const [row] = await shared.admin<{ debits: number; calls: number; moves: number }[]>`select
      (select count(*)::int from opengeni_private.insights_usage_charge_pending
        where account_id=${accountId} and workspace_key=${workspaceId}) as debits,
      (select count(*)::int from opengeni_private.insights_usage_charge_call_changes
        where account_id=${accountId} and workspace_id=${workspaceId}) as calls,
      (select count(*)::int from opengeni_private.insights_usage_attr_changes
        where account_id=${accountId} and workspace_id=${workspaceId}) as moves`;
    return row!;
  };
  const fold = (rows: number) =>
    client.db.execute(
      drizzleSql`select opengeni_private.maintain_insights_usage_charge_rollups_v1(${rows}::integer, false)`,
    );
  expect(await left()).toEqual({ debits: 24_000, calls: 24_000, moves: 6_000 });
  // A caller that asks for less gets less.
  await fold(1_000);
  expect(await left()).toEqual({ debits: 23_000, calls: 23_000, moves: 5_000 });
  // After a failure the larger batch is halved like any other.
  await shared.admin`insert into opengeni_private.insights_usage_fold_backoff
      (account_id, workspace_key, failures, wins, retry_at, last_error)
    values (${accountId}, ${workspaceId}, 3, 0, now() - interval '1 second', 'test')`;
  await fold(5_000);
  expect(await left()).toEqual({ debits: 20_500, calls: 20_500, moves: 2_500 });
  await shared.admin`delete from opengeni_private.insights_usage_fold_backoff where account_id=${accountId}`;
  await shared.admin`insert into opengeni_private.insights_usage_attr_changes (account_id,workspace_id,session_id)
    select ${accountId},${workspaceId},${sessionId} from generate_series(1,3500)`;
  // The worker's own 5,000: 20,000 of each queue, chat moves still 5,000. A
  // scope with little queued, visited first or not, takes none of it.
  await debit(small, { at, micros: 3 });
  await fold(5_000);
  expect(await left()).toEqual({ debits: 500, calls: 500, moves: 1_000 });
  await expectRollupsExact(accountId, [workspaceId]);
  await expectRollupsExact(small.accountId, [small.workspaceId]);
}, 300_000);

/** A member of the grant's workspace who is not its owner. */
async function member(grant: Grant): Promise<string> {
  const subjectId = `user:charge-rollups-member-${crypto.randomUUID()}`;
  const personal = crypto.randomUUID();
  await shared.admin`insert into workspaces (id, account_id, name)
    values (${personal}::uuid, ${grant.accountId}::uuid, 'Personal')`;
  await shared.admin`insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${grant.accountId}::uuid, ${subjectId}, 'member', 'active', ${personal}::uuid)`;
  await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${grant.accountId}::uuid, ${grant.workspaceId}::uuid, ${subjectId}, 'member',
      opengeni_private.workspace_member_role_permissions('member'))`;
  return subjectId;
}

// Many writers at once in one workspace and across workspaces (debits,
// calls, call changes and deletions, some rolled back), with several workers
// folding concurrently: the rollups plus the queues stay exact in every
// snapshot, and exact alone once folded.
test("concurrent writers and folds keep the totals exact", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const second = await createWorkspace(client.db, {
    accountId,
    name: `Charge rollups concurrent ${crypto.randomUUID()}`,
  });
  const chats = [await chat(grant), await chat(grant)];
  const base = Math.floor((Date.now() - DAY) / HOUR) * HOUR;
  const keys = Array.from({ length: 24 }, (_, n) => ({
    turnId: crypto.randomUUID(),
    sourceKey: `response:${n}`,
    workspaceId: n % 4 === 0 ? second.id : workspaceId,
  }));
  const writers = postgres(shared.adminUrl, {
    max: 12,
    // Main's account credit and workspace allowance locks deadlock these
    // random transactions often; detect it quickly instead of after 1 s.
    connection: { search_path: shared.schema, deadlock_timeout: "50ms" },
    onnotice: () => {},
  });
  const run = { stop: false };
  let folds = 0;
  let committed = 0;
  const folding = Array.from({ length: 3 }, async () => {
    while (!run.stop) {
      folds += await maintainOnce(7);
      await Bun.sleep(5);
    }
  });
  const checks: unknown[][] = [];
  const checking = (async () => {
    while (!run.stop) {
      checks.push(await rollupDifference(accountId, workspaceId));
      await Bun.sleep(25);
    }
  })();
  try {
    await Promise.all(
      Array.from({ length: 12 }, async (_, writer) => {
        const next = lcg(writer + 1);
        for (let op = 0; op < 60; op++) {
          const key = keys[next(keys.length)]!;
          const at = new Date(base + next(4) * HOUR + next(59) * MINUTE);
          const sessionId = chats[next(2)]!;
          const rollback = next(8) === 0;
          await writers
            .begin(async (tx) => {
              for (let step = 0; step < 1 + next(3); step++) {
                switch (next(4)) {
                  case 0:
                  case 1:
                    await tx`insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros,
                        source_type, source_id, idempotency_key, occurred_at, metadata)
                      values (${accountId}::uuid, ${key.workspaceId}::uuid, 'model_usage_debit', ${-1 - next(100)},
                        'model_response', ${`${key.turnId}:${key.sourceKey}`},
                        ${`charge-rollups-${crypto.randomUUID()}`}, ${at}, ${tx.json({ sessionId })})`;
                    break;
                  case 2:
                    await tx`insert into model_call_facts (account_id, workspace_id, session_id, turn_id,
                        source_key, provider, provider_api, model, billing_path, priced_cost_micros, occurred_at)
                      values (${accountId}::uuid, ${key.workspaceId}::uuid, ${sessionId}::uuid, ${key.turnId}::uuid,
                        ${key.sourceKey}, 'openai', 'responses', ${`m-${next(3)}`}, 'opengeni_credits', 1, ${at})
                      on conflict (workspace_id, turn_id, source_key) do update set model = excluded.model,
                        session_id = excluded.session_id`;
                    break;
                  default:
                    if (next(2) === 0) {
                      await tx`delete from model_call_facts where workspace_id = ${key.workspaceId}::uuid
                        and turn_id = ${key.turnId}::uuid and source_key = ${key.sourceKey}`;
                    } else {
                      await tx`delete from credit_ledger_entries where id = (
                          select id from credit_ledger_entries where account_id = ${accountId}::uuid
                            and source_id = ${`${key.turnId}:${key.sourceKey}`} limit 1)`;
                    }
                }
              }
              if (rollback) throw new Error("rollback");
            })
            .then(() => {
              committed += 1;
            })
            .catch((error: Error) => {
              // Rolled back on purpose, or lost a deadlock on main's own
              // locks (call rows, account credit, workspace allowance);
              // either way nothing of the transaction remains.
              if (error.message !== "rollback" && !/deadlock/.test(error.message)) throw error;
            });
        }
      }),
    );
  } finally {
    run.stop = true;
    await Promise.all([...folding, checking]);
    await writers.end();
  }
  expect(folds).toBeGreaterThan(0);
  // About two thirds of the 720 transactions commit; most must, or the race
  // tests nothing.
  expect(committed).toBeGreaterThan(200);
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.filter((rows) => rows.length > 0)).toEqual([]);
  await expectRollupsExact(accountId, [workspaceId, second.id, null]);
}, 300_000);

// Recording a charge or a call takes no lock that other writers of the
// workspace or the fold hold: with an open transaction that wrote the same
// call and charged it, an open call-by-call repair, an open fold and an open
// backfill step, every write still completes at once. (Under this PR's
// earlier per-workspace lock design the same-workspace charge waited for the
// open call write.)
test("charges and calls never wait for other writers of the workspace or the fold", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  // The open transactions write calls of other chats and no charge: a call
  // write updates its chat's hourly call rollup row (main's
  // insights_usage_hourly_maintain), and a charge takes its workspace's
  // usage-allowance lock (main's count_workspace_allowance_debit), so those
  // already queue on main, unchanged here.
  const sessionId = await chat(grant);
  const heldChat = await chat(grant);
  const repairChat = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const held = { turnId: crypto.randomUUID(), sourceKey: "response:held" };
  const repaired = [0, 1].map((n) => ({
    turnId: crypto.randomUUID(),
    sourceKey: `response:r${n}`,
  }));
  const fresh = { turnId: crypto.randomUUID(), sourceKey: "response:fresh" };
  await debit(grant, { of: repaired[1]!, at, micros: 30, sessionId });
  // A scope that is not ready, so a backfill step has work.
  const other = await createWorkspace(client.db, {
    accountId,
    name: `Charge rollups ${fresh.turnId}`,
  });
  await debit({ ...grant, workspaceId: other.id }, { at, micros: 8, sessionId });
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes
    set ready = false, backfilled_from = null where workspace_id = ${other.id}::uuid`;
  await debit(grant, { of: fresh, at, micros: 1, sessionId });

  const insertFact = (
    sql: postgres.Sql | postgres.TransactionSql,
    keys: typeof held,
    chatId = sessionId,
  ) => sql`
    insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key, provider,
      provider_api, model, billing_path, priced_cost_micros, input_tokens, output_tokens, occurred_at)
    values (${accountId}, ${workspaceId}, ${chatId}, ${keys.turnId}, ${keys.sourceKey}, 'openai',
      'responses', 'm-a', 'opengeni_credits', 1, 10, 5, ${at})`;
  const charge = (
    sql: postgres.Sql | postgres.TransactionSql,
    keys: typeof held,
    micros: number,
  ) => sql`
    insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, occurred_at, metadata)
    values (${accountId}::uuid, ${workspaceId}::uuid, 'model_usage_debit', ${-micros}, 'model_response',
      ${`${keys.turnId}:${keys.sourceKey}`}, ${`charge-rollups-${crypto.randomUUID()}`},
      ${new Date(at.getTime() + MINUTE)}, ${shared.admin.json({ sessionId })})`;
  const holders = postgres(shared.adminUrl, {
    max: 3,
    connection: { search_path: shared.schema },
    onnotice: () => {},
  });
  const opened: Array<Promise<unknown>> = [];
  let release!: () => void;
  const released = new Promise<void>((done) => {
    release = done;
  });
  const hold = async (open: (tx: postgres.TransactionSql) => Promise<unknown>, sql = holders) => {
    let holding!: () => void;
    const ready = new Promise<void>((done) => {
      holding = done;
    });
    const transaction = sql.begin(async (tx) => {
      await open(tx);
      holding();
      await released;
    });
    void transaction.catch(() => undefined);
    opened.push(transaction);
    // A transaction that fails before it holds fails the test at once.
    await Promise.race([ready, transaction]);
  };
  try {
    // A live turn's call, not committed yet.
    await hold(async (tx) => await insertFact(tx, held, heldChat));
    // The previous release's reconciler: one repaired call of a page so far.
    await hold(async (tx) => await insertFact(tx, repaired[0]!, repairChat));
    // A fold of this workspace and a backfill step of the other, both open.
    await hold(async (tx) => {
      await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
      const [row] = await tx<{ units: number }[]>`
        select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false) as units`;
      expect(row!.units).toBeGreaterThan(0);
      await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, true)`;
    }, owner);
    // Every write of the workspace completes meanwhile, the open call's
    // charge included.
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('lock_timeout', '2s', true), set_config('statement_timeout', '5s', true)`;
      const started = performance.now();
      await charge(tx, held, 7);
      await charge(tx, repaired[1]!, 11);
      await insertFact(tx, fresh);
      await tx`update model_call_facts set model = 'm-b' where workspace_id = ${workspaceId}::uuid
        and turn_id = ${fresh.turnId}::uuid`;
      await charge(tx, fresh, 13);
      expect(performance.now() - started).toBeLessThan(2_000);
    });
    // Another worker's fold skips the busy scopes instead of waiting.
    const started = performance.now();
    await maintainOnce();
    expect(performance.now() - started).toBeLessThan(2_000);
    release();
    await Promise.all(opened);
  } finally {
    release();
    await holders.end();
  }
  // The repair's next call, then everything folds exactly.
  await insertFact(shared.admin, repaired[1]!, repairChat);
  await expectRollupsExact(accountId, [workspaceId, other.id, null]);
  const [scope] = await shared.admin<{ ready: boolean }[]>`
    select ready from opengeni_private.insights_usage_charge_rollup_scopes
    where workspace_id = ${other.id}::uuid`;
  expect(scope!.ready).toBe(true);
}, 300_000);

// Seeded random changes: calls recorded (late too), deleted and moved
// between chats and schedules; chats deleted, hidden and shown again;
// trees moved between projects and agents; folds in partial batches; the
// day rollups reset and backfilled; the levels threshold crossed; on UTC
// and New York sessions. After them, random windows (ragged edges, partial
// months, DST days, windows ending now) read the same through the levels,
// 1977's day rollups and per chat, for every grouping and filter, every
// field included. "Data through" is compared exactly until a change takes
// calls out of rows (a call deleted, moved or rescheduled, a chat deleted
// or hidden or shown, a root's project or agent changed); from then on it
// is held to 1977's limit: never earlier than the per-chat read's, and no
// later than the latest call ever recorded in the window.
// OPENGENI_SPEND_FUZZ_SEEDS runs more seeds (for example "1-40").
test("Spend reads exactly as per chat through seeded random changes", async () => {
  const spec = process.env.OPENGENI_SPEND_FUZZ_SEEDS ?? "1,2";
  const seeds = spec.split(",").flatMap((part) => {
    const [from, to] = part.split("-").map(Number);
    return Array.from({ length: (to ?? from!) - from! + 1 }, (_, i) => from! + i);
  });
  let reads = 0;
  const failures: string[] = [];
  for (const seed of seeds) {
    try {
      reads += await spendFuzz(seed);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  console.log(`spend fuzz: ${seeds.length} seeds, ${reads} reads, ${failures.length} failed`);
  expect(failures).toEqual([]);
  expect(reads).toBeGreaterThan(0);
}, 1_800_000);

async function spendFuzz(seed: number): Promise<number> {
  const rand = lcg(seed * 7_919 + 17);
  const pick = <T>(items: readonly T[]): T => items[rand(items.length)]!;
  const zone = seed % 2 === 1 ? "America/New_York" : "UTC";
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const colleague = await member(grant);
  const roots = [await chat(grant), await chat(grant), await chat(grant)];
  const chats = [...roots, await chat(grant, { private: true })];
  for (let i = 0; i < 3; i++) chats.push(await chat(grant, { parentSessionId: roots[i % 2]! }));
  // Half the seeds have a large tree (root rollups).
  let large: string | null = null;
  if (rand(2) === 0) {
    large = await chat(grant);
    roots.push(large);
    chats.push(large);
    for (let i = 0; i < 63; i++) chats.push(await chat(grant, { parentSessionId: large }));
  }
  const projects = [
    (
      await withSessionRlsActorContext({ subjectId }, () =>
        createChannel(client.db, { accountId, workspaceId, name: "Fuzz project one" }),
      )
    ).id,
    (
      await withSessionRlsActorContext({ subjectId }, () =>
        createChannel(client.db, { accountId, workspaceId, name: "Fuzz project two" }),
      )
    ).id,
  ];
  const agents: string[] = [];
  for (const name of ["Fuzz agent one", "Fuzz agent two"]) {
    const [agent] = await shared.admin<{ id: string }[]>`
      insert into agents (account_id, workspace_id, scope, visibility, name, name_key, origin)
      values (${accountId}::uuid, ${workspaceId}::uuid, 'workspace', 'workspace', ${name},
        ${`fuzz-agent-${crypto.randomUUID()}`}, 'app')
      returning id`;
    agents.push(agent!.id);
  }
  const tasks = [await schedule(grant, roots[0]!), await schedule(grant, roots[1]!)];
  const now = new Date();
  const span = 400 * DAY;
  const origin = Math.floor((now.getTime() - span) / DAY) * DAY;
  // New York's clock-change days in the span: the second Sunday of March and
  // the first of November.
  const sunday = (year: number, month: number, nth: number) => {
    const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return Date.UTC(year, month, 1 + ((7 - first) % 7) + (nth - 1) * 7);
  };
  const dst = [2, 1, 0]
    .map((ago) => now.getUTCFullYear() - ago)
    .flatMap((year) => [sunday(year, 2, 2), sunday(year, 10, 1)])
    .filter((day) => day > origin && day < now.getTime() - DAY);
  const monthStart = (at: number) =>
    Date.UTC(new Date(at).getUTCFullYear(), new Date(at).getUTCMonth(), 1);
  // A random instant: any minute in the span, or on a DST day or the first
  // or last day of a month.
  const instant = () => {
    const kind = rand(10);
    let day = origin + rand(400) * DAY;
    if (kind === 0 && dst.length > 0) day = pick(dst);
    if (kind === 1) day = monthStart(day);
    if (kind === 2) day = monthStart(day) - DAY;
    return Math.max(
      origin,
      Math.min(day + rand(24) * HOUR + rand(60) * MINUTE, now.getTime() - MINUTE),
    );
  };
  const made: string[] = [];
  const shapes: Array<{ sessionId: string; at: number; provider: string; model: string }> = [];
  // Every call recorded: when it happened and when it was recorded.
  const ever: Array<{ at: number; recorded: number }> = [];
  // Instants between two calls of one chat, day, provider and model whose
  // call outside the edge (recorded last) was deleted once folded: windows
  // end (side end) or start there.
  const edges: Array<{ at: number; side: "end" | "start" }> = [];
  type Given = {
    sessionId: string;
    at: Date;
    provider: string;
    model: string;
    scheduleId: string | null;
  };
  const record = async (count: number, given?: Given) => {
    for (let i = 0; i < count; i++) {
      let sessionId = given?.sessionId ?? pick(chats);
      let at = given?.at ?? new Date(instant());
      let provider = rand(4) === 0 ? "anthropic" : "openai";
      let model = `m-${rand(3)}`;
      // A third of the calls join an earlier call's day, provider and
      // model (in its chat or another), so rows hold several calls and a
      // call that leaves one can leave others behind.
      if (given !== undefined) {
        provider = given.provider;
        model = given.model;
      } else if (shapes.length > 0 && rand(3) === 0) {
        const near = pick(shapes);
        if (chats.includes(near.sessionId) && rand(2) === 0) sessionId = near.sessionId;
        const day = Math.floor(near.at / DAY) * DAY;
        at = new Date(Math.min(day + rand(24) * HOUR + rand(60) * MINUTE, now.getTime() - MINUTE));
        provider = near.provider;
        model = near.model;
      }
      shapes.push({ sessionId, at: at.getTime(), provider, model });
      const one = await call(grant, {
        sessionId,
        at,
        provider,
        model,
        billing: given !== undefined || rand(6) !== 0 ? "opengeni_credits" : "external",
        scheduleId: given !== undefined ? given.scheduleId : rand(4) === 0 ? pick(tasks) : null,
      });
      made.push(one.id);
      const [stamp] = await shared.admin<{ at: Date }[]>`
        select recorded_at as at from model_call_facts where id = ${one.id}::uuid`;
      ever.push({ at: at.getTime(), recorded: stamp!.at.getTime() });
      if (one.billing === "opengeni_credits") {
        await debit(grant, { of: one, at, micros: 10 + rand(1_000), sessionId });
      }
    }
  };
  // A chat made private, or shared again.
  const flip = async (target: string) => {
    const [row] = await shared.admin<{ visibility: string; epoch: number }[]>`
      select visibility, authority_epoch as epoch from sessions where id = ${target}::uuid`;
    await transitionSessionVisibility(client.db, {
      workspaceId,
      sessionId: target,
      actorSubjectId: subjectId,
      targetVisibility: row!.visibility === "user_private" ? "workspace_shared" : "user_private",
      expectedAuthorityEpoch: row!.epoch,
      operationKey: `fuzz-visibility-${crypto.randomUUID()}`,
    });
  };
  // With the queues empty: another root's visibility changes, then the
  // target's; a call of the target is recorded and folded with one queue
  // row a fold (the other root's change moves, the target's waits); the
  // target's change is undone before its move runs.
  const undo = async (target: string, ahead: string, at: number) => {
    for (let calls = 0; (await maintainOnce(5_000, fold)) > 0; calls++) {
      if (calls > 10_000) throw new Error("charge rollup maintenance did not finish");
    }
    await flip(ahead);
    await flip(target);
    await record(1, {
      sessionId: target,
      at: new Date(at),
      provider: "openai",
      model: `m-${rand(3)}`,
      scheduleId: null,
    });
    await maintainOnce(1, fold);
    await flip(target);
  };
  // Two calls of one chat, day, provider and model; the one past the edge
  // (after it for a window's end, before it for a window's start, in the
  // morning so the edge day is read whole) is recorded last, folded and
  // deleted.
  const edgePair = async (side: "end" | "start", sessionId: string, day: number) => {
    const hour = side === "end" ? rand(23) : rand(11);
    const inside = Math.min(day + hour * HOUR + (30 + rand(20)) * MINUTE, now.getTime() - 2 * HOUR);
    const gap = (10 + rand(20)) * MINUTE;
    const past = side === "end" ? inside + gap : inside - gap;
    const shape = {
      sessionId,
      provider: rand(4) === 0 ? "anthropic" : "openai",
      model: `m-${rand(3)}`,
      scheduleId: rand(4) === 0 ? pick(tasks) : null,
    };
    await record(1, { ...shape, at: new Date(inside) });
    await record(1, { ...shape, at: new Date(past) });
    const doomed = made.at(-1)!;
    for (let calls = 0; (await maintainOnce(5_000, fold)) > 0; calls++) {
      if (calls > 10_000) throw new Error("charge rollup maintenance did not finish");
    }
    await shared.admin`delete from model_call_facts where id = ${doomed}::uuid`;
    edges.push({ at: (inside + past) / 2, side });
    return (inside + past) / 2;
  };
  const live = async () =>
    (
      await shared.admin<{ id: string }[]>`select id from model_call_facts
        where account_id = ${accountId}::uuid and id = any(${made}::uuid[]) order by id`
    ).map((row) => row.id);
  // Half the time a change aims at the latest recorded call, the one "data
  // through" shows: its id, chat and root chat.
  const aim = async () => {
    const [row] = await shared.admin<{ id: string; session: string; root: string }[]>`
      select f.id, f.session_id as session, s.root_session_id as root
      from model_call_facts f join sessions s on s.id = f.session_id
      where f.account_id = ${accountId}::uuid and f.id = any(${made}::uuid[])
      order by f.recorded_at desc, f.id limit 1`;
    return rand(2) === 0 ? row : undefined;
  };

  // The worker's maintenance on an owner session in the zone, with the
  // levels threshold out of reach until the seed crosses it.
  const fold = await owner.reserve();
  const [database] = await shared.admin<{ name: string }[]>`select current_database() as name`;
  const appRole = decodeURIComponent(new URL(shared.appUrl).username);
  let reader = client;
  let reads = 0;
  // "Data through" after calls left rows (1977's limit, kept by the
  // levels): never earlier than the per-chat read's, and no later than the
  // latest call ever recorded in the window, deleted ones included.
  let lowered = false;
  const throughBound = (got: Record<string, unknown>, want: Record<string, unknown>) => {
    const since = Date.parse(want.windowStart as string);
    const until = Date.parse(want.windowEnd as string);
    const latest = Math.max(
      -Infinity,
      ...ever.filter((item) => item.at >= since && item.at < until).map((item) => item.recorded),
    );
    if (got.dataThrough === null) return want.dataThrough === null;
    const at = Date.parse(got.dataThrough as string);
    return (
      (want.dataThrough === null || at >= Date.parse(want.dataThrough as string)) && at <= latest
    );
  };
  try {
    await fold.unsafe(`set timezone to '${zone}'`);
    let levels = rand(2) === 0;
    if (!levels) await fold.unsafe(`set opengeni.insights_usage_level_hours = '100000'`);
    if (zone !== "UTC") {
      await shared.admin.unsafe(
        `alter role "${appRole}" in database "${database!.name}" set timezone to '${zone}'`,
      );
      reader = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
    }
    const foldAll = async () => {
      for (let calls = 0; (await maintainOnce(5_000, fold)) > 0; calls++) {
        if (calls > 10_000) throw new Error("charge rollup maintenance did not finish");
      }
    };
    await record(60);
    await foldAll();

    const window = () => {
      const kind = rand(5);
      if (kind === 0) return { range: pick(["30d", "90d"] as const) };
      let from = instant();
      let to = from + (1 + rand(200)) * DAY + rand(24) * HOUR + rand(60) * MINUTE;
      if (kind === 1 && dst.length > 0) {
        const day = pick(dst) + pick([12 * HOUR + 30 * MINUTE, 23 * HOUR + 30 * MINUTE, 0]);
        if (rand(2) === 0) from = day;
        else to = day;
      }
      if (kind === 2) {
        from = monthStart(from) + rand(4) * DAY + rand(24) * HOUR;
        to = monthStart(to) + (25 + rand(5)) * DAY + rand(24) * HOUR;
      }
      // A window ending or starting between a pair's calls.
      if (kind === 3 && edges.length > 0) {
        const edge = pick(edges);
        if (edge.side === "end") {
          to = edge.at;
          from = to - (1 + rand(200)) * DAY - rand(24) * HOUR;
        } else {
          from = edge.at;
          to = from + (1 + rand(200)) * DAY + rand(24) * HOUR;
        }
      }
      if (to > now.getTime()) to = now.getTime();
      if (from >= to) from = to - DAY - rand(24) * HOUR;
      from = Math.max(from, origin);
      // A clock-change day and an end near now can lie further apart than a
      // custom range may span, and an end can lie before the origin.
      from = Math.max(from, to - 370 * DAY);
      if (from >= to) to = from + DAY;
      return {
        range: "custom" as const,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
      };
    };
    const queries = (): Array<Record<string, unknown>> => [
      { groupBy: "model" },
      { groupBy: "provider" },
      { groupBy: "payer" },
      { groupBy: "project" },
      { groupBy: "person" },
      { groupBy: "schedule" },
      { groupBy: "agent" },
      { groupBy: "rootSession" },
      { groupBy: "model", rootSessionId: [pick(roots)] },
      {
        groupBy: "rootSession",
        rootSessionId: [pick(roots), pick(roots)],
        payer: ["opengeni_credits"],
      },
      { groupBy: "person", projectId: [pick(projects)] },
      { groupBy: "agent", model: [`openai/m-${rand(3)}`] },
      { groupBy: "project", agentId: [pick(agents)] },
      { groupBy: "model", scheduleId: [pick(tasks)] },
      { groupBy: "schedule", provider: ["anthropic"] },
      { groupBy: "rootSession", person: [subjectId] },
    ];
    // Every read of the checkpoint, through the path the scopes take now:
    // as the owner, and for the items marked so as a member and a stranger.
    const readAll = async (
      plan: Array<{ window: object; query: object; scope: string | null; everyone: boolean }>,
    ) => {
      const responses: Record<string, unknown> = {};
      for (const [index, item] of plan.entries()) {
        const viewers = [
          ["owner", subjectId],
          ["member", colleague],
          ["stranger", stranger],
        ] as const;
        for (const [viewer, subject] of item.everyone ? viewers : viewers.slice(0, 1)) {
          responses[`${index}/${viewer}`] = await withSessionRlsActorContext(
            { subjectId: subject },
            () =>
              readInsightsUsage(reader.db, {
                accountId,
                workspaceId: item.scope,
                detailsWorkspaceIds: [workspaceId],
                now,
                query: InsightsUsageQuery.parse({
                  ...item.window,
                  ...item.query,
                  seriesGroups: true,
                }),
              }),
          );
          reads += 1;
        }
      }
      return responses;
    };
    // A member and a stranger read the first window's items (all of them
    // for explicit windows unless everyone is false), which keeps the
    // default seeds within CI's time.
    const checkpoint = async (step: number, windows?: object[], everyone = true) => {
      const plan: Array<{
        window: object;
        query: object;
        scope: string | null;
        everyone: boolean;
      }> = [];
      for (let w = 0; w < (windows?.length ?? 3); w++) {
        const chosen = windows?.[w] ?? window();
        const all = windows !== undefined ? everyone : w === 0;
        for (const query of queries())
          plan.push({ window: chosen, query, scope: workspaceId, everyone: all });
        plan.push({ window: chosen, query: { groupBy: "model" }, scope: null, everyone: all });
      }
      const scopes = await shared.admin<
        { workspace_id: string | null; ready: boolean; levels_ready: boolean }[]
      >`
        select workspace_id, ready, levels_ready from opengeni_private.insights_usage_day_rollup_scopes
        where account_id = ${accountId}::uuid`;
      const restore = async () => {
        for (const scope of scopes) {
          await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
            set ready = ${scope.ready}, levels_ready = ${scope.levels_ready}
            where account_id = ${accountId}::uuid and workspace_id is not distinct from ${scope.workspace_id}::uuid`;
        }
      };
      const paths: Record<string, unknown> = {};
      try {
        paths.current = await readAll(plan);
        if (scopes.some((scope) => scope.ready && scope.levels_ready)) {
          await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set levels_ready = false
            where account_id = ${accountId}::uuid`;
          paths.day = await readAll(plan);
          await restore();
        }
        await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = false
          where account_id = ${accountId}::uuid`;
        paths.perChat = await readAll(plan);
      } finally {
        await restore();
      }
      const expected = paths.perChat as Record<string, Record<string, unknown>>;
      for (const name of ["current", "day"]) {
        const got = paths[name] as Record<string, Record<string, unknown>> | undefined;
        if (got === undefined) continue;
        for (const key of Object.keys(expected)) {
          const fields = Object.keys(expected[key]!).filter((field) =>
            field === "dataThrough" && lowered
              ? !throughBound(got[key]!, expected[key]!)
              : JSON.stringify(got[key]![field]) !== JSON.stringify(expected[key]![field]),
          );
          if (fields.length > 0) {
            const item = plan[Number(key.split("/")[0])]!;
            throw new Error(
              `spend fuzz seed ${seed} step ${step} ${name} ${key} ${zone} levels=${levels} ` +
                `${JSON.stringify(item)} differs in ${fields.join(",")}: ` +
                fields
                  .map(
                    (field) =>
                      `${field} got ${JSON.stringify(got[key]![field]).slice(0, 400)} want ` +
                      `${JSON.stringify(expected[key]![field]).slice(0, 400)}`,
                  )
                  .join("; "),
            );
          }
        }
      }
    };

    const steps = 40;
    for (let step = 0; step < steps; step++) {
      const op = rand(100);
      // Deleting, moving or rescheduling a call, deleting a chat, hiding or
      // showing one, and changing a root's project or agent take calls out
      // of rows that keep their recording time.
      if (op >= 31 && op < 75) lowered = true;
      if (op < 31) {
        await record(1 + rand(4));
      } else if (op < 35) {
        await edgePair(
          rand(2) === 0 ? "end" : "start",
          pick(chats),
          Math.floor(instant() / DAY) * DAY,
        );
      } else if (op < 43) {
        const ids = await live();
        if (ids.length > 0) {
          const target = (await aim())?.id ?? pick(ids);
          await shared.admin`delete from model_call_facts where id = ${target}::uuid`;
        }
      } else if (op < 48) {
        const ids = await live();
        if (ids.length > 0) {
          const target = (await aim())?.id ?? pick(ids);
          await shared.admin`update model_call_facts set session_id = ${pick(chats)}::uuid
            where id = ${target}::uuid`;
        }
      } else if (op < 52) {
        const ids = await live();
        if (ids.length > 0) {
          const target = (await aim())?.id ?? pick(ids);
          await shared.admin`update model_call_facts set scheduled_task_id = ${pick([...tasks, null])}::uuid
            where id = ${target}::uuid`;
        }
      } else if (op < 55) {
        // A chat without workers of its own is deleted.
        const leaves = chats.filter((id) => !roots.includes(id));
        if (leaves.length > 0) {
          const aimed = (await aim())?.session;
          const doomed = aimed !== undefined && leaves.includes(aimed) ? aimed : pick(leaves);
          await shared.admin`delete from sessions where id = ${doomed}::uuid`;
          chats.splice(chats.indexOf(doomed), 1);
        }
      } else if (op < 60) {
        // A root chat becomes private, or shared again.
        const shown = roots.filter((id) => id !== large);
        const aimed = (await aim())?.root;
        await flip(aimed !== undefined && shown.includes(aimed) ? aimed : pick(shown));
      } else if (op < 64) {
        // A root chat made private (or shared) and back before its move
        // runs, behind another root's change, with a call of it recorded
        // and folded meanwhile.
        const shown = roots.filter((id) => id !== large);
        const target = pick(shown);
        await undo(
          target,
          pick(roots.filter((id) => id !== target)),
          Math.floor(instant() / MINUTE) * MINUTE,
        );
      } else if (op < 70) {
        const aimed = (await aim())?.root;
        await shared.admin`update sessions set channel_id = ${pick([...projects, null])}::uuid
          where id = ${aimed ?? pick(roots)}::uuid`;
      } else if (op < 75) {
        // A chat's agent is set once: a root chat without one gets one.
        const aimed = (await aim())?.root;
        await shared.admin`update sessions set agent_id = ${pick(agents)}::uuid
          where id = ${aimed ?? pick(roots)}::uuid and agent_id is null`;
      } else if (op < 90) {
        for (let k = 1 + rand(3); k > 0; k--) await maintainOnce(pick([2, 7, 40, 5_000]), fold);
      } else if (op < 93) {
        // The day rollups and the levels emptied and backfilled again, as
        // at a rollout.
        await forgetDayRollups(accountId);
        await shared.admin`delete from opengeni_private.insights_usage_chat_dims where account_id = ${accountId}::uuid`;
        await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
          set ready = false, backfilled_from = null, level_hours = null
          where account_id = ${accountId}::uuid`;
      } else if (op < 96 && !levels) {
        await fold.unsafe(`set opengeni.insights_usage_level_hours = '1'`);
        levels = true;
      }
      if (step === steps / 2) await checkpoint(step);
    }
    await checkpoint(steps);
    // Two shared chats of one attribute set with calls of one day, provider
    // and model, the later one recorded last; then that chat is made
    // private. Viewers who no longer see it read the other call's time, not
    // an earlier one (its rows lost their recording time).
    const twins = [await chat(grant), await chat(grant)];
    const probeAt = Math.floor((now.getTime() - 2 * DAY) / DAY) * DAY + 5 * HOUR;
    for (const [i, sessionId] of twins.entries()) {
      const at = new Date(probeAt + i * MINUTE);
      const one = await call(grant, { sessionId, at, provider: "openai", model: "m-probe" });
      made.push(one.id);
      const [stamp] = await shared.admin<{ at: Date }[]>`
        select recorded_at as at from model_call_facts where id = ${one.id}::uuid`;
      ever.push({ at: at.getTime(), recorded: stamp!.at.getTime() });
      await debit(grant, { of: one, at, micros: 11, sessionId });
    }
    await foldAll();
    await transitionSessionVisibility(client.db, {
      workspaceId,
      sessionId: twins[1]!,
      actorSubjectId: subjectId,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: `fuzz-probe-${twins[1]}`,
    });
    lowered = true;
    await foldAll();
    const probeWindow = {
      range: "custom" as const,
      from: new Date(probeAt - 3 * HOUR).toISOString(),
      to: new Date(now.getTime()).toISOString(),
    };
    await checkpoint(steps + 1, [{ range: "30d" }, probeWindow]);
    // Two pairs on recent days, the later pair's call past its edge the
    // latest recording: the owner reads windows ending at that edge, and
    // starting at the other pair's.
    const startEdge = await edgePair(
      "start",
      twins[0]!,
      Math.floor((now.getTime() - 4 * DAY) / DAY) * DAY,
    );
    const endEdge = await edgePair(
      "end",
      twins[0]!,
      Math.floor((now.getTime() - 3 * DAY) / DAY) * DAY,
    );
    await foldAll();
    const custom = (from: number, to: number) => ({
      range: "custom" as const,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    });
    await checkpoint(
      steps + 2,
      [custom(endEdge - 20 * DAY, endEdge), custom(startEdge, endEdge)],
      false,
    );
    // The first twin made private and shared again before its move runs,
    // behind the second twin's change, with a call of it recorded last and
    // folded meanwhile.
    await undo(twins[0]!, twins[1]!, Math.floor((now.getTime() - 5 * DAY) / MINUTE) * MINUTE);
    await foldAll();
    await checkpoint(steps + 3, [{ range: "30d" }], false);
    await foldAll();
    await checkpoint(steps + 4);
  } finally {
    if (zone !== "UTC") {
      await shared.admin.unsafe(
        `alter role "${appRole}" in database "${database!.name}" reset timezone`,
      );
      await reader.close();
    }
    await fold.unsafe("reset timezone");
    await fold.unsafe("reset opengeni.insights_usage_level_hours");
    fold.release();
  }
  return reads;
}

// Spend's day, hour and month boundaries are UTC ones. A calendar interval
// added to a timestamptz counts in the session's TimeZone: on a session in
// America/New_York, a UTC day plus interval '1 day' across a DST change
// ends an hour off midnight, and a UTC month start plus interval '1 month'
// lands days early (1 March 00:00 UTC is 28 February locally). Read,
// folded and backfilled on such sessions, across the US spring (8 March
// 2026) and autumn (1 November 2026) changes and month edges, Spend still
// reads exactly as per chat, from the levels and from 1977's day rollups.
test("Spend reads exactly as per chat on a session outside UTC across DST changes and month edges", async () => {
  const zone = "America/New_York";
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const privateChat = await chat(grant, { private: true });
  const other = await chat(grant);
  const chats = [root, child, privateChat, other];
  const utc = (value: string) => new Date(value);
  // Days left empty: after the spring window's end (so its last day is read
  // whole), and in May between the month-edge window's end and 31 May.
  const empty = new Set(["2026-03-09"]);
  for (let day = 20; day <= 30; day++) empty.add(`2026-05-${day}`);
  const times: Date[] = [];
  for (
    let at = utc("2026-01-03T03:13:00Z").getTime();
    at < utc("2026-11-29T00:00:00Z").getTime();
  ) {
    if (!empty.has(new Date(at).toISOString().slice(0, 10))) times.push(new Date(at));
    at += 4 * DAY + 5 * HOUR;
  }
  for (const at of [
    "2026-02-28T23:30:00Z",
    "2026-03-01T00:30:00Z",
    "2026-03-07T23:10:00Z",
    "2026-03-08T00:20:00Z",
    "2026-03-08T12:00:00Z",
    "2026-03-08T23:10:00Z",
    "2026-03-31T23:10:00Z",
    "2026-04-01T00:10:00Z",
    "2026-05-19T22:00:00Z",
    "2026-05-31T23:00:00Z",
    "2026-10-31T23:10:00Z",
    "2026-11-01T05:30:00Z",
    "2026-11-01T23:10:00Z",
    "2026-11-02T00:40:00Z",
    "2026-11-02T10:00:00Z",
  ]) {
    times.push(utc(at));
  }
  // Recorded oldest first, as calls are.
  times.sort((x, y) => x.getTime() - y.getTime());
  let n = 0;
  for (const at of times) {
    n += 1;
    const sessionId = chats[n % chats.length]!;
    const made = await call(grant, {
      sessionId,
      at,
      provider: n % 5 === 0 ? "anthropic" : "openai",
      model: `m-${n % 3}`,
    });
    await debit(grant, { of: made, at, micros: 100 + n, sessionId });
  }

  // The worker's maintenance, on an owner session in that zone.
  const zoned = await owner.reserve();
  const [database] = await shared.admin<{ name: string }[]>`select current_database() as name`;
  const appRole = decodeURIComponent(new URL(shared.appUrl).username);
  let reader: ReturnType<typeof createDb> | undefined;
  try {
    await zoned.unsafe(`set timezone to '${zone}'`);
    for (let calls = 0; (await maintainOnce(5_000, zoned)) > 0; calls++) {
      if (calls > 10_000) throw new Error("charge rollup maintenance did not finish");
    }
    await expectRollupsExact(accountId, [workspaceId]);
    expect(await dayReader(accountId, workspaceId)).toBe(2);

    // Spend's reads, on app sessions in that zone.
    await shared.admin.unsafe(
      `alter role "${appRole}" in database "${database!.name}" set timezone to '${zone}'`,
    );
    reader = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
    const probe = postgres(shared.appUrl, { max: 1, onnotice: () => {} });
    const [setting] = await probe<{ zone: string }[]>`select current_setting('TimeZone') as zone`;
    await probe.end();
    expect(setting!.zone).toBe(zone);

    const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
    const now = new Date();
    const windows: Record<string, Record<string, string>> = {
      // Ends on the spring change's UTC day, at its latest call.
      springEnd: { range: "custom", from: "2026-02-15T05:00Z", to: "2026-03-08T23:30Z" },
      // Starts mid-day on it, ends mid-April.
      springStart: { range: "custom", from: "2026-03-08T12:30Z", to: "2026-04-20T06:00Z" },
      autumnEnd: { range: "custom", from: "2026-10-10T07:00Z", to: "2026-11-01T23:30Z" },
      autumnStart: { range: "custom", from: "2026-11-01T12:30Z", to: "2026-11-25T09:00Z" },
      // Across the end of March, ending in May with nothing after it but
      // a call on 31 May.
      monthEdge: { range: "custom", from: "2026-03-31T22:00Z", to: "2026-05-20T04:00Z" },
      months: { range: "custom", from: "2026-01-01", to: "2026-11-30" },
    };
    const read = async () => {
      const responses: Record<string, unknown> = {};
      for (const subject of [subjectId, stranger]) {
        for (const [name, window] of Object.entries(windows)) {
          const queries: Record<string, Record<string, unknown>> = {
            model: { groupBy: "model" },
            person: { groupBy: "person" },
            project: { groupBy: "project" },
            rootSession: { groupBy: "rootSession" },
            filtered: { groupBy: "model", rootSessionId: [root] },
          };
          for (const [label, query] of Object.entries(queries)) {
            responses[`${subject}/${name}/${label}`] = await withSessionRlsActorContext(
              { subjectId: subject },
              () =>
                readInsightsUsage(reader!.db, {
                  accountId,
                  workspaceId,
                  detailsWorkspaceIds: [workspaceId],
                  now,
                  query: InsightsUsageQuery.parse({ ...window, ...query, seriesGroups: true }),
                }),
            );
          }
        }
      }
      return responses;
    };
    const rawRead = async () => {
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
        where account_id = ${accountId}::uuid`;
      const raw = await read();
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
        where account_id = ${accountId}::uuid`;
      return raw;
    };
    const raw = await rawRead();
    const owned = raw[`${subjectId}/springEnd/model`] as {
      totals: { calls: number; chargedMicros: number };
      series: Array<{ start: string }>;
    };
    expect(owned.totals.calls).toBeGreaterThan(5);
    // The day buckets start at UTC midnights.
    const series = (raw[`${subjectId}/months/model`] as { series: Array<{ start: string }> })
      .series;
    expect(series.length).toBe(334);
    for (const point of series) expect(new Date(point.start).getTime() % DAY).toBe(0);
    // From the levels.
    expect(await read()).toEqual(raw);
    // From 1977's day rollups, as while a scope's levels are backfilled.
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set levels_ready = false
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(await dayReader(accountId, workspaceId)).toBe(1);
    expect(await read()).toEqual(raw);
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set levels_ready = true
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(await dayReader(accountId, workspaceId)).toBe(2);
  } finally {
    await shared.admin.unsafe(
      `alter role "${appRole}" in database "${database!.name}" reset timezone`,
    );
    await reader?.close();
    await zoned.unsafe("reset timezone");
    zoned.release();
  }
}, 600_000);

// A fold pass holds the ledger and the calls against a TRUNCATE until it
// commits, so one never lands between the fold's reads and writes.
test("a fold pass keeps a TRUNCATE of the ledger out until it commits", async () => {
  await maintain();
  const grant = await workspace();
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  await debit(grant, { at, micros: 9, sessionId });
  await owner.begin(async (tx) => {
    const [row] = await tx<{ units: number }[]>`
      select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false) as units`;
    expect(row!.units).toBeGreaterThan(0);
    // What a TRUNCATE needs, without truncating anything.
    await expect(
      shared.admin.begin(async (other) => {
        await other`lock table credit_ledger_entries in access exclusive mode nowait`;
      }),
    ).rejects.toThrow(/could not obtain lock/);
  });
  await expectRollupsExact(grant.accountId, [grant.workspaceId]);
}, 300_000);

// "Data through" is the latest recording time of the calls a viewer sees as
// items. A move never lowers a row's recording time (as 1977 and a delete
// do not), so once a chat is made private, or a tree whose root was, a
// viewer who no longer sees it reads a time no earlier than the per-chat
// read's and no later than the latest call recorded. Reset to their day's
// start, the rows it left showed an earlier time than the per-chat read
// when they kept other calls.
test("data through stays between the per-chat read and the latest call once a chat is made private", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const shown = await chat(grant);
  const root = await chat(grant);
  const children = [
    await chat(grant, { parentSessionId: root }),
    await chat(grant, { parentSessionId: root }),
  ];
  const hiding = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / DAY) * DAY + 3 * HOUR);
  // Recorded in this order, so the chat made private holds the latest call,
  // and the second latest is in the same rows.
  for (const sessionId of [shown, root, ...children, hiding]) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 10, sessionId });
  }
  await maintain();
  const read = async () =>
    (
      (await withSessionRlsActorContext({ subjectId: stranger }, () =>
        readInsightsUsage(client.db, {
          accountId,
          workspaceId,
          detailsWorkspaceIds: [workspaceId],
          now: new Date(),
          query: InsightsUsageQuery.parse({ range: "30d", groupBy: "model" }),
        }),
      )) as { dataThrough: string | null }
    ).dataThrough;
  const through = async () => {
    const rolled = await read();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    const raw = await read();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
    return { rolled: new Date(rolled!).getTime(), raw: new Date(raw!).getTime() };
  };
  const recorded = async (sessionId: string) =>
    (
      await shared.admin<{ at: Date }[]>`
        select max(recorded_at) as at from opengeni_private.insights_usage_hourly_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and session_id = ${sessionId}::uuid`
    )[0]!.at.getTime();
  const first = await through();
  expect(first.rolled).toBe(first.raw);
  expect(first.raw).toBe(await recorded(hiding));

  // A chat made private: the stranger no longer sees its call.
  await transitionSessionVisibility(client.db, {
    workspaceId,
    sessionId: hiding,
    actorSubjectId: grant.subjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `charge-rollups-private-${hiding}`,
  });
  await maintain();
  const hidden = await through();
  expect(hidden.raw).toBe(await recorded(children[1]!));
  expect(hidden.rolled).toBeGreaterThanOrEqual(hidden.raw);
  expect(hidden.rolled).toBeLessThanOrEqual(await recorded(hiding));

  // A tree whose root is made private, with a call recorded while its chats
  // move one fold at a time.
  await transitionSessionVisibility(client.db, {
    workspaceId,
    sessionId: root,
    actorSubjectId: grant.subjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `charge-rollups-private-${root}`,
  });
  const late = await call(grant, { sessionId: children[0]!, at: new Date(at.getTime() + HOUR) });
  await debit(grant, { of: late, at: late.at, micros: 10, sessionId: children[0]! });
  for (let folds = 0; (await queued(accountId)) > 0; folds++) {
    if (folds > 50) throw new Error("the tree did not finish moving");
    await maintainOnce(1);
  }
  const tree = await through();
  expect(tree.raw).toBe(await recorded(shown));
  expect(tree.rolled).toBeGreaterThanOrEqual(tree.raw);
  expect(tree.rolled).toBeLessThanOrEqual(await recorded(children[0]!));
  await expectRollupsExact(accountId, [workspaceId]);

  // A chat made private, a call recorded and folded while its move is
  // queued (behind another chat's), then shared again before the move
  // runs: the move finds nothing to move, and the call's recording time
  // was given at the fold, so "data through" is that call's. Withheld at
  // the fold for the move to add, it was lost and "data through" stayed
  // earlier than the per-chat read.
  const undone = await chat(grant);
  const early = await call(grant, { sessionId: undone, at });
  await debit(grant, { of: early, at, micros: 10, sessionId: undone });
  await maintain();
  const ahead = await chat(grant);
  const visibility = async (
    sessionId: string,
    target: "user_private" | "workspace_shared",
    epoch: number,
  ) =>
    transitionSessionVisibility(client.db, {
      workspaceId,
      sessionId,
      actorSubjectId: grant.subjectId,
      targetVisibility: target,
      expectedAuthorityEpoch: epoch,
      operationKey: `charge-rollups-${target}-${sessionId}-${epoch}`,
    });
  await visibility(ahead, "user_private", 1);
  await visibility(undone, "user_private", 1);
  const meanwhile = await call(grant, { sessionId: undone, at: new Date(at.getTime() + 2 * HOUR) });
  await debit(grant, { of: meanwhile, at: meanwhile.at, micros: 10, sessionId: undone });
  await maintainOnce(1);
  expect(await queued(accountId)).toBeGreaterThan(0);
  await visibility(undone, "workspace_shared", 2);
  await maintain();
  const undoneRead = await through();
  expect(undoneRead.raw).toBe(await recorded(undone));
  expect(undoneRead.rolled).toBe(undoneRead.raw);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// Spend's day reader (1977's, which every scope without the levels uses)
// reads the folded day rollups and the queues not folded yet in one
// snapshot, so a fold that commits during a read never drops what it
// moved. Its readers were VOLATILE, so the queues were read in a later
// snapshot than the rollups; a lock taken inside the queue read holds it at
// that point while a fold commits.
test("a read that overlaps a fold reads the rollups and the queues in one snapshot", async () => {
  await maintain();
  const small = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "100000" },
    onnotice: () => {},
  });
  const holder = await shared.admin.reserve();
  const inputs =
    "opengeni_insights_internal.insights_usage_day_inputs(uuid,uuid,timestamptz,timestamptz)";
  const [found] = await owner<{ definition: string }[]>`
    select pg_get_functiondef(${inputs}::regprocedure) as definition`;
  const definition = found!.definition;
  const key = 1_977_000 + Math.floor(Math.random() * 1_000_000);
  try {
    const grant = await workspace();
    const { accountId, workspaceId, subjectId } = grant;
    const sessionId = await chat(grant);
    const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
    const charge = async (micros: number) => {
      const made = await call(grant, { sessionId, at });
      await debit(grant, { of: made, at, micros, sessionId });
    };
    for (let i = 0; i < 5; i++) await charge(100);
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 1_000) throw new Error("maintenance did not finish");
    }
    for (let i = 0; i < 3; i++) await charge(1_000);
    expect(await dayReader(accountId, workspaceId)).toBe(1);
    const now = new Date();
    const read = () =>
      withSessionRlsActorContext({ subjectId }, () =>
        readInsightsUsage(client.db, {
          accountId,
          workspaceId,
          detailsWorkspaceIds: [workspaceId],
          now,
          query: InsightsUsageQuery.parse({ range: "30d", groupBy: "model" }),
        }),
      ) as Promise<{ totals: { calls: number; chargedMicros: number } }>;
    const before = await read();
    expect(before.totals).toMatchObject({ calls: 8, chargedMicros: 3_500 });

    // The queue read waits on the holder's lock, after the read's snapshot.
    const held = definition.replace(
      /\n(\s*)BEGIN\n/,
      `\n$1BEGIN\n$1  PERFORM pg_advisory_lock_shared(${key}); PERFORM pg_advisory_unlock_shared(${key});\n`,
    );
    expect(held).not.toBe(definition);
    await owner.unsafe(held);
    await holder`select pg_advisory_lock(${key})`;
    const reading = read();
    for (let waits = 0; ; waits++) {
      const [lock] = await shared.admin<{ waiting: number }[]>`
        select count(*)::int as waiting from pg_locks
        where locktype = 'advisory' and not granted and objid = ${key}`;
      if (lock!.waiting > 0) break;
      if (waits > 200) throw new Error("the read never reached the queue read");
      await Bun.sleep(50);
    }
    await small`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    expect(await queued(accountId)).toBe(0);
    await holder`select pg_advisory_unlock(${key})`;
    const during = await reading;
    expect(during.totals).toMatchObject({ calls: 8, chargedMicros: 3_500 });
    expect(during).toEqual(before);
    await owner.unsafe(definition);
    expect(await read()).toEqual(before);
    await expectRollupsExact(accountId, [workspaceId]);
  } finally {
    await owner.unsafe(definition);
    await holder`select pg_advisory_unlock_all()`;
    holder.release();
    await small.end();
  }
}, 300_000);

// What a statement reads of some tables, from the transaction's statistics
// counters. Those also hold the connection's earlier transactions until its
// statistics are flushed (at most once a second), so the counters taken at
// the start of the same transaction are subtracted.
type TableReads = { rows: number; blocks: number; scans: number };
async function readsOf(
  tx: postgres.TransactionSql,
  tables: string[],
  statement: () => Promise<unknown>,
): Promise<Record<string, TableReads>> {
  const counters = async () => {
    const rows = await tx<{ name: string; rows: string; blocks: string; scans: string }[]>`
      select c.relname as name,
        (coalesce(t.seq_tup_read, 0) + coalesce(t.idx_tup_fetch, 0))::text as rows,
        (select coalesce(sum(pg_stat_get_xact_blocks_fetched(i.indexrelid)), 0)
          from pg_index i where i.indrelid = c.oid)::text as blocks,
        coalesce(t.idx_scan, 0)::text as scans
      from pg_class c left join pg_stat_xact_user_tables t on t.relid = c.oid
      where c.oid = any(${tables}::text[]::regclass[])`;
    return new Map(rows.map((row) => [row.name, row]));
  };
  const before = await counters();
  await statement();
  const after = await counters();
  return Object.fromEntries(
    [...after].map(([name, row]) => {
      const was = before.get(name)!;
      return [
        name,
        {
          rows: Number(row.rows) - Number(was.rows),
          blocks: Number(row.blocks) - Number(was.blocks),
          scans: Number(row.scans) - Number(was.scans),
        },
      ];
    }),
  );
}

// Right after 2002 empties the chat sets, every scope backfills into tables
// whose statistics predate its rows, so the planner may take the chat sets'
// root or workspace index for a lookup by chat. A backfill step looks its
// chats' sets up in one statement, so what it reads of the chat sets grows
// with the workspace's chat sets once, not once per chat of the step.
test("a backfill step reads the chat sets once whatever their statistics", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  const chats = 100;
  for (let i = 0; i < chats; i++) {
    const sessionId = await chat(grant);
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 7, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const table = "opengeni_private.insights_usage_chat_dims";
  const fillers = 20_000;
  await shared.admin.unsafe(`alter table ${table} set (autovacuum_enabled = false)`);
  try {
    // As 2002 leaves a scope, with statistics taken before its chat sets.
    await forgetDayRollups(accountId);
    await shared.admin`delete from opengeni_private.insights_usage_chat_dims
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set ready = false, backfilled_from = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await shared.admin.unsafe(`analyze ${table}`);
    // The chat sets the workspace's earlier steps recorded, without a root.
    const [set] = await owner<{ id: string }[]>`
      select opengeni_insights_internal.insights_usage_absent_dim(${accountId}::uuid, ${workspaceId}::uuid)::text as id`;
    await shared.admin`insert into opengeni_private.insights_usage_chat_dims
        (account_id, workspace_id, session_id, root_session_id, dim_id)
      select ${accountId}::uuid, ${workspaceId}::uuid, gen_random_uuid(), null, ${set!.id}::bigint
      from generate_series(1, ${fillers})`;
    let read = 0;
    for (let steps = 0; ; steps++) {
      if (steps > 100) throw new Error("the backfill did not finish");
      const step = await owner.begin(async (tx) => {
        const reads = await readsOf(
          tx,
          [table],
          () => tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, true)`,
        );
        const [scope] = await tx<{ ready: boolean }[]>`
          select s.ready from opengeni_private.insights_usage_day_rollup_scopes s
          where s.account_id = ${accountId}::uuid and s.workspace_id = ${workspaceId}::uuid`;
        return { read: Object.values(reads)[0]!.rows, ready: scope!.ready };
      });
      read += step.read;
      if (step.ready) break;
    }
    // Per chat it would be at least chats × fillers (2,000,000).
    expect(read).toBeLessThan(5 * (fillers + chats));
  } finally {
    await shared.admin`delete from opengeni_private.insights_usage_chat_dims c
      where c.account_id = ${accountId}::uuid and c.workspace_id = ${workspaceId}::uuid
        and not exists (select 1 from sessions s where s.id = c.session_id)`;
    await shared.admin.unsafe(`alter table ${table} reset (autovacuum_enabled)`);
    await shared.admin.unsafe(`analyze ${table}`);
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// A root's set moves whole (its root rollups, then its chats). With
// statistics that predate the workspace's rows, joins by root and set could
// plan a pass of the workspace's root rollups and chat sets for each moving
// set. Each set reads its own rows instead, so what one fold that moves
// every large tree reads of those tables follows the trees, not the
// workspace's rows times the sets.
test("a whole-set move reads each set's own rows whatever the statistics", async () => {
  await maintain();
  const tables = [
    "opengeni_private.insights_usage_root_rollups",
    "opengeni_private.insights_usage_dims",
    "opengeni_private.insights_usage_chat_dims",
  ];
  for (const table of tables) {
    await shared.admin.unsafe(`alter table ${table} set (autovacuum_enabled = false)`);
    await shared.admin.unsafe(`analyze ${table}`);
  }
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const fillers = 20_000;
  try {
    const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
    const roots: string[] = [];
    for (let t = 0; t < 5; t++) {
      const root = await chat(grant);
      roots.push(root);
      for (let i = 0; i < 64; i++) {
        const sessionId = i === 0 ? root : await chat(grant, { parentSessionId: root });
        const made = await call(grant, { sessionId, at });
        await debit(grant, { of: made, at, micros: 11, sessionId });
      }
    }
    await maintain();
    await expectRollupsExact(accountId, [workspaceId]);
    // Root rollups of other roots and chat sets of other chats of the
    // workspace, recorded after the statistics.
    await shared.admin`
      insert into opengeni_private.insights_usage_root_rollups
      select (jsonb_populate_record(null::opengeni_private.insights_usage_root_rollups,
        to_jsonb(r) || jsonb_build_object('root_session_id', gen_random_uuid()))).*
      from (select * from opengeni_private.insights_usage_root_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid limit 1) r
      cross join generate_series(1, ${fillers})`;
    const [set] = await owner<{ id: string }[]>`
      select opengeni_insights_internal.insights_usage_absent_dim(${accountId}::uuid, ${workspaceId}::uuid)::text as id`;
    await shared.admin`insert into opengeni_private.insights_usage_chat_dims
        (account_id, workspace_id, session_id, root_session_id, dim_id)
      select ${accountId}::uuid, ${workspaceId}::uuid, gen_random_uuid(), null, ${set!.id}::bigint
      from generate_series(1, ${fillers})`;
    const project = await withSessionRlsActorContext({ subjectId }, () =>
      createChannel(client.db, { accountId, workspaceId, name: "Whole-set moves" }),
    );
    await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = any(${roots}::uuid[])`;
    const move = (tx: postgres.TransactionSql) =>
      readsOf(
        tx,
        tables,
        () => tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(1000, false)`,
      );
    // First the move as the planner can take it while the chat sets'
    // statistics predate the workspace's rows: every lookup by root on the
    // workspace's index (the root index is dropped in a transaction that is
    // then rolled back, the move with it).
    class Rollback extends Error {
      constructor(readonly reads: Record<string, TableReads>) {
        super("rolled back");
      }
    }
    let worst: Record<string, TableReads> | undefined;
    try {
      await owner.begin(async (tx) => {
        await tx`drop index opengeni_private.insights_usage_chat_dims_root_idx`;
        throw new Rollback(await move(tx));
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
      worst = error.reads;
    }
    const reads = await owner.begin((tx) => move(tx));
    console.log("whole-set moves read", JSON.stringify({ worst, reads }));
    const [moves] = await shared.admin<{ rows: number }[]>`
      select count(*)::int as rows from opengeni_private.insights_usage_attr_changes
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(moves!.rows).toBe(0);
    for (const read of [worst!, reads]) {
      // The sets' own root rollups, never the workspace's for each set.
      expect(read.insights_usage_root_rollups!.rows).toBeLessThan(fillers);
      // At most a pass of the workspace's chat sets for each of the move's
      // lookups (by the moving chats' ids, and by the moving roots: four),
      // never one for each of the 5 sets.
      expect(read.insights_usage_chat_dims!.rows).toBeLessThan(5 * fillers);
      expect(read.insights_usage_dims!.rows).toBeLessThan(fillers);
    }
  } finally {
    await shared.admin`delete from opengeni_private.insights_usage_root_rollups r
      where r.account_id = ${accountId}::uuid and r.workspace_id = ${workspaceId}::uuid
        and not exists (select 1 from sessions s where s.id = r.root_session_id)`;
    await shared.admin`delete from opengeni_private.insights_usage_chat_dims c
      where c.account_id = ${accountId}::uuid and c.workspace_id = ${workspaceId}::uuid
        and not exists (select 1 from sessions s where s.id = c.session_id)`;
    for (const table of tables) {
      await shared.admin.unsafe(`alter table ${table} reset (autovacuum_enabled)`);
      await shared.admin.unsafe(`analyze ${table}`);
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// One large root whose chats hold many attribute sets (here 64, by owner).
// The root rollups' key orders a root's rows by day before set, so looking
// one set up reads the root's whole key range: a move (and the reader's swap
// of queued sets) that looked each set up on its own rescanned the root once
// per set. Each now reads each moving root's rows once, with statistics
// taken before any of them. A btree filters a set inside the index, so the
// rescans show as index scans and index blocks, not rows.
test("a root with many attribute sets moves reading its rows once", async () => {
  await maintain();
  const tables = [
    "opengeni_private.insights_usage_root_rollups",
    "opengeni_private.insights_usage_dims",
    "opengeni_private.insights_usage_chat_dims",
  ];
  for (const table of tables) {
    await shared.admin.unsafe(`alter table ${table} set (autovacuum_enabled = false)`);
    await shared.admin.unsafe(`analyze ${table}`);
  }
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const fillers = 20_000;
  try {
    const root = await chat(grant);
    const tree = [root];
    for (let i = 0; i < 63; i++) tree.push(await chat(grant, { parentSessionId: root }));
    // Each child its own owner, so its own attribute set. Set before any of
    // its calls exist, past the authority guard (a test-only shortcut).
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      for (const [i, sessionId] of tree.slice(1).entries()) {
        await tx`update sessions set owner_subject_id = ${`user:many-sets-${i}`}
          where id = ${sessionId}::uuid`;
      }
    });
    const days = 24;
    const first = Math.floor((Date.now() - 2 * DAY) / DAY) * DAY + 3 * HOUR;
    for (let d = 0; d < days; d++) {
      const at = new Date(first - d * 15 * DAY);
      for (const sessionId of tree) {
        const made = await call(grant, { sessionId, at });
        await debit(grant, { of: made, at, micros: 7, sessionId });
      }
    }
    await maintain();
    await expectRollupsExact(accountId, [workspaceId]);
    const [shape] = await shared.admin<{ rows: number; sets: number }[]>`
      select count(*)::int as rows, count(distinct dim_id)::int as sets
      from opengeni_private.insights_usage_root_rollups
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
        and root_session_id = ${root}::uuid`;
    expect(shape!.sets).toBe(64);
    expect(shape!.rows).toBe(64 * days);
    // Root rollups of other roots of the workspace, recorded after the
    // statistics: a pass of the workspace's rows would read them.
    await shared.admin`
      insert into opengeni_private.insights_usage_root_rollups
      select (jsonb_populate_record(null::opengeni_private.insights_usage_root_rollups,
        to_jsonb(r) || jsonb_build_object('root_session_id', gen_random_uuid()))).*
      from (select * from opengeni_private.insights_usage_root_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid limit 1) r
      cross join generate_series(1, ${fillers})`;
    const project = await withSessionRlsActorContext({ subjectId }, () =>
      createChannel(client.db, { accountId, workspaceId, name: "Many sets" }),
    );
    await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${root}::uuid`;
    const reads = (statement: (tx: postgres.TransactionSql) => Promise<unknown>) =>
      owner.begin(
        async (tx) => Object.values(await readsOf(tx, [tables[0]!], () => statement(tx)))[0]!,
      );
    // Spend's read while the move is queued swaps the root's sets.
    const reading = await reads(async (tx) => {
      await tx`select set_config('opengeni.insights_usage_day_protocol', '2', true)`;
      // As the runtime sets on each transaction (sessions' policies need it).
      await tx`select set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
      // Whole days only (lo = first_day, hi = last_day): no edge scans.
      const lo = new Date(Math.floor((first - 365 * DAY) / DAY) * DAY);
      const hi = new Date(Math.floor((first + DAY) / DAY) * DAY);
      await tx`select count(*) from opengeni_insights_internal.insights_usage_day_extra(
        ${accountId}::uuid, ${workspaceId}::uuid, ${lo}::timestamptz, ${hi}::timestamptz,
        ${lo}::timestamptz, ${hi}::timestamptz)`;
    });
    const moving = await reads(
      (tx) => tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(1000, false)`,
    );
    console.log("many sets: root rows", shape!.rows, "read", JSON.stringify({ reading, moving }));
    const [moves] = await shared.admin<{ rows: number }[]>`
      select count(*)::int as rows from opengeni_private.insights_usage_attr_changes
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(moves!.rows).toBe(0);
    // The read: no pass of the workspace's root rollups, and a few scans of
    // the root's range, not one per set (64).
    expect(reading.rows).toBeLessThan(fillers);
    expect(reading.scans).toBeLessThan(64);
    expect(reading.blocks).toBeLessThan(shape!.rows / 4);
    // The move: its writes look up the rows they touch (about 3 per root row
    // here); looking each set up on its own added 2 scans per set (128).
    expect(moving.scans).toBeLessThan(3 * shape!.rows + 32);
  } finally {
    await shared.admin`delete from opengeni_private.insights_usage_root_rollups r
      where r.account_id = ${accountId}::uuid and r.workspace_id = ${workspaceId}::uuid
        and not exists (select 1 from sessions s where s.id = r.root_session_id)`;
    for (const table of tables) {
      await shared.admin.unsafe(`alter table ${table} reset (autovacuum_enabled)`);
      await shared.admin.unsafe(`analyze ${table}`);
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// A fold or backfill step skipped because another pass holds the scope
// (its advisory lock) proves nothing about the scope's batch, so it does
// not count toward winning back a halving: only a fold that took work or a
// step that advanced does.
test("attempts skipped while another pass holds the scope do not win back its batch", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const charge = async () => {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 19, sessionId });
  };
  await charge();
  await maintain();
  const backoff = async () =>
    (
      await shared.admin<{ failures: number; wins: number }[]>`
        select failures, wins from opengeni_private.insights_usage_fold_backoff
        where account_id = ${accountId}::uuid and workspace_key = ${workspaceId}::uuid`
    )[0];
  const halved = async () => {
    await shared.admin`insert into opengeni_private.insights_usage_fold_backoff
        (account_id, workspace_key, failures, wins, retry_at, last_error)
      values (${accountId}::uuid, ${workspaceId}::uuid, 1, 0, now() - interval '1 second', 'test')
      on conflict (account_id, workspace_key) do update set failures = 1, wins = 0,
        retry_at = now() - interval '1 second'`;
  };
  const holder = await owner.reserve();
  try {
    await holder`select pg_advisory_lock(opengeni_insights_internal.insights_usage_charge_fold_lock(
      ${accountId}::uuid, ${workspaceId}::uuid))`;
    // Folds: the scope has queued work, but another pass holds it.
    await charge();
    await halved();
    for (let attempt = 0; attempt < 4; attempt++) {
      await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    }
    expect(await queued(accountId)).toBeGreaterThan(0);
    expect(await backoff()).toEqual({ failures: 1, wins: 0 });
    // Backfill steps: the scope is being backfilled, but another pass
    // holds it.
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    for (let attempt = 0; attempt < 4; attempt++) {
      await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, true)`;
    }
    expect(await backoff()).toEqual({ failures: 1, wins: 0 });
  } finally {
    await holder`select pg_advisory_unlock_all()`;
    holder.release();
  }
  // Released: the fold and the step advance, and each counts.
  await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
  expect(await backoff()).toEqual({ failures: 1, wins: 1 });
  await maintain();
  await shared.admin`delete from opengeni_private.insights_usage_fold_backoff
    where account_id = ${accountId}::uuid and workspace_key = ${workspaceId}::uuid`;
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);
