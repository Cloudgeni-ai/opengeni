import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  createSession,
  createWorkspace,
  deleteSessionTreeIfQuiescent,
  deleteWorkspaceIfQuiescent,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-deletion-scheduled-runs");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "deletion-run-test",
    accountExternalId: id,
    accountName: "Deletion run test",
    workspaceExternalSource: "deletion-run-test",
    workspaceExternalId: id,
    workspaceName: "Deletion run test",
    subjectId: `subject-${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "",
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId,
    name: "Automation",
    status: "active",
    visibility: "workspace_shared",
    schedule: { type: "manual" },
    temporalScheduleId: `deletion-run-${id}`,
    runMode: "new_session_per_run",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Run", resources: [], tools: [], metadata: {}, sandboxBackend: "none" },
    metadata: {},
    createdBy: { kind: "subject", subjectId: grant.subjectId },
  } as never);
  return { grant, workspaceId, session, task };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * Seeds a run of the chat directly: admission and settlement have their own
 * tests, so their guard triggers are off for the seeding statement only.
 */
async function seedRun(
  ctx: Fixture,
  status: "queued" | "dispatched" | "succeeded" | "failed",
): Promise<string> {
  const id = crypto.randomUUID();
  const finished = status === "succeeded" || status === "failed";
  // A run in flight carries its accepted execution; its content is not read here.
  const accepted = finished ? null : "{}";
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`
      insert into scheduled_task_runs (id, account_id, workspace_id, task_id, status, trigger_type,
        action_kind, session_id, fired_at, completed_at, error,
        accepted_execution_snapshot, accepted_execution_digest)
      values (${id}, ${ctx.grant.accountId}, ${ctx.workspaceId}, ${ctx.task.id}, ${status},
        'event', 'agent_turn', ${ctx.session.id}, now(), ${finished ? new Date() : null},
        ${status === "failed" ? "scheduled_turn_failed" : null},
        ${accepted}::jsonb,
        case when ${accepted}::jsonb is null then null
          else encode(digest(convert_to(${accepted}::jsonb::text, 'UTF8'), 'sha256'), 'hex') end)`;
  });
  return id;
}

async function runRow(id: string) {
  const [row] = await shared.admin<Array<{ session_id: string | null; status: string }>>`
    select session_id, status from scheduled_task_runs where id = ${id}`;
  return row;
}

test("an idle chat an automation run started deletes and keeps the run's history", async () => {
  const ctx = await fixture();
  const succeeded = await seedRun(ctx, "succeeded");
  const failed = await seedRun(ctx, "failed");
  expect(
    await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId: ctx.workspaceId,
      subjectId: ctx.grant.subjectId,
      sessionId: ctx.session.id,
    }),
  ).toEqual({ status: "deleted", deletedSessionCount: 1 });
  // The runs stay in the automation's history, without their deleted chat.
  expect(await runRow(succeeded)).toEqual({ session_id: null, status: "succeeded" });
  expect(await runRow(failed)).toEqual({ session_id: null, status: "failed" });
  const [session] = await shared.admin`select 1 from sessions where id = ${ctx.session.id}`;
  expect(session).toBeUndefined();
}, 120_000);

test("a chat whose automation run has not finished is not deleted", async () => {
  const ctx = await fixture();
  const run = await seedRun(ctx, "dispatched");
  expect(
    await deleteSessionTreeIfQuiescent(client.db, {
      workspaceId: ctx.workspaceId,
      subjectId: ctx.grant.subjectId,
      sessionId: ctx.session.id,
    }),
  ).toEqual({ status: "unfinished_automation_run" });
  expect(await runRow(run)).toEqual({ session_id: ctx.session.id, status: "dispatched" });
}, 120_000);

test("a finished run keeps its chat outside a deletion", async () => {
  const ctx = await fixture();
  const run = await seedRun(ctx, "succeeded");
  // The run fence lets a run drop its chat only once that chat is deleted.
  let refusal: unknown;
  try {
    await shared.admin`update scheduled_task_runs set session_id = null where id = ${run}`;
  } catch (error) {
    refusal = error;
  }
  expect((refusal as { code?: string } | undefined)?.code).toBe("42501");
  expect(await runRow(run)).toEqual({ session_id: ctx.session.id, status: "succeeded" });
}, 120_000);

test("a workspace with a run in flight in one of its chats still deletes", async () => {
  const ctx = await fixture();
  const inFlight = await seedRun(ctx, "dispatched");
  const finished = await seedRun(ctx, "succeeded");
  // Deleting a workspace requires another one in the same organization.
  await createWorkspace(client.db, { accountId: ctx.grant.accountId, name: "Surviving workspace" });
  expect(
    await deleteWorkspaceIfQuiescent(client.db, {
      accountId: ctx.grant.accountId,
      workspaceId: ctx.workspaceId,
    }),
  ).toMatchObject({ status: "deleted" });
  expect(await runRow(inFlight)).toBeUndefined();
  expect(await runRow(finished)).toBeUndefined();
}, 120_000);
