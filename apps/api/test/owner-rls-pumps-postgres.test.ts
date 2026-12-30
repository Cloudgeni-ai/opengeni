// opengeni:test-bounds-tolerate-load: the one time limit is 5 s for about 0.5 s of work
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ApiRouteDeps } from "@opengeni/core";
import { bootstrapWorkspace, createDb, createSession, type DbClient } from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { waitFor } from "@opengeni/testing/process";
import { testSettings } from "@opengeni/testing/settings";
import { startSlackInteractionPump } from "../src/integrations/slack-interactions/pump";
import { startScheduledTaskLifecyclePump } from "../src/scheduled-task-lifecycle";

// Under a migration owner without BYPASSRLS (docs/deployment.md), the Slack
// answer pump claimed no thread, so chat answers never reached Slack, and a
// (re)started scheduled-task lifecycle pump read no due time, so it waited for
// its idle cap. Migrations 1717-1721 fix both; these run the real pumps as the
// runtime role against such an owner.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("owner-rls-pumps", "owner_rls_pumps");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("Owner row-security pump tests require real PostgreSQL");
  }
  if (!shared) return;
  client = createDb(shared.appUrl, {
    max: 4,
    searchPath: shared.schema,
    notificationDatabaseUrl: shared.appUrl,
  });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function tenant() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "owner-rls-pumps",
    accountExternalId: `account-${suffix}`,
    accountName: "Owner RLS pumps",
    workspaceExternalSource: "owner-rls-pumps",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Owner RLS pumps",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId! };
}

test("the Slack answer pump claims a chat's answer", async () => {
  if (!shared || !client) return;
  const { accountId, workspaceId } = await tenant();
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const interactionId = crypto.randomUUID();
  // An open Slack thread whose chat has answered. Fixture rows skip foreign
  // keys and hints, as the queue wake tests do.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into slack_interactions
      (id, account_id, workspace_id, connection_id, slack_team_id, slack_channel_id,
       slack_thread_ts, route_key, triggering_provider_event_id, owning_subject_id,
       visibility, session_reservation_id, session_id, terminal_delivery_state)
      values (${interactionId}, ${accountId}, ${workspaceId}, ${crypto.randomUUID()}, 'T1', 'C1',
       ${`${Date.now()}.000`}, 'route', ${`event-${interactionId}`}, 'subject', 'workspace',
       ${session.id}, ${session.id}, 'open')`;
    await tx`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
      values (${accountId}, ${workspaceId}, ${session.id}, 1000, 'agent.message.completed',
        ${tx.json({ text: "answer" } as never)})`;
  });
  const attempts = async () => {
    const [row] = await shared!.admin<{ attempts: number }[]>`
      select delivery_attempt_count as attempts from slack_interactions where id = ${interactionId}`;
    return row!.attempts;
  };
  // No Slack connection exists, so posting fails after the claim; the claim
  // itself is what the owner's row security used to hide.
  const stop = startSlackInteractionPump(
    { db: client.db, settings: testSettings() } as unknown as ApiRouteDeps,
    { intervalMs: 300 },
  );
  try {
    await waitFor(async () => (await attempts()) > 0, { timeoutMs: 10_000, intervalMs: 50 });
    expect(await attempts()).toBeGreaterThan(0);
  } finally {
    stop();
  }
}, 60_000);

test("a lifecycle pump started after a reconciliation was hinted runs it when it is due", async () => {
  if (!shared || !client) return;
  const { accountId, workspaceId } = await tenant();
  const taskId = crypto.randomUUID();
  // Due in 45 s, hinted while no pump listened (a deploy, a reconnect).
  // Between its own backed-off passes (30 s apart at first, then longer) the
  // pump runs this on time only because it reads the due time on start.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into scheduled_task_schedule_outbox
      (task_id, account_id, workspace_id, temporal_schedule_id, next_attempt_at)
      values (${taskId}, ${accountId}, ${workspaceId}, ${`schedule-${taskId}`},
        now() + interval '45 seconds')`;
  });
  const [{ due }] = await shared.admin<{ due: Date }[]>`
    select next_attempt_at as due from scheduled_task_schedule_outbox where task_id = ${taskId}`;
  let syncedAt = 0;
  const stop = startScheduledTaskLifecyclePump({
    db: client.db,
    async sync(task) {
      if (task.id === taskId) syncedAt ||= Date.now();
    },
  });
  try {
    await waitFor(() => syncedAt > 0, { timeoutMs: 75_000, intervalMs: 100 });
    const latency = syncedAt - due!.getTime();
    console.info("Lifecycle reconciliation run after its due time (ms):", latency);
    expect(latency).toBeGreaterThanOrEqual(0);
    expect(latency).toBeLessThan(5_000);
  } finally {
    await stop();
  }
  const [left] = await shared.admin<{ count: number }[]>`
    select count(*)::int as count from scheduled_task_schedule_outbox where task_id = ${taskId}`;
  expect(left!.count).toBe(0);
}, 120_000);
