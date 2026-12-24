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

  test("leaves the run that replaced it alone", async () => {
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
    // Verification sandboxes are off, so the run ends by recording a failure.
    const settings = testSettings();
    const observability = createObservability(settings, { component: "worker-control" });
    const activities = createRigVerificationActivities(
      async () => ({ settings, db, observability }) as never,
    );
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
});
