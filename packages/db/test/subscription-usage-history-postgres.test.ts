// opengeni:test-bounds-tolerate-load: the bounds count rows
import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
import {
  createDb,
  ensureManagedAccessForUser,
  readSubscriptionUsagePool,
  withRlsContext,
  withSessionRlsActorContext,
  type DbClient,
} from "../src";
import { setSubjectRlsContext, rawRows } from "../src/database";
import {
  recordSubscriptionUsageReading,
  withSubscriptionUsageReading,
} from "../src/subscription-core/usage-reading";
import { subscriptionPlanWeight } from "../src/subscription-usage-pool";
import {
  buildSubscriptionUsagePool,
  storedQuotaDocument,
  type SubscriptionQuota,
  type SubscriptionUsagePoolInput,
} from "@opengeni/subscriptions";
import { createOrganizationSharedWorkspace } from "./helpers/workspace-rows";

const real = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
beforeAll(async () => {
  if (!real) return;
  shared = await acquireSharedTestDatabase("pooled-usage-faaa0257");
  if (!shared) throw new Error("Real PostgreSQL required");
  client = createDb(shared.appUrl, { max: 4 });
  await createEveryRowRead();
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** The read of migration 1099, which reads every raw row, to compare answers with. */
async function createEveryRowRead() {
  const migration = readFileSync(
    new URL("../drizzle/1099_bounded_subscription_usage_history.sql", import.meta.url),
    "utf8",
  );
  const name = "opengeni_private.read_subscription_usage_history(";
  expect(migration.split(name)).toHaveLength(2);
  await shared!.admin.begin(async (tx) => {
    await tx.unsafe(migration.replace(name, "public.read_every_usage_row("));
  });
}

/** Forget stored hours, for tests that write the raw tables directly. */
async function forgetStoredHours() {
  await shared!.admin`truncate opengeni_private.subscription_usage_hours,
    opengeni_private.subscription_usage_late_hours`;
  await shared!.admin`update opengeni_private.subscription_usage_fold
    set folded_until = '-infinity'`;
}

const maintenanceDue = async () =>
  (
    await rawRows<{ due: boolean }>(
      client!.db,
      sql`select opengeni_private.subscription_usage_history_prune_due() as due`,
    )
  )[0]!.due;

/** Run the worker's maintenance until it has nothing left to do. */
async function storeHours() {
  for (let round = 0; round < 500 && (await maintenanceDue()); round += 1) {
    await rawRows(client!.db, sql`select opengeni_private.prune_subscription_usage_history()`);
  }
  expect(await maintenanceDue()).toBe(false);
}

test.skipIf(!real)(
  "persists raw readings atomically, scopes pools and histories, and prunes only expired telemetry",
  async () => {
    const userId = crypto.randomUUID();
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client!.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Pool test",
    });
    const accountId = access.workspaceGrants[0]!.accountId;
    const workspace = await createOrganizationSharedWorkspace(client!.db, {
      organizationId: accountId,
      actorSubjectId: subjectId,
      name: "Pool test workspace",
      operationId: crypto.randomUUID(),
    });
    const otherWorkspace = await createOrganizationSharedWorkspace(client!.db, {
      organizationId: accountId,
      actorSubjectId: subjectId,
      name: "Other pool workspace",
      operationId: crypto.randomUUID(),
    });
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [i, id] of ids.entries()) {
      await shared!
        .admin`insert into subscription_connections(id,account_id,provider,kind,credential_encrypted,credential_format,
      provider_account_id,plan_type,ownership,scope_kind,status,allocator_enabled,allow_personal_workspaces)
      values(${id},${accountId},'codex','subscription','fixture','v1',${crypto.randomUUID()},${i ? "plus" : "pro"},'shared','workspaces','active',true,false)`;
    }
    await shared!
      .admin`insert into subscription_connection_workspaces(account_id,connection_id,workspace_id)
    values(${accountId},${ids[0]!},${workspace.id})`;
    const now = Date.now();
    const observation: SubscriptionQuota = {
      windows: [{ id: "primary", usedPercent: 25, resetsAt: now + 3_600_000, status: "ok" }],
      modelCooldowns: {},
      exhaustedUntil: null,
      exhaustedKind: null,
      observedAt: now,
      observedRefreshGeneration: 1,
      revision: 1,
      source: "usage_endpoint",
    };
    for (const id of ids) {
      const document = withSubscriptionUsageReading(storedQuotaDocument(observation), observation);
      await shared!
        .admin`insert into subscription_connection_quota(account_id,connection_id,quota,observed_refresh_generation,revision,updated_at)
      values(${accountId},${id},${shared!.admin.json(document)},1,1,${new Date(now).toISOString()})`;
    }
    const history = await shared!
      .admin`select * from opengeni_private.subscription_usage_readings where account_id=${accountId}`;
    expect(history.length).toBe(2);
    expect(Number(history[0]!.used_percent)).toBe(25);
    // Repeated snapshot writes never duplicate an observation.
    await shared!
      .admin`update subscription_connection_quota set revision=revision+1,updated_at=updated_at where connection_id=${ids[0]!}`;
    expect(
      (
        await shared!
          .admin`select * from opengeni_private.subscription_usage_readings where account_id=${accountId}`
      ).length,
    ).toBe(2);
    const read = (workspaceId: string | null) =>
      withSessionRlsActorContext({ subjectId }, () =>
        readSubscriptionUsagePool(client!.db, {
          accountId,
          workspaceId,
          subjectId,
          provider: "codex",
          now,
        }),
      );
    const organization = await read(null);
    expect(organization.windows[0]!.accounts.map((a) => a.id).sort()).toEqual([...ids].sort());
    // The assigned organization account reaches this workspace; the other does not.
    expect((await read(workspace.id)).windows[0]!.accounts.map((a) => a.id)).toEqual([ids[0]!]);
    expect(
      (await read(otherWorkspace.id)).windows.every((window) => window.accounts.length === 0),
    ).toBe(true);
    await shared!.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${accountId}, true), set_config('opengeni.subject_id', ${subjectId}, true)`;
      await tx`update subscription_connections set managed_by_workspace_id=${workspace.id}::uuid where id=${ids[0]!}::uuid`;
      await tx`update subscription_connections set scope_kind='organization' where id=${ids[1]!}::uuid`;
    });
    const scoped = await read(workspace.id);
    // Workspace-owned and organization-wide accounts combine in one pool.
    expect(scoped.windows[0]!.accounts.map((a) => a.id).sort()).toEqual([...ids].sort());
    expect((await read(otherWorkspace.id)).windows[0]!.accounts.map((a) => a.id)).toEqual([
      ids[1]!,
    ]);
    // The limits overview includes all available sources even when inference selects one.
    await shared!.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${accountId}, true), set_config('opengeni.subject_id', ${subjectId}, true)`;
      await tx`insert into subscription_settings(account_id,workspace_id,providers)
        values(${accountId},${workspace.id},'{"codex":{"inferenceSource":"workspace"}}'::jsonb)
        on conflict (account_id,workspace_id) do update set providers=excluded.providers`;
    });
    expect((await read(workspace.id)).windows[0]!.accounts.map((a) => a.id).sort()).toEqual(
      [...ids].sort(),
    );
    await expect(
      withRlsContext(client!.db, { accountId, workspaceId: workspace.id }, async (tx) => {
        await setSubjectRlsContext(tx, subjectId);
        return tx.execute(sql`select opengeni_private.read_subscription_usage_history(${crypto.randomUUID()}::uuid,
      ${workspace.id}::uuid, ${subjectId}, 'codex', ARRAY[${ids[0]}::uuid])`);
      }),
    ).rejects.toMatchObject({ cause: { code: "42501" } });
    await expect(
      Promise.resolve(
        client!.db.execute(sql`select * from opengeni_private.subscription_usage_readings`),
      ),
    ).rejects.toThrow();
    await shared!
      .admin`insert into opengeni_private.subscription_usage_readings(account_id,connection_id,window_id,observed_at,used_percent)
    values(${accountId},${ids[0]!},'primary',now()-interval '31 days',1)`;
    await rawRows(client!.db, sql`select opengeni_private.prune_subscription_usage_history()`);
    expect(
      (
        await shared!
          .admin`select * from opengeni_private.subscription_usage_readings where account_id=${accountId}`
      ).length,
    ).toBe(2);

    // Original endpoint observations survive independently of allocator quota.
    const append = (id: string, usedPercent: number | null, at: number) =>
      withSessionRlsActorContext({ subjectId }, () =>
        withRlsContext(client!.db, { accountId, workspaceId: workspace.id }, async (tx) => {
          await setSubjectRlsContext(tx, subjectId);
          return recordSubscriptionUsageReading(tx, accountId, id, "codex", {
            observedAt: at,
            windows: [{ id: "primary", usedPercent, resetsAt: now + 3_600_000, status: "ok" }],
          });
        }),
      );
    await append(ids[0]!, 40, now + 1);
    await append(ids[0]!, 40, now + 1);
    expect(
      (
        await shared!
          .admin`select * from opengeni_private.subscription_usage_readings where account_id=${accountId}`
      ).length,
    ).toBe(3);
    await expect(append(crypto.randomUUID(), 40, now + 1)).rejects.toMatchObject({
      cause: { code: "42501" },
    });
    await append(ids[0]!, null, now + 2);
    const unknown = await withSessionRlsActorContext({ subjectId }, () =>
      readSubscriptionUsagePool(client!.db, {
        accountId,
        workspaceId: workspace.id,
        subjectId,
        provider: "codex",
        now: now + 3,
      }),
    );
    // The newest (unknown) reading blanks only its own account; the pool total
    // covers the accounts that reported.
    const pooled = unknown.windows[0]!.accounts;
    expect(pooled.find((account) => account.id === ids[0])!.remainingPercent).toBeNull();
    expect(pooled.find((account) => account.id !== ids[0])!.remainingPercent).toBe(75);
    expect(unknown.windows[0]!.remainingPercent).toBe(75);
    expect(
      (
        await shared!
          .admin`select quota from subscription_connection_quota where connection_id=${ids[0]!}`
      )[0]!.quota.windows[0].usedPercent,
    ).toBe(25);

    // The telemetry mirror preserves call/account identity and at least seven days.
    const factId = crypto.randomUUID();
    await shared!
      .admin`insert into model_call_facts(id,account_id,workspace_id,connection_id,session_id,turn_id,source_key,
    provider,provider_api,model,billing_path,estimated_provider_cost_micros,pricing_source,occurred_at)
    values(${factId},${accountId},${workspace.id},${ids[0]!},${crypto.randomUUID()},${crypto.randomUUID()},'pool-test',
      'codex','responses','fixture','external',123,'configured_list_price',now()-interval '8 days')`;
    const mirrored = await shared!
      .admin`select connection_id,units from opengeni_private.subscription_usage_calls where fact_id=${factId}`;
    expect(mirrored[0]!.connection_id).toBe(ids[0]);
    expect(Number(mirrored[0]!.units)).toBe(123);
    await rawRows(client!.db, sql`select opengeni_private.prune_subscription_usage_history()`);
    expect(
      (
        await shared!
          .admin`select * from opengeni_private.subscription_usage_calls where fact_id=${factId}`
      ).length,
    ).toBe(1);
    await shared!.admin`update model_call_facts set connection_id=null where id=${factId}`;
    expect(
      (
        await shared!
          .admin`select * from opengeni_private.subscription_usage_calls where fact_id=${factId}`
      ).length,
    ).toBe(0);

    // Shared-account history includes calls from every workspace, not just the filtered one.
    const sharedFactId = crypto.randomUUID();
    await shared!
      .admin`insert into model_call_facts(id,account_id,workspace_id,connection_id,session_id,turn_id,source_key,
      provider,provider_api,model,billing_path,estimated_provider_cost_micros,pricing_source,occurred_at)
      values(${sharedFactId},${accountId},${otherWorkspace.id},${ids[1]!},${crypto.randomUUID()},${crypto.randomUUID()},'cross-workspace-pool-test',
        'codex','responses','fixture','external',456,'configured_list_price',now()-interval '1 hour')`;
    const accountHistory = (workspaceId: string) =>
      withSessionRlsActorContext({ subjectId }, () =>
        withRlsContext(client!.db, { accountId, workspaceId }, async (tx) => {
          await setSubjectRlsContext(tx, subjectId);
          const [row] = await rawRows<{
            history: { calls: { connectionId: string; units: number }[]; readings: unknown[] };
          }>(
            tx,
            sql`select opengeni_private.read_subscription_usage_history(${accountId}::uuid, ${workspaceId}::uuid, ${subjectId}, 'codex', ARRAY[${ids[1]}::uuid]) as history`,
          );
          return row!.history;
        }),
      );
    const fromTarget = await accountHistory(workspace.id);
    expect(fromTarget.calls).toHaveLength(1);
    expect(fromTarget.calls[0]!.units).toBe(456);
    expect(fromTarget).toEqual(await accountHistory(otherWorkspace.id));
  },
  180_000,
);

type HistoryReading = {
  connectionId: string;
  window: string;
  usedPercent: number | null;
  resetsAt: number | null;
  observedAt: number;
};
type HistoryCall = { connectionId: string; at: number; units: number; count?: number };

test.skipIf(!real)(
  "a dense history reads back bounded, keeps every change and call total, and forecasts the same",
  async () => {
    const userId = crypto.randomUUID();
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client!.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Dense history test",
    });
    const accountId = access.workspaceGrants[0]!.accountId;
    const workspace = await createOrganizationSharedWorkspace(client!.db, {
      organizationId: accountId,
      actorSubjectId: subjectId,
      name: "Dense history workspace",
      operationId: crypto.randomUUID(),
    });
    await forgetStoredHours();
    const connectionId = crypto.randomUUID();
    await shared!
      .admin`insert into subscription_connections(id,account_id,provider,kind,credential_encrypted,credential_format,
      provider_account_id,plan_type,ownership,scope_kind,status,allocator_enabled,allow_personal_workspaces)
      values(${connectionId},${accountId},'codex','subscription','fixture','v1',${crypto.randomUUID()},'pro','shared','workspaces','active',true,false)`;
    // Six hours read every ten seconds, as a busy account reports after every
    // call: the five-hour window resets four hours ago and then rises a point
    // every five minutes, the weekly window a point every half hour.
    await shared!.admin`
      with clock as (select date_trunc('second', now()) as now)
      insert into opengeni_private.subscription_usage_readings
        (account_id, connection_id, window_id, observed_at, used_percent, resets_at)
      select ${accountId}::uuid, ${connectionId}::uuid, w.id, clock.now - s * interval '10 seconds',
        case when w.id = 'secondary' then 30 + floor((2160 - s) / 180.0)
          when s > 1440 then 50 + floor((2160 - s) / 72.0)
          else floor((1440 - s) / 30.0) end,
        case when w.id = 'secondary' then clock.now + interval '3 days'
          when s > 1440 then clock.now - interval '4 hours'
          else clock.now + interval '1 hour' end
      from clock, generate_series(0, 2159) s, (values ('primary'), ('secondary')) w(id)`;
    // A call every 13 seconds, of varying size.
    await shared!.admin`
      insert into model_call_facts(account_id,workspace_id,connection_id,session_id,turn_id,source_key,
        provider,provider_api,model,billing_path,estimated_provider_cost_micros,pricing_source,occurred_at)
      select ${accountId}::uuid, ${workspace.id}::uuid, ${connectionId}::uuid, gen_random_uuid(), gen_random_uuid(),
        'dense-history-' || n, 'codex', 'responses', 'fixture', 'external', 500 + (n * 37) % 1000,
        'configured_list_price', now() - n * interval '13 seconds'
      from generate_series(1, 1660) n`;
    const [raw] = await shared!.admin<
      Array<{ readings: HistoryReading[]; calls: HistoryCall[] }>
    >`select
      (select jsonb_agg(jsonb_build_object('connectionId', connection_id, 'window', window_id,
        'usedPercent', used_percent, 'resetsAt', extract(epoch from resets_at) * 1000,
        'observedAt', extract(epoch from observed_at) * 1000) order by observed_at)
        from opengeni_private.subscription_usage_readings where account_id = ${accountId}) as readings,
      (select jsonb_agg(jsonb_build_object('connectionId', connection_id,
        'at', extract(epoch from occurred_at) * 1000, 'units', units) order by occurred_at)
        from opengeni_private.subscription_usage_calls where account_id = ${accountId}) as calls`;
    const bounded = await withSessionRlsActorContext({ subjectId }, () =>
      withRlsContext(client!.db, { accountId, workspaceId: workspace.id }, async (tx) => {
        await setSubjectRlsContext(tx, subjectId);
        const [row] = await rawRows<{
          history: { readings: HistoryReading[]; calls: HistoryCall[]; start: number | null };
        }>(
          tx,
          sql`select opengeni_private.read_subscription_usage_history(${accountId}::uuid,
            ${workspace.id}::uuid, ${subjectId}, 'codex', ARRAY[${connectionId}::uuid]) as history`,
        );
        return row!.history;
      }),
    );
    expect(raw!.readings).toHaveLength(4320);
    expect(raw!.calls).toHaveLength(1660);
    // Bounded by changes and five-minute slots, not by how often usage was read.
    expect(bounded.readings.length).toBeLessThan(raw!.readings.length / 4);
    const key = (reading: HistoryReading) =>
      `${reading.window}:${reading.usedPercent}:${reading.resetsAt}`;
    expect(new Set(bounded.readings.map(key))).toEqual(new Set(raw!.readings.map(key)));
    for (const window of ["primary", "secondary"]) {
      const rows = (history: { readings: HistoryReading[] }) =>
        history.readings.filter((row) => row.window === window);
      const all = rows(raw!);
      // The first and last readings, every change and each five-minute slot's
      // first reading stay; nothing else does.
      const slot = (at: number) => Math.floor(at / 300_000);
      const expected = all.filter(
        (row, index) =>
          index === 0 ||
          index === all.length - 1 ||
          key(row) !== key(all[index - 1]!) ||
          slot(row.observedAt) !== slot(all[index - 1]!.observedAt),
      );
      expect(rows(bounded)).toEqual(expected);
    }
    // Call totals keep every call's units and count.
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
    expect(bounded.calls.length).toBeLessThan(raw!.calls.length / 2);
    expect(sum(bounded.calls.map((call) => call.count ?? 1))).toBe(1660);
    expect(sum(bounded.calls.map((call) => call.units))).toBe(
      sum(raw!.calls.map((call) => call.units)),
    );
    expect(bounded.start).toBe(
      Math.min(raw!.readings[0]!.observedAt, ...raw!.calls.map((call) => call.at)),
    );
    // Every total sits between the same two readings and in the same hour as its calls.
    const boundaries = [...new Set(bounded.readings.map((row) => row.observedAt))].sort(
      (a, b) => a - b,
    );
    const place = (at: number) =>
      `${boundaries.filter((boundary) => boundary < at).length}:${Math.floor(at / 3_600_000)}`;
    const expected = new Map<string, { units: number; count: number; at: number }>();
    for (const call of raw!.calls) {
      const total = expected.get(place(call.at)) ?? { units: 0, count: 0, at: -Infinity };
      expected.set(place(call.at), {
        units: total.units + call.units,
        count: total.count + 1,
        at: Math.max(total.at, call.at),
      });
    }
    expect(
      new Map(
        bounded.calls.map((call) => [
          place(call.at),
          { units: call.units, count: call.count ?? 1, at: call.at },
        ]),
      ),
    ).toEqual(expected);

    // The pool forecast from the bounded history is the one from every row.
    const now = Math.max(...raw!.readings.map((row) => row.observedAt));
    const pool = (history: { readings: HistoryReading[]; calls: HistoryCall[] }) => {
      const window = (id: string) => (id === "primary" ? "five_hour" : "weekly");
      const input: SubscriptionUsagePoolInput = {
        provider: "codex",
        now,
        accounts: [
          {
            id: connectionId,
            label: "Dense",
            plan: "pro",
            planWeight: 10,
            windows: history.readings.map((row) => ({
              id: window(row.window),
              usedPercent: row.usedPercent,
              resetsAt: row.resetsAt,
              observedAt: row.observedAt,
            })),
          },
        ],
        readings: history.readings.map((row) => ({
          connectionId: row.connectionId,
          window: window(row.window),
          usedPercent: row.usedPercent!,
          resetsAt: row.resetsAt,
          observedAt: row.observedAt,
        })),
        calls: history.calls,
        historyStart: null,
      };
      return buildSubscriptionUsagePool(input);
    };
    const all = pool(raw!);
    expect(all.windows.map((window) => window.accounts[0]!.weightBasis)).toEqual([
      "observed",
      "observed",
    ]);
    expect(all.windows.map((window) => window.forecast.kind)).toEqual(["unused", "runs_out"]);
    expect(pool(bounded)).toEqual(all);
  },
  180_000,
);

/**
 * Mirror the calls recorded before this migration, or too many to run every
 * other trigger of model_call_facts for.
 */
async function bulkCalls(accountId: string, workspaceId: string, insert: string) {
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx.unsafe(
      `with facts as (
        insert into model_call_facts(account_id,workspace_id,connection_id,session_id,turn_id,source_key,
          provider,provider_api,model,billing_path,estimated_provider_cost_micros,pricing_source,occurred_at)
        select $1::uuid, $2::uuid, c.connection_id, gen_random_uuid(), gen_random_uuid(), c.source_key,
          'codex', 'responses', 'fixture', 'external', c.units, 'configured_list_price', c.occurred_at
        from (${insert}) c
        returning id, account_id, connection_id, occurred_at, estimated_provider_cost_micros
      ) insert into opengeni_private.subscription_usage_calls
        (fact_id, account_id, connection_id, occurred_at, units) select * from facts`,
      [accountId, workspaceId],
    );
  });
}

/** An organization with accounts, and both reads of their history in one statement. */
async function historyFixture(name: string, connections: number) {
  const userId = crypto.randomUUID();
  const subjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client!.db, {
    userId,
    email: `${userId}@example.test`,
    name,
  });
  const accountId = access.workspaceGrants[0]!.accountId;
  const workspace = await createOrganizationSharedWorkspace(client!.db, {
    organizationId: accountId,
    actorSubjectId: subjectId,
    name,
    operationId: crypto.randomUUID(),
  });
  const ids = Array.from({ length: connections }, () => crypto.randomUUID());
  for (const id of ids) {
    await shared!
      .admin`insert into subscription_connections(id,account_id,provider,kind,credential_encrypted,credential_format,
      provider_account_id,plan_type,ownership,scope_kind,status,allocator_enabled,allow_personal_workspaces)
      values(${id},${accountId},'codex','subscription','fixture','v1',${crypto.randomUUID()},'pro','shared','workspaces','active',true,false)`;
  }
  type History = { readings: HistoryReading[]; calls: HistoryCall[]; start: number | null };
  const scoped = <T>(run: (tx: SharedTestDatabase["admin"]) => Promise<T>) =>
    shared!.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${accountId}, true),
        set_config('opengeni.workspace_id', ${workspace.id}, true),
        set_config('opengeni.subject_id', ${subjectId}, true)`;
      return await run(tx as unknown as SharedTestDatabase["admin"]);
    });
  return {
    accountId,
    workspaceId: workspace.id,
    ids,
    /** Both answers from one snapshot and one clock, with ties in one order. */
    both: async (of: string[] = ids) => {
      const [answers] = (await scoped(
        async (tx) =>
          await tx`select
          public.read_every_usage_row(${accountId}, ${workspace.id}, ${subjectId}, 'codex', ${of}::uuid[]) as every,
          opengeni_private.read_subscription_usage_history(
            ${accountId}, ${workspace.id}, ${subjectId}, 'codex', ${of}::uuid[]) as stored`,
      )) as unknown as Array<{ every: History; stored: History }>;
      const ordered = (history: History): History => {
        const times = (rows: number[]) =>
          rows.every((at, index) => !index || rows[index - 1]! <= at);
        expect(times(history.readings.map((reading) => reading.observedAt))).toBe(true);
        expect(times(history.calls.map((call) => call.at))).toBe(true);
        const sorted = <T>(rows: T[], at: (row: T) => number) =>
          rows
            .map((row) => ({ row, at: at(row), text: JSON.stringify(row) }))
            .sort((a, b) => a.at - b.at || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
            .map((entry) => entry.row);
        return {
          readings: sorted(history.readings, (reading) => reading.observedAt),
          calls: sorted(history.calls, (call) => call.at),
          start: history.start,
        };
      };
      return { every: ordered(answers!.every), stored: ordered(answers!.stored) };
    },
    /** Rows of the raw tables one read fetches, whatever the plan. */
    rawRowsRead: async (routine: "every" | "stored") =>
      await scoped(async (tx) => {
        const fetched = async () => {
          const [row] = await tx<Array<{ rows: number }>>`
            select sum(seq_tup_read + idx_tup_fetch)::int as rows from pg_stat_xact_all_tables
            where schemaname = 'opengeni_private'
              and relname in ('subscription_usage_readings', 'subscription_usage_calls')`;
          return row!.rows;
        };
        const read =
          routine === "every"
            ? "public.read_every_usage_row"
            : "opengeni_private.read_subscription_usage_history";
        const before = await fetched();
        await tx.unsafe(`select ${read}($1, $2, $3, 'codex', $4::uuid[])`, [
          accountId,
          workspace.id,
          subjectId,
          ids,
        ]);
        return (await fetched()) - before;
      }),
  };
}

test.skipIf(!real)(
  "the history from stored hours equals the one from every row, whatever is stored",
  async () => {
    await forgetStoredHours();
    const { accountId, workspaceId, ids, both } = await historyFixture("Stored hours", 5);
    const [busy, idle, quiet, , late] = ids as [string, string, string, string, string];
    // Three weeks at uneven times: two windows whose usage repeats, rises and
    // goes missing, readings and calls exactly on slot and hour boundaries, and
    // calls at a reading's own time. One account stops after ten days, one has a
    // window that stopped earlier than its other, one never reported.
    await shared!.admin`select setseed(0.42)`;
    await shared!.admin`
      insert into opengeni_private.subscription_usage_readings
        (account_id, connection_id, window_id, observed_at, used_percent, resets_at)
      select ${accountId}::uuid, c.id, w.id,
        case when n % 11 = 0 then date_trunc('hour', at) when n % 7 = 0
          then date_bin('5 minutes', at, 'epoch') else at end,
        case when n % 23 = 0 then null else floor(random() * 3) + n / 100 end,
        case when n % 31 = 0 then null else date_trunc('day', at) + interval '1 day' end
      from (values (${busy}::uuid, 0), (${idle}::uuid, 240), (${quiet}::uuid, 30)) c(id, stopped),
        (values ('primary', 0), ('secondary', 50)) w(id, sooner),
        generate_series(1, 7000) n,
        lateral (select now() - (c.stopped + w.sooner * (c.stopped % 100) / 30) * interval '1 hour'
          - n * interval '4 minutes' - random() * interval '3 minutes' as at) t
      on conflict do nothing`;
    const lateCalls = (from: number, to: number, step: string) => shared!.admin`
      insert into model_call_facts(account_id,workspace_id,connection_id,session_id,turn_id,source_key,
        provider,provider_api,model,billing_path,estimated_provider_cost_micros,pricing_source,occurred_at)
      select ${accountId}::uuid, ${workspaceId}::uuid, c.id, gen_random_uuid(), gen_random_uuid(),
        'late-' || c.id || '-' || n, 'codex', 'responses', 'fixture', 'external', 100 + n % 977,
        'configured_list_price',
        case when n % 13 = 0 then date_trunc('hour', now() - n * ${step}::interval)
          else now() - n * ${step}::interval - random() * interval '2 minutes' end
      from (values (${busy}::uuid), (${idle}::uuid), (${quiet}::uuid)) c(id),
        generate_series(${from}::int, ${to}::int) n`;
    await bulkCalls(
      accountId,
      workspaceId,
      `select c.id as connection_id, 'bulk-' || c.id || '-' || n as source_key, 100 + n % 977 as units,
        case when n % 13 = 0 then date_trunc('hour', now() - n * interval '3 minutes')
          else now() - n * interval '3 minutes' - random() * interval '2 minutes' end as occurred_at
      from (values ('${busy}'::uuid), ('${idle}'::uuid), ('${quiet}'::uuid)) c(id),
        generate_series(10, 9000) n`,
    );
    await shared!.admin`
      update opengeni_private.subscription_usage_calls c set occurred_at = r.observed_at
      from (select connection_id, observed_at, row_number() over (order by observed_at) as n
        from opengeni_private.subscription_usage_readings where window_id = 'primary') r
      where c.fact_id = (select fact_id from opengeni_private.subscription_usage_calls m
        where m.connection_id = r.connection_id and m.occurred_at > r.observed_at
        order by m.occurred_at limit 1) and r.n % 40 = 0`;

    const same = async () => {
      const { every, stored } = await both();
      expect(stored).toEqual(every);
      return stored;
    };
    // Nothing stored.
    const before = await same();
    expect(before.readings.length).toBeGreaterThan(5_000);
    expect(before.calls.length).toBeGreaterThan(3_000);
    expect(await maintenanceDue()).toBe(true);
    // Partly stored: one round, then everything up to an hour ago. Hours after
    // the point reached don't count as stored even if a row were there.
    await rawRows(client!.db, sql`select opengeni_private.prune_subscription_usage_history()`);
    await same();
    await storeHours();
    const [count] = await shared!.admin`select count(*)::int as hours
      from opengeni_private.subscription_usage_hours`;
    expect(count!.hours).toBeGreaterThan(600);
    await same();
    await shared!.admin`update opengeni_private.subscription_usage_fold
      set folded_until = folded_until - interval '5 days'`;
    await same();
    await storeHours();
    await same();
    // One account alone, and none.
    for (const of of [[busy], [idle, late], [late]]) {
      const { every, stored } = await both(of);
      expect(stored).toEqual(every);
    }

    // Late readings and calls show at once, and after they are stored.
    const append = (id: string, ago: string, used: number) => shared!.admin`
      select opengeni_subscription_internal.append_usage_reading(${accountId}, ${id},
        jsonb_build_object('observedAt', extract(epoch from now() - ${ago}::interval) * 1000,
          'windows', jsonb_build_array(jsonb_build_object('id', 'primary', 'usedPercent', ${used}::int))))`;
    await append(busy, "3 days 7 minutes", 77);
    await append(idle, "9 days 2 hours", 78);
    await append(late, "5 days", 79);
    await lateCalls(9101, 9110, "31 minutes");
    const changed = await same();
    expect(changed.readings.filter((r) => [77, 78, 79].includes(r.usedPercent!))).toHaveLength(3);
    expect(await maintenanceDue()).toBe(true);
    await storeHours();
    expect(await same()).toEqual(changed);
    // The same reading again changes nothing, so its hour stays stored.
    await shared!
      .admin`select opengeni_subscription_internal.append_usage_reading(account_id, connection_id,
        jsonb_build_object('observedAt', extract(epoch from observed_at) * 1000,
          'windows', jsonb_build_array(jsonb_build_object('id', window_id, 'usedPercent', used_percent))))
      from opengeni_private.subscription_usage_readings where connection_id = ${late}`;
    expect(await maintenanceDue()).toBe(false);

    // Deleted, moved and reassigned calls leave their stored hours.
    const pick = (n: number, id: string) => shared!.admin`
      select id from model_call_facts where connection_id = ${id}
        and occurred_at between now() - interval '12 days' and now() - interval '1 day'
      order by source_key limit ${n}`;
    const gone = (await pick(200, busy)).map((row) => row.id as string);
    await shared!.admin`delete from model_call_facts where id = any(${gone}::uuid[])`;
    const moved = (await pick(200, busy)).map((row) => row.id as string);
    await shared!.admin`update model_call_facts set connection_id = ${late}
      where id = any(${moved.slice(0, 100)}::uuid[])`;
    await shared!.admin`update model_call_facts set occurred_at = occurred_at - interval '9 hours',
      estimated_provider_cost_micros = 5 where id = any(${moved.slice(100)}::uuid[])`;
    const rewritten = await same();
    expect(rewritten).not.toEqual(changed);
    await storeHours();
    expect(await same()).toEqual(rewritten);

    // A late write that commits after its hour was stored again.
    await append(busy, "2 days", 81);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let written!: () => void;
    const wrote = new Promise<void>((resolve) => (written = resolve));
    const slow = shared!.admin.begin(async (tx) => {
      await tx`select opengeni_subscription_internal.append_usage_reading(${accountId}, ${busy},
        jsonb_build_object('observedAt', extract(epoch from now() - interval '2 days') * 1000 + 1,
          'windows', jsonb_build_array(jsonb_build_object('id', 'primary', 'usedPercent', 82))))`;
      written();
      await held;
    });
    await wrote;
    await storeHours();
    expect((await same()).readings.some((reading) => reading.usedPercent === 82)).toBe(false);
    release();
    await slow;
    expect((await same()).readings.some((reading) => reading.usedPercent === 82)).toBe(true);
    await storeHours();
    expect((await same()).readings.some((reading) => reading.usedPercent === 82)).toBe(true);

    // After a long pause it starts again two weeks back, and old hours go.
    await shared!.admin`update opengeni_private.subscription_usage_fold
      set folded_until = now() - interval '40 days'`;
    await shared!.admin`insert into opengeni_private.subscription_usage_hours
      select account_id, connection_id, date_trunc('hour', now()) - interval '20 days', reading_at,
        readings, call_at, calls
      from opengeni_private.subscription_usage_hours limit 1`;
    await storeHours();
    await same();
    expect(
      await shared!.admin`select 1 from opengeni_private.subscription_usage_hours
        where hour < now() - interval '15 days 2 hours'`,
    ).toHaveLength(0);

    // Deleting an account takes its stored hours along.
    await shared!.admin`delete from subscription_connections where id = ${idle}`;
    await storeHours();
    await same();
    expect(
      await shared!.admin`select 1 from opengeni_private.subscription_usage_hours
        where connection_id = ${idle}`,
    ).toHaveLength(0);
  },
  180_000,
);

test.skipIf(!real)(
  "a busy account's history reads a few hours of raw rows, not two weeks",
  async () => {
    await forgetStoredHours();
    const { accountId, workspaceId, ids, both, rawRowsRead } = await historyFixture(
      "Busy history",
      2,
    );
    // Two weeks with a reading of both windows and a call every 20 seconds.
    await shared!.admin`
      insert into opengeni_private.subscription_usage_readings
        (account_id, connection_id, window_id, observed_at, used_percent, resets_at)
      select ${accountId}::uuid, c.id, w.id, now() - n * interval '20 seconds', (60480 - n) / 700, null
      from unnest(${ids}::uuid[]) c(id), (values ('primary'), ('secondary')) w(id),
        generate_series(1, 60480) n`;
    await bulkCalls(
      accountId,
      workspaceId,
      `select c.id as connection_id, 'busy-' || c.id || '-' || n as source_key, 100 + n % 977 as units,
        now() - n * interval '20 seconds' as occurred_at
      from unnest('{${ids.join(",")}}'::uuid[]) c(id), generate_series(1, 60480) n`,
    );
    await storeHours();
    await shared!.admin`vacuum analyze opengeni_private.subscription_usage_readings`;
    await shared!.admin`vacuum analyze opengeni_private.subscription_usage_calls`;
    const { every, stored } = await both();
    expect(stored).toEqual(every);
    // Two windows and the calls of two accounts, against a few hours of them.
    expect(await rawRowsRead("every")).toBeGreaterThan(350_000);
    expect(await rawRowsRead("stored")).toBeLessThan(15_000);
  },
  180_000,
);

test("relative plan defaults remain provider-boundary estimates", () => {
  expect(subscriptionPlanWeight("codex", "pro")).toBe(10);
  expect(subscriptionPlanWeight("codex", "plus")).toBe(1);
  expect(subscriptionPlanWeight("claude", "max_5x")).toBe(5);
  expect(subscriptionPlanWeight("claude", "max_20x")).toBe(20);
  expect(subscriptionPlanWeight("claude", "claude_max")).toBe(5);
  expect(subscriptionPlanWeight("claude", null)).toBe(1);
});
