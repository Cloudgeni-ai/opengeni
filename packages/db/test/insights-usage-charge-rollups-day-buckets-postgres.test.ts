import { expect, test } from "bun:test";
import { InsightsUsageQuery } from "@opengeni/contracts/insights-usage";
import {
  createChannel,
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
  forgetDayRollups,
  expectRollupsExact,
  MINUTE,
  HOUR,
  DAY,
  workspace,
  chat,
  schedule,
  type Call,
  call,
  debit,
  useChargeRollupsDatabase,
} from "./insights-usage-charge-rollups-fixture";

// Spend's backfill and day-bucket parity tests, the suite's longest, in their
// own file so CI can run them beside other files. The fixture holds the shared
// setup, helpers and the suite's overview.

useChargeRollupsDatabase();

test("Spend reads the same amounts before, during and after the backfill, folded or not", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const shared1 = await chat(grant);
  const child = await chat(grant, { parentSessionId: shared1 });
  const privateChat = await chat(grant, { private: true });
  const task = await schedule(grant, shared1);
  const now = new Date();
  const start = Math.floor((now.getTime() - 9 * DAY) / HOUR) * HOUR;
  const chats = [shared1, child, privateChat];
  let n = 0;
  // Calls every few hours for nine days and in the current hour (the ragged
  // edges), across chats, models, a schedule, a site call and an own-key call.
  for (let at = start + 7 * MINUTE; at < now.getTime(); at += 5 * HOUR + 11 * MINUTE) {
    n += 1;
    const made = await call(grant, {
      sessionId: chats[n % 3]!,
      at: new Date(at),
      provider: n % 5 === 0 ? "anthropic" : "openai",
      model: `m-${n % 4}`,
      billing: n % 7 === 0 ? "external" : "opengeni_credits",
      scheduleId: n % 3 === 0 ? task : null,
      siteId: n % 11 === 0 ? crypto.randomUUID() : null,
    });
    await debit(grant, { of: made, at: new Date(at), micros: 100 + n, sessionId: made.sessionId });
    if (n % 4 === 0) {
      await debit(grant, {
        of: made,
        at: new Date(at + 2 * HOUR),
        micros: 3,
        sessionId: made.sessionId,
      });
    }
  }
  for (const minutes of [50, 20, 3]) {
    n += 1;
    const at = new Date(now.getTime() - minutes * MINUTE);
    const made = await call(grant, { sessionId: chats[n % 3]!, at, model: "m-now" });
    await debit(grant, { of: made, at, micros: 1_000 + n, sessionId: made.sessionId });
  }
  await debit(grant, { at: new Date(start + DAY), micros: 55, sessionId: privateChat });
  await debit(grant, { at: new Date(start + 2 * DAY), micros: 66 });
  await debit(grant, {
    at: new Date(start + DAY),
    micros: 77,
    sessionId: shared1,
    workspaceId: null,
  });

  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const read = async () => {
    const responses: Record<string, unknown> = {};
    for (const subject of [subjectId, stranger]) {
      for (const range of ["1h", "24h", "week", "30d"]) {
        for (const scope of [workspaceId, null]) {
          for (const groupBy of ["model", "rootSession", "person", "schedule"] as const) {
            responses[`${subject}/${range}/${scope}/${groupBy}`] = await withSessionRlsActorContext(
              { subjectId: subject },
              () =>
                readInsightsUsage(client.db, {
                  accountId,
                  workspaceId: scope,
                  detailsWorkspaceIds: [workspaceId],
                  now,
                  query: InsightsUsageQuery.parse({ range, groupBy, seriesGroups: true }),
                }),
            );
          }
        }
      }
      // A window ending at 03:17 yesterday: its first edge (21 hours) reads
      // its whole day minus the first 3 hours 17 minutes, and its last edge
      // (in the past) as itself.
      const earlier = new Date(
        Math.floor(now.getTime() / DAY) * DAY - DAY + 3 * HOUR + 17 * MINUTE,
      );
      for (const range of ["week", "30d"]) {
        for (const groupBy of ["model", "rootSession"] as const) {
          responses[`${subject}/${range}/earlier/${groupBy}`] = await withSessionRlsActorContext(
            { subjectId: subject },
            () =>
              readInsightsUsage(client.db, {
                accountId,
                workspaceId,
                detailsWorkspaceIds: [workspaceId],
                now: earlier,
                query: InsightsUsageQuery.parse({ range, groupBy, seriesGroups: true }),
              }),
          );
        }
      }
    }
    return responses;
  };
  const setReady = async (ready: boolean) =>
    await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = ${ready}
      where account_id = ${accountId}::uuid`;
  // What the debits say now: read with no scope ready, then restore.
  const rawRead = async () => {
    const saved = await shared.admin<{ workspace_id: string | null; ready: boolean }[]>`
      select workspace_id, ready from opengeni_private.insights_usage_charge_rollup_scopes
      where account_id = ${accountId}::uuid`;
    await setReady(false);
    const raw = await read();
    for (const scope of saved) {
      await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes set ready = ${scope.ready}
        where account_id = ${accountId}::uuid and workspace_id is not distinct from ${scope.workspace_id}::uuid`;
    }
    return raw;
  };

  // The account began after the triggers: once folded, its scopes are ready.
  await expectRollupsExact(accountId, [workspaceId, null], { fold: false });
  const unfolded = await read();
  await maintain();
  const scopes = await shared.admin<{ workspace_id: string | null; ready: boolean }[]>`
    select workspace_id, ready from opengeni_private.insights_usage_charge_rollup_scopes
    where account_id = ${accountId}::uuid order by workspace_id nulls first`;
  expect(scopes.map((scope) => [scope.workspace_id, scope.ready])).toEqual([
    [null, true],
    [workspaceId, true],
  ]);
  await expectRollupsExact(accountId, [workspaceId, null]);
  const merged = await read();
  expect(merged).toEqual(unfolded);
  const totals = merged[`${subjectId}/30d/${workspaceId}/model`] as {
    totals: { chargedMicros: number };
  };
  expect(totals.totals.chargedMicros).toBeGreaterThan(5_000);

  // Not ready: the raw debits.
  await setReady(false);
  expect(await read()).toEqual(merged);

  // As before the triggers: no rollups, nothing queued, nothing ready (other
  // accounts' scopes are complete, so the steps are this account's). Each
  // maintenance call takes one backfill step, newest first, about a week of
  // a scope's debits; reads stay exact after every step.
  await maintain();
  await shared.admin`delete from opengeni_private.insights_usage_charge_rollups
    where account_id = ${accountId}::uuid`;
  await shared.admin`update opengeni_private.insights_usage_charge_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid), backfilled_from = null`;
  // The day rollups (1977) likewise start empty and not ready.
  await forgetDayRollups(accountId);
  await shared.admin`delete from opengeni_private.insights_usage_chat_dims
    where account_id = ${accountId}::uuid`;
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid), backfilled_from = null`;
  expect(await read()).toEqual(merged);
  const [role] =
    await owner`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
  expect(role).toMatchObject({ rolsuper: false, rolbypassrls: false });
  let partial: Date | null = null;
  let expected = merged;
  for (let step = 0; step < 40; step++) {
    expect(await maintainOnce()).toBeGreaterThan(0);
    expect(await read()).toEqual(expected);
    const [workspaceScope] = await shared.admin<{ ready: boolean; backfilled_from: Date | null }[]>`
      select ready, backfilled_from from opengeni_private.insights_usage_charge_rollup_scopes
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid`;
    if (!workspaceScope!.ready && workspaceScope!.backfilled_from && !partial) {
      // The workspace's nine days fill about a week per step.
      partial = workspaceScope!.backfilled_from;
      expect(partial.getTime() % HOUR).toBe(0);
      expect(partial.getTime()).toBeGreaterThan(start + HOUR);
      expect(partial.getTime()).toBeLessThan(now.getTime() - 6 * DAY);
      // Debits moved between the filled and the unfilled hours meanwhile
      // count once, in their new hours.
      const [older] = await shared.admin<{ id: string }[]>`
        select id from credit_ledger_entries where account_id = ${accountId}::uuid
          and workspace_id = ${workspaceId}::uuid and type = 'model_usage_debit' and occurred_at < ${partial}
        order by occurred_at limit 1`;
      const [newer] = await shared.admin<{ id: string }[]>`
        select id from credit_ledger_entries where account_id = ${accountId}::uuid
          and workspace_id = ${workspaceId}::uuid and type = 'model_usage_debit' and occurred_at >= ${partial}
          and occurred_at < ${new Date(now.getTime() - 2 * DAY)}
        order by occurred_at limit 1`;
      await shared.admin`update credit_ledger_entries set occurred_at = ${new Date(now.getTime() - DAY)}
        where id = ${older!.id}::uuid`;
      await shared.admin`update credit_ledger_entries set occurred_at = ${new Date(start + 30 * MINUTE)}
        where id = ${newer!.id}::uuid`;
      // A call and charge written mid-backfill, in the hours still to fill,
      // count once.
      const late = await call(grant, {
        sessionId: shared1,
        at: new Date(start + 3 * DAY),
        model: "m-late",
      });
      await debit(grant, { of: late, at: late.at, micros: 4_321, sessionId: shared1 });
      expected = await rawRead();
      expect(await read()).toEqual(expected);
    }
    const states = await shared.admin<{ ready: boolean }[]>`
      select ready from opengeni_private.insights_usage_charge_rollup_scopes
      where account_id = ${accountId}::uuid
      union all select ready from opengeni_private.insights_usage_day_rollup_scopes
      where account_id = ${accountId}::uuid`;
    if (states.every((scope) => scope.ready)) break;
  }
  expect(partial).not.toBeNull();
  await maintain();
  const after = await shared.admin<{ ready: boolean }[]>`
    select ready from opengeni_private.insights_usage_charge_rollup_scopes
    where account_id = ${accountId}::uuid`;
  expect(after.every((scope) => scope.ready)).toBe(true);
  await expectRollupsExact(accountId, [workspaceId, null]);
  const backfilled = await read();
  const lateTotals = backfilled[`${subjectId}/30d/${workspaceId}/model`] as typeof totals;
  expect(lateTotals.totals.chargedMicros).toBe(totals.totals.chargedMicros + 4_321);
  await setReady(false);
  expect(await read()).toEqual(backfilled);
  await setReady(true);

  // Writes not folded yet read the same as the raw debits.
  const recent = await call(grant, {
    sessionId: child,
    at: new Date(now.getTime() - 3 * HOUR),
    model: "m-recent",
  });
  await debit(grant, { of: recent, at: recent.at, micros: 999, sessionId: child });
  await shared.admin`update model_call_facts set model = 'm-recent-2' where id = ${recent.id}::uuid`;
  await expectRollupsExact(accountId, [workspaceId, null], { fold: false });
  const pending = await read();
  await setReady(false);
  expect(await read()).toEqual(pending);
  await setReady(true);
  await maintain();
  expect(await read()).toEqual(pending);
}, 600_000);

// Spend's day buckets read daily sums per kind of
// chat (1977), whatever the number of chats. They must read exactly what the
// per-chat read does, for every viewer, grouping and scope, through every
// change of a chat that decides how a viewer sees its usage (visibility,
// project, agent, site audience, deletion, calls moving between chats),
// folded or not, and during a backfill. Only "data through" may be later
// after a chat is hidden or deleted, so it is left out of the comparison.
test("Spend's day buckets read per kind of chat exactly as per chat through every chat change", async () => {
  const grant = await workspace();
  const { accountId, workspaceId, subjectId } = grant;
  const root = await chat(grant);
  const child = await chat(grant, { parentSessionId: root });
  const privateChat = await chat(grant, { private: true });
  const doomed = await chat(grant);
  const siteChat = await chat(grant);
  const hidden = await chat(grant);
  const task = await schedule(grant, root);
  const now = new Date();
  const start = Math.floor((now.getTime() - 9 * DAY) / DAY) * DAY;
  const chats = [root, child, privateChat, doomed, siteChat, hidden];
  const rand = lcg(8_683);
  const made: Call[] = [];
  // Calls and their charges at random hours of the last nine days and in the
  // current day (the ragged edge), and a charge without a call.
  const write = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const sessionId = chats[rand(chats.length)]!;
      const at = new Date(
        Math.min(start + rand(9 * 24 + 12) * HOUR + rand(60) * MINUTE, now.getTime() - MINUTE),
      );
      const one = await call(grant, {
        sessionId,
        at,
        provider: rand(4) === 0 ? "anthropic" : "openai",
        model: `m-${rand(3)}`,
        billing: rand(6) === 0 ? "external" : "opengeni_credits",
        scheduleId: rand(4) === 0 ? task : null,
        siteId: sessionId === siteChat && rand(2) === 0 ? crypto.randomUUID() : null,
      });
      made.push(one);
      if (one.billing === "opengeni_credits") {
        await debit(grant, { of: one, at, micros: 10 + rand(1_000), sessionId });
      }
    }
    await debit(grant, { at: new Date(start + rand(9 * 24) * HOUR), micros: 5, sessionId: hidden });
    await debit(grant, { at: new Date(start + rand(9 * 24) * HOUR), micros: 9, workspaceId: null });
  };

  const stranger = `user:charge-rollups-stranger-${crypto.randomUUID()}`;
  const read = async () => {
    const responses: Record<string, unknown> = {};
    for (const subject of [subjectId, stranger]) {
      for (const range of ["week", "30d"]) {
        for (const scope of [workspaceId, null]) {
          for (const groupBy of [
            "model",
            "payer",
            "project",
            "person",
            "schedule",
            "agent",
            "rootSession",
          ] as const) {
            const response = (await withSessionRlsActorContext({ subjectId: subject }, () =>
              readInsightsUsage(client.db, {
                accountId,
                workspaceId: scope,
                detailsWorkspaceIds: [workspaceId],
                now,
                query: InsightsUsageQuery.parse({ range, groupBy, seriesGroups: true }),
              }),
            )) as Record<string, unknown>;
            delete response.dataThrough;
            responses[`${subject}/${range}/${scope}/${groupBy}`] = response;
          }
          // Filters keep their attributes in the day rows' grain.
          const filtered = [
            { groupBy: "project", provider: ["openai"] },
            { groupBy: "agent", model: ["anthropic/m-1"] },
            { groupBy: "person", scheduleId: [task] },
            { groupBy: "model", projectId: ["unfiled"], payer: ["opengeni_credits"] },
            // Root chats: grouped and filtered, with or without other filters.
            { groupBy: "rootSession", payer: ["opengeni_credits"] },
            { groupBy: "rootSession", provider: ["openai"] },
            { groupBy: "model", rootSessionId: [root] },
            { groupBy: "person", rootSessionId: [root, hidden], payer: ["own_key"] },
            { groupBy: "rootSession", rootSessionId: [root], model: ["openai/m-1"] },
          ] as const;
          for (const [index, filter] of filtered.entries()) {
            const response = (await withSessionRlsActorContext({ subjectId: subject }, () =>
              readInsightsUsage(client.db, {
                accountId,
                workspaceId: scope,
                detailsWorkspaceIds: [workspaceId],
                now,
                query: InsightsUsageQuery.parse({ range, seriesGroups: true, ...filter }),
              }),
            )) as Record<string, unknown>;
            delete response.dataThrough;
            responses[`${subject}/${range}/${scope}/filtered-${index}`] = response;
          }
        }
      }
    }
    return responses;
  };
  // The per-chat read: the same request with the day scopes not ready.
  const perChat = async () => {
    const saved = await shared.admin<{ workspace_id: string | null; ready: boolean }[]>`
      select workspace_id, ready from opengeni_private.insights_usage_day_rollup_scopes
      where account_id = ${accountId}::uuid`;
    await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = false
      where account_id = ${accountId}::uuid`;
    try {
      return await read();
    } finally {
      for (const scope of saved) {
        await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes set ready = ${scope.ready}
          where account_id = ${accountId}::uuid and workspace_id is not distinct from ${scope.workspace_id}::uuid`;
      }
    }
  };
  const same = async () => {
    const daily = await read();
    const expected = await perChat();
    expect(daily).toEqual(expected);
    return daily;
  };
  // Each change is read unfolded (the readers swap the changed chats and add
  // the queues), then folded, then checked exact against the rollups.
  const settle = async () => {
    await write(6);
    await same();
    await maintain();
    await expectRollupsExact(accountId, [workspaceId, null]);
    return await same();
  };

  await write(40);
  await maintain();
  await expectRollupsExact(accountId, [workspaceId, null]);
  const ready = await shared.admin<{ workspace_id: string | null; ready: boolean }[]>`
    select workspace_id, ready from opengeni_private.insights_usage_day_rollup_scopes
    where account_id = ${accountId}::uuid order by workspace_id nulls first`;
  expect(ready.map((scope) => [scope.workspace_id, scope.ready])).toEqual([
    [null, true],
    [workspaceId, true],
  ]);
  const first = await same();
  // The day buckets come from the day rollups: changing a sum changes them.
  await shared.admin`update opengeni_private.insights_usage_day_rollups set charged_micros = charged_micros + 1000000
    where ctid = (select ctid from opengeni_private.insights_usage_day_rollups
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid and debits > 0 limit 1)`;
  expect(await read()).not.toEqual(first);
  await shared.admin`update opengeni_private.insights_usage_day_rollups set charged_micros = charged_micros - 1000000
    where account_id = ${accountId}::uuid and charged_micros >= 1000000`;
  expect(await read()).toEqual(first);

  // Visibility: a shared chat becomes private.
  await transitionSessionVisibility(client.db, {
    workspaceId,
    sessionId: hidden,
    actorSubjectId: subjectId,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: `charge-rollups-private-${hidden}`,
  });
  await settle();
  // Project and agent of a root chat: its worker chat follows.
  const project = await withSessionRlsActorContext({ subjectId }, () =>
    createChannel(client.db, { accountId, workspaceId, name: "Rollups project" }),
  );
  await shared.admin`update sessions set channel_id = ${project.id}::uuid where id = ${root}::uuid`;
  const [agent] = await shared.admin<{ id: string }[]>`
    insert into agents (account_id, workspace_id, scope, visibility, name, name_key, origin)
    values (${accountId}::uuid, ${workspaceId}::uuid, 'workspace', 'workspace', 'Rollups agent',
      ${`rollups-agent-${crypto.randomUUID()}`}, 'app')
    returning id`;
  await shared.admin`update sessions set agent_id = ${agent!.id}::uuid where id = ${root}::uuid`;
  const filed = await settle();
  const projects = filed[`${subjectId}/30d/${workspaceId}/project`] as {
    groups: Array<{ key: string }>;
  };
  expect(projects.groups.map((group) => group.key)).toContain(`item:${project.id}`);
  // A chat with site calls becomes a site conversation of the owner's, which
  // other viewers cannot see. (A site audience is fixed when a chat is
  // created; the test sets it afterwards with that guard off.)
  await shared.admin.begin(async (tx) => {
    await tx`alter table sessions disable trigger zz_sessions_site_audience`;
    await tx`update sessions set site_id = ${crypto.randomUUID()}::uuid, site_access_root_id = id,
      site_owner_subject_id = ${subjectId} where id = ${siteChat}::uuid`;
    await tx`alter table sessions enable trigger zz_sessions_site_audience`;
  });
  await settle();
  // Calls move between chats.
  for (const moved of made.slice(0, 4)) {
    await shared.admin`update model_call_facts set session_id = ${privateChat}::uuid where id = ${moved.id}::uuid`;
  }
  await settle();
  // A deleted chat and a chat filed out of its project.
  await shared.admin`delete from sessions where id = ${doomed}::uuid`;
  await shared.admin`update sessions set channel_id = null where id = ${root}::uuid`;
  const settled = await settle();

  // A backfill from nothing, as at rollout: every step reads the same.
  await forgetDayRollups(accountId);
  await shared.admin`delete from opengeni_private.insights_usage_chat_dims where account_id = ${accountId}::uuid`;
  await shared.admin`update opengeni_private.insights_usage_day_rollup_scopes
    set ready = (account_id <> ${accountId}::uuid), backfilled_from = null`;
  for (let step = 0; step < 40; step++) {
    await maintainOnce(5);
    expect(await read()).toEqual(settled);
    const states = await shared.admin<{ ready: boolean }[]>`
      select ready from opengeni_private.insights_usage_day_rollup_scopes where account_id = ${accountId}::uuid`;
    if (states.every((scope) => scope.ready)) break;
  }
  await maintain();
  await expectRollupsExact(accountId, [workspaceId, null]);
  expect(await same()).toEqual(settled);
}, 900_000);
