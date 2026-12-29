import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createDb,
  createOrganizationWebhook,
  createSession,
  createWorkspaceWebhook,
  type AppendEventInput,
  type DbClient,
} from "../src/index";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// 2029-2034: notification events record who wrote them (`payload.origin`).
// Stored rows are filled from their key family in batches, new rows written
// without one (the previous release, or any withdrawal) are filled by a
// trigger, and webhooks carry the origin on posted and withdrawn deliveries.

const firstMigration = "2029_session_notification_origin.sql";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const NOTIFICATION_TYPES = ["session.notification.posted", "session.notification.withdrawn"];

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let prefix: string | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("session-notification-origin");
  if (!owned) throw new Error("Real PostgreSQL is required for the notification origin fill");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-notification-origin-"));
  const source = join(import.meta.dir, "../drizzle");
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < firstMigration) {
      await copyFile(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  // Today's session code counts only visible background commands, which
  // 2075's purpose column marks.
  await owned.admin`alter table session_background_commands add column if not exists purpose text`;
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 4, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

const db = () => client!.db;
const admin = () => owned!.admin;

function rowsOf<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
}

type Scope = { accountId: string; workspaceId: string; sessionId: string };

async function chat(label: string): Promise<Scope> {
  const suffix = crypto.randomUUID();
  const owner = `user:${suffix}`;
  const access = await bootstrapWorkspace(db(), {
    accountExternalSource: "migration-2029",
    accountExternalId: `account:${suffix}`,
    accountName: label,
    workspaceExternalSource: "migration-2029",
    workspaceExternalId: `workspace:${suffix}`,
    workspaceName: label,
    subjectId: owner,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(db(), {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "first message",
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: owner },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, sessionId: session.id };
}

async function append(scope: Scope, events: AppendEventInput[]): Promise<string[]> {
  const appended = await appendSessionEvents(db(), scope.workspaceId, scope.sessionId, events);
  return appended.map((event) => event.id);
}

const posted = (key: string, extra: Record<string, unknown> = {}): AppendEventInput => ({
  type: "session.notification.posted",
  payload: {
    key,
    title: "Something to know",
    body: "Some text.",
    urgency: "normal",
    replaced: false,
    ...extra,
  },
});
const withdrawn = (key: string): AppendEventInput => ({
  type: "session.notification.withdrawn",
  payload: { key },
});

async function origins(ids: string[]): Promise<Map<string, unknown>> {
  const rows = rowsOf<{ id: string; origin: unknown }>(
    await admin()`select id, payload -> 'origin' as origin from session_events
      where id = any(${ids}::uuid[])`,
  );
  return new Map(rows.map((row) => [row.id, row.origin]));
}

const platform = (type: string, facts: Record<string, unknown>) => ({
  kind: "platform",
  type,
  facts,
});
const AGENT = { kind: "agent" };

describe.skipIf(!realDatabase)("2029-2034 session notification origin", () => {
  test("fills stored notifications from their key family in batches despite FORCE RLS", async () => {
    const scope = await chat("Stored notifications");
    const turn = crypto.randomUUID();
    const connection = crypto.randomUUID();
    const task = crypto.randomUUID();
    const pausedTask = crypto.randomUUID();
    const call = crypto.randomUUID();
    const orphanTask = crypto.randomUUID();
    const recorded = platform("missed_call", {
      callId: crypto.randomUUID(),
      callReason: "Production is down",
      callerLabel: null,
    });
    const [
      capacityWait,
      connectionCard,
      reconnect,
      throttle,
      chainLimit,
      ownerOnly,
      trigger,
      blocked,
      paused,
      missedCall,
      weekly,
      agentCallKey,
      agentNotice,
      pausedWithdrawn,
      orphanWithdrawn,
      agentWithdrawn,
      recordedPost,
      recordedWithdrawn,
    ] = await append(scope, [
      posted(`capacity-wait:${turn}`),
      posted("connection-card:0123456789abcdef"),
      posted(`connection-reconnect-${connection}`),
      posted(`automation-throttle-${task}`),
      posted(`automation-chain-limit-${task}`),
      posted(`automation-owner-only-${task}`),
      posted(`automation-trigger-${task}`),
      posted(`schedule-${task}`, { title: "Schedule needs attention" }),
      posted(`schedule-${pausedTask}`, { title: "Schedule paused itself" }),
      posted(`call:${call.toUpperCase()}`),
      // An agent's own keys that only look like a family stay the agent's.
      posted("schedule-weekly"),
      posted("call:not-an-id"),
      posted("report-ready"),
      withdrawn(`schedule-${pausedTask}`),
      withdrawn(`automation-trigger-${orphanTask}`),
      withdrawn("report-ready"),
      // Written with an origin while the fill runs (the new release).
      posted("recorded-call", { origin: recorded }),
      withdrawn("recorded-call"),
    ]);
    // More than one batch of 2032, so the fill loops.
    const bulk = await append(
      scope,
      Array.from({ length: 1100 }, (_, index) => posted(`bulk-${index}`)),
    );
    // A stored notice whose codec differs from its withdrawal's: only its key
    // family's origin is copied.
    const codecScope = await chat("Codec");
    const [codecPost, codecWithdrawn] = await append(codecScope, [
      posted(`call:${call}`, { origin: recorded }),
      withdrawn(`call:${call}`),
    ]);
    await admin().begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_events set payload_codec_version = null where id = ${codecPost!}::uuid`;
      await tx`update session_events set payload_codec_version = 1 where id = ${codecWithdrawn!}::uuid`;
    });

    // Stored before the change: nothing records an origin yet.
    expect((await origins([capacityWait!, agentWithdrawn!, bulk[0]!])).get(capacityWait!)).toBe(
      null,
    );
    const [unfilled] = rowsOf<{ count: number }>(
      await admin()`select count(*)::int as count from session_events
        where id = any(${bulk}::uuid[]) and payload -> 'origin' is null`,
    );
    expect(unfilled!.count).toBe(1100);

    await migrate(owned!.ownerUrl);

    const filled = await origins([
      capacityWait!,
      connectionCard!,
      reconnect!,
      throttle!,
      chainLimit!,
      ownerOnly!,
      trigger!,
      blocked!,
      paused!,
      missedCall!,
      weekly!,
      agentCallKey!,
      agentNotice!,
      pausedWithdrawn!,
      orphanWithdrawn!,
      agentWithdrawn!,
      recordedPost!,
      recordedWithdrawn!,
      codecWithdrawn!,
    ]);
    expect(filled.get(capacityWait!)).toEqual(platform("capacity_wait", { turnId: turn }));
    expect(filled.get(connectionCard!)).toEqual(platform("connection_card", {}));
    expect(filled.get(reconnect!)).toEqual(
      platform("connection_reconnect", { connectionId: connection }),
    );
    expect(filled.get(throttle!)).toEqual(platform("automation_throttle", { taskId: task }));
    expect(filled.get(chainLimit!)).toEqual(platform("automation_chain_limit", { taskId: task }));
    expect(filled.get(ownerOnly!)).toEqual(platform("automation_owner_only", { taskId: task }));
    expect(filled.get(trigger!)).toEqual(platform("automation_trigger", { taskId: task }));
    expect(filled.get(blocked!)).toEqual(platform("schedule_blocked", { taskId: task }));
    expect(filled.get(paused!)).toEqual(platform("schedule_paused", { taskId: pausedTask }));
    expect(filled.get(missedCall!)).toEqual(platform("missed_call", { callId: call }));
    expect(filled.get(weekly!)).toEqual(AGENT);
    expect(filled.get(agentCallKey!)).toEqual(AGENT);
    expect(filled.get(agentNotice!)).toEqual(AGENT);
    // A withdrawal names what it withdrew, from the notice before it.
    expect(filled.get(pausedWithdrawn!)).toEqual(
      platform("schedule_paused", { taskId: pausedTask }),
    );
    expect(filled.get(orphanWithdrawn!)).toEqual(
      platform("automation_trigger", { taskId: orphanTask }),
    );
    expect(filled.get(agentWithdrawn!)).toEqual(AGENT);
    expect(filled.get(recordedPost!)).toEqual(recorded);
    expect(filled.get(recordedWithdrawn!)).toEqual(recorded);
    expect(filled.get(codecWithdrawn!)).toEqual(platform("missed_call", { callId: call }));
    const bulkFilled = await origins(bulk);
    expect([...bulkFilled.values()].filter((origin) => Bun.deepEquals(origin, AGENT))).toHaveLength(
      1100,
    );
    // Codec versions are kept: the fill only added plain identifiers.
    const [codecs] = rowsOf<{ withdrawn: number | null; bulk_null: number }>(
      await admin()`select
        (select payload_codec_version from session_events where id = ${codecWithdrawn!}::uuid) as withdrawn,
        (select count(*)::int from session_events
          where id = any(${bulk}::uuid[]) and payload_codec_version is null) as bulk_null`,
    );
    expect(codecs).toEqual({ withdrawn: 1, bulk_null: 0 });

    const [state] = rowsOf<{
      policies: number;
      read_policy: boolean;
      helper: boolean;
      trigger: boolean;
      remaining: number;
    }>(
      await admin()`select
        (select count(*)::int from pg_policy p
          where p.polrelid = 'public.session_events'::regclass
            and p.polname = 'session_events_notification_origin_backfill') as policies,
        exists(select 1 from pg_policy p where p.polrelid = 'public.sessions'::regclass
          and p.polname = 'sessions_notification_origin_backfill_read') as read_policy,
        to_regclass('public.session_events_notification_origin_backfill_idx') is not null as helper,
        exists(select 1 from pg_trigger t
          where t.tgrelid = 'public.session_events'::regclass
            and t.tgname = 'session_events_notification_origin_v1') as trigger,
        (select count(*)::int from session_events
          where type in ('session.notification.posted', 'session.notification.withdrawn')
            and payload -> 'origin' is null) as remaining`,
    );
    expect(state).toEqual({
      policies: 0,
      read_policy: false,
      helper: false,
      trigger: true,
      remaining: 0,
    });
  }, 600_000);

  test("webhooks carry the origin on posted and withdrawn notices, on both lanes", async () => {
    const scope = await chat("Webhook origin");
    const subject = `user:${crypto.randomUUID()}`;
    await createWorkspaceWebhook(db(), {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      url: "https://example.test/workspace-hooks",
      secretEncrypted: "encrypted",
      eventTypes: NOTIFICATION_TYPES,
      enabled: true,
      description: null,
      createdBySubjectId: subject,
    });
    await createOrganizationWebhook(db(), {
      accountId: scope.accountId,
      url: "https://example.test/organization-hooks",
      secretEncrypted: "encrypted",
      eventTypes: NOTIFICATION_TYPES,
      enabled: true,
      description: null,
      workspaceFilter: null,
      createdBySubjectId: subject,
    });
    const delivered = async (eventId: string) => {
      const workspace = rowsOf<{ payload: { data: Record<string, unknown> } }>(
        await admin()`select payload from workspace_webhook_deliveries
          where event_id = ${eventId}::uuid`,
      );
      const organization = rowsOf<{ payload: { data: Record<string, unknown> } }>(
        await admin()`select payload from organization_webhook_deliveries
          where payload->>'id' = ${eventId}`,
      );
      expect(workspace).toHaveLength(1);
      expect(organization).toHaveLength(1);
      expect(organization[0]!.payload.data).toEqual(workspace[0]!.payload.data);
      return workspace[0]!.payload.data;
    };
    const taskId = crypto.randomUUID();
    const schedule = platform("schedule_blocked", {
      taskId,
      taskName: "Weekly report",
      reason: "insufficient_credits",
    });
    const call = crypto.randomUUID();
    const [platformPost, platformWithdrawn, agentPost, agentWithdrawn, legacyPost, nullFact] =
      await append(scope, [
        posted(`schedule-${taskId}`, { origin: schedule }),
        withdrawn(`schedule-${taskId}`),
        posted(`call:${call}`, { origin: AGENT }),
        withdrawn(`call:${call}`),
        // The previous release writes no origin: its key family's is filled in.
        posted(`connection-reconnect-${taskId}`),
        posted("missed", {
          origin: platform("missed_call", { callId: call, callReason: "Hi", callerLabel: null }),
        }),
      ]);

    expect((await delivered(platformPost!)).origin).toEqual(schedule);
    expect(await delivered(platformWithdrawn!)).toEqual({
      key: `schedule-${taskId}`,
      origin: schedule,
    });
    expect((await delivered(agentPost!)).origin).toEqual(AGENT);
    expect((await delivered(agentWithdrawn!)).origin).toEqual(AGENT);
    expect((await delivered(legacyPost!)).origin).toEqual(
      platform("connection_reconnect", { connectionId: taskId }),
    );
    // A null fact is kept, not stripped.
    expect((await delivered(nullFact!)).origin).toEqual(
      platform("missed_call", { callId: call, callReason: "Hi", callerLabel: null }),
    );
  }, 300_000);
});
