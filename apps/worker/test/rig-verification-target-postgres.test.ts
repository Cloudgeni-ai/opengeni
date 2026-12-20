import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDb, createWorkspace } from "@opengeni/db";
import { createObservability, createTemporalSdkLogger } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { ApplicationFailure } from "@temporalio/activity";
import {
  createRigVerificationActivities,
  RigVerificationTargetNotFoundError,
} from "../src/activities/rig-verification";

// A verification started for a version or change that is not in the workspace
// it names can neither verify nor record anything, and another attempt finds
// the same. It fails once, without retries, and the logs keep its wording.
describe("a sandbox environment verification whose target is not in its workspace", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("rig-verification-target");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  });

  test("fails once as a named, non-retryable failure whose wording is logged", async () => {
    const settings = testSettings();
    const observability = createObservability(settings, { component: "worker-control" });
    const activities = createRigVerificationActivities(
      async () => ({ settings, db: client.db, observability }) as never,
    );
    // A real workspace that does not hold the version or change, as an
    // organization rig's version is not in the workspace of a chat using it.
    const [account] =
      await shared.admin`insert into managed_accounts (name) values ('Rig verification target') returning id`;
    const workspace = await createWorkspace(client.db, {
      accountId: String(account!.id),
      name: "Chat workspace",
    });
    const versionId = crypto.randomUUID();
    const changeId = crypto.randomUUID();
    const failures = [
      await activities.verifyRigVersion({ workspaceId: workspace.id, versionId }).then(
        () => null,
        (error: unknown) => error,
      ),
      await activities.verifyRigChange({ workspaceId: workspace.id, changeId }).then(
        () => null,
        (error: unknown) => error,
      ),
    ];
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(ApplicationFailure);
      expect(failure).toMatchObject({
        type: "RigVerificationTargetNotFoundError",
        nonRetryable: true,
      });
      expect((failure as Error).cause).toBeInstanceOf(RigVerificationTargetNotFoundError);
    }
    expect((failures[0] as Error).message).toBe(
      `Sandbox Environment version not found: ${versionId}`,
    );

    const lines: string[] = [];
    const warn = console.warn;
    console.warn = (message?: unknown) => lines.push(String(message));
    try {
      const logger = createTemporalSdkLogger(
        createObservability(
          { ...settings, observabilityStructuredLogs: true },
          { component: "worker-control" },
        ),
      );
      for (const error of failures) {
        logger.warn("Activity failed", { sdkComponent: "activity", error });
      }
    } finally {
      console.warn = warn;
    }
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain(versionId);
      expect(line).not.toContain(changeId);
    }
    const [version, change] = lines.map((line) => JSON.parse(line));
    expect(version).toMatchObject({
      failureType: "RigVerificationTargetNotFoundError",
      nonRetryable: true,
      failureMessage: "Sandbox Environment version not found: <id>",
      // The hash production logs have carried for this failure, unchanged.
      failureMessageHash: "m_2b273512e6a7",
    });
    expect(change.failureMessage).toBe("Sandbox Environment change not found: <id>");
  });
});
