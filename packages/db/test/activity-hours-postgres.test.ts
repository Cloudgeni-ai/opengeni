import { expect, test } from "bun:test";
import { acquireRestrictedRuntimeTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  maintainActivityHours,
  readWorkspaceInsightsModelBundle,
  readWorkspaceInsightsUsageBundle,
  withSessionRlsActorContext,
} from "../src";

test("Activity maintenance under FORCE RLS restores the caller's context and covers only its chosen workspace", async () => {
  const shared = await acquireRestrictedRuntimeTestDatabase("activity-hours");
  if (!shared) return;
  const client = createDb(shared.appUrl, { searchPath: shared.schema, max: 1 });
  try {
    const role = decodeURIComponent(new URL(shared.appUrl).username);
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "activity-test",
      accountExternalId: "default",
      accountName: "Activity test",
      workspaceExternalSource: "activity-test",
      workspaceExternalId: "default",
      workspaceName: "Activity test",
      subjectId: "test-actor",
      subjectLabel: "Activity test",
    });
    const { accountId, workspaceId } = access.workspaceGrants[0]!;
    // Simulate a workspace predating trigger installation.
    await shared.admin`delete from opengeni_private.activity_scopes where workspace_id=${workspaceId}`;
    await shared.admin`insert into opengeni_private.activity_seed values(true,null) on conflict(singleton) do update set last_id=null`;
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.session_variable_set_attachments_v1','1',true)`;
      await tx`insert into usage_events (account_id,workspace_id,event_type,quantity,unit,idempotency_key,occurred_at)
        values(${accountId},${workspaceId},'model.cost',123,'micros','activity-test',now()-interval '2 days')`;
      await tx`set local role ${tx(role)}`;
      const previous = [crypto.randomUUID(), crypto.randomUUID(), "caller", "human"];
      await tx`select set_config('opengeni.account_id',${previous[0]!},true),set_config('opengeni.workspace_id',${previous[1]!},true),
        set_config('opengeni.subject_id',${previous[2]!},true),set_config('opengeni.initiating_human_subject_id',${previous[3]!},true)`;
      const [maintenance] =
        await tx`select opengeni_private.maintain_activity_hours_v1() as advanced`;
      expect(maintenance?.advanced).toBe(true);
      const [restored] =
        await tx`select array[current_setting('opengeni.account_id'),current_setting('opengeni.workspace_id'),
        current_setting('opengeni.subject_id'),current_setting('opengeni.initiating_human_subject_id')] as settings`;
      expect(restored?.settings).toEqual(previous);
      const usage =
        () => tx`select sum(quantity)::int as amount from opengeni_private.activity_usage_hours_v1(
        ${workspaceId},now()-interval '3 days',now(),array['model.cost'])`;
      await tx`select set_config('opengeni.workspace_id',${workspaceId},true)`;
      const [wrongAccount] = await usage();
      expect(wrongAccount?.amount).toBeNull();
      await tx`select set_config('opengeni.account_id',${accountId},true)`;
      const [correct] = await usage();
      expect(correct?.amount).toBe(123);
      const [calls] =
        await tx`select count(*)::int as n from opengeni_private.activity_model_hours_v1(
        ${workspaceId},now()-interval '3 days',now(),true)`;
      expect(calls?.n).toBe(0);
      await tx`reset role`;
      const [summary] =
        await tx`select sum(quantity)::int as amount from opengeni_private.activity_usage_hours where workspace_id=${workspaceId} and not daily`;
      expect(summary?.amount).toBe(123);
    });
    const total = async () =>
      shared.admin.begin(async (tx) => {
        await tx`set local role ${tx(role)}`;
        await tx`select set_config('opengeni.session_variable_set_attachments_v1','1',true),
        set_config('opengeni.account_id',${accountId},true),set_config('opengeni.workspace_id',${workspaceId},true)`;
        const [row] = await tx`select coalesce(sum(quantity),0)::int as amount
        from opengeni_private.activity_usage_hours_v1(${workspaceId},now()-interval '3 days',now(),array['model.cost'])`;
        return row?.amount;
      });
    const now = Date.now();
    const input = {
      workspaceId,
      since: new Date(now - 3 * 86400000),
      until: new Date(now),
      priorSince: new Date(now - 6 * 86400000),
      priorUntil: new Date(now - 3 * 86400000),
      monthSince: new Date(now - 30 * 86400000),
      granularity: "day" as const,
    };
    const read = () =>
      withSessionRlsActorContext({ subjectId: "test-actor" }, async () => ({
        usage: await readWorkspaceInsightsUsageBundle(client.db, input),
        model: await readWorkspaceInsightsModelBundle(client.db, input),
      }));
    const before = await read();
    expect(before.usage.workspaceCreditMicros).toBe(123);
    await shared.admin`revoke execute on function opengeni_private.maintain_activity_hours_v1(),
      opengeni_private.activity_model_hours_v1(uuid,timestamptz,timestamptz,boolean),
      opengeni_private.activity_usage_hours_v1(uuid,timestamptz,timestamptz,text[]) from ${shared.admin(role)}`;
    try {
      expect(await read()).toEqual(before);
      expect(await maintainActivityHours(client.db)).toBe(0);
    } finally {
      await shared.admin`grant execute on function opengeni_private.maintain_activity_hours_v1(),
        opengeni_private.activity_model_hours_v1(uuid,timestamptz,timestamptz,boolean),
        opengeni_private.activity_usage_hours_v1(uuid,timestamptz,timestamptz,text[]) to ${shared.admin(role)}`;
    }
    // A replacement may commit while a correction to the same hour is still
    // uncommitted. The latter must not block or lose its invalidation.
    await shared.admin`update usage_events set quantity=124 where workspace_id=${workspaceId}`;
    await shared.admin.begin(async (writer) => {
      await writer`set local lock_timeout='2s'`;
      await writer`update usage_events set quantity=125 where workspace_id=${workspaceId}`;
      expect(await maintainActivityHours(client.db)).toBe(1);
      expect(await total()).toBe(124);
    });
    expect(await total()).toBe(125);
    expect(await maintainActivityHours(client.db)).toBe(1);
    expect(await total()).toBe(125);
    await shared.admin`update usage_events set occurred_at=occurred_at-interval '4 days' where workspace_id=${workspaceId}`;
    expect(await total()).toBe(0);
    expect(await maintainActivityHours(client.db)).toBe(2);
    expect(await total()).toBe(0);
    await shared.admin`update usage_events set occurred_at=now()-interval '1 day' where workspace_id=${workspaceId}`;
    expect(await total()).toBe(125);
    expect(await maintainActivityHours(client.db)).toBe(2);
    await shared.admin`delete from usage_events where workspace_id=${workspaceId}`;
    expect(await total()).toBe(0);
    expect(await maintainActivityHours(client.db)).toBe(1);
    expect(await total()).toBe(0);
    expect(await maintainActivityHours(client.db)).toBe(0);
    const seed = () => shared.admin`insert into usage_events
      (account_id,workspace_id,event_type,quantity,unit,idempotency_key,occurred_at)
      values(${accountId},${workspaceId},'model.cost',42,'micros','reseed',now()-interval '2 days')`;
    await seed();
    expect(await maintainActivityHours(client.db)).toBe(1);
    expect(await total()).toBe(42);
    // TRUNCATE has no transition rows. Old summaries must be ignored even
    // before the next maintenance step replaces them.
    await shared.admin`truncate usage_events cascade`;
    expect(await total()).toBe(0);
    expect(await maintainActivityHours(client.db)).toBe(1);
    expect(await total()).toBe(0);
    await seed();
    expect(await maintainActivityHours(client.db)).toBe(1);
    await shared.admin`update usage_events set quantity=43 where workspace_id=${workspaceId}`;
    await shared.admin`delete from workspaces where id=${workspaceId}`;
    const [remaining] = await shared.admin`select
      (select count(*) from opengeni_private.activity_scopes where workspace_id=${workspaceId}) +
      (select count(*) from opengeni_private.activity_dirty_hours where workspace_id=${workspaceId}) +
      (select count(*) from opengeni_private.activity_usage_hours where workspace_id=${workspaceId}) as n`;
    expect(Number(remaining?.n)).toBe(0);
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.session_variable_set_attachments_v1','1',true)`;
      const bad = crypto.randomUUID(),
        healthy = crypto.randomUUID();
      await tx`insert into workspaces(id,account_id,name) values
        (${bad},${accountId},'Slow'),(${healthy},${accountId},'Healthy')`;
      await tx`update opengeni_private.activity_scopes set through_hour='infinity' where workspace_id in (${bad},${healthy})`;
      await tx`insert into usage_events (account_id,workspace_id,event_type,quantity,unit,idempotency_key,occurred_at)
        select ${accountId},${bad},'model.cost',1,'micros','slow-'||i,now()-i*interval '1 hour' from generate_series(3,35) i`;
      await tx`insert into usage_events (account_id,workspace_id,event_type,quantity,unit,idempotency_key,occurred_at)
        values(${accountId},${healthy},'model.cost',44,'micros','healthy',now()-interval '2 hours')`;
      await tx`create function pg_temp.slow_activity() returns trigger language plpgsql as $$
        begin perform pg_sleep(5); return new; end $$`;
      await tx`create trigger slow_activity before insert on opengeni_private.activity_usage_hours
        for each row execute function pg_temp.slow_activity()`;
      await tx`set local statement_timeout='500ms'`;
      const [failed] = await tx`select opengeni_private.maintain_activity_hours_v1() as result`;
      expect(failed?.result).toBeNull();
      await tx`set local statement_timeout=default`;
      await tx`drop trigger slow_activity on opengeni_private.activity_usage_hours`;
      const [next] = await tx`select opengeni_private.maintain_activity_hours_v1() as worked`;
      expect(next?.worked).toBe(true);
      const [check] = await tx`select
        (select count(*)::int from opengeni_private.activity_dirty_hours where workspace_id=${bad}) as dirty,
        (select retry_after>now() from opengeni_private.activity_scopes where workspace_id=${bad}) as deferred,
        (select sum(quantity)::int from opengeni_private.activity_usage_hours where workspace_id=${healthy} and not daily) as repaired`;
      expect(check).toEqual({ dirty: 33, deferred: true, repaired: 44 });
      await tx`update opengeni_private.activity_scopes set retry_after=now()-interval '1 minute' where workspace_id=${bad}`;
      await tx`select opengeni_private.maintain_activity_hours_v1()`;
      const [retry] =
        await tx`select retry_after from opengeni_private.activity_scopes where workspace_id=${bad}`;
      expect(retry?.retry_after).toBeNull();
    });
  } finally {
    await client.close();
    await shared.release();
  }
}, 180_000);
