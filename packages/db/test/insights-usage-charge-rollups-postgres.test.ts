import { expect, test } from "bun:test";
import { InsightsUsageQuery } from "@opengeni/contracts/insights-usage";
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

// Seeded random changes: calls recorded (late too, up to a year back),
// deleted, back-dated and moved between chats, schedules and days (a call
// moved to a later day within one fold nets its root's sums to nothing);
// debits deleted, changed, back-dated and moved between chats, refunds and
// credits (never charges); chats deleted, hidden and shown again; trees
// moved between projects and agents; projects and agents renamed and
// deleted, schedules deleted; folds in partial batches; the day rollups
// reset and backfilled; the levels threshold crossed; on UTC and New York
// sessions. After them, random windows (ragged edges, partial months, DST
// days, windows ending now, windows of exactly 1, 30, 90, 120 and 365
// days) read the same through the levels,
// 1977's day rollups and per chat, for every grouping and filter, every
// field included, "data through" too: exactly the per-chat read's after
// calls leave rows that keep their recording time (a call deleted, moved
// or rescheduled, a chat deleted or hidden or shown, a root's project or
// agent changed), as 2034 reads it.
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
  // Projects, agents and schedules deleted below: later writes name none of
  // them (they would break a foreign key); reads still may.
  const gone = new Set<string>();
  const alive = (id: string | null | undefined) => (id && gone.has(id) ? null : (id ?? null));
  const now = new Date();
  const span = 400 * DAY;
  const origin = Math.floor((now.getTime() - span) / DAY) * DAY;
  const dst = [Date.parse("2026-03-08T00:00Z"), Date.parse("2026-11-01T00:00Z")].filter(
    (day) => day > origin && day < now.getTime() - DAY,
  );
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
  // Every debit written, with its chat.
  const debits: Array<{ id: string; sessionId: string }> = [];
  const shapes: Array<{ sessionId: string; at: number; provider: string; model: string }> = [];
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
        scheduleId: alive(
          given !== undefined ? given.scheduleId : rand(4) === 0 ? pick(tasks) : null,
        ),
      });
      made.push(one.id);
      if (one.billing === "opengeni_credits") {
        const id = await debit(grant, { of: one, at, micros: 10 + rand(1_000), sessionId });
        debits.push({ id, sessionId });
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
      scheduleId: alive(rand(4) === 0 ? pick(tasks) : null),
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
      const kind = rand(6);
      if (kind === 0) return { range: pick(["30d", "90d"] as const) };
      // Exactly 1, 30, 90, 120 or 365 days, ending now or at a day's start.
      if (kind === 5) {
        const to = rand(2) === 0 ? now.getTime() : Math.floor(instant() / DAY) * DAY + DAY;
        const length = pick([1, 30, 90, 120, 365]) * DAY;
        return {
          range: "custom" as const,
          from: new Date(Math.max(to - length, origin)).toISOString(),
          to: new Date(Math.min(to, now.getTime())).toISOString(),
        };
      }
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
      // Filtered reads of the month and day rollups of the kept attribute
      // sets (2034): by project, person, agent or schedule, alone, together
      // and with provider and model filters, under every grouping they serve.
      { groupBy: "payer", projectId: [pick(projects)] },
      { groupBy: "project", projectId: ["unfiled", pick(projects)] },
      { groupBy: "model", person: [subjectId] },
      { groupBy: "provider", agentId: [pick(agents)] },
      { groupBy: "schedule", scheduleId: [pick(tasks)], agentId: [pick(agents)] },
      { groupBy: "agent", scheduleId: [pick(tasks), pick(tasks)] },
      { groupBy: "person", scheduleId: [pick(tasks)], model: [`openai/m-${rand(3)}`] },
      { groupBy: "payer", person: [subjectId], projectId: ["unfiled", pick(projects)] },
      {
        groupBy: "model",
        projectId: [pick(projects)],
        provider: ["openai"],
        payer: ["opengeni_credits"],
      },
      // By root chat from the root spans (2034): filtered by projects,
      // agents or people (with a model, the day rollups).
      { groupBy: "rootSession", projectId: ["unfiled", pick(projects)] },
      { groupBy: "rootSession", agentId: [pick(agents)], person: [subjectId] },
      { groupBy: "rootSession", model: [`openai/m-${rand(3)}`], projectId: [pick(projects)] },
      // Filters that keep every attribute set (every project and
      // "unfiled"), read from the axis rollups (2034), and every agent.
      { groupBy: "person", projectId: ["unfiled", ...projects] },
      { groupBy: "rootSession", projectId: ["unfiled", ...projects] },
      { groupBy: "project", projectId: ["unfiled", ...projects], person: [subjectId] },
      { groupBy: "model", agentId: agents },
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
          const fields = Object.keys(expected[key]!).filter(
            (field) => JSON.stringify(got[key]![field]) !== JSON.stringify(expected[key]![field]),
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
      const op = rand(125);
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
          await shared.admin`update model_call_facts set scheduled_task_id = ${alive(pick([...tasks, null]))}::uuid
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
        await shared.admin`update sessions set channel_id = ${alive(pick([...projects, null]))}::uuid
          where id = ${aimed ?? pick(roots)}::uuid`;
      } else if (op < 75) {
        // A chat's agent is set once: a root chat without one gets one.
        const aimed = (await aim())?.root;
        await shared.admin`update sessions set agent_id = ${alive(pick(agents))}::uuid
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
      } else if (op < 100) {
        if (op < 96 && !levels) {
          await fold.unsafe(`set opengeni.insights_usage_level_hours = '1'`);
          levels = true;
        }
      } else if (op < 106) {
        // A debit deleted, changed, back-dated (up to a year) or moved to
        // another chat.
        if (debits.length > 0) {
          const index = rand(debits.length);
          const { id } = debits[index]!;
          const change = rand(4);
          if (change === 0) {
            await shared.admin`delete from credit_ledger_entries where id = ${id}::uuid`;
            debits.splice(index, 1);
          } else if (change === 1) {
            await shared.admin`update credit_ledger_entries set amount_micros = ${-1 - rand(2_000)}
              where id = ${id}::uuid`;
          } else if (change === 2) {
            await shared.admin`update credit_ledger_entries
              set occurred_at = occurred_at - ${`${1 + rand(365)} days`}::interval
              where id = ${id}::uuid`;
          } else {
            const sessionId = pick(chats);
            await shared.admin`update credit_ledger_entries
              set metadata = ${shared.admin.json({ sessionId })}
              where id = ${id}::uuid`;
            debits[index] = { id, sessionId };
          }
        }
      } else if (op < 109) {
        // A refund and a credit of a recorded call: not charges.
        const ids = await live();
        if (ids.length > 0) {
          const [one] = await shared.admin<
            { turnId: string; sourceKey: string; sessionId: string; at: Date }[]
          >`select turn_id as "turnId", source_key as "sourceKey", session_id as "sessionId",
              occurred_at as at from model_call_facts where id = ${pick(ids)}::uuid`;
          await debit(grant, {
            of: one!,
            at: one!.at,
            micros: -(1 + rand(500)),
            sessionId: one!.sessionId,
            type: rand(2) === 0 ? "model_usage_refund" : "model_usage_debit",
          });
        }
      } else if (op < 114) {
        // A call recorded and folded, then moved to a later day (or back up
        // to a year) within one fold: its root's sums net to nothing.
        const sessionId = pick(chats);
        const at = Math.min(instant(), now.getTime() - 4 * DAY);
        const shape = {
          sessionId,
          provider: rand(4) === 0 ? "anthropic" : "openai",
          model: `m-${rand(3)}`,
          billing: rand(2) === 0 ? ("external" as const) : ("opengeni_credits" as const),
        };
        const first = await call(grant, { ...shape, at: new Date(at) });
        made.push(first.id);
        await foldAll();
        await shared.admin`delete from model_call_facts where id = ${first.id}::uuid`;
        const moved =
          rand(3) === 0 ? Math.max(origin, at - (1 + rand(365)) * DAY) : at + (1 + rand(3)) * DAY;
        const again = await call(grant, { ...shape, at: new Date(moved) });
        made.push(again.id);
        if (again.billing === "opengeni_credits") {
          const id = await debit(grant, { of: again, at: new Date(moved), micros: 9, sessionId });
          debits.push({ id, sessionId });
        }
        shapes.push({ sessionId, at: moved, provider: shape.provider, model: shape.model });
      } else if (op < 117) {
        // A recorded call back-dated, up to a year.
        const ids = await live();
        if (ids.length > 0) {
          const target = (await aim())?.id ?? pick(ids);
          await shared.admin`update model_call_facts
            set occurred_at = greatest(occurred_at - ${`${1 + rand(365)} days`}::interval, ${new Date(origin)}::timestamptz)
            where id = ${target}::uuid`;
        }
      } else if (op < 120) {
        // A project or an agent renamed.
        if (rand(2) === 0) {
          await shared.admin`update channels set name = ${`Fuzz project ${rand(1_000)}`}
            where id = ${pick(projects)}::uuid`;
        } else {
          await shared.admin`update agents set name = ${`Fuzz agent ${rand(1_000)}`}
            where id = ${pick(agents)}::uuid`;
        }
      } else if (op < 125) {
        // A project (its chats become unfiled), an agent or a schedule
        // deleted; filters may still name it.
        const which = rand(3);
        if (which === 0) {
          const project = pick(projects);
          gone.add(project);
          await shared.admin`delete from channels where id = ${project}::uuid`;
        } else if (which === 1) {
          const agent = pick(agents);
          gone.add(agent);
          await shared.admin`delete from agents where id = ${agent}::uuid`;
        } else {
          const task = pick(tasks);
          gone.add(task);
          await shared.admin`delete from scheduled_tasks where id = ${task}::uuid`;
        }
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
    // Windows of exactly 1, 30, 90, 120 and 365 days ending now.
    await checkpoint(
      steps + 5,
      [1, 30, 90, 120, 365].map((days) => custom(now.getTime() - days * DAY, now.getTime())),
      false,
    );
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
// items. A move never lowers a row's recording time, so the rolled-up rows
// alone can hold a time later than any call the viewer still sees once a
// chat is made private, or a tree whose root was. The read finds the time
// from the hourly rows of the chats it sees (2034) and must match the
// per-chat read exactly.
test("data through matches the per-chat read once a chat is made private or its latest call deleted", async () => {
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
  const read = async (range: "30d" | "90d" = "30d") =>
    (
      (await withSessionRlsActorContext({ subjectId: stranger }, () =>
        readInsightsUsage(client.db, {
          accountId,
          workspaceId,
          detailsWorkspaceIds: [workspaceId],
          now: new Date(),
          query: InsightsUsageQuery.parse({ range, groupBy: "model" }),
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
  expect(hidden.rolled).toBe(hidden.raw);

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
  expect(tree.rolled).toBe(tree.raw);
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

  // Older days (read from day and month rows, not the recent hours): the
  // latest call's chat made private, or the latest call deleted, read by
  // the viewer who no longer sees it and by the owner.
  const readAs = async (subjectId: string, range: "30d" | "90d") =>
    (
      (await withSessionRlsActorContext({ subjectId }, () =>
        readInsightsUsage(client.db, {
          accountId,
          workspaceId,
          detailsWorkspaceIds: [workspaceId],
          now: new Date(),
          query: InsightsUsageQuery.parse({ range, groupBy: "model" }),
        }),
      )) as { dataThrough: string | null }
    ).dataThrough;
  const compare = async (subjectId: string, range: "30d" | "90d", latest: string) => {
    expect(await dayReader(accountId, workspaceId)).toBe(2);
    const rolled = await readAs(subjectId, range);
    for (const ready of [false, true]) {
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = ${ready}
        where account_id = ${accountId}::uuid`;
      await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = ${ready}
        where account_id = ${accountId}::uuid`;
      if (!ready) {
        const raw = await readAs(subjectId, range);
        expect(new Date(raw!).getTime()).toBe(await recorded(latest));
        expect({ range, rolled }).toEqual({ range, rolled: raw });
      }
    }
  };
  for (const [back, ranges] of [
    [12, ["30d", "90d"]],
    [45, ["90d"]],
  ] as const) {
    const when = new Date(Math.floor((Date.now() - back * DAY) / DAY) * DAY + 5 * HOUR);
    const kept = await call(grant, { sessionId: shown, at: when });
    await debit(grant, { of: kept, at: when, micros: 10, sessionId: shown });
    // A chat with a call, made private, and a call recorded and folded
    // while its move is queued (behind another chat's).
    const later = await chat(grant);
    const earlier = await call(grant, { sessionId: later, at: when });
    await debit(grant, { of: earlier, at: when, micros: 10, sessionId: later });
    await maintain();
    const before = await chat(grant);
    await visibility(before, "user_private", 1);
    await visibility(later, "user_private", 1);
    const last = await call(grant, { sessionId: later, at: new Date(when.getTime() + MINUTE) });
    await debit(grant, { of: last, at: last.at, micros: 10, sessionId: later });
    await maintainOnce(1);
    expect(await queued(accountId)).toBeGreaterThan(0);
    await maintain();
    for (const range of ranges) await compare(stranger, range, shown);
    // The latest call deleted while an earlier call of the same chat and
    // day stays, so the day and month rows that held it remain.
    const stays = await call(grant, { sessionId: undone, at: when });
    await debit(grant, { of: stays, at: when, micros: 10, sessionId: undone });
    const doomed = await call(grant, {
      sessionId: undone,
      at: new Date(when.getTime() + 2 * MINUTE),
    });
    const charge = await debit(grant, { of: doomed, at: doomed.at, micros: 10, sessionId: undone });
    await maintain();
    await shared.admin`delete from credit_ledger_entries where id = ${charge}::uuid`;
    await shared.admin`delete from model_call_facts where id = ${doomed.id}::uuid`;
    await maintain();
    for (const range of ranges) await compare(grant.subjectId, range, undone);
  }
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

test("idle month discovery skips completed scopes even in a single large account", async () => {
  const { accountId } = await workspace();
  await maintain();
  const ids = Array.from({ length: 2048 }, () => crypto.randomUUID());
  await shared.admin`insert into workspaces (id,account_id,name)
    select id,${accountId}::uuid,'Built '||id from unnest(${ids}::uuid[]) id`;
  await shared.admin`insert into opengeni_private.insights_usage_day_rollup_scopes
      (account_id,workspace_id,ready,levels,levels_ready)
    select ${accountId}::uuid,id,true,true,true from unnest(${ids}::uuid[]) id`;
  await shared.admin`insert into opengeni_private.insights_usage_month_builds
      (account_id,workspace_id,built_from,months_to)
    select ${accountId}::uuid,id,'-infinity',date_trunc('month',now(),'UTC') from unnest(${ids}::uuid[]) id`;
  const tables = [
    "opengeni_private.insights_usage_day_rollup_scopes",
    "opengeni_private.insights_usage_month_builds",
  ];
  for (const table of tables) await shared.admin.unsafe(`analyze ${table}`);
  const probe = async (idle: boolean) =>
    owner.begin(async (tx) => {
      if (idle) await tx`set transaction read only`;
      const reads = await readsOf(tx, tables, async () => {
        const [row] =
          await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000,true) as units`;
        expect(row!.units).toBe(idle ? 0 : 1);
      });
      for (const { rows } of Object.values(reads)) expect(rows).toBeLessThan(128);
    });
  await probe(true);
  await shared.admin`update opengeni_private.insights_usage_month_builds set months_to='2001-01-01'
    where account_id=${accountId}::uuid and workspace_id=${ids[0]!}::uuid`;
  await probe(false);
  await probe(true);
}, 60_000);

test("month maintenance reaches peers past a full window of locked scopes", async () => {
  const { accountId } = await workspace();
  await maintain();
  const ids = Array.from({ length: 65 }, () => crypto.randomUUID()).sort();
  await shared.admin`insert into workspaces (id,account_id,name)
    select id,${accountId}::uuid,'Quiet '||id from unnest(${ids}::uuid[]) id`;
  await shared.admin`insert into opengeni_private.insights_usage_day_rollup_scopes
      (account_id,workspace_id,ready,levels,levels_ready)
    select ${accountId}::uuid,id,true,true,true from unnest(${ids}::uuid[]) id`;
  await shared.admin`insert into opengeni_private.insights_usage_month_builds
      (account_id,workspace_id,built_from,months_to)
    select ${accountId}::uuid,id,'-infinity','2001-01-01' from unnest(${ids}::uuid[]) id`;
  const due = async () =>
    (
      await shared.admin<{ workspace_id: string }[]>`
    select workspace_id from opengeni_private.insights_usage_month_builds
    where account_id=${accountId}::uuid and months_to='2001-01-01' order by workspace_id`
    ).map((r) => r.workspace_id);
  const locked = ids.slice(0, 63);
  const holder = await owner.reserve();
  try {
    await holder`select pg_advisory_lock(opengeni_insights_internal.insights_usage_charge_fold_lock(
      ${accountId}::uuid,id)) from unnest(${locked}::uuid[]) id`;
    for (let i = 0; i < 4; i++)
      await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000,true)`;
    expect(await due()).toEqual(locked);
  } finally {
    await holder`select pg_advisory_unlock_all()`;
    holder.release();
    await maintain();
  }
  expect(await due()).toEqual([]);
}, 60_000);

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
