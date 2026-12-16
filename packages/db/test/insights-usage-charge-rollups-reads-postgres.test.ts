import { expect, test } from "bun:test";
import { InsightsCallsQuery, InsightsUsageQuery } from "@opengeni/contracts/insights-usage";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import {
  appendSessionEvents,
  backfillModelCallFactsFromSessionEvents,
  createChannel,
  insightsUsageChargeRollupMaintenanceAvailable,
  maintainInsightsUsageChargeRollups,
  readInsightsCalls,
  readInsightsUsage,
  reconcileModelCallFacts,
  withRlsContext,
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
  levelDifference,
  forgetDayRollups,
  expectRollupsExact,
  MINUTE,
  HOUR,
  DAY,
  type Grant,
  workspace,
  chat,
  schedule,
  type Call,
  call,
  debit,
  dayReader,
  useChargeRollupsDatabase,
} from "./insights-usage-charge-rollups-fixture";

// Spend's read and fold parity tests (months, edges, levels, moves and
// backfill steps), apart from the timed, locking and time-zone ones in the
// postgres test file. The fixture holds the shared setup, helpers and the
// suite's overview.

useChargeRollupsDatabase();
const MAINTAIN = "opengeni_private.maintain_insights_usage_charge_rollups_v1(integer, boolean)";

/**
 * Empties one account's charge rollups as before the charge triggers, taking
 * their amounts out of the day rollups (1977) the way a fold would, so the
 * day rollups stay exact while the charge backfill refills them.
 */
async function forgetChargeRollups(accountId: string) {
  const scopes = await shared.admin<{ workspace_id: string | null }[]>`
    select distinct workspace_id from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid`;
  for (const { workspace_id: scope } of scopes) {
    await owner`select opengeni_insights_internal.insights_usage_day_charges(array(
      select row(d.account_id, d.workspace_id, d.hour, d.session_id, d.provider, d.model, d.scheduled_task_id,
        -d.charged_micros, -d.debits)::opengeni_private.insights_usage_charge_rollups
      from opengeni_private.insights_usage_charge_rollups d
      where d.account_id = ${accountId}::uuid and d.workspace_id is not distinct from ${scope}::uuid))`;
  }
  await shared.admin`delete from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid`;
}

test("charge rollups plus the queues equal the debits through every write, move and deletion", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const scopes = [workspaceId, null];
  const first = await chat(grant);
  const second = await chat(grant);
  const task = await schedule(grant, first);
  const base = new Date(Math.floor((Date.now() - 3 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  const later = new Date(base.getTime() + 2 * HOUR);

  // A call, then its charge; a second charge of it in a later hour.
  const charged = await call(grant, { sessionId: first, at: base, scheduleId: task });
  await debit(grant, { of: charged, at: base, micros: 100, sessionId: first });
  const repeat = await debit(grant, { of: charged, at: later, micros: 7, sessionId: first });
  // A charge before its call is recorded: first under its metadata chat, then
  // moved to the call's identity when the call arrives, folded or not.
  const early = { turnId: crypto.randomUUID(), sourceKey: `response:${crypto.randomUUID()}` };
  await debit(grant, { of: early, at: base, micros: 30, sessionId: second });
  await expectRollupsExact(accountId, scopes);
  const earlyCall = await call(grant, { sessionId: second, at: base, model: "m-b" }, early);
  await expectRollupsExact(accountId, scopes, { fold: false });
  // The same with the turn id written in uppercase, which the raw reader
  // matches too.
  const shouted = { turnId: crypto.randomUUID(), sourceKey: `response:${crypto.randomUUID()}` };
  await debit(grant, {
    of: { turnId: shouted.turnId.toUpperCase(), sourceKey: shouted.sourceKey },
    at: later,
    micros: 40,
    sessionId: second,
  });
  await call(grant, { sessionId: first, at: later, model: "m-c" }, shouted);
  await expectRollupsExact(accountId, scopes);
  // A charge naming its chat but no call, one naming neither, one outside any
  // workspace, and entries that never count.
  await debit(grant, { at: base, micros: 55, sessionId: second });
  await debit(grant, { at: later, micros: 66 });
  await debit(grant, { at: later, micros: 77, sessionId: first, workspaceId: null });
  await debit(grant, { of: charged, at: base, micros: -9 });
  await debit(grant, { of: charged, at: base, micros: 11, type: "credit_purchase" });
  await debit(grant, { of: charged, at: base, micros: 12, sourceType: "site_platform" });
  // A call paid with the person's own key that was still charged.
  const ownKey = await call(grant, { sessionId: first, at: later, billing: "external" });
  await debit(grant, { of: ownKey, at: later, micros: 5 });
  await expectRollupsExact(accountId, scopes, { fold: false });
  await expectRollupsExact(accountId, scopes);

  // Many calls and charges in one statement each.
  await shared.admin`
    insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key, provider,
      provider_api, model, billing_path, priced_cost_micros, occurred_at, scheduled_task_id)
    select ${accountId}::uuid, ${workspaceId}::uuid,
      case when n % 2 = 0 then ${first}::uuid else ${second}::uuid end, md5('bulk' || n || ${accountId})::uuid,
      'k', 'anthropic', 'messages', 'm-' || (n % 3), 'opengeni_credits', 1,
      ${base}::timestamptz + n * interval '17 minutes', case when n % 4 = 0 then ${task}::uuid end
    from generate_series(1, 40) n`;
  await shared.admin`
    insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, occurred_at)
    select ${accountId}::uuid, ${workspaceId}::uuid, 'model_usage_debit', -n, 'model_response',
      md5('bulk' || (n % 45) || ${accountId})::uuid::text || ':k', 'bulk-' || n || ${accountId},
      ${base}::timestamptz + n * interval '13 minutes'
    from generate_series(1, 60) n`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  await expectRollupsExact(accountId, scopes);

  // Calls change identity and key; charges change amount, hour and workspace.
  await shared.admin`update model_call_facts set model = 'm-moved', scheduled_task_id = null
    where id = ${charged.id}::uuid`;
  await shared.admin`update model_call_facts set session_id = ${first}::uuid
    where account_id = ${accountId}::uuid and source_key = 'k' and model = 'm-1'`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  // A call whose key moves to a key that already has a charge: the old key's
  // charges lose the call, the new key's gain it.
  const waiting = { turnId: crypto.randomUUID(), sourceKey: `response:${crypto.randomUUID()}` };
  await debit(grant, { of: waiting, at: later, micros: 19, sessionId: second });
  await shared.admin`update model_call_facts set turn_id = ${waiting.turnId}::uuid,
      source_key = ${waiting.sourceKey}, model = 'm-rekeyed'
    where id = ${ownKey.id}::uuid`;
  await shared.admin`update credit_ledger_entries set amount_micros = -70, occurred_at = ${base}
    where id = ${repeat}::uuid`;
  await shared.admin`update credit_ledger_entries set workspace_id = null
    where account_id = ${accountId}::uuid and idempotency_key like 'bulk-1%'`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  await expectRollupsExact(accountId, scopes);

  // Deleted charges and calls, and a call recorded again after its deletion.
  await shared.admin`delete from credit_ledger_entries where id = ${repeat}::uuid`;
  await shared.admin`delete from model_call_facts where id = ${earlyCall.id}::uuid`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  await call(grant, { sessionId: first, at: base, model: "m-again" }, early);
  await shared.admin`delete from model_call_facts
    where account_id = ${accountId}::uuid and source_key = 'k' and model = 'm-2'`;
  await expectRollupsExact(accountId, scopes, { fold: false });
  await expectRollupsExact(accountId, scopes);

  // A deleted workspace: its calls go, its charges move outside any
  // workspace, and its queue rows are dropped.
  await debit(grant, { of: charged, at: later, micros: 3, sessionId: first });
  await shared.admin`delete from workspaces where id = ${workspaceId}::uuid`;
  await maintain();
  const [left] = await shared.admin<{ rollups: number; scopes: number; queued: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_charge_rollups
        where workspace_id = ${workspaceId}::uuid) as rollups,
      (select count(*)::int from opengeni_private.insights_usage_charge_rollup_scopes
        where workspace_id = ${workspaceId}::uuid) as scopes,
      (select count(*)::int from opengeni_private.insights_usage_charge_pending
        where workspace_key = ${workspaceId}::uuid)
      + (select count(*)::int from opengeni_private.insights_usage_charge_call_changes
        where workspace_id = ${workspaceId}::uuid) as queued`;
  expect(left).toEqual({ rollups: 0, scopes: 0, queued: 0 });
  await expectRollupsExact(accountId, [null]);
  const [outside] = await shared.admin<{ debits: string }[]>`
    select coalesce(sum(debits), 0)::text as debits from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid and workspace_id is null`;
  expect(Number(outside!.debits)).toBeGreaterThan(60);

  // A deleted account leaves nothing behind.
  await debit(grant, { at: later, micros: 4, workspaceId: null });
  await shared.admin`delete from session_tenancy_activations where account_id = ${accountId}::uuid`;
  await shared.admin`delete from managed_accounts where id = ${accountId}::uuid`;
  await maintain();
  const [gone] = await shared.admin<{ rows: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_charge_rollups
        where account_id = ${accountId}::uuid)
      + (select count(*)::int from opengeni_private.insights_usage_charge_rollup_scopes
        where account_id = ${accountId}::uuid) as rows`;
  expect(gone!.rows).toBe(0);
  expect(await queued(accountId)).toBe(0);
}, 300_000);

// Folds take a bounded batch of each queue. Whatever the batch boundaries,
// between any two folds the rollups plus what is still queued equal the
// debits, and a call change and the charges it moves may land in different
// batches.
test("folds in small batches stay exact between every batch", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const chats = [await chat(grant), await chat(grant), await chat(grant)];
  const task = await schedule(grant, chats[0]!);
  const base = Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR;
  const keys = Array.from({ length: 12 }, () => ({
    turnId: crypto.randomUUID(),
    sourceKey: `response:${crypto.randomUUID()}`,
  }));
  const calls = new Map<number, string>();
  const debits: string[] = [];
  const next = lcg(7);
  for (let op = 0; op < 160; op++) {
    const k = next(keys.length);
    const at = new Date(base + next(6) * HOUR + next(50) * MINUTE);
    const sessionId = chats[next(3)]!;
    switch (next(6)) {
      case 0:
      case 1:
        debits.push(await debit(grant, { of: keys[k]!, at, micros: 1 + next(500), sessionId }));
        break;
      case 2:
        if (calls.has(k)) {
          await shared.admin`update model_call_facts set model = ${`m-${next(3)}`},
              session_id = ${sessionId}::uuid, scheduled_task_id = ${next(2) === 0 ? task : null}
            where id = ${calls.get(k)!}::uuid`;
        } else {
          calls.set(k, (await call(grant, { sessionId, at, model: `m-${next(3)}` }, keys[k])).id);
        }
        break;
      case 3:
        if (calls.has(k)) {
          await shared.admin`delete from model_call_facts where id = ${calls.get(k)!}::uuid`;
          calls.delete(k);
        }
        break;
      case 4:
        if (debits.length > 0) {
          const id = debits.splice(next(debits.length), 1)[0]!;
          if (next(2) === 0) {
            await shared.admin`delete from credit_ledger_entries where id = ${id}::uuid`;
          } else {
            await shared.admin`update credit_ledger_entries set occurred_at = ${at},
                amount_micros = ${-1 - next(90)}, source_id = ${`${keys[k]!.turnId}:${keys[k]!.sourceKey}`}
              where id = ${id}::uuid`;
            debits.push(id);
          }
        }
        break;
      default:
        await maintainOnce(1 + next(3));
    }
    if (op % 8 === 7) {
      expect({ op, rows: await rollupDifference(accountId, workspaceId) }).toEqual({
        op,
        rows: [],
      });
    }
  }
  await expectRollupsExact(accountId, [workspaceId, null]);
}, 300_000);

// Both repair paths rebuild missing calls from their usage events; their
// charges, written first, move to the calls exactly.
test("repaired calls move their charges exactly", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 5 * MINUTE);
  const turnId = crypto.randomUUID();
  // A finished turn of the chat (a fixture row: its runtime triggers are off).
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_turns (
        id, account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id, status,
        position, prompt, model, reasoning_effort, latency_mode, sandbox_backend, resources, tools,
        metadata, started_at, finished_at
      ) values (
        ${turnId}, ${accountId}, ${workspaceId}, ${sessionId}, ${crypto.randomUUID()},
        ${`session-${sessionId}`}, 'completed', 1, 'repair fixture', 'm', 'medium', 'standard',
        'none', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, ${at}, ${at}
      )`;
  });
  const keys = Array.from({ length: 6 }, (_, n) => `response:repair-${n}`);
  for (const [n, sourceKey] of keys.entries()) {
    const occurred = new Date(at.getTime() + n * 20 * MINUTE);
    await debit(grant, { of: { turnId, sourceKey }, at: occurred, micros: 10 + n, sessionId });
    await shared.admin`insert into usage_events (account_id, workspace_id, event_type, quantity, unit,
        source_resource_type, source_resource_id, session_id, turn_id, occurred_at, idempotency_key)
      values (${accountId}, ${workspaceId}, 'model.cost', ${10 + n}, 'usd_micros', 'model_response',
        ${`${turnId}:${sourceKey}`}, ${sessionId}, ${turnId}, ${occurred},
        ${`usage:model.cost:${turnId}:${sourceKey}`})`;
    await appendSessionEvents(client.db, workspaceId, sessionId, [
      {
        type: "agent.model.usage",
        turnId,
        payload: {
          sourceKey,
          provider: "anthropic",
          providerApi: "messages",
          model: `m-${n % 2}`,
          billingPath: "opengeni_credits",
          inputTokens: 10,
          outputTokens: 2,
        },
      },
    ]);
  }
  await expectRollupsExact(accountId, [workspaceId]);
  const repairedFacts = async () => {
    const [row] = await shared.admin<{ n: number }[]>`
      select count(*)::int as n from model_call_facts
      where workspace_id = ${workspaceId}::uuid and turn_id = ${turnId}::uuid`;
    return row!.n;
  };
  const window = { since: new Date(at.getTime() - HOUR), until: new Date(Date.now() + HOUR) };
  let repaired = 0;
  for (let page = 0; page < 20; page++) {
    const result = await reconcileModelCallFacts(client.db, { workspaceId, ...window });
    repaired += result.repaired;
    if (!result.truncated) break;
  }
  expect(repaired).toBe(keys.length);
  expect(await repairedFacts()).toBe(keys.length);
  await expectRollupsExact(accountId, [workspaceId], { fold: false });
  await expectRollupsExact(accountId, [workspaceId]);

  // Calls lost again: their charges move back, then the event backfill
  // rebuilds them.
  await shared.admin`delete from model_call_facts
    where workspace_id = ${workspaceId}::uuid and turn_id = ${turnId}::uuid`;
  await expectRollupsExact(accountId, [workspaceId]);
  expect(
    await backfillModelCallFactsFromSessionEvents(client.db, { workspaceId, ...window }),
  ).toEqual({ considered: keys.length, upserted: keys.length });
  expect(await repairedFacts()).toBe(keys.length);
  await expectRollupsExact(accountId, [workspaceId]);
  const [group] = await shared.admin<{ charged: string }[]>`
    select sum(charged_micros)::text as charged from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and provider = 'anthropic'`;
  expect(group!.charged).toBe(String(keys.reduce((sum, _, n) => sum + 10 + n, 0)));
}, 300_000);

// What a day bucket reads grows with days and kinds of chat, not with chats:
// many chats of one kind add no day rollup row (before 1977, Spend read and
// classified one row per chat and hour).
test("Spend's day rollups hold one row per day and kind of chat, whatever the number of chats", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  for (let i = 0; i < 120; i++) {
    const sessionId = await chat(grant);
    const made = await call(grant, { sessionId, at: new Date(at.getTime() + i * 1_000) });
    await debit(grant, { of: made, at: made.at, micros: 10, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const [stored] = await shared.admin<{ days: number; chats: number; kinds: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_day_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) as days,
      (select count(*)::int from opengeni_private.insights_usage_chat_dims
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) as chats,
      (select count(*)::int from opengeni_private.insights_usage_dims
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) as kinds`;
  // The sets: no chat (absent), the chats' own, and its visibility class
  // (2002), which leaves out the owners of shared chats.
  expect(stored).toEqual({ days: 1, chats: 120, kinds: 3 });
  const usage = (await withSessionRlsActorContext({ subjectId }, () =>
    readInsightsUsage(client.db, {
      accountId,
      workspaceId,
      detailsWorkspaceIds: [workspaceId],
      now: new Date(),
      query: InsightsUsageQuery.parse({ range: "30d", groupBy: "person" }),
    }),
  )) as { totals: { calls: number; chargedMicros: number } };
  expect(usage.totals).toMatchObject({ calls: 120, chargedMicros: 1_200 });
}, 300_000);

// A workspace whose calls are all billed to its own key has no debit, so no
// charge scope: its day rollups still become ready.
test("a workspace with calls but no charges reads Spend from its day rollups", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  await call(grant, { sessionId, at, billing: "external" });
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const [state] = await shared.admin<{ ready: boolean; charge_scopes: number }[]>`
    select opengeni_insights_internal.insights_usage_day_ready(${accountId}::uuid, ${workspaceId}::uuid) as ready,
      (select count(*)::int from opengeni_private.insights_usage_charge_rollup_scopes
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid) as charge_scopes`;
  expect(state).toEqual({ ready: true, charge_scopes: 0 });
}, 300_000);

// A chat's folded amounts are summed per day, however many hours it spans,
// so moving a chat between kinds costs one row per chat and day.
test("a chat's folded amounts come back as one row per day", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const day = Math.floor((Date.now() - 3 * DAY) / DAY) * DAY;
  for (const offset of [1, 5, 9, 13, 26, 30]) {
    const made = await call(grant, { sessionId, at: new Date(day + offset * HOUR + 10 * MINUTE) });
    await debit(grant, { of: made, at: made.at, micros: 10, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const rows = await shared.admin<{ day: Date; charged: string; debits: string }[]>`
    select f.day, f.charged_micros::text as charged, f.debits::text as debits
    from opengeni_insights_internal.insights_usage_day_chat_folded(${accountId}::uuid, ${workspaceId}::uuid,
      ${sessionId}::uuid, '-infinity', 'infinity') f
    order by f.day`;
  expect(rows.map((row) => [new Date(row.day).getTime(), row.charged, row.debits])).toEqual([
    [day, "40", "4"],
    [day + DAY, "20", "2"],
  ]);
}, 300_000);

// A backfill step's range ends on UTC hours whatever the session time zone:
// a week back across a 30-minute daylight-saving change still starts on the
// hour, so a step never fills part of an hour.
test("backfill steps stay on UTC hours across a fractional daylight-saving change", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  // Lord Howe Island moves from +10:30 to +11:00 on 2026-10-04.
  for (const [iso, micros] of [
    ["2026-10-05T00:10:00Z", 1],
    ["2026-09-28T00:10:00Z", 20],
    ["2026-09-28T00:40:00Z", 300],
  ] as const) {
    await debit(grant, { at: new Date(iso), micros, sessionId });
  }
  await maintain();
  await forgetChargeRollups(accountId);
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid or workspace_id is null), backfilled_from = null`;
  const zoned = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, TimeZone: "Australia/Lord_Howe" },
    onnotice: () => {},
  });
  try {
    const [zone] = await zoned<{ zone: string }[]>`select current_setting('TimeZone') as zone`;
    expect(zone!.zone).toBe("Australia/Lord_Howe");
    for (let step = 0; step < 10 && (await maintainOnce(5_000, zoned)) > 0; step++);
  } finally {
    await zoned.end();
  }
  const [scope] = await shared.admin<{ ready: boolean }[]>`
    select ready from opengeni_private.insights_usage_charge_rollup_scopes
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  expect(scope!.ready).toBe(true);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// A backfill step reads a bounded number of debits however busy the scope:
// two per fold row of the call's batch, rounded out to whole UTC hours.
test("a backfill step stops at the hour of its debit cap", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const top = Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR;
  for (let hour = 0; hour < 5; hour++) {
    for (const minute of [10, 20, 30]) {
      await debit(grant, {
        at: new Date(top - hour * HOUR + minute * MINUTE),
        micros: 1 + hour,
        sessionId,
      });
    }
  }
  await maintain();
  await forgetChargeRollups(accountId);
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid or workspace_id is null), backfilled_from = null`;
  const scope = async () =>
    (
      await shared.admin<{ ready: boolean; from: Date | null }[]>`
        select ready, backfilled_from as from from opengeni_private.insights_usage_charge_rollup_scopes
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`
    )[0]!;
  // A batch of 5 caps the step at 10 debits: the 10th latest is in the
  // fourth hour from the top, so the step covers four whole hours.
  expect(await maintainOnce(5)).toBe(1);
  expect(await scope()).toEqual({ ready: false, from: new Date(top - 3 * HOUR) });
  expect(await maintainOnce(5)).toBe(1);
  expect((await scope()).ready).toBe(true);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// Fold passes take the scopes with queued rows in turn: a scope with a long
// backlog gets one batch per pass and the others are folded meanwhile. (Old
// main had no fold; this PR's first queue design always folded the scope of
// the oldest queued rows, so the small scope waited for the whole backlog.)
test("a scope's backlog does not hold up the folds of other scopes", async () => {
  const busy = await workspace();
  const quiet = await workspace();
  const busyChat = await chat(busy);
  const quietChat = await chat(quiet);
  // New chats queue their attributes for the day rollups (1977): fold them
  // first, so the passes below count charges only.
  await maintain();
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  // The backlog is queued first, so its rows are the oldest.
  await shared.admin`
    insert into credit_ledger_entries (account_id, workspace_id, type, amount_micros, source_type,
      source_id, idempotency_key, occurred_at, metadata)
    select ${busy.accountId}::uuid, ${busy.workspaceId}::uuid, 'model_usage_debit', -1 - n % 7, 'model_response',
      'not-a-call-' || gen_random_uuid(), 'charge-rollups-' || gen_random_uuid(), ${at}::timestamptz,
      jsonb_build_object('sessionId', ${busyChat}::text)
    from generate_series(1, 300) n`;
  await debit(quiet, { at, micros: 5, sessionId: quietChat });
  const fold = async () =>
    (
      await owner<{ units: number }[]>`
        select opengeni_private.maintain_insights_usage_charge_rollups_v1(50, false) as units`
    )[0]!.units;
  // Two passes of 50 rows: the quiet scope's turn comes in one of them.
  expect(await fold()).toBe(50);
  expect(await fold()).toBe(50);
  expect(await queued(quiet.accountId)).toBe(0);
  expect(await queued(busy.accountId)).toBeGreaterThanOrEqual(200);
  await expectRollupsExact(quiet.accountId, [quiet.workspaceId]);
  await maintain();
  await expectRollupsExact(busy.accountId, [busy.workspaceId]);
}, 300_000);

// A scope whose fold cannot take its rows in time (here another transaction
// holds its day rollups) gives up for that pass and backs off; the pass
// moves on to the other scopes instead of waiting on it.
test("a scope whose fold is blocked backs off and the other scopes still fold", async () => {
  const stuck = await workspace();
  const free = await workspace();
  const stuckChat = await chat(stuck);
  const freeChat = await chat(free);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const charge = async (grant: Grant, sessionId: string) => {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 17, sessionId });
  };
  const backoff = async () =>
    (
      await shared.admin<{ failures: number; wins: number }[]>`
        select failures, wins from opengeni_private.insights_usage_fold_backoff
        where account_id = ${stuck.accountId}::uuid and workspace_key = ${stuck.workspaceId}::uuid`
    )[0];
  await charge(stuck, stuckChat);
  await charge(free, freeChat);
  await maintain();
  await charge(stuck, stuckChat);
  await charge(free, freeChat);
  const blocker = await shared.admin.reserve();
  try {
    await blocker`begin`;
    await blocker`select 1 from opengeni_private.insights_usage_day_rollups
      where account_id = ${stuck.accountId}::uuid for update`;
    for (let pass = 0; pass < 3; pass++) {
      await owner.begin(async (tx) => {
        await tx`set local statement_timeout = '20s'`;
        await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
      });
    }
    expect(await queued(free.accountId)).toBe(0);
    expect(await queued(stuck.accountId)).toBeGreaterThan(0);
    expect((await backoff())?.failures).toBeGreaterThanOrEqual(1);
  } finally {
    await blocker`rollback`;
    blocker.release();
  }
  const failures = (await backoff())!.failures;
  await expectRollupsExact(free.accountId, [free.workspaceId]);
  // Once the rows are free and the backoff has passed, the scope folds.
  await shared.admin`update opengeni_private.insights_usage_fold_backoff set retry_at = now()
    where account_id = ${stuck.accountId}::uuid`;
  await expectRollupsExact(stuck.accountId, [stuck.workspaceId]);
  // It keeps its halved batch after a success, and doubles it again only
  // after four successes in a row, until the full batch is back.
  expect(await backoff()).toEqual({ failures, wins: 1 });
  for (let fold = 1; fold < 4 * failures; fold++) {
    await charge(stuck, stuckChat);
    await maintain();
    if (fold === 3 && failures > 1) {
      expect(await backoff()).toEqual({ failures: failures - 1, wins: 0 });
    }
  }
  expect(await backoff()).toBeUndefined();
  await expectRollupsExact(stuck.accountId, [stuck.workspaceId]);
}, 300_000);

// Grouping and filtering by root chat read the root ranks and root rollups
// (2002), not one row per chat: changing their sums changes the read.
test("Spend reads root chat groups from the root ranks and filters from the large trees' root rollups", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  // A tree of 64 chats keeps root rollups; smaller ones are read per chat.
  const large = await chat(grant);
  const charges: Array<readonly [string, number]> = [[large, 2]];
  for (let i = 0; i < 63; i++) charges.push([await chat(grant, { parentSessionId: large }), 2]);
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const other = await chat(grant);
  charges.push([root, 100], [child, 30], [other, 7]);
  for (const [sessionId, micros] of charges) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const built = await shared.admin<{ root_session_id: string }[]>`
    select root_session_id from opengeni_private.insights_usage_root_trees
    where account_id = ${accountId}::uuid and built`;
  expect(built.map((tree) => tree.root_session_id)).toEqual([large]);
  const read = async (extra: Record<string, unknown>) =>
    (await withSessionRlsActorContext({ subjectId }, () =>
      readInsightsUsage(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now: new Date(),
        query: InsightsUsageQuery.parse({ range: "30d", ...extra }),
      }),
    )) as unknown as {
      totals: { chargedMicros: number };
      groups: Array<{ key: string; measures: { chargedMicros: number } }>;
    };
  const grouped = async () =>
    (await read({ groupBy: "rootSession" })).groups.map((group) => [
      group.key,
      group.measures.chargedMicros,
    ]);
  const filtered = async (rootSessionId: string) =>
    (await read({ groupBy: "model", rootSessionId: [rootSessionId] })).totals.chargedMicros;
  expect(await grouped()).toEqual([
    [`item:${root}`, 130],
    [`item:${large}`, 128],
    [`item:${other}`, 7],
  ]);
  expect([await filtered(root), await filtered(large)]).toEqual([130, 128]);
  await shared.admin`update opengeni_private.insights_usage_root_ranks set charged_micros = charged_micros + 1000
    where account_id = ${accountId}::uuid and root_session_id = ${other}::uuid`;
  await shared.admin`update opengeni_private.insights_usage_root_rollups set charged_micros = charged_micros + 1000
    where account_id = ${accountId}::uuid and root_session_id = ${large}::uuid
      and ctid = (select ctid from opengeni_private.insights_usage_root_rollups
        where account_id = ${accountId}::uuid and root_session_id = ${large}::uuid limit 1)`;
  // The ranks only choose the largest root chats; the large tree's root
  // rollups hold its sums, and the small trees are read per chat.
  expect(await grouped()).toEqual([
    [`item:${large}`, 1128],
    [`item:${root}`, 130],
    [`item:${other}`, 7],
  ]);
  expect([await filtered(root), await filtered(large)]).toEqual([130, 1128]);
}, 300_000);

// Longer windows read whole months from month rows, and a partial month at
// either end from its month row less the days outside the window when that
// is shorter. They must read exactly what the per-chat read does, folded or
// not, for every viewer.
test("Spend reads months and partial months exactly as per chat", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const privateChat = await chat(grant, { private: true });
  const other = await chat(grant);
  const chats = [root, child, privateChat, other];
  const now = new Date();
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const monthsBack = (count: number, days: number, hours = 0) =>
    new Date(
      Date.UTC(month.getUTCFullYear(), month.getUTCMonth() - count, 1) + days * DAY + hours * HOUR,
    );
  // Calls about every two days for 130 days, oldest first (as recorded).
  let n = 0;
  for (
    let at = now.getTime() - 130 * DAY + 13 * MINUTE;
    at < now.getTime() - MINUTE;
    at += 2 * DAY - 5 * HOUR
  ) {
    for (const sessionId of chats) {
      n += 1;
      const made = await call(grant, {
        sessionId,
        at: new Date(at),
        provider: n % 5 === 0 ? "anthropic" : "openai",
        model: `m-${n % 3}`,
        billing: n % 7 === 0 ? "external" : "opengeni_credits",
      });
      await debit(grant, { of: made, at: new Date(at), micros: 10 + n, sessionId });
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);

  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const iso = (at: Date) => at.toISOString();
  const windows: Record<string, Record<string, string>> = {
    // Its first partial month is shorter outside the window, its last holds
    // nothing after it.
    "90d": { range: "90d" },
    // Starts early in a month, ends mid-month in the past.
    early: { range: "custom", from: iso(monthsBack(3, 3, 5)), to: iso(monthsBack(1, 9, 7)) },
    // Starts late in a month, ends mid-month in the past.
    late: { range: "custom", from: iso(monthsBack(3, 24, 13)), to: iso(monthsBack(1, 20, 1)) },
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
              readInsightsUsage(client.db, {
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
  // What the debits say: read with no scope ready, then restore.
  const rawRead = async () => {
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    const raw = await read();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
    return raw;
  };
  const folded = await read();
  const owned = folded[`${subjectId}/90d/model`] as { totals: { chargedMicros: number } };
  expect(owned.totals.chargedMicros).toBeGreaterThan(10_000);
  expect(folded).toEqual(await rawRead());

  // Not folded yet: a call before the early window in its first month, one
  // in its first day before it starts, one in a partial month inside it and
  // one today.
  for (const at of [
    monthsBack(3, 1, 2),
    monthsBack(3, 3, 4),
    monthsBack(1, 5, 6),
    new Date(now.getTime() - 2 * MINUTE),
  ]) {
    for (const sessionId of [child, privateChat]) {
      const made = await call(grant, { sessionId, at, model: "m-late" });
      await debit(grant, { of: made, at, micros: 5_000, sessionId });
    }
  }
  const pending = await read();
  expect(pending).not.toEqual(folded);
  expect(pending).toEqual(await rawRead());
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  // Once folded, a partial month's row also holds the calls recorded later
  // on its days outside the window; "data through" still shows none of them.
  expect(await read()).toEqual(await rawRead());
}, 600_000);

// Spend reads some edges whole and subtracts what lies outside the window:
// the last day when nothing follows the window's end that day, a first day
// whose part before the window is the shorter, and a first partial month
// whose days before the window are fewer. A subtraction undoes the sums but
// not the latest recording time, so "data through" is read from the
// window's rows alone: a call recorded last outside the window, in any of
// those parts, never shows, for every grouping and filter, folded or not.
test("data through reads only the window's calls at both edges", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const other = await chat(grant);
  const privateChat = await chat(grant, { private: true });
  const project = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Edge project" }),
  );
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${other}::uuid`;
  const now = new Date();
  const monthStart = (back: number) => Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1);
  // E: the last day of the "last day" window, which ends at 03:30 with
  // nothing after 04:00 that day. F: the first day of the "first day"
  // window, which starts at 03:00. M: the partial first month of the
  // "partial month" window, which starts on its third day at 12:00. L: the
  // last day with calls, in the month before this one; the "last month"
  // window ends on it at 13:30, so its month is read whole.
  const lastDay = monthStart(1) + 9 * DAY;
  const firstDay = monthStart(2) + 18 * DAY;
  const partialMonth = monthStart(3);
  const lastCalls = monthStart(1) + 24 * DAY;
  const end = monthStart(1) + 20 * DAY + 12 * HOUR;
  const spend = async (sessionId: string, at: number, n: number) => {
    const made = await call(grant, {
      sessionId,
      at: new Date(at),
      provider: n % 4 === 0 ? "anthropic" : "openai",
      model: `m-${n % 3}`,
      billing: n % 5 === 0 ? "external" : "opengeni_credits",
    });
    await debit(grant, { of: made, at: new Date(at), micros: 10 + n, sessionId });
  };
  // A call a day at 13:00 from M on, but none on E after 04:00, and one at
  // 18:00 on the last day of the other two windows.
  let n = 0;
  for (let day = partialMonth; day < monthStart(1) + 25 * DAY; day += DAY) {
    if (day === lastDay) continue;
    for (const sessionId of [root, child, other, privateChat]) {
      n += 1;
      await spend(sessionId, day + 13 * HOUR, n);
    }
  }
  await spend(other, end + 6 * HOUR, 1);
  // A model of its own in M: one call inside the window, and (below) one
  // recorded last on M's second day.
  const gone = { provider: "openai", model: "m-gone", billing: "external" as const };
  await call(grant, { sessionId: other, at: new Date(partialMonth + 5 * DAY + 2 * HOUR), ...gone });
  await spend(root, lastDay + 3 * HOUR + 10 * MINUTE, 1);
  await spend(root, lastCalls + 13 * HOUR + 10 * MINUTE, 1);
  // Recorded last, outside the windows, in this order: E at 03:50 (after
  // the "last day" window), F at 01:00 (before the "first day" window),
  // M's second day at 06:00 (before the "partial month" and "first month"
  // windows) and L at 13:50 (after the "last month" window).
  const late = async () => {
    await spend(root, lastDay + 3 * HOUR + 50 * MINUTE, 1);
    await spend(child, firstDay + HOUR, 1);
    await call(grant, { sessionId: other, at: new Date(partialMonth + DAY + 6 * HOUR), ...gone });
    await spend(root, lastCalls + 13 * HOUR + 50 * MINUTE, 1);
  };
  const iso = (at: number) => new Date(at).toISOString();
  const windows: Record<string, Record<string, string>> = {
    lastDay: {
      range: "custom",
      from: iso(monthStart(2) + 20 * DAY),
      to: iso(lastDay + 3.5 * HOUR),
    },
    firstDay: { range: "custom", from: iso(firstDay + 3 * HOUR), to: iso(end) },
    partialMonth: { range: "custom", from: iso(partialMonth + 2 * DAY + 12 * HOUR), to: iso(end) },
    // M is read whole less its first day, and so is M's second day less
    // its part before 07:00.
    firstMonth: { range: "custom", from: iso(partialMonth + DAY + 7 * HOUR), to: iso(end) },
    lastMonth: {
      range: "custom",
      from: iso(partialMonth + 2 * DAY + 12 * HOUR),
      to: iso(lastCalls + 13.5 * HOUR),
    },
  };
  const queries: Record<string, Record<string, unknown>> = {
    model: { groupBy: "model" },
    provider: { groupBy: "provider" },
    payer: { groupBy: "payer" },
    project: { groupBy: "project" },
    person: { groupBy: "person" },
    schedule: { groupBy: "schedule" },
    agent: { groupBy: "agent" },
    rootSession: { groupBy: "rootSession" },
    rootFilter: { groupBy: "model", rootSessionId: [root] },
    projectFilter: { groupBy: "model", projectId: [project.id] },
    modelFilter: { groupBy: "person", model: ["openai/m-1"] },
  };
  const read = async (names = Object.keys(windows)) => {
    const responses: Record<string, { dataThrough: string | null }> = {};
    for (const name of names) {
      const window = windows[name]!;
      for (const [label, query] of Object.entries(queries)) {
        responses[`${name}/${label}`] = (await withSessionRlsActorContext({ subjectId }, () =>
          readInsightsUsage(client.db, {
            accountId,
            workspaceId,
            detailsWorkspaceIds: [workspaceId],
            now,
            query: InsightsUsageQuery.parse({ ...window, ...query, seriesGroups: true }),
          }),
        )) as { dataThrough: string | null };
      }
    }
    return responses;
  };
  const rawRead = async (names = Object.keys(windows)) => {
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    const raw = await read(names);
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
    return raw;
  };
  const recorded = async (sessionId: string, at: number) =>
    (
      await shared.admin<{ at: Date }[]>`
        select max(recorded_at) as at from model_call_facts
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
          and session_id = ${sessionId}::uuid and occurred_at = ${new Date(at)}`
    )[0]!.at.toISOString();
  await maintain();
  expect(await dayReader(accountId, workspaceId)).toBe(2);

  await late();
  const unfolded = ["lastDay", "firstDay", "partialMonth"];
  const pending = await read(unfolded);
  expect(pending).toEqual(await rawRead(unfolded));
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const folded = await read();
  expect(folded).toEqual(await rawRead());
  // Each window's latest recording is its own: on E, the call at 03:10 in
  // the "last day" window and the call at 03:50 in the "first day" window.
  const inside = await recorded(root, lastDay + 3 * HOUR + 10 * MINUTE);
  const outside = await recorded(root, lastDay + 3 * HOUR + 50 * MINUTE);
  expect(inside).not.toBe(outside);
  for (const label of Object.keys(queries)) {
    expect([label, folded[`lastDay/${label}`]!.dataThrough]).toEqual([label, inside]);
  }
  expect(folded["firstDay/model"]!.dataThrough).toBe(outside);
  expect(folded["partialMonth/model"]!.dataThrough).toBe(await recorded(child, firstDay + HOUR));

  // The call on M's second day is deleted: its day rows go, M's month rows
  // keep its recording time, and "data through" still shows none of it
  // (read by the windows that start in M).
  const inM = ["partialMonth", "firstMonth"];
  await shared.admin`delete from model_call_facts where account_id = ${accountId}::uuid
    and session_id = ${other}::uuid and occurred_at = ${new Date(partialMonth + DAY + 6 * HOUR)}`;
  expect(await read(inM)).toEqual(await rawRead(inM));
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const deleted = await read(inM);
  expect(deleted).toEqual(await rawRead(inM));
  expect(deleted["partialMonth/model"]!.dataThrough).toBe(await recorded(child, firstDay + HOUR));

  // A call deleted from the part of an edge day outside a window leaves
  // that day's rows, whose recording time stays its own, and no row of
  // that part: "data through" is the window's own latest recording, read
  // from the window's part of the edge day (read by the window that ends
  // or starts on that day).
  const deleteAndCompare = async (sessionId: string, at: number, name: string) => {
    await shared.admin`delete from model_call_facts where account_id = ${accountId}::uuid
      and session_id = ${sessionId}::uuid and occurred_at = ${new Date(at)}`;
    const compare = async () => {
      const got = await read([name]);
      expect(got).toEqual(await rawRead([name]));
      return got;
    };
    await compare();
    await maintain();
    await expectRollupsExact(accountId, [workspaceId]);
    return compare();
  };
  // L's call after the "last month" window: L's month is read whole.
  const afterMonth = await deleteAndCompare(root, lastCalls + 13 * HOUR + 50 * MINUTE, "lastMonth");
  expect(afterMonth["lastMonth/model"]!.dataThrough).toBe(await recorded(child, firstDay + HOUR));
  // F's call before the "first day" window: F is read whole.
  const beforeFirst = await deleteAndCompare(child, firstDay + HOUR, "firstDay");
  expect(beforeFirst["firstDay/model"]!.dataThrough).toBe(outside);
  // E's call after the "last day" window: E is read whole.
  const afterLast = await deleteAndCompare(root, lastDay + 3 * HOUR + 50 * MINUTE, "lastDay");
  for (const label of Object.keys(queries)) {
    expect([label, afterLast[`lastDay/${label}`]!.dataThrough]).toEqual([label, inside]);
  }
}, 600_000);

// The control worker runs the definer as the runtime role once a release
// grants it; until then it finds it unavailable and does nothing.
test("the worker's maintenance folds through the runtime role once granted", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const made = await call(grant, { sessionId, at });
  await debit(grant, { of: made, at, micros: 21, sessionId });
  expect(await insightsUsageChargeRollupMaintenanceAvailable(client.db)).toBe(false);
  await shared.admin.unsafe(`grant execute on function ${MAINTAIN} to opengeni_app`);
  try {
    expect(await insightsUsageChargeRollupMaintenanceAvailable(client.db)).toBe(true);
    const result = await maintainInsightsUsageChargeRollups(client.db, { budgetMs: 10_000 });
    expect(result.units).toBeGreaterThan(0);
    expect(await queued(accountId)).toBe(0);
    expect(await maintainInsightsUsageChargeRollups(client.db)).toEqual({ calls: 2, units: 0 });
  } finally {
    await shared.admin.unsafe(`revoke execute on function ${MAINTAIN} from opengeni_app`);
  }
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

test("recent calls filtered on call columns list exactly the calls the filter accepts", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const privateRoot = await chat(grant, { private: true });
  const other = await chat(grant);
  const tasks = [await schedule(grant, root), await schedule(grant, other)];
  const now = new Date();
  const calls: Call[] = [];
  const chats = [root, child, privateRoot, other];
  const models = [
    ["openai", "m-a"],
    ["openai", "m-b"],
    ["anthropic", "m-a"],
    ["openrouter", "meta/llama"],
  ] as const;
  for (let n = 1; n <= 48; n += 1) {
    // Every tenth call is a subscription's (billed externally, like own keys).
    const [provider, model] =
      n % 10 === 0 ? (["codex-subscription", "gpt-sub"] as const) : models[n % 4]!;
    const made = await call(grant, {
      sessionId: chats[Math.floor(n / 4) % 4]!,
      at: new Date(now.getTime() - n * 37 * MINUTE),
      provider,
      model,
      billing: n % 5 === 0 ? "external" : "opengeni_credits",
      scheduleId: n % 3 === 0 ? tasks[n % 2]! : n % 7 === 0 ? crypto.randomUUID() : null,
    });
    await debit(grant, { of: made, at: made.at, micros: n, sessionId: made.sessionId });
    calls.push(made);
  }
  const byId = new Map(calls.map((made) => [made.id, made]));
  const rootOf = new Map([
    [root, root],
    [child, root],
    [privateRoot, privateRoot],
    [other, other],
  ]);
  const read = async (subject: string, filter: Record<string, string[]>) =>
    await withSessionRlsActorContext({ subjectId: subject }, () =>
      readInsightsCalls(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now,
        query: InsightsCallsQuery.parse({ range: "week", limit: 100, ...filter }),
      }),
    );
  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const upper = (id: string) => id.toUpperCase();
  const filters: Array<Record<string, string[]>> = [
    { provider: ["openai"] },
    { provider: ["anthropic", "openrouter"] },
    { model: ["openai/m-a"] },
    { model: ["openrouter/meta/llama", "anthropic/m-a"] },
    { model: ["openai/nothing"] },
    { payer: ["opengeni_credits"] },
    { payer: ["own_key"] },
    { payer: ["subscription"] },
    { payer: ["subscription", "own_key"] },
    { payer: ["opengeni_credits", "subscription"] },
    { scheduleId: [tasks[0]!] },
    { scheduleId: [tasks[0]!, tasks[1]!] },
    { scheduleId: [upper(tasks[0]!)] },
    { rootSessionId: [root] },
    { rootSessionId: [privateRoot] },
    { rootSessionId: [root, other] },
    { rootSessionId: [child] },
    { rootSessionId: [upper(root)] },
    { rootSessionId: [root], model: ["openai/m-b"], payer: ["opengeni_credits"] },
    { provider: ["openai"], scheduleId: [tasks[1]!] },
  ];
  for (const subject of [subjectId, stranger]) {
    const all = (await read(subject, {})).calls;
    expect(all.length).toBeGreaterThan(20);
    // The stranger sees no call of the private chat.
    expect(all.some((listed) => byId.get(listed.id)!.sessionId === privateRoot)).toBe(
      subject === subjectId,
    );
    let matching = 0;
    for (const filter of filters) {
      // insights_usage_filter's rule: every filtered field holds one of the values.
      const accepted = all.filter((listed) => {
        const made = byId.get(listed.id)!;
        const knownSchedule = tasks.includes(made.scheduleId ?? "") ? made.scheduleId : null;
        const fields: Record<string, string | null> = {
          provider: listed.provider,
          model: `${listed.provider}/${listed.model}`,
          payer: listed.payer,
          scheduleId: knownSchedule,
          rootSessionId: rootOf.get(made.sessionId)!,
        };
        return Object.entries(filter).every(([key, values]) => values.includes(fields[key] ?? ""));
      });
      if (accepted.length > 0) matching += 1;
      const filtered = (await read(subject, filter)).calls;
      expect({ filter, ids: filtered.map((listed) => listed.id) }).toEqual({
        filter,
        ids: accepted.map((listed) => listed.id),
      });
    }
    // Most filters match some calls, so the comparison is not vacuous.
    expect(matching).toBeGreaterThanOrEqual(10);
  }
}, 300_000);

// A TRUNCATE of the calls changes every debit's attribution without queueing
// it, so every scope is backfilled again (and read from the debits until
// then); one of the ledger leaves no charge. Last: it empties shared tables.
test("truncating the calls or the ledger keeps the totals exact", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const sessionId = await chat(grant);
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  const made = await call(grant, { sessionId, at, model: "m-truncated" });
  await debit(grant, { of: made, at, micros: 17, sessionId });
  await expectRollupsExact(accountId, [workspaceId]);
  await shared.admin`truncate model_call_facts cascade`;
  const [cleared] = await shared.admin<{ ready: number }[]>`
    select count(*)::int as ready from opengeni_private.insights_usage_charge_rollup_scopes where ready`;
  expect(cleared!.ready).toBe(0);
  const [attributes] = await shared.admin<{ rows: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_chat_dims)
      + (select count(*)::int from opengeni_private.insights_usage_dims)
      + (select count(*)::int from opengeni_private.insights_usage_day_rollups) as rows`;
  expect(attributes!.rows).toBe(0);
  // Not ready, so the rollups are not read until the backfill is done.
  await maintain();
  await expectRollupsExact(accountId, [workspaceId, null]);
  const [refilled] = await shared.admin<{ waiting: number }[]>`
    select count(*)::int as waiting from opengeni_private.insights_usage_charge_rollup_scopes where not ready`;
  expect(refilled!.waiting).toBe(0);
  const [unmatched] = await shared.admin<{ model: string | null; charged: string }[]>`
    select model, charged_micros::text as charged from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  expect(unmatched).toEqual({ model: null, charged: "17" });

  await debit(grant, { of: made, at, micros: 4, sessionId });
  await shared.admin`truncate credit_ledger_entries cascade`;
  const [empty] = await shared.admin<{ rows: number }[]>`
    select (select count(*)::int from opengeni_private.insights_usage_charge_rollups)
      + (select count(*)::int from opengeni_private.insights_usage_charge_pending) as rows`;
  expect(empty!.rows).toBe(0);
  await debit(grant, { at, micros: 6, sessionId });
  await expectRollupsExact(accountId, [workspaceId, null]);
}, 300_000);

// A root chat's change moves its whole tree of chats in the day rollups. A
// fold moves at most its batch of chats, so a large tree moves over several
// bounded folds and Spend reads exactly meanwhile. (Before, one fold moved
// the whole tree: a big enough tree failed every pass at the statement
// timeout and held up every other scope's folds.)
test("a root's tree moves per attribute set in one bounded fold and reads exactly meanwhile", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const tree = [root];
  for (let i = 0; i < 63; i++) tree.push(await chat(grant, { parentSessionId: root }));
  const at = new Date(Math.floor((Date.now() - DAY) / HOUR) * HOUR + 10 * MINUTE);
  for (const sessionId of tree) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 13, sessionId });
  }
  await maintain();
  const project = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Bounded moves" }),
  );
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${root}::uuid`;
  const groups = async () => {
    const response = (await withSessionRlsActorContext({ subjectId }, () =>
      readInsightsUsage(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now: new Date(),
        query: InsightsUsageQuery.parse({ range: "30d", groupBy: "project" }),
      }),
    )) as unknown as { groups: Array<{ key: string; measures: { chargedMicros: number } }> };
    return response.groups.map((group) => [group.key, group.measures.chargedMicros]);
  };
  const expected = [[`item:${project.id}`, 64 * 13]];
  expect(await groups()).toEqual(expected);
  const queuedChanges = async () =>
    (
      await shared.admin<{ rows: number }[]>`
        select count(*)::int as rows from opengeni_private.insights_usage_attr_changes
        where account_id = ${accountId}::uuid`
    )[0]!.rows;
  let folds = 0;
  while ((await queuedChanges()) > 0) {
    if (++folds > 20) throw new Error("the tree did not finish moving");
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(3, false)`;
    expect(await groups()).toEqual(expected);
  }
  // A large root's tree moves per attribute set, not chat by chat: 64 chats
  // move in one fold of three queue rows (1977 moved three chats per fold).
  expect(folds).toBe(1);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

/** A scope's day level state (2002): readiness, levels and their rows. */
async function levelState(accountId: string, workspaceId: string) {
  const [row] = await shared.admin<
    {
      ready: boolean;
      levels: boolean;
      levelsReady: boolean;
      axis: number;
      ranks: number;
      roots: number;
      trees: number;
      classified: number;
    }[]
  >`
    select s.ready, s.levels, s.levels_ready as "levelsReady",
      (select count(*)::int from opengeni_private.insights_usage_axis_rollups r
        where r.account_id = s.account_id and r.workspace_id = s.workspace_id) as axis,
      (select count(*)::int from opengeni_private.insights_usage_root_ranks r
        where r.account_id = s.account_id and r.workspace_id = s.workspace_id) as ranks,
      (select count(*)::int from opengeni_private.insights_usage_root_rollups r
        where r.account_id = s.account_id and r.workspace_id = s.workspace_id) as roots,
      (select count(*)::int from opengeni_private.insights_usage_root_trees r
        where r.account_id = s.account_id and r.workspace_id = s.workspace_id) as trees,
      (select count(*)::int from opengeni_private.insights_usage_dims d
        where d.account_id = s.account_id and d.workspace_id = s.workspace_id and d.class_id is not null) as classified
    from opengeni_private.insights_usage_day_rollup_scopes s
    where s.account_id = ${accountId}::uuid and s.workspace_id = ${workspaceId}::uuid`;
  return row!;
}

// Most workspaces are small: their day rollups read in well under a second,
// and the levels above them would cost more than their ledger. So a small
// workspace keeps none (2002): Spend reads its day rollups as 1977 does,
// and by root chat per chat, exactly. One that grows large gets the levels
// at its next fold that adds calls and stays ready: while its levels alone
// are backfilled it reads its day rollups (and by root chat per chat), not
// per chat, exactly; once they are whole it reads them, exactly.
test("a small workspace keeps no levels and reads exactly; once large it gets them", async () => {
  await maintain();
  // The production threshold, on this connection only.
  const small = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "100000" },
    onnotice: () => {},
  });
  try {
    const grant = await workspace();
    const { accountId, workspaceId, subjectId } = grant;
    const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
    const root = await chat(grant);
    const tree = [root];
    for (let i = 0; i < 64; i++) tree.push(await chat(grant, { parentSessionId: root }));
    const privateChat = await chat(grant, { private: true });
    const loose = await chat(grant);
    const task = await schedule(grant, loose);
    const now = new Date();
    const start = Math.floor((now.getTime() - 40 * DAY) / DAY) * DAY;
    const rand = lcg(1_987);
    const chats = [...tree, privateChat, loose, loose, privateChat];
    for (let i = 0; i < 160; i++) {
      // Every chat of the tree has usage, so its tree is recorded whole.
      const sessionId = i < tree.length ? tree[i]! : chats[rand(chats.length)]!;
      const at = new Date(
        Math.min(start + rand(40 * 24) * HOUR + rand(60) * MINUTE, now.getTime() - MINUTE),
      );
      const made = await call(grant, {
        sessionId,
        at,
        model: `m-${rand(3)}`,
        billing: rand(6) === 0 ? "external" : "opengeni_credits",
        scheduleId: rand(4) === 0 ? task : null,
      });
      if (made.billing === "opengeni_credits") {
        await debit(grant, { of: made, at, micros: 10 + rand(1_000), sessionId });
      }
    }
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 10_000) throw new Error("maintenance did not finish");
    }
    expect(await levelState(accountId, workspaceId)).toEqual({
      ready: true,
      levels: false,
      levelsReady: false,
      axis: 0,
      ranks: 0,
      roots: 0,
      trees: 0,
      classified: 0,
    });
    // Nothing queued: the suite's own folds leave it as it is.
    await expectRollupsExact(accountId, [workspaceId]);
    expect((await levelState(accountId, workspaceId)).levels).toBe(false);

    const read = async () => {
      const responses: Record<string, unknown> = {};
      for (const subject of [subjectId, stranger]) {
        for (const range of ["30d", "90d"]) {
          for (const [index, query] of [
            { groupBy: "model" },
            { groupBy: "project" },
            { groupBy: "person" },
            { groupBy: "rootSession" },
            { groupBy: "rootSession", payer: ["opengeni_credits"] },
            { groupBy: "model", rootSessionId: [root] },
            { groupBy: "schedule", model: ["openai/m-1"] },
          ].entries()) {
            responses[`${subject}/${range}/${index}`] = await withSessionRlsActorContext(
              { subjectId: subject },
              () =>
                readInsightsUsage(client.db, {
                  accountId,
                  workspaceId,
                  detailsWorkspaceIds: [workspaceId],
                  now,
                  query: InsightsUsageQuery.parse({ range, seriesGroups: true, ...query }),
                }),
            );
          }
        }
      }
      return responses;
    };
    // What the debits say: read with no scope ready, then restore.
    const rawRead = async () => {
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
        where account_id = ${accountId}::uuid`;
      const raw = await read();
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
        where account_id = ${accountId}::uuid`;
      return raw;
    };
    const before = await read();
    expect(before).toEqual(await rawRead());
    expect(await dayReader(accountId, workspaceId)).toBe(1);

    // Large now (the suite's threshold): its next fold that adds calls gives
    // it the levels and its large tree, and it stays ready.
    const made = await call(grant, { sessionId: loose, at: new Date(now.getTime() - 2 * HOUR) });
    await debit(grant, { of: made, at: made.at, micros: 77, sessionId: loose });
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    expect(await levelState(accountId, workspaceId)).toMatchObject({
      ready: true,
      levels: true,
      levelsReady: false,
    });
    expect(await dayReader(accountId, workspaceId)).toBe(1);
    const crossed = await read();
    expect(crossed).not.toEqual(before);
    expect(crossed).toEqual(await rawRead());
    // Partly built levels (a few small steps of the levels alone, and a call
    // folded meanwhile) are not read: the day rollups are, exactly.
    for (let step = 0; step < 3; step++) {
      await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(2, true)`;
    }
    const late = await call(grant, { sessionId: loose, at: new Date(now.getTime() - 3 * HOUR) });
    await debit(grant, { of: late, at: late.at, micros: 5, sessionId: loose });
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    const building = await levelState(accountId, workspaceId);
    expect(building).toMatchObject({ ready: true, levels: true, levelsReady: false });
    expect(building.axis).toBeGreaterThan(0);
    expect(await dayReader(accountId, workspaceId)).toBe(1);
    const partly = await read();
    expect(partly).not.toEqual(crossed);
    expect(partly).toEqual(await rawRead());
    await maintain();
    const grown = await levelState(accountId, workspaceId);
    expect(grown).toMatchObject({ ready: true, levels: true, levelsReady: true, trees: 1 });
    expect(Math.min(grown.axis, grown.ranks, grown.roots, grown.classified)).toBeGreaterThan(0);
    expect(await dayReader(accountId, workspaceId)).toBe(2);
    await expectRollupsExact(accountId, [workspaceId]);
    const after = await read();
    expect(after).toEqual(partly);
    expect(after).toEqual(await rawRead());
  } finally {
    await small.end();
  }
}, 600_000);

// 2002 empties the day rollups and every scope is backfilled again. A
// previous release's fold that was already running when 2002 committed
// carries on with 1977's bodies, which write the day rollups alone. The
// backfill compares each level with its own rows, so the levels still end
// exact.
test("a backfill makes whole the levels a previous release's fold did not write", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const first = await chat(grant);
  const second = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 3 * DAY) / HOUR) * HOUR + 10 * MINUTE);
  for (const sessionId of [first, second]) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 30, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  // As 2002 leaves a scope: not ready, backfilled again from the start.
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set ready = false, backfilled_from = null
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  // A late call, whose queued delta the previous release's fold adds to the
  // day rollups alone.
  await call(grant, { sessionId: second, at: new Date(at.getTime() + HOUR), model: "m-late" });
  const [result] = await owner<{ applied: number }[]>`
    with taken as (
      delete from opengeni_private.insights_usage_call_deltas
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
      returning *
    ), deltas as (
      select row(t.account_id, t.workspace_id, date_trunc('day', t.hour at time zone 'UTC') at time zone 'UTC',
        c.dim_id, t.provider, t.model, t.payer, t.scheduled_task_id, t.recorded_at, t.calls, t."tokenKnownCalls",
        t."cacheKnownCalls", t."cacheWriteKnownCalls", t."listClassKnownCalls", t."uncachedInput", t."cacheRead",
        t."cacheWrite", t.output, t.reasoning, t."listMicros", t."pricedCalls", t."listApproxCalls",
        t."listUncachedInput", t."listCacheRead", t."listCacheWrite", t."listOutput", 0::bigint, 0::bigint
      )::opengeni_private.insights_usage_day_rollups as delta
      from taken t join opengeni_private.insights_usage_chat_dims c on c.account_id = t.account_id
        and c.workspace_id = t.workspace_id and c.session_id = t.session_id
    )
    select (select count(*)::int from deltas) as applied,
      opengeni_insights_internal.insights_usage_day_apply(array(select delta from deltas))`;
  expect(result!.applied).toBe(1);
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// 2032 has every scope with levels backfill them again (month rows and root
// spans), as a TRUNCATE or levels switched on do. The backfill's first step
// replaces the workspace's month rows and root spans, so they never hold a
// day twice, and the folds meanwhile add only to the days the backfill has
// built.
test("levels backfilled again replace the month rows and root spans instead of adding to them", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const other = await chat(grant);
  const now = Date.now();
  // The month rows hold the closed months only (the calls before the open
  // month).
  const open = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
  let closed = 0;
  for (let day = 70; day >= 2; day -= 4) {
    for (const sessionId of [root, child, other]) {
      const at = new Date(now - day * DAY + 5 * HOUR);
      if (at.getTime() < open) closed += 1;
      const made = await call(grant, { sessionId, at });
      await debit(grant, { of: made, at, micros: 10 + day, sessionId });
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const stored = async (): Promise<Array<Record<string, number>>> => [
    ...(await shared.admin<{ rows: number; calls: number }[]>`
      select count(*)::int as rows, coalesce(sum(calls), 0)::int as calls
      from opengeni_private.insights_usage_root_spans
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`),
    ...(await shared.admin<{ calls: number }[]>`
      select coalesce(sum(calls), 0)::int as calls
      from opengeni_private.insights_usage_month_rollups
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`),
  ];
  expect(await stored()).toEqual([{ rows: 2, calls: 54 }, { calls: closed }]);
  // As 2032 leaves the scope, then calls on old and recent days fold while
  // its levels are built again in small steps.
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set levels_ready = false, levels_from = null
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  for (const day of [69, 1]) {
    const at = new Date(now - day * DAY + 2 * HOUR);
    if (at.getTime() < open) closed += 1;
    const made = await call(grant, { sessionId: child, at });
    await debit(grant, { of: made, at, micros: 7, sessionId: child });
    await maintainOnce(20);
  }
  await maintain(20);
  await expectRollupsExact(accountId, [workspaceId]);
  expect(await stored()).toEqual([{ rows: 2, calls: 56 }, { calls: closed }]);
}, 300_000);

// At the release that grants the folds, a workspace's queued calls can fold
// before its backfill starts: the folds make its chat sets while it is not
// ready, and its backfill then turns its levels on. Its large trees are
// marked and built then, though no chat set is new.
test("a backfill that turns the levels on marks the large trees among existing chat sets", async () => {
  await maintain();
  const small = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "100000" },
    onnotice: () => {},
  });
  try {
    const grant = await workspace();
    const { accountId, workspaceId } = grant;
    const root = await chat(grant);
    const tree = [root];
    for (let i = 0; i < 64; i++) tree.push(await chat(grant, { parentSessionId: root }));
    const at = new Date(Math.floor((Date.now() - 2 * DAY) / HOUR) * HOUR + 10 * MINUTE);
    for (const sessionId of tree) {
      const made = await call(grant, { sessionId, at });
      await debit(grant, { of: made, at, micros: 5, sessionId });
    }
    // Folded below the threshold: chat sets, no levels, no marked trees.
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 10_000) throw new Error("maintenance did not finish");
    }
    const trees = async () => [
      ...(await shared.admin<{ root: string; built: boolean }[]>`
        select root_session_id as root, built from opengeni_private.insights_usage_root_trees
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`),
    ];
    expect(await trees()).toEqual([]);
    // As the release leaves it: not ready, its chat sets kept.
    await forgetDayRollups(accountId);
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set ready = false, backfilled_from = null, levels = false, levels_ready = false, levels_from = null,
        level_hours = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await maintain();
    expect(await levelState(accountId, workspaceId)).toMatchObject({ levels: true });
    expect(await trees()).toEqual([{ root, built: true }]);
    await expectRollupsExact(accountId, [workspaceId]);
  } finally {
    await small.end();
  }
}, 300_000);

// The trees marked when a scope's levels turn on (a backfill's first step,
// or a fold that crosses the threshold) can hold a workspace's whole
// history. Their backfill builds them a step's days at a time, bounded as
// its other levels are (by max_rows), and Spend reads them per chat until
// they are built: exact at every step. Built in one step, a busy
// workspace's trees outgrew a step's time and array limits.
test("the levels build large trees a step's days at a time and read exactly meanwhile", async () => {
  await maintain();
  const small = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "100000" },
    onnotice: () => {},
  });
  try {
    const grant = await workspace();
    const { accountId, workspaceId, subjectId } = grant;
    const root = await chat(grant);
    const tree = [root];
    for (let i = 0; i < 64; i++) tree.push(await chat(grant, { parentSessionId: root }));
    const loose = await chat(grant);
    const now = new Date();
    const start = Math.floor((now.getTime() - 14 * DAY) / DAY) * DAY;
    // Every chat of the tree has calls, on 12 days.
    for (const [i, sessionId] of [...tree, loose, loose].entries()) {
      const at = new Date(start + (i % 12) * DAY + (1 + (i % 20)) * HOUR);
      const made = await call(grant, { sessionId, at, model: `m-${i % 3}` });
      await debit(grant, { of: made, at, micros: 10 + i, sessionId });
    }
    // Folded below the threshold: no levels, no trees.
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 10_000) throw new Error("maintenance did not finish");
    }
    expect((await levelState(accountId, workspaceId)).trees).toBe(0);
    const tracked = async () =>
      (
        await shared.admin<{ built: boolean; held: boolean }[]>`
          select t.built, to_jsonb(t) ->> 'held_from' is not null as held
          from opengeni_private.insights_usage_root_trees t
          where t.account_id = ${accountId}::uuid and t.workspace_id = ${workspaceId}::uuid
            and t.root_session_id = ${root}::uuid`
      )[0];
    const read = async () => {
      const responses: Record<string, unknown> = {};
      for (const [index, query] of [
        { groupBy: "model" },
        { groupBy: "rootSession" },
        { groupBy: "model", rootSessionId: [root] },
        { groupBy: "project", rootSessionId: [root] },
      ].entries()) {
        responses[index] = await withSessionRlsActorContext({ subjectId }, () =>
          readInsightsUsage(client.db, {
            accountId,
            workspaceId,
            detailsWorkspaceIds: [workspaceId],
            now,
            query: InsightsUsageQuery.parse({ range: "30d", seriesGroups: true, ...query }),
          }),
        );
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
    // Steps of a few hourly rows (a day or two) until the tree is built;
    // after each, the tree's root rollups are exact from the days built,
    // and Spend reads exactly.
    const build = async () => {
      let steps = 0;
      for (; (await tracked())?.built !== true; steps++) {
        if (steps > 100) throw new Error("the tree was not built");
        await maintainOnce(4);
        if (steps === 0) expect(await tracked()).toEqual({ built: false, held: true });
        // The other levels are whole once the backfill ends.
        expect(
          (await levelDifference(accountId, workspaceId)).filter(
            (row) => row.level === "root" || row.level === "tree",
          ),
        ).toEqual([]);
        expect(await read()).toEqual(await rawRead());
      }
      return steps;
    };

    // A backfill's first step turns the levels on (as at the release that
    // grants the folds).
    await forgetDayRollups(accountId);
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set ready = false, backfilled_from = null, levels = false, levels_ready = false, levels_from = null,
        level_hours = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    expect(await build()).toBeGreaterThan(3);
    await expectRollupsExact(accountId, [workspaceId]);
    expect(await tracked()).toEqual({ built: true, held: false });

    // A fold that crosses the threshold turns them on: below it again
    // first, then a fold with a call at the suite's threshold.
    await forgetDayRollups(accountId);
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set levels = false, levels_ready = false, levels_from = null, level_hours = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
      set ready = false, backfilled_from = null
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    for (let calls = 0; (await maintainOnce(5_000, small)) > 0; calls++) {
      if (calls > 10_000) throw new Error("maintenance did not finish");
    }
    expect(await levelState(accountId, workspaceId)).toMatchObject({ ready: true, levels: false });
    const made = await call(grant, { sessionId: tree[3]!, at: new Date(now.getTime() - 2 * HOUR) });
    await debit(grant, { of: made, at: made.at, micros: 7, sessionId: tree[3]! });
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
    expect(await levelState(accountId, workspaceId)).toMatchObject({
      levels: true,
      levelsReady: false,
    });
    expect(await tracked()).toEqual({ built: false, held: true });
    // A call folded mid-build reaches the days built (and Spend) exactly.
    const late = await call(grant, { sessionId: tree[7]!, at: new Date(now.getTime() - 3 * HOUR) });
    await debit(grant, { of: late, at: late.at, micros: 9, sessionId: tree[7]! });
    expect(await build()).toBeGreaterThan(3);
    await expectRollupsExact(accountId, [workspaceId]);
    expect(await dayReader(accountId, workspaceId)).toBe(2);
    expect(await read()).toEqual(await rawRead());
  } finally {
    await small.end();
  }
}, 600_000);

// A move resets the recording time of the rows its amounts leave, and the
// rows they reach take it: settled before the apply, so a row that is both
// (an axis row of a value the move keeps, such as the model) keeps the
// moved calls' time. Settled after it, that row fell back to its day's
// start and "data through" showed too early a time. A large tree's root
// moves its whole sets; a small one's chat moves alone.
test("data through stays the latest call's after a large tree or a chat moves to another project", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const before = await chat(grant);
  const root = await chat(grant);
  const tree = [root];
  for (let i = 0; i < 63; i++) tree.push(await chat(grant, { parentSessionId: root }));
  const single = await chat(grant);
  const at = new Date(Math.floor((Date.now() - 2 * DAY) / DAY) * DAY + 3 * HOUR);
  // Recorded in this order: the tree's root holds the latest call.
  for (const sessionId of [before, single, ...tree.slice(1), root]) {
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 10, sessionId });
  }
  await maintain();
  expect(await dayReader(accountId, workspaceId)).toBe(2);
  const read = async (groupBy: string) =>
    (
      (await withSessionRlsActorContext({ subjectId }, () =>
        readInsightsUsage(client.db, {
          accountId,
          workspaceId,
          detailsWorkspaceIds: [workspaceId],
          now: new Date(),
          query: InsightsUsageQuery.parse({ range: "30d", groupBy }),
        }),
      )) as { dataThrough: string | null }
    ).dataThrough;
  const groupings = ["model", "provider", "person", "project", "agent", "schedule"];
  const through = async () => {
    const rolled: Record<string, number> = {};
    for (const groupBy of groupings) rolled[groupBy] = new Date((await read(groupBy))!).getTime();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    const raw: Record<string, number> = {};
    for (const groupBy of groupings) raw[groupBy] = new Date((await read(groupBy))!).getTime();
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
    return { rolled, raw };
  };
  const latest = async (sessionId: string) =>
    (
      await shared.admin<{ at: Date }[]>`
        select max(recorded_at) as at from opengeni_private.insights_usage_hourly_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and session_id = ${sessionId}::uuid`
    )[0]!.at.getTime();
  const first = await through();
  expect(first.rolled).toEqual(first.raw);
  expect(first.raw.model).toBe(await latest(root));

  const project = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Moved tree" }),
  );
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${root}::uuid`;
  await maintain();
  expect((await levelState(accountId, workspaceId)).trees).toBe(1);
  const moved = await through();
  expect(moved.rolled).toEqual(moved.raw);
  expect(moved.raw.model).toBe(await latest(root));

  // The newest call on a child: its set moves whole with the root's, and
  // the rows it reaches keep that call's time (its deltas are taken before
  // the settle resets the rows it leaves).
  const child = tree[5]!;
  const newest = await call(grant, { sessionId: child, at });
  await debit(grant, { of: newest, at, micros: 10, sessionId: child });
  await maintain();
  const again = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Moved tree again" }),
  );
  await shared.admin`update sessions set channel_id = ${again.id}::uuid where id = ${root}::uuid`;
  await maintain();
  const childMoved = await through();
  expect(childMoved.rolled).toEqual(childMoved.raw);
  expect(childMoved.raw.model).toBe(await latest(child));

  // A chat recorded later, alone in its tree, moves to the project too.
  const late = await call(grant, { sessionId: single, at });
  await debit(grant, { of: late, at, micros: 10, sessionId: single });
  await maintain();
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${single}::uuid`;
  await maintain();
  const alone = await through();
  expect(alone.rolled).toEqual(alone.raw);
  expect(alone.raw.model).toBe(await latest(single));
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// The level threshold is an operator setting. A value that is not a whole
// number falls back to the default with a warning; the folds and backfill
// steps go on.
test("a level threshold that is not a whole number falls back to the default", async () => {
  await maintain();
  const notices: string[] = [];
  const odd = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema, "opengeni.insights_usage_level_hours": "abc" },
    onnotice: (notice) => notices.push(String(notice.message)),
  });
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  try {
    const sessionId = await chat(grant);
    const charge = async () => {
      const at = new Date(Date.now() - 2 * HOUR);
      const made = await call(grant, { sessionId, at });
      await debit(grant, { of: made, at, micros: 40, sessionId });
    };
    await charge();
    for (let calls = 0; (await maintainOnce(5_000, odd)) > 0; calls++) {
      if (calls > 1_000) throw new Error("maintenance did not finish");
    }
    expect(await levelState(accountId, workspaceId)).toMatchObject({ ready: true, levels: false });
    // A fold that adds calls to a ready scope without the levels counts its
    // hourly rows against the default too.
    await charge();
    for (let calls = 0; (await maintainOnce(5_000, odd)) > 0; calls++) {
      if (calls > 1_000) throw new Error("maintenance did not finish");
    }
    expect(await queued(accountId)).toBe(0);
    expect(await levelState(accountId, workspaceId)).toMatchObject({ ready: true, levels: false });
    const failed = await shared.admin`select 1 from opengeni_private.insights_usage_fold_backoff
      where account_id = ${accountId}::uuid`;
    expect(failed.length).toBe(0);
    expect(notices.some((message) => message.includes("insights_usage_level_hours"))).toBe(true);
  } finally {
    await odd.end();
  }
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// A long window filtered by project, agent, person or schedule reads the
// month rows of the attribute sets its filters keep for its whole months
// (the prior window's total here) and their day rows for the chart (2032);
// a long window by root chat chooses its largest root chats from their
// spans, with or without a filter by projects, agents or people, and a
// root chat reaching past the window's start by its days in the window:
// from the root ranks when those are the window's first days, else from its
// own rows. Changing a stored row shows which rows a read takes: the month
// rows' sums are the read's, and the spans (or ranks) choose and count the
// root chats read (at least six, for the chart), whose sums still come from
// their own rows.
test("Spend reads long filtered windows from month rows and root chats from their spans", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const project = (
    await withSessionRlsActorContext({ subjectId }, () =>
      createChannel(client.db, { accountId, workspaceId, name: "Spans project" }),
    )
  ).id;
  const roots = [await chat(grant), await chat(grant), await chat(grant)];
  const children = [
    await chat(grant, { parentSessionId: roots[0]! }),
    await chat(grant, { parentSessionId: roots[1]! }),
  ];
  const small: string[] = [];
  for (let i = 0; i < 5; i++) small.push(await chat(grant));
  await shared.admin`update sessions set channel_id = ${project}::uuid
    where id = any(${[roots[0]!, roots[1]!, ...small]}::uuid[])`;
  const now = new Date();
  // Root 0 spends most, then root 1, then root 2 (not in the project), then
  // five small root chats.
  const weights = new Map([
    [roots[0]!, 30],
    [children[0]!, 20],
    [roots[1]!, 20],
    [children[1]!, 10],
    [roots[2]!, 5],
    ...small.map((id) => [id, 1] as const),
  ]);
  const days: number[] = [];
  for (let day = 300; day >= 2; day -= 7) {
    days.push(now.getTime() - day * DAY + 3 * HOUR);
    for (const [sessionId, weight] of weights) {
      for (const model of ["m-a", "m-b"]) {
        const at = new Date(now.getTime() - day * DAY + 3 * HOUR);
        const made = await call(grant, { sessionId, at, model });
        await debit(grant, { of: made, at, micros: weight + (model === "m-a" ? 1 : 0), sessionId });
      }
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  expect((await levelState(accountId, workspaceId)).levelsReady).toBe(true);
  type Read = {
    totals: { chargedMicros: number };
    prior: { chargedMicros: number } | null;
    groupCount: number;
    groups: Array<{ key: string; measures: { chargedMicros: number } }>;
  };
  const dayStart = (ms: number) => Math.floor(ms / DAY) * DAY;
  const read = async (query: Record<string, unknown>, back = 364) =>
    (await withSessionRlsActorContext({ subjectId }, () =>
      readInsightsUsage(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now,
        query: InsightsUsageQuery.parse({
          range: "custom",
          from: new Date(dayStart(now.getTime() - back * DAY)).toISOString(),
          to: now.toISOString(),
          ...query,
        }),
      }),
    )) as unknown as Read;
  const groups = (response: Read) =>
    response.groups.map((group) => [group.key, group.measures.chargedMicros]);
  const weeks = days.length;
  const byModel = { groupBy: "model", projectId: [project] };
  expect(groups(await read(byModel))).toEqual([
    ["item:openai/m-a", weeks * 94],
    ["item:openai/m-b", weeks * 85],
  ]);
  // The last 150 days and the 150 before them: the prior window's total is
  // its whole months' month rows and the day rows of its other days.
  const from = dayStart(now.getTime() - 150 * DAY);
  const priorFrom = from - (now.getTime() - from);
  const inPrior = days.filter((at) => at >= priorFrom && at < from).length;
  expect((await read(byModel, 150)).prior?.chargedMicros).toBe(inPrior * 179);
  const month = new Date(priorFrom + 75 * DAY);
  const raised = await shared.admin`update opengeni_private.insights_usage_month_rollups
    set charged_micros = charged_micros + 1000
    where ctid = (select ctid from opengeni_private.insights_usage_month_rollups
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
        and month = date_trunc('month', ${month}::timestamptz, 'UTC') and model = 'm-a'
      order by charged_micros desc limit 1)`;
  expect(raised.count).toBe(1);
  const raisedRead = await read(byModel, 150);
  expect(raisedRead.prior?.chargedMicros).toBe(inPrior * 179 + 1000);
  // The chart's window reads the day rows.
  expect(groups(await read(byModel))).toEqual([
    ["item:openai/m-a", weeks * 94],
    ["item:openai/m-b", weeks * 85],
  ]);

  // Root chats: the spans choose them (lower root 0's out of the six read),
  // their own rows sum them, and the spans count them.
  const top = async (query: Record<string, unknown>) => {
    const response = await read({ groupBy: "rootSession", limit: 1, ...query });
    return [groups(response).filter(([key]) => key !== "other"), response.groupCount];
  };
  const filters = [{}, { projectId: [project] }];
  expect(await Promise.all(filters.map(top))).toEqual([
    [[[`item:${roots[0]}`, weeks * 102]], 8],
    [[[`item:${roots[0]}`, weeks * 102]], 7],
  ]);
  const lower = (root: string) => shared.admin`update opengeni_private.insights_usage_root_spans
    set amount = amount - 1000000000
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
      and root_session_id = ${root}::uuid`;
  // A root's one attribute set.
  expect((await lower(roots[0]!)).count).toBe(1);
  expect(await Promise.all(filters.map(top))).toEqual([
    [[[`item:${roots[1]}`, weeks * 62]], 8],
    [[[`item:${roots[1]}`, weeks * 62]], 7],
  ]);
  // Root 1 lowered too: in the project root 0 is the sixth largest again.
  await lower(roots[1]!);
  expect(await Promise.all(filters.map(top))).toEqual([
    [[[`item:${roots[2]}`, weeks * 11]], 8],
    [[[`item:${roots[0]}`, weeks * 102]], 7],
  ]);

  // The last 250 days: every root above runs past its start, and so does
  // a new root chat spending on a day before it and one 3 days into it.
  const edge = await chat(grant);
  for (const day of [252, 247]) {
    for (const model of ["m-a", "m-b"]) {
      const at = new Date(now.getTime() - day * DAY + 3 * HOUR);
      const made = await call(grant, { sessionId: edge, at, model });
      await debit(grant, {
        of: made,
        at,
        micros: 5000 + (model === "m-a" ? 1 : 0),
        sessionId: edge,
      });
    }
  }
  await maintain();
  const recentFrom = dayStart(now.getTime() - 250 * DAY);
  const recent = days.filter((at) => at >= recentFrom).length;
  const top250 = async () => {
    const response = await read({ groupBy: "rootSession", limit: 1 }, 250);
    return [groups(response).filter(([key]) => key !== "other"), response.groupCount];
  };
  // Its day in the window ranks it first; root 0 (its spans lowered) is
  // summed from its own rows.
  expect(await top250()).toEqual([[[`item:${edge}`, 10001]], 9]);
  const lowered = await shared.admin`update opengeni_private.insights_usage_root_ranks
    set charged_micros = charged_micros - 1000000000
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and root_session_id = ${edge}::uuid`;
  expect(lowered.count).toBeGreaterThan(0);
  expect(await top250()).toEqual([[[`item:${roots[0]}`, recent * 102]], 9]);
}, 300_000);

/** Spend's response for a window ending at now (its rollups, or per chat when raw). */
async function spendRead(
  grant: Grant,
  query: Record<string, unknown>,
  from: number,
  options: { raw?: boolean; now?: Date } = {},
) {
  const { accountId, workspaceId, subjectId } = grant;
  const now = options.now ?? new Date();
  const read = () =>
    withSessionRlsActorContext({ subjectId }, () =>
      readInsightsUsage(client.db, {
        accountId,
        workspaceId,
        detailsWorkspaceIds: [workspaceId],
        now,
        query: InsightsUsageQuery.parse({
          range: "custom",
          from: new Date(from).toISOString(),
          to: now.toISOString(),
          seriesGroups: true,
          ...query,
        }),
      }),
    );
  if (options.raw !== true) return await read();
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = false
    where account_id = ${accountId}::uuid`;
  try {
    return await read();
  } finally {
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = true
      where account_id = ${accountId}::uuid`;
  }
}

/** Spend's response from its rollups and per chat, at the same time. */
async function spendBoth(grant: Grant, query: Record<string, unknown>, from: number) {
  const now = new Date();
  return {
    rolled: await spendRead(grant, query, from, { now }),
    raw: await spendRead(grant, query, from, { now, raw: true }),
  };
}

/** As a release without 2032's month build leaves a workspace: no month rows, root spans or build. */
async function forgetMonthBuild(workspaceId: string) {
  await shared.admin`delete from opengeni_private.insights_usage_month_rollups where workspace_id = ${workspaceId}::uuid`;
  await shared.admin`delete from opengeni_private.insights_usage_root_spans where workspace_id = ${workspaceId}::uuid`;
  await shared.admin.unsafe(`do $$ begin
    if to_regclass('opengeni_private.insights_usage_month_builds') is not null then
      delete from opengeni_private.insights_usage_month_builds where workspace_id = '${workspaceId}'::uuid;
    end if; end $$`);
}

const dayStart = (ms: number) => Math.floor(ms / DAY) * DAY;

// 2032 can apply while a workspace is partway through a backfill (its first
// after 2002, or one a truncation started), and a previous release's step
// that was running when 2032 committed, or runs while this release's pods
// roll out, can finish a levels backfill. The month rows and root spans
// follow only this release's own build (insights_usage_month_builds), made
// once the levels are whole, and readers take them only once whole.
test("month rows and root spans are built whole when 2032 lands mid-backfill or an old step finishes a rebuild", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const other = await chat(grant);
  const now = Date.now();
  for (let day = 80; day >= 2; day -= 3) {
    for (const [i, sessionId] of [root, child, other].entries()) {
      const at = new Date(now - day * DAY + (5 + i) * HOUR);
      const made = await call(grant, { sessionId, at });
      await debit(grant, { of: made, at, micros: 10 + day + 100 * i, sessionId });
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const progress = async () =>
    (
      await shared.admin<
        { ready: boolean; from: Date | null; levelsReady: boolean; levelsFrom: Date | null }[]
      >`
        select ready, backfilled_from as from, levels_ready as "levelsReady", levels_from as "levelsFrom"
        from opengeni_private.insights_usage_day_rollup_scopes
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`
    )[0]!;
  const year = dayStart(now - 364 * DAY);
  const byRoot = { groupBy: "rootSession", limit: 1 };

  // Partway through a backfill as 2002 starts one, when 2032 applies.
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set ready = false, backfilled_from = null
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  for (let steps = 0; ; steps++) {
    if (steps > 50) throw new Error("the backfill did not start");
    await maintainOnce(20);
    const state = await progress();
    if (!state.ready && state.from !== null) break;
  }
  await forgetMonthBuild(workspaceId);
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  {
    const { rolled, raw } = await spendBoth(grant, byRoot, year);
    expect(rolled).toEqual(raw);
  }

  // The levels are built again, and a previous release's step finishes
  // that backfill partway: the month rows and root spans stay whole.
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set levels_ready = false, levels_from = null
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  for (let steps = 0; ; steps++) {
    if (steps > 50) throw new Error("the rebuild did not start");
    await maintainOnce(20);
    const state = await progress();
    if (!state.levelsReady && state.levelsFrom !== null) break;
  }
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set levels_from = '-infinity', levels_ready = true
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
      and ready and levels and not levels_ready`;
  // Read meanwhile from the day rollups, exactly.
  {
    const { rolled, raw } = await spendBoth(grant, byRoot, year);
    expect(rolled).toEqual(raw);
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  {
    const { rolled, raw } = await spendBoth(grant, byRoot, year);
    expect(rolled).toEqual(raw);
  }
}, 300_000);

// A call that leaves one day for another in the same fold nets its root's
// span sums to nothing; the span still reaches the day it moved to, so a
// window starting after its first day still finds that root chat.
test("a call moved to a later day in one fold widens its root chat's span", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const busy = await chat(grant);
  const lone = await chat(grant);
  const now = Date.now();
  for (let day = 40; day >= 4; day -= 2) {
    const at = new Date(now - day * DAY + 3 * HOUR);
    const made = await call(grant, { sessionId: busy, at });
    await debit(grant, { of: made, at, micros: 20, sessionId: busy });
  }
  const first = new Date(dayStart(now - 6 * DAY) + 9 * HOUR);
  const byok = await call(grant, {
    sessionId: lone,
    at: first,
    billing: "external",
    model: "m-own",
  });
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  // In one fold: gone from its first day, recorded two days later.
  await shared.admin`delete from model_call_facts where id = ${byok.id}::uuid`;
  await call(grant, {
    sessionId: lone,
    at: new Date(first.getTime() + 2 * DAY),
    billing: "external",
    model: "m-own",
  });
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const query = { groupBy: "rootSession", limit: 6 };
  const from = dayStart(first.getTime() + DAY);
  const { rolled, raw } = await spendBoth(grant, query, from);
  expect(JSON.stringify(rolled)).toContain(lone);
  expect(rolled).toEqual(raw);
}, 300_000);

// A caller older than #8786 (no opengeni.insights_usage_day_protocol)
// reads 1977's day rollups as before: each item row keeps its recording
// time and no "through" row comes back, which it would count as a group.
test("a caller without the day protocol reads recording times on items and no through row", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const sessionId = await chat(grant);
  const now = Date.now();
  for (const day of [5, 3, 1]) {
    const at = new Date(now - day * DAY);
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 30, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const rows = await withSessionRlsActorContext({ subjectId }, () =>
    withRlsContext(client.db, { accountId, workspaceId }, async (scoped) => {
      await scoped.execute(sql`select set_config('opengeni.insights_usage_day_rollups','on',true),
        set_config('opengeni.insights_usage_day_grain','facets,payer',true)`);
      return (await scoped.execute(sql`select payload from opengeni_private.insights_scoped_usage_rows(
        ${accountId}::uuid, ${workspaceId}::uuid, ${new Date(dayStart(now - 29 * DAY)).toISOString()}::timestamptz,
        ${new Date(now).toISOString()}::timestamptz, 'day', array[${workspaceId}::uuid]::uuid[], false)`)) as unknown as Array<{
        payload: { kind: string; recordedAt: string | null };
      }>;
    }),
  );
  const items = rows.filter((row) => row.payload.kind === "item");
  expect(items.length).toBeGreaterThan(0);
  expect(items.every((row) => row.payload.recordedAt !== null)).toBe(true);
  expect(rows.filter((row) => row.payload.kind === "through")).toEqual([]);
}, 300_000);

// The step that makes a workspace's month rows and root spans whole gives
// them statistics when they have none (as after 2032) or autovacuum would
// take them, so the first reads after a rebuild plan with them.
test("a rebuild that makes the month rows whole analyzes them when they have no statistics", async () => {
  await maintain();
  const tables = ["insights_usage_month_rollups", "insights_usage_root_spans"];
  const analyzed = async () => [
    ...(await shared.admin<{ table: string; count: number }[]>`
      select c.relname as table, pg_stat_get_analyze_count(c.oid)::int as count
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'opengeni_private' and c.relname = any(${tables}::text[]) order by 1`),
  ];
  for (const table of tables) {
    await shared.admin.unsafe(
      `alter table opengeni_private.${table} set (autovacuum_enabled = false)`,
    );
  }
  try {
    const grant = await workspace();
    const { accountId, workspaceId } = grant;
    const root = await chat(grant);
    const child = await chat(grant, { parentSessionId: root });
    const now = Date.now();
    for (let day = 30; day >= 2; day -= 2) {
      for (const sessionId of [root, child]) {
        const at = new Date(now - day * DAY + 4 * HOUR);
        const made = await call(grant, { sessionId, at });
        await debit(grant, { of: made, at, micros: 15, sessionId });
      }
    }
    await maintain();
    for (const table of tables) {
      await shared.admin.unsafe(
        `select pg_stat_reset_single_table_counters('opengeni_private.${table}'::regclass)`,
      );
    }
    expect(await analyzed()).toEqual(tables.map((table) => ({ table, count: 0 })));
    await shared.admin`delete from opengeni_private.insights_usage_month_builds
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    await maintain();
    await expectRollupsExact(accountId, [workspaceId]);
    expect((await analyzed()).map((row) => row.count > 0)).toEqual([true, true]);
  } finally {
    for (const table of tables) {
      await shared.admin.unsafe(`alter table opengeni_private.${table} reset (autovacuum_enabled)`);
    }
  }
}, 300_000);

// A filter by projects, agents or people that keeps every attribute set
// (every project and unfiled here) reads the item classes' axis rollups of
// the grouped attribute, as an unfiltered read does, instead of every
// set's rows; and a long window by root chat reads exactly whichever of
// the root spans and the root ranks it chooses. Every read equals the
// per-chat read.
test("Spend reads filters that keep every set from the axis rollups and root chats exactly at any window", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const project = (
    await withSessionRlsActorContext({ subjectId }, () =>
      createChannel(client.db, { accountId, workspaceId, name: "Every project" }),
    )
  ).id;
  const roots = [await chat(grant), await chat(grant), await chat(grant), await chat(grant)];
  const children = [
    await chat(grant, { parentSessionId: roots[0]! }),
    await chat(grant, { parentSessionId: roots[2]! }),
  ];
  await shared.admin`update sessions set channel_id = ${project}::uuid
    where id = any(${[roots[0]!, roots[1]!]}::uuid[])`;
  const now = Date.now();
  let n = 0;
  for (let day = 330; day >= 1; day -= 5) {
    for (const sessionId of [...roots, ...children]) {
      n += 1;
      if (n % 3 === 0) continue;
      const at = new Date(now - day * DAY + (n % 20) * HOUR);
      const made = await call(grant, {
        sessionId,
        at,
        model: `m-${n % 3}`,
        provider: n % 4 ? "openai" : "anthropic",
      });
      await debit(grant, { of: made, at, micros: 5 + (n % 17), sessionId });
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  expect(await dayReader(accountId, workspaceId)).toBe(2);
  const every = { projectId: [project, "unfiled"] };
  const windows = [364, 280, 180, 120, 90, 30].map((back) => dayStart(now - back * DAY));
  for (const from of windows) {
    for (const groupBy of [
      "person",
      "model",
      "provider",
      "project",
      "agent",
      "payer",
      "schedule",
    ]) {
      const { rolled, raw } = await spendBoth(grant, { groupBy, ...every }, from);
      expect({ from, groupBy, read: rolled }).toEqual({ from, groupBy, read: raw });
    }
    const { rolled, raw } = await spendBoth(grant, { groupBy: "rootSession", limit: 2 }, from);
    expect({ from, read: rolled }).toEqual({ from, read: raw });
  }
  // By root chat it ranks every set's root chats from their spans or, when
  // those cost more, from the root ranks as an unfiltered read does: both
  // exact.
  const cheaper =
    "opengeni_insights_internal.insights_usage_spans_cheaper(uuid,uuid,timestamptz,timestamptz)";
  const [cheaperDef] = await shared.admin<{ def: string }[]>`
    select pg_get_functiondef(${cheaper}::regprocedure) as def`;
  const body = /AS \$function\$[\s\S]*\$function\$/;
  expect(cheaperDef!.def).toMatch(body);
  try {
    for (const spans of [true, false]) {
      await shared.admin.unsafe(
        cheaperDef!.def.replace(body, `AS $function$ BEGIN RETURN ${spans}; END $function$`),
      );
      for (const from of windows) {
        const { rolled, raw } = await spendBoth(
          grant,
          { groupBy: "rootSession", limit: 2, ...every },
          from,
        );
        expect({ spans, from, read: rolled }).toEqual({ spans, from, read: raw });
      }
    }
  } finally {
    await shared.admin.unsafe(cheaperDef!.def);
  }
  // The axis rows serve it: a change to a month row of the prior window
  // (read from its whole months) shows in a filter that keeps some sets,
  // not in one that keeps them all.
  const from = dayStart(now - 150 * DAY);
  const month = new Date(from - (now - from) + 75 * DAY);
  const prior = async (query: Record<string, unknown>) =>
    (
      (await spendRead(grant, { groupBy: "person", ...query }, from)) as unknown as {
        prior: { chargedMicros: number };
      }
    ).prior.chargedMicros;
  const kept = await prior(every);
  const some = await prior({ projectId: [project] });
  const raised = await shared.admin`update opengeni_private.insights_usage_month_rollups
    set charged_micros = charged_micros + 1000
    where ctid = (select r.ctid from opengeni_private.insights_usage_month_rollups r
      join opengeni_private.insights_usage_dims d on d.id = r.dim_id
      where r.account_id = ${accountId}::uuid and r.workspace_id = ${workspaceId}::uuid
        and d.root_channel_id = ${project}::uuid and r.month = date_trunc('month', ${month}::timestamptz, 'UTC')
      order by r.charged_micros desc limit 1)`;
  expect(raised.count).toBe(1);
  expect([await prior(every), await prior({ projectId: [project] })]).toEqual([kept, some + 1000]);
}, 600_000);

// A filter that keeps most sets but not all (every project without
// unfiled) reads the axis rollups less the rows of the sets it leaves out,
// instead of the rows of every set it keeps.
test("Spend reads filters that keep most sets from the axis rollups less the sets left out, exactly", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const projects: string[] = [];
  for (const name of ["Near one", "Near two", "Near three"]) {
    projects.push(
      (
        await withSessionRlsActorContext({ subjectId }, () =>
          createChannel(client.db, { accountId, workspaceId, name }),
        )
      ).id,
    );
  }
  const roots = [
    await chat(grant),
    await chat(grant, { private: true }),
    await chat(grant),
    await chat(grant, { private: true }),
    await chat(grant),
    await chat(grant),
  ];
  const children = [
    await chat(grant, { parentSessionId: roots[0]! }),
    await chat(grant, { parentSessionId: roots[5]! }),
  ];
  // Projects one, two and three hold roots 0 and 3, 1 and 4, and 2; root 5 is unfiled.
  for (const [project, filed] of [
    [projects[0]!, [roots[0]!, roots[3]!]],
    [projects[1]!, [roots[1]!, roots[4]!]],
    [projects[2]!, [roots[2]!]],
  ] as const) {
    await shared.admin`update sessions set channel_id = ${project}::uuid where id = any(${[...filed]}::uuid[])`;
  }
  const now = Date.now();
  let n = 0;
  for (let day = 330; day >= 1; day -= 6) {
    for (const sessionId of [...roots, ...children]) {
      n += 1;
      if (n % 4 === 0) continue;
      const at = new Date(now - day * DAY + (n % 20) * HOUR);
      const made = await call(grant, {
        sessionId,
        at,
        model: `m-${n % 3}`,
        provider: n % 5 ? "openai" : "anthropic",
      });
      await debit(grant, { of: made, at, micros: 7 + (n % 13), sessionId });
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  expect(await dayReader(accountId, workspaceId)).toBe(2);
  const most = { projectId: projects };
  for (const back of [364, 180, 30]) {
    const from = dayStart(now - back * DAY);
    for (const groupBy of [
      "person",
      "project",
      "model",
      "provider",
      "agent",
      "payer",
      "schedule",
    ]) {
      const { rolled, raw } = await spendBoth(grant, { groupBy, ...most }, from);
      expect({ back, groupBy, read: rolled }).toEqual({ back, groupBy, read: raw });
    }
    const { rolled, raw } = await spendBoth(
      grant,
      { groupBy: "rootSession", limit: 3, ...most },
      from,
    );
    expect({ back, read: rolled }).toEqual({ back, read: raw });
  }
  // The axis rows less the sets left out serve it: a change to a month row
  // of the unfiled set (outside the filter) shows, subtracted, in a filter
  // that keeps most sets, not in one that keeps a few.
  const from = dayStart(now - 150 * DAY);
  const month = new Date(from - (now - from) + 75 * DAY);
  const prior = async (query: Record<string, unknown>) =>
    (
      (await spendRead(grant, { groupBy: "person", ...query }, from)) as unknown as {
        prior: { chargedMicros: number };
      }
    ).prior.chargedMicros;
  const kept = await prior(most);
  const few = await prior({ projectId: [projects[0]!] });
  const raised = await shared.admin`update opengeni_private.insights_usage_month_rollups
    set charged_micros = charged_micros + 1000
    where ctid = (select r.ctid from opengeni_private.insights_usage_month_rollups r
      join opengeni_private.insights_usage_dims d on d.id = r.dim_id
      where r.account_id = ${accountId}::uuid and r.workspace_id = ${workspaceId}::uuid
        and d.root_channel_id is null and r.month = date_trunc('month', ${month}::timestamptz, 'UTC')
      order by r.charged_micros desc limit 1)`;
  expect(raised.count).toBe(1);
  expect([await prior(most), await prior({ projectId: [projects[0]!] })]).toEqual([
    kept - 1000,
    few,
  ]);
}, 600_000);

// A rebuild's first steps clear the month rows and root spans they build
// again a bounded batch at a time (one statement over a large workspace
// would outlast a step's time limit) and go no further while any are
// left; readers and folds leave them meanwhile, and the rebuild goes on
// once they are gone.
test("a rebuild clears the previous month rows and root spans a batch at a time and reads exactly meanwhile", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const roots = [await chat(grant), await chat(grant), await chat(grant)];
  const child = await chat(grant, { parentSessionId: roots[0]! });
  const now = Date.now();
  for (let day = 300; day >= 10; day -= 10) {
    for (const [i, sessionId] of [...roots, child].entries()) {
      const at = new Date(now - day * DAY + (3 + i) * HOUR);
      const made = await call(grant, { sessionId, at, model: `m-${(day / 10 + i) % 4}` });
      await debit(grant, { of: made, at, micros: 10 + i, sessionId });
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const stored = async () => {
    const [row] = await shared.admin<{ rows: number }[]>`
      select (select count(*) from opengeni_private.insights_usage_root_spans
          where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid)::int
        + (select count(*) from opengeni_private.insights_usage_month_rollups
          where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid)::int as rows`;
    return row!.rows;
  };
  const built = async () => {
    const [row] = await shared.admin<{ n: number }[]>`
      select count(*)::int as n from opengeni_private.insights_usage_month_builds
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    return row!.n > 0;
  };
  const before = await stored();
  expect(before).toBeGreaterThan(24);
  const year = dayStart(now - 364 * DAY);
  const reads = [
    { groupBy: "model", person: [subjectId] },
    { groupBy: "rootSession", limit: 2 },
  ];
  await shared.admin`delete from opengeni_private.insights_usage_month_builds
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  // Steps of two rows clear at most eight rows each.
  let steps = 0;
  for (let left = before; !(await built()); steps++) {
    if (steps > before) throw new Error("the rebuild did not start");
    await maintainOnce(1);
    const count = await stored();
    if (!(await built())) {
      expect(left - count).toBeGreaterThan(0);
      expect(left - count).toBeLessThanOrEqual(8);
    }
    left = count;
    if (steps === 2) {
      // A call folded meanwhile, and reads exact.
      const at = new Date(Date.now() - 20 * DAY);
      const made = await call(grant, { sessionId: roots[1]!, at });
      await debit(grant, { of: made, at, micros: 5, sessionId: roots[1]! });
      for (const query of reads) {
        const { rolled, raw } = await spendBoth(grant, query, year);
        expect(rolled).toEqual(raw);
      }
    }
  }
  expect(steps).toBeGreaterThanOrEqual(Math.ceil(before / 8));
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  for (const query of reads) {
    const { rolled, raw } = await spendBoth(grant, query, year);
    expect(rolled).toEqual(raw);
  }
}, 300_000);

// The month rows hold the closed months only (before the build's
// months_to): a fold of current calls writes none, readers take the open
// month and any month not closed yet from day rows until maintenance publishes it.
test("folds never close months; bounded maintenance publishes corrected months atomically", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const roots = [await chat(grant), await chat(grant)];
  const child = await chat(grant, { parentSessionId: roots[0]! });
  // Root 0's tree in a project, so a filter by it keeps some sets only (its
  // month rows).
  const project = (
    await withSessionRlsActorContext({ subjectId }, () =>
      createChannel(client.db, { accountId, workspaceId, name: "Closed months" }),
    )
  ).id;
  await shared.admin`update sessions set channel_id = ${project}::uuid where id = ${roots[0]!}::uuid`;
  const now = Date.now();
  const year = new Date(now).getUTCFullYear();
  const month = new Date(now).getUTCMonth();
  const open = new Date(Date.UTC(year, month, 1));
  const current = () => new Date(Math.max(Date.now() - HOUR, open.getTime() + MINUTE));
  for (let day = 200; day >= 3; day -= 3) {
    for (const [i, sessionId] of [...roots, child].entries()) {
      const at = new Date(now - day * DAY + (1 + i) * HOUR);
      const made = await call(grant, { sessionId, at, model: `m-${(day + i) % 3}` });
      await debit(grant, { of: made, at, micros: 30 + i, sessionId });
    }
  }
  for (const sessionId of [...roots, child]) {
    const at = current();
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 11, sessionId });
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const openRows = async () =>
    (
      await shared.admin<{ n: number }[]>`
        select count(*)::int as n from opengeni_private.insights_usage_month_rollups
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and month >= ${open}::timestamptz`
    )[0]!.n;
  const closedTo = async () =>
    (
      await shared.admin<{ at: Date }[]>`
        select months_to as at from opengeni_private.insights_usage_month_builds
        where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`
    )[0]!.at.getTime();
  // Built: no row of the open month, nor after a fold of current calls.
  expect(await openRows()).toBe(0);
  const fold = async (sessionId: string) => {
    const at = current();
    const made = await call(grant, { sessionId, at });
    await debit(grant, { of: made, at, micros: 13, sessionId });
    await maintain();
  };
  await fold(roots[1]!);
  expect(await openRows()).toBe(0);
  expect(await closedTo()).toBe(open.getTime());
  await expectRollupsExact(accountId, [workspaceId]);
  const reads = [
    { groupBy: "model", projectId: [project] },
    { groupBy: "person", projectId: [project] },
    { groupBy: "rootSession", limit: 2, projectId: [project] },
  ];
  // Five months not closed yet: readers take their days
  // from day rows (the prior windows of 75 and 150 days hold only those).
  const unclosed = new Date(Date.UTC(year, month - 5, 1));
  await shared.admin`update opengeni_private.insights_usage_month_builds set months_to = ${unclosed}::timestamptz
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
  const dropped = await shared.admin`delete from opengeni_private.insights_usage_month_rollups
    where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and month >= ${unclosed}::timestamptz`;
  expect(dropped.count).toBeGreaterThan(0);
  for (const back of [75, 150, 364]) {
    const from = dayStart(now - back * DAY);
    for (const query of reads) {
      const { rolled, raw } = await spendBoth(grant, query, from);
      expect({ back, query, read: rolled }).toEqual({ back, query, read: raw });
    }
  }
  const add = async (at: Date, model: string) => {
    const made = await call(grant, { sessionId: child, at, model });
    await debit(grant, { of: made, at, micros: 17, sessionId: child });
    await owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000,false)`;
    expect(await closedTo()).toBe(unclosed.getTime());
  };
  const first = new Date(unclosed.getTime() + HOUR);
  await add(first, "b");
  await add(first, "c");
  await add(first, "d");
  const step = () =>
    owner`select opengeni_private.maintain_insights_usage_charge_rollups_v1(1,true)`;
  const rolledBack = new Error("retry close");
  await expect(
    owner.begin(async (tx) => {
      await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(1,true)`;
      throw rolledBack;
    }),
  ).rejects.toThrow(rolledBack);
  await step();
  expect(await closedTo()).toBe(unclosed.getTime());
  const [partial] =
    await shared.admin`select count(*)::int as n from opengeni_private.insights_usage_month_rollups
    where workspace_id=${workspaceId}::uuid and month >= ${unclosed}::timestamptz`;
  expect(partial!.n).toBeGreaterThan(0);
  expect(partial!.n).toBeLessThanOrEqual(2);
  // Insert before and after the cursor and correct an already copied key.
  for (const model of ["a", "b", "z"]) await add(first, model);
  for (const query of reads) {
    const { rolled, raw } = await spendBoth(grant, query, dayStart(now - 150 * DAY));
    expect(rolled).toEqual(raw);
  }
  await maintain(3);
  expect(await closedTo()).toBe(open.getTime());
  expect(await openRows()).toBe(0);
  await expectRollupsExact(accountId, [workspaceId]);
  for (const back of [75, 150, 364]) {
    const from = dayStart(now - back * DAY);
    for (const query of reads) {
      const { rolled, raw } = await spendBoth(grant, query, from);
      expect({ back, query, read: rolled }).toEqual({ back, query, read: raw });
    }
  }
  // A truncation invalidates both the copied prefix and its cursor.
  await shared.admin`update opengeni_private.insights_usage_month_builds set months_to=${unclosed}::timestamptz
    where workspace_id=${workspaceId}::uuid`;
  await shared.admin`delete from opengeni_private.insights_usage_month_rollups
    where workspace_id=${workspaceId}::uuid and month>=${unclosed}::timestamptz`;
  await step();
  expect(await closedTo()).toBe(unclosed.getTime());
  await shared.admin`truncate credit_ledger_entries cascade`;
  expect(
    await shared.admin`select 1 from opengeni_private.insights_usage_month_builds where workspace_id=${workspaceId}::uuid`,
  ).toHaveLength(0);
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
}, 300_000);

// Reproducible ranking benchmark: one charge on each of 60 days for
// every root. Compare the same top ten and root count, including ties.
test("daily recurring roots rank exactly from one span per root", async () => {
  const { accountId: a, workspaceId: w } = await workspace();
  const end = new Date(dayStart(Date.now()));
  const start = new Date(end.getTime() - 60 * DAY);
  await shared.admin`insert into opengeni_private.insights_usage_root_ranks
    select ${a},${w},${start}::timestamptz+d*interval '24 hours',md5(i::text)::uuid,1,true,'opengeni_credits',1,0,i%97,1
    from generate_series(1,1000) i,generate_series(0,59) d`;
  await shared.admin`insert into opengeni_private.insights_usage_root_spans
    select account_id,workspace_id,root_session_id,1,class_id,priced,min(day),max(day),sum(calls),sum(charged_micros),sum(debits),true
    from opengeni_private.insights_usage_root_ranks where workspace_id=${w}
    group by account_id,workspace_id,root_session_id,class_id,priced`;
  const [choice] =
    await owner`select opengeni_insights_internal.insights_usage_spans_cheaper(${a},${w},${start},${end}) as cheaper`;
  expect(choice!.cheaper).toBe(true);
  const bySpan =
    () => owner`select * from opengeni_insights_internal.insights_usage_root_top(${a},${w},${start},${end},10,
    '{1}','{}','{}','{}','{}','{}',null) order by amount desc,calls desc,root`;
  const byRank =
    () => owner`select root_session_id as root,sum(charged_micros+"listMicros")::float8 as amount,sum(calls)::float8 as calls,count(*) over() as n
    from opengeni_private.insights_usage_root_ranks where account_id=${a} and workspace_id=${w} and day>=${start} and day<${end}
    group by root_session_id order by amount desc,calls desc,root limit 10`;
  for (let i = 0; i < 4; i++) {
    const t = performance.now();
    const spans = await bySpan();
    const mid = performance.now();
    const ranks = await byRank();
    const done = performance.now();
    expect([...spans]).toEqual([...ranks]);
    console.info("daily roots (ms), spans/ranks", Math.round(mid - t), Math.round(done - mid));
  }
}, 120_000);

// Unfiltered by root chat, the spans rank a window's root chats only when
// that costs clearly less than the root ranks: a span row costs about 8
// rank rows, and the spans must cost under three quarters of the ranks, so
// a choice near even keeps the ranks (as the previous release does), the
// same way every time.
test("root chats rank from their spans only when that costs clearly less than the root ranks", async () => {
  const grant = await workspace();
  const { accountId, workspaceId } = grant;
  const today = dayStart(Date.now());
  const first = new Date(today - 29 * DAY);
  const last = new Date(today + DAY);
  // 300 rank rows on each of the window's 30 days.
  await shared.admin`insert into opengeni_private.insights_usage_root_ranks
      (account_id, workspace_id, day, root_session_id, class_id, priced, payer, calls, "listMicros", charged_micros, debits)
    select ${accountId}::uuid, ${workspaceId}::uuid, ${first}::timestamptz + d * interval '24 hours', gen_random_uuid(),
      1, true, 'opengeni_credits', 1, 1, 1, 1
    from generate_series(0, 29) d, generate_series(1, 300) n`;
  // n root chats of one day each, spread over the window's days.
  const cheaper = async (n: number) => {
    await shared.admin`delete from opengeni_private.insights_usage_root_spans where workspace_id = ${workspaceId}::uuid`;
    await shared.admin`insert into opengeni_private.insights_usage_root_spans
        (account_id, workspace_id, root_session_id, dim_id, class_id, priced, from_day, to_day, calls, amount, debits, single)
      select ${accountId}::uuid, ${workspaceId}::uuid, gen_random_uuid(), 1, 1, true, x.day, x.day, 1, 1, 1, true
      from (select ${first}::timestamptz + (i % 30) * interval '24 hours' as day from generate_series(1, ${n}::int) i) x`;
    const [row] = await owner<{ cheaper: boolean }[]>`
      select opengeni_insights_internal.insights_usage_spans_cheaper(${accountId}::uuid, ${workspaceId}::uuid,
        ${first}::timestamptz, ${last}::timestamptz) as cheaper`;
    return row!.cheaper;
  };
  for (let run = 0; run < 3; run++) {
    expect({
      run,
      spans: [await cheaper(100), await cheaper(1_000), await cheaper(5_000)],
    }).toEqual({
      run,
      spans: [true, false, false],
    });
  }
}, 120_000);

// The month build runs on its own progress once the levels are whole and
// never touches them: while a workspace's month rows and root spans are
// built (after 2032 applies, or built again), its unfiltered reads stay on
// the levels, and every read is exact.
test("building the month rows leaves the levels whole, so unfiltered reads stay on them", async () => {
  await maintain();
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const roots = [await chat(grant), await chat(grant)];
  const child = await chat(grant, { parentSessionId: roots[0]! });
  const now = Date.now();
  for (let day = 200; day >= 4; day -= 4) {
    for (const [i, sessionId] of [...roots, child].entries()) {
      const at = new Date(now - day * DAY + (2 + i) * HOUR);
      const made = await call(grant, { sessionId, at, model: `m-${(day + i) % 3}` });
      await debit(grant, { of: made, at, micros: 20 + i, sessionId });
    }
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  const state = async () =>
    (
      await shared.admin<{ levelsReady: boolean; levelsFrom: string | null; built: boolean }[]>`
        select s.levels_ready as "levelsReady", s.levels_from::text as "levelsFrom",
          coalesce((select b.built_from = '-infinity' from opengeni_private.insights_usage_month_builds b
            where b.workspace_id = s.workspace_id and b.account_id = s.account_id), false) as built
        from opengeni_private.insights_usage_day_rollup_scopes s
        where s.account_id = ${accountId}::uuid and s.workspace_id = ${workspaceId}::uuid`
    )[0]!;
  const whole = await state();
  expect(whole.levelsReady).toBe(true);
  expect(whole.built).toBe(true);
  const year = dayStart(now - 364 * DAY);
  const reads = [
    { groupBy: "model" },
    { groupBy: "person" },
    { groupBy: "rootSession", limit: 2 },
    { groupBy: "model", person: [subjectId] },
  ];
  // As 2032 leaves the workspace: no month rows, root spans or build.
  await forgetMonthBuild(workspaceId);
  let steps = 0;
  for (;;) {
    const current = await state();
    expect(current.levelsReady).toBe(true);
    expect(current.levelsFrom).toEqual(whole.levelsFrom);
    if (current.built) break;
    if (steps > 200) throw new Error("the month build did not finish");
    await maintainOnce(2);
    steps++;
    if (steps === 3) {
      // A call folded meanwhile, and reads exact.
      const at = new Date(now - 30 * DAY + 7 * HOUR);
      const made = await call(grant, { sessionId: roots[1]!, at });
      await debit(grant, { of: made, at, micros: 9, sessionId: roots[1]! });
      for (const query of reads) {
        const { rolled, raw } = await spendBoth(grant, query, year);
        expect(rolled).toEqual(raw);
      }
    }
  }
  expect(steps).toBeGreaterThan(3);
  await maintain();
  await expectRollupsExact(accountId, [workspaceId]);
  for (const query of reads) {
    const { rolled, raw } = await spendBoth(grant, query, year);
    expect(rolled).toEqual(raw);
  }
}, 300_000);
