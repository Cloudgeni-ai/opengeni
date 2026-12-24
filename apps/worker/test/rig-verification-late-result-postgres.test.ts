import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  beginRigChangeVerificationAttempt,
  createDb,
  createRig,
  createRigChange,
  createWorkspace,
  getRigChange,
  updateRigChangeStatus,
  type Database,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import {
  createOrchestratorActivityExecution,
  runInOrchestratorActivityContext,
} from "@opengeni/orchestrator/testing";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createRigVerificationActivities } from "../src/activities/rig-verification/activities";

// A worker that was declared lost can still be running. Once its change was
// verified again, whatever it reports belongs to a run nobody waits for.
describe("a late result from a verification that was declared lost", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("rig-verification-late-result");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  });

  async function proposedChange() {
    const [account] =
      await shared.admin`insert into managed_accounts (name) values ('Late verification') returning id`;
    const accountId = String(account!.id);
    const { id: workspaceId } = await createWorkspace(client.db, { accountId, name: "Late" });
    const rig = await createRig(client.db, { accountId, workspaceId, name: "late" });
    const { id: changeId } = await createRigChange(client.db, {
      accountId,
      workspaceId,
      rigId: rig.id,
      baseVersionId: rig.activeVersion!.id,
      kind: "setup_append",
      payload: { command: "true" },
      proposedBy: "session:s1",
    });
    return { workspaceId, changeId };
  }

  // Verification sandboxes are off, so a run ends by recording a failure.
  function verificationActivities(db: Database) {
    const settings = testSettings();
    const observability = createObservability(settings, { component: "worker-control" });
    return createRigVerificationActivities(async () => ({ settings, db, observability }) as never);
  }

  test("leaves the run that replaced it alone", async () => {
    const { workspaceId, changeId } = await proposedChange();

    // Right after the run has taken the change, it is declared lost, the change
    // is marked failed and someone verifies it again.
    let restarted = false;
    const db = new Proxy(client.db, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property !== "transaction") return value;
        return async (...args: unknown[]) => {
          const change = restarted ? null : await getRigChange(target, workspaceId, changeId);
          if (change?.status === "verifying") {
            restarted = true;
            await updateRigChangeStatus(target, workspaceId, changeId, { status: "failed" });
            await beginRigChangeVerificationAttempt(target, workspaceId, changeId, {
              startedAt: new Date().toISOString(),
            });
          }
          return await Reflect.apply(value as (...a: unknown[]) => unknown, target, args);
        };
      },
    }) as Database;
    const activities = verificationActivities(db);
    await activities.verifyRigChange({ workspaceId, changeId }).catch(() => undefined);

    expect(restarted).toBe(true);
    const change = await getRigChange(client.db, workspaceId, changeId);
    expect(change?.status).toBe("verifying");
    expect(change?.verification).toMatchObject({ attempt: 2, finishedAt: null, error: null });
    const failures = await shared.admin`
      select 1 from audit_events
      where action = 'rig.verification.failed' and metadata->>'changeId' = ${changeId}`;
    expect(failures).toHaveLength(0);

    // The run that owns the change does record its own result.
    await activities.verifyRigChange({ workspaceId, changeId }).catch(() => undefined);
    expect((await getRigChange(client.db, workspaceId, changeId))?.status).toBe("failed");
  }, 60_000);

  // The older run stalls before it takes the change, and wakes up once a newer
  // one owns it: a new attempt, or the same attempt started again.
  test.each([
    { newer: "attempt", newerAttempt: 2 },
    { newer: "start of the same attempt", newerAttempt: 1 },
  ])(
    "a run that stalled cannot take the change from a newer $newer",
    async ({ newerAttempt }) => {
      const { workspaceId, changeId } = await proposedChange();
      const open = async () =>
        await beginRigChangeVerificationAttempt(client.db, workspaceId, changeId, {
          startedAt: new Date().toISOString(),
        });
      await open();
      if (newerAttempt === 2) {
        await updateRigChangeStatus(client.db, workspaceId, changeId, { status: "failed" });
        await open();
      }
      const scheduledAt = Date.now();
      const newerRunId = crypto.randomUUID();
      await beginRigChangeVerificationAttempt(client.db, workspaceId, changeId, {
        startedAt: new Date().toISOString(),
        allowAlreadyVerifying: true,
        runId: newerRunId,
        runAttempt: newerAttempt,
        runScheduledAtMs: scheduledAt,
      });
      const run = async (attempt: number, nowMs: number) =>
        await runInOrchestratorActivityContext(
          createOrchestratorActivityExecution(
            {
              activityId: "verify",
              activityType: "verifyRigChange",
              taskQueue: "test",
              workflowId: `rig-verification-change-${changeId}-attempt-${attempt}`,
              workflowRunId: "pg:test",
              workflowType: "rigVerificationWorkflow",
            },
            { heartbeat: () => undefined, nowMs: () => nowMs },
          ),
          () => verificationActivities(client.db).verifyRigChange({ workspaceId, changeId }),
        ).catch(() => undefined);

      await run(1, scheduledAt - 60_000);
      const change = await getRigChange(client.db, workspaceId, changeId);
      expect(change?.status).toBe("verifying");
      expect(change?.verification).toMatchObject({
        attempt: newerAttempt,
        runId: newerRunId,
        finishedAt: null,
      });
      const events = await shared.admin`
        select 1 from audit_events where metadata->>'changeId' = ${changeId}
          and action like 'rig.verification.%'`;
      expect(events).toHaveLength(0);
      // The newer run's result is still accepted.
      expect(
        await updateRigChangeStatus(client.db, workspaceId, changeId, {
          status: "failed",
          expectedRun: { attempt: newerAttempt, runId: newerRunId },
        }),
      ).toMatchObject({ status: "failed" });

      // A run started after it, even for the same attempt, may take the change.
      await run(newerAttempt, scheduledAt + 60_000);
      const later = await getRigChange(client.db, workspaceId, changeId);
      expect(later?.verification?.runId).not.toBe(newerRunId);
      expect(later?.verification?.runScheduledAtMs).toBe(scheduledAt + 60_000);
    },
    60_000,
  );
});
