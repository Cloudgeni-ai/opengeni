import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { CreateScheduledTaskRequest, type AccessGrant, type Permission } from "@opengeni/contracts";
import { createValidatedScheduledTask } from "@opengeni/core";
import * as db from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

/**
 * A person cancels the chat a schedule runs in after the run was admitted
 * (the chat was live) and before the run is bound to it. The bind refuses
 * with SQLSTATE 42501, the code of a rejected authority proof; the occurrence
 * must settle as skipped `session_cancelled`, like a cancel seen at
 * admission, not fail as `scheduled_run_authority_proof_rejected`, which
 * tells the schedule's owner their access changed. Seen in the
 * 8 h fault-injection profile (seed 9102: three runs, each with the
 * workload's cancel landing 0.1–0.9 s after the run was admitted).
 */

let shared: SharedTestDatabase;
let client: db.DbClient;
const bus = new MemoryEventBus();

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-scheduled-cancelled-target-race");
  if (!acquired) throw new Error("Scheduled cancelled-target verification requires PostgreSQL");
  shared = acquired;
  client = db.createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function settings() {
  return testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" });
}

const scheduler = () =>
  createScheduledTaskActivities(
    async () =>
      ({
        settings: settings(),
        db: client.db,
        bus,
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  );

const KEY_PERMISSIONS: Permission[] = [
  "workspace:read",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "sessions:read",
  "sessions:create",
  "sessions:control",
];

async function fixture() {
  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('scheduled cancelled target') returning id`;
  const [workspace] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Team') returning id`;
  await shared.admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const key: AccessGrant = {
    accountId: account!.id,
    workspaceId: workspace!.id,
    subjectId: `api_key:${crypto.randomUUID()}`,
    principalKind: "api_key",
    permissions: KEY_PERMISSIONS,
  };
  const target = await db.createSession(client.db, {
    accountId: account!.id,
    workspaceId: workspace!.id,
    initialMessage: "Daily brief",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: key.subjectId },
  });
  return { accountId: account!.id, workspaceId: workspace!.id, key, targetId: target.id };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function cancelTarget(workspace: Fixture) {
  await db.withWorkspaceSubjectSessionActivityRls(
    client.db,
    workspace.workspaceId,
    workspace.key.subjectId,
    (scoped) =>
      db.mutateSessionControlInTransaction(scoped, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        sessionId: workspace.targetId,
        action: "cancel",
        actor: { type: "human", subjectId: workspace.key.subjectId },
        operationKey: crypto.randomUUID(),
      }),
  );
}

describe("a scheduled occurrence whose chat is cancelled during dispatch", () => {
  test("a cancel between admission and the run's bind skips the occurrence as session_cancelled", async () => {
    const workspace = await fixture();
    const task = await createValidatedScheduledTask({
      settings: settings(),
      db: client.db,
      objectStorage: null,
      grant: workspace.key,
      payload: CreateScheduledTaskRequest.parse({
        name: "Daily brief",
        schedule: { type: "calendar", hour: 7, minute: 0, timeZone: "UTC" },
        runMode: "existing_session",
        overlapPolicy: "allow_concurrent",
        targetSessionId: workspace.targetId,
        agentConfig: { prompt: "Write the brief" },
      }),
    });
    // The dispatcher reads the chat again after the run was admitted; the
    // person's cancel commits right after that read, before the bind.
    const original = db.requireSession;
    let cancelled = false;
    const read = spyOn(db, "requireSession").mockImplementation(
      async (...args: Parameters<typeof db.requireSession>) => {
        const session = await original(...args);
        if (!cancelled && args[2] === workspace.targetId) {
          const [admitted] = await shared.admin<{ count: number }[]>`
            select count(*)::int as count from scheduled_task_runs
            where task_id = ${task.id}::uuid and status = 'queued'`;
          if (admitted!.count > 0) {
            cancelled = true;
            await cancelTarget(workspace);
          }
        }
        return session;
      },
    );
    try {
      expect(
        await scheduler().dispatchScheduledTaskRun({
          workspaceId: workspace.workspaceId,
          taskId: task.id,
          triggerType: "scheduled",
          producerKey: `cancelled-target:${crypto.randomUUID()}`,
        }),
      ).toEqual({ action: "blocked", reason: "scheduled_run_terminal" });
    } finally {
      read.mockRestore();
    }
    expect(cancelled).toBe(true);
    const runs = await db.listScheduledTaskRuns(client.db, workspace.workspaceId, task.id);
    expect(runs.map((run) => ({ status: run.status, error: run.error }))).toEqual([
      { status: "skipped", error: "session_cancelled" },
    ]);
  }, 180_000);
});
