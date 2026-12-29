import { afterEach, expect, test } from "bun:test";
import postgres from "postgres";
import { maintainInsightsUsageChargeRollups } from "../src/insights-usage-charge-rollups";
import {
  call,
  chat,
  client,
  debit,
  expectRollupsExact,
  HOUR,
  owner,
  queued,
  rollupDifference,
  shared,
  useChargeRollupsDatabase,
  workspace,
  type Grant,
} from "./insights-usage-charge-rollups-fixture";

// The emergency switch for the Spend fold (2317). The fold itself reads it, so
// it holds for every worker version. Stopping loses nothing: the queues keep
// every change and Spend adds them when it reads.

useChargeRollupsDatabase();

const FOLD = "opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)";

const set = async (state: "paused" | "active", why = "test", sql: postgres.Sql = owner) =>
  (
    await sql<{ result: string }[]>`
      call opengeni_insights_internal.set_spend_fold(${state}, ${why})`
  )[0]!.result;

const status = async () =>
  (
    await owner<
      { state: string; needs_attention: string | null; largest_workspace_calls: string }[]
    >`select state, needs_attention, largest_workspace_calls
      from opengeni_insights_internal.spend_fold_status()`
  )[0]!;

const install = async (sql: postgres.Sql = owner) =>
  (
    await sql<{ result: string }[]>`
      select opengeni_insights_internal.install_spend_fold_pause_guard() as result`
  )[0]!.result;

const definition = async () =>
  (await owner<{ body: string }[]>`select pg_get_functiondef(${FOLD}::regprocedure) as body`)[0]!
    .body;

/** The fold as it was before the switch: the guard's lines removed. */
const withoutGuard = (body: string) => {
  const start = body.indexOf("\n      -- spend-fold-pause-guard v1");
  const end = "-- spend-fold-pause-guard end";
  expect(start).toBeGreaterThan(0);
  return body.slice(0, start) + body.slice(body.indexOf(end) + end.length);
};

/** What a worker runs, as the application role. */
const work = () => maintainInsightsUsageChargeRollups(client.db, { budgetMs: 20_000 });

async function usage(grant: Grant, sessionId: string, calls: number) {
  for (let i = 0; i < calls; i++) {
    const at = new Date(Date.now() - 3 * HOUR - i * 1_000);
    await debit(grant, { of: await call(grant, { sessionId, at }), at, micros: 7 + i, sessionId });
  }
}

async function until(done: () => Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await done()) return;
    await Bun.sleep(25);
  }
  throw new Error("condition not reached");
}

afterEach(async () => {
  await install();
  await set("active");
});

test("the migrations end with the switch active, guarded, settled and owner-only", async () => {
  // A later migration that replaces the fold must install the guard again.
  expect(await install()).toBe("already installed");
  const [control] = await shared.admin`
    select active, unsettled_since from opengeni_private.insights_usage_fold_control`;
  expect(control).toEqual({ active: true, unsettled_since: null });
  const access = await shared.admin`
    select 'table' as object from (values ('opengeni_app'), ('public')) r(name)
      where has_table_privilege(r.name, 'opengeni_private.insights_usage_fold_control',
        'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
    union all
    select p.proname::text from pg_proc p, (values ('opengeni_app'), ('public')) r(name)
      where p.pronamespace = 'opengeni_insights_internal'::regnamespace
        and p.proname like '%spend%' and has_function_privilege(r.name, p.oid, 'EXECUTE')`;
  expect([...access]).toEqual([]);
  const [owners] = await shared.admin`
    select count(distinct o)::int as owners, count(*)::int as objects from (
      select proowner as o from pg_proc where oid = ${FOLD}::regprocedure
      union all select relowner from pg_class
        where oid = 'opengeni_private.insights_usage_fold_control'::regclass
      union all select proowner from pg_proc
        where pronamespace = 'opengeni_insights_internal'::regnamespace and proname like '%spend%') x`;
  expect(owners).toEqual({ owners: 1, objects: 7 });
});

test("a paused fold does nothing for any worker, keeps Spend exact and catches up exactly", async () => {
  const grant = await workspace();
  const sessionId = await chat(grant);
  await usage(grant, sessionId, 3);
  await expectRollupsExact(grant.accountId, [grant.workspaceId]);

  expect(await set("paused", "database overloaded")).toBe("paused");
  await usage(grant, sessionId, 5);
  const waiting = await queued(grant.accountId);
  expect(waiting).toBeGreaterThan(0);
  expect((await work()).units).toBe(0);
  // A restarted worker is a new connection.
  const restarted = postgres(shared.appUrl, { max: 1, connection: { search_path: shared.schema } });
  try {
    for (const backfill of [false, true]) {
      const [row] = await restarted`
        select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, ${backfill}) as units`;
      expect(row!.units).toBe(0);
    }
  } finally {
    await restarted.end();
  }
  expect(await queued(grant.accountId)).toBe(waiting);
  expect(await rollupDifference(grant.accountId, grant.workspaceId)).toEqual([]);
  expect(await status()).toMatchObject({ state: "paused", needs_attention: null });
  await owner`update opengeni_private.insights_usage_fold_control
    set changed_at = now() - interval '2 hours'`;
  // Repeating a pause must not hide how long it has lasted.
  expect(await set("paused", "still overloaded")).toBe("was already paused");
  expect((await status()).needs_attention).toContain("resume");

  expect(await set("active", "recovered")).toBe("active");
  expect((await work()).units).toBeGreaterThan(0);
  await expectRollupsExact(grant.accountId, [grant.workspaceId]);
}, 120_000);

test("a pause waits for a running call while new calls return at once", async () => {
  const grant = await workspace();
  await usage(grant, await chat(grant), 2);
  const running = postgres(shared.ownerUrl, {
    max: 1,
    connection: { search_path: shared.schema },
  });
  try {
    let paused: Promise<string> | undefined;
    let settled = false;
    await running.begin(async (tx) => {
      await tx`select opengeni_private.maintain_insights_usage_charge_rollups_v1(5000, false)`;
      paused = set("paused").finally(() => (settled = true));
      paused.catch(() => {});
      await until(
        async () => (await status()).state === "active, change waiting for a running call",
      );
      expect(await work()).toEqual({ calls: 2, units: 0 });
      expect(settled).toBe(false);
    });
    expect(await paused).toBe("paused");
  } finally {
    await running.end();
  }
  expect((await work()).units).toBe(0);
}, 120_000);

test("a missing control row pauses, and one call restores it", async () => {
  await owner`delete from opengeni_private.insights_usage_fold_control`;
  const grant = await workspace();
  await usage(grant, await chat(grant), 1);
  expect((await work()).units).toBe(0);
  expect((await status()).state).toBe("paused (control row missing)");
  expect(await set("active")).toBe("active (control row was missing)");
  await expectRollupsExact(grant.accountId, [grant.workspaceId]);
}, 120_000);

test("the first pause after a repair waits for transactions that may hold the old fold", async () => {
  const guarded = await definition();
  await owner.unsafe(withoutGuard(guarded));
  expect(await status()).toMatchObject({ needs_attention: "repair the guard" });
  await expect(set("paused")).rejects.toThrow("NOT CHANGED");

  const older = postgres(shared.appUrl, { max: 1, connection: { search_path: shared.schema } });
  try {
    let paused: Promise<string> | undefined;
    let settled = false;
    await older.begin(async (tx) => {
      await tx`select 1`;
      expect(await install()).toBe("installed");
      paused = set("paused").finally(() => (settled = true));
      paused.catch(() => {});
      await until(async () => (await status()).state.startsWith("paused, NOT CONFIRMED"));
      await Bun.sleep(300);
      expect(settled).toBe(false);
    });
    expect(await paused).toBe("paused");
  } finally {
    await older.end();
  }
  expect(await definition()).toBe(guarded);
  expect((await status()).state).toBe("paused");
}, 120_000);

test("a repair keeps the switch, and refuses code it does not know", async () => {
  const guarded = await definition();
  await set("paused");
  try {
    await owner.unsafe(guarded.replace(" WHERE singleton AND active;", " WHERE singleton;"));
    expect(await status()).toMatchObject({ needs_attention: "repair the guard" });
    await expect(install()).rejects.toThrow("NOT INSTALLED");
    await owner.unsafe(
      guarded.replace(
        "      IF NOT FOUND THEN RETURN 0; END IF; -- paused, or the row is missing\n",
        "",
      ),
    );
    expect(await install()).toBe("installed");
    expect(await definition()).toBe(guarded);
    expect((await status()).state).toBe("paused, NOT CONFIRMED: run the pause again");
  } finally {
    await owner.unsafe(guarded);
  }
}, 120_000);

test("while paused, one workspace can go back to raw reads, exactly and until backfilled", async () => {
  const grant = await workspace();
  await usage(grant, await chat(grant), 3);
  await expectRollupsExact(grant.accountId, [grant.workspaceId]);
  const raw = (workspaceId: string) => owner`
    select opengeni_insights_internal.read_spend_raw_while_paused(${grant.accountId}, ${workspaceId})`;
  await expect(raw(grant.workspaceId)).rejects.toThrow("the Spend fold is not paused");
  await set("paused");
  await expect(raw(crypto.randomUUID())).rejects.toThrow("no Spend rollups");
  await raw(grant.workspaceId);
  const ready = async () =>
    (
      await shared.admin`select ready from opengeni_private.insights_usage_charge_rollup_scopes
        where account_id = ${grant.accountId} and workspace_id = ${grant.workspaceId}`
    )[0]!.ready;
  expect(await ready()).toBe(false);
  await set("active");
  await expectRollupsExact(grant.accountId, [grant.workspaceId]);
  expect(await ready()).toBe(true);
}, 120_000);
