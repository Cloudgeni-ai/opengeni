import { describe, expect, test } from "bun:test";
import {
  runOrganizationRetentionSweep,
  type OrganizationRetentionSweepPorts,
} from "../src/sweep-organization-retention";

const organizationId = "00000000-0000-4000-8000-000000000001";
const firstMembershipId = "00000000-0000-4000-8000-000000000002";
const secondMembershipId = "00000000-0000-4000-8000-000000000003";
const firstOperationId = "00000000-0000-4000-8000-000000000004";
const secondOperationId = "00000000-0000-4000-8000-000000000005";
const firstObjectId = "00000000-0000-4000-8000-000000000006";
const secondObjectId = "00000000-0000-4000-8000-000000000007";
const now = "2026-08-16T00:00:00.000Z";
const objectBucket = "retention-test";
/** For a deletion that takes one step, where nothing runs. */
const oneStep = {
  endSandboxes: async () => {
    throw new Error("not reached");
  },
  pause: async () => {
    throw new Error("not reached");
  },
};

describe("organization retention operator", () => {
  test("isolates a failed membership and continues the bounded batch", async () => {
    const claims = [firstMembershipId, secondMembershipId];
    const operations = [firstOperationId, secondOperationId];
    const exclusions: string[][] = [];
    const failed: string[] = [];
    const deleted: string[] = [];
    const listed = new Set<string>();
    const ports: OrganizationRetentionSweepPorts = {
      ...oneStep,
      preview: async () => [],
      newOperationId: () => operations.shift()!,
      claim: async (input) => {
        exclusions.push([...input.excludedMembershipIds]);
        const membershipId = claims.shift();
        return membershipId
          ? {
              organizationId,
              membershipId,
              operationId: input.operationId,
              retentionUntil: now,
              claimExpiresAt: now,
              personalWorkspaceId: null,
              objectCount: 1,
              deletedObjectCount: 0,
            }
          : null;
      },
      listObjects: async ({ membershipId }) => {
        if (listed.has(membershipId)) return [];
        listed.add(membershipId);
        return [
          {
            objectKind: "file",
            sourceId: membershipId === firstMembershipId ? firstObjectId : secondObjectId,
            objectBucket,
            objectKey: `retention/${membershipId}`,
          },
        ];
      },
      deleteObject: async ({ objectKey }) => {
        if (objectKey.endsWith(firstMembershipId)) throw new Error("provider unavailable");
        deleted.push(objectKey);
      },
      recordObjectDeleted: async () => true,
      finalizeDatabase: async ({ membershipId, operationId }) => ({
        organizationId,
        membershipId,
        operationId,
        outcome: "cleanup_pending",
        objectBucket,
        objectCount: 1,
        deletedResources: { personalWorkspaces: 1 },
        databaseFinalizedAt: now,
      }),
      complete: async ({ membershipId, operationId }) => ({
        organizationId,
        membershipId,
        operationId,
        outcome: "completed",
        deletedResources: { personalWorkspaces: 1 },
        completedAt: now,
      }),
      fail: async ({ membershipId }) => {
        failed.push(membershipId);
        return true;
      },
    };

    const result = await runOrganizationRetentionSweep(
      { organizationId, limit: 2, dryRun: false, objectBucket },
      ports,
    );
    expect(result).toMatchObject({
      dryRun: false,
      completed: [{ membershipId: secondMembershipId }],
      failed: [{ membershipId: firstMembershipId, reasonCode: "operator_execution_failed" }],
    });
    expect(exclusions).toEqual([[], [firstMembershipId]]);
    expect(failed).toEqual([firstMembershipId]);
    expect(deleted).toEqual([`retention/${secondMembershipId}`]);
  });

  test("says what a deletion left behind, and only then", async () => {
    const left = 'retention deletion left: {"connections": 2}';
    const raised = (constraint: string, message: string) =>
      new Error("Failed query", {
        cause: Object.assign(new Error(message), { code: "55000", constraint_name: constraint }),
      });
    const reported: string[] = [];
    const run = async (failure: Error) =>
      await runOrganizationRetentionSweep(
        { organizationId, limit: 1, dryRun: false, objectBucket },
        {
          ...oneStep,
          preview: async () => [],
          newOperationId: () => firstOperationId,
          claim: async ({ operationId }) => ({
            organizationId,
            membershipId: firstMembershipId,
            operationId,
            retentionUntil: now,
            claimExpiresAt: now,
            personalWorkspaceId: null,
            objectCount: 0,
            deletedObjectCount: 0,
          }),
          finalizeDatabase: async () => {
            throw failure;
          },
          listObjects: async () => [],
          deleteObject: async () => undefined,
          recordObjectDeleted: async () => true,
          complete: async () => {
            throw new Error("not reached");
          },
          fail: async ({ reasonCode }) => {
            reported.push(reasonCode);
            return true;
          },
        },
      );
    expect(await run(raised("retention_deletion_incomplete", left))).toEqual({
      dryRun: false,
      organizationId,
      completed: [],
      failed: [
        {
          membershipId: firstMembershipId,
          operationId: firstOperationId,
          reasonCode: "retention_deletion_incomplete",
          detail: left,
        },
      ],
    });
    expect(await run(raised("another_constraint", "a row's own data"))).toMatchObject({
      failed: [
        {
          reasonCode: "operator_execution_failed",
          detail: "database constraint: another_constraint",
        },
      ],
    });
    expect(
      JSON.stringify(await run(raised("another_constraint", "a row's own data"))),
    ).not.toContain("own data");
    expect(reported).toEqual([
      "retention_deletion_incomplete",
      "operator_execution_failed",
      "operator_execution_failed",
    ]);
  });

  test("takes the rows in steps, and waits for what still runs but not for ever", async () => {
    const group = { workspaceId: firstObjectId, sandboxGroupId: secondObjectId };
    const progress = (taken: Record<string, number>, busy: Record<string, number>) => ({
      organizationId,
      membershipId: firstMembershipId,
      operationId: firstOperationId,
      outcome: "in_progress" as const,
      taken,
      left: 0,
      busy,
      busyGroups: busy.chats ? [group] : [],
    });
    const finished = {
      organizationId,
      membershipId: firstMembershipId,
      operationId: firstOperationId,
      outcome: "cleanup_pending" as const,
      objectBucket,
      objectCount: 0,
      deletedResources: { chats: 3 },
      databaseFinalizedAt: now,
    };
    const run = async (steps: (ReturnType<typeof progress> | typeof finished)[]) => {
      const seen = { ended: 0, pauses: [] as number[], reason: "" };
      const result = await runOrganizationRetentionSweep(
        { organizationId, limit: 1, dryRun: false, objectBucket },
        {
          preview: async () => [],
          newOperationId: () => firstOperationId,
          claim: async ({ operationId }) => ({
            organizationId,
            membershipId: firstMembershipId,
            operationId,
            retentionUntil: now,
            claimExpiresAt: now,
            personalWorkspaceId: null,
            objectCount: 0,
            deletedObjectCount: 0,
          }),
          // The last one is the answer from then on.
          finalizeDatabase: async () => (steps.length > 1 ? steps.shift()! : steps[0]!),
          endSandboxes: async ({ groups }) => {
            expect(groups).toEqual([group]);
            seen.ended += 1;
          },
          pause: async (milliseconds) => void seen.pauses.push(milliseconds),
          listObjects: async () => [],
          deleteObject: async () => undefined,
          recordObjectDeleted: async () => true,
          complete: async () => ({
            organizationId,
            membershipId: firstMembershipId,
            operationId: firstOperationId,
            outcome: "completed",
            deletedResources: { chats: 3 },
            completedAt: now,
          }),
          fail: async ({ reasonCode }) => {
            seen.reason = reasonCode;
            return true;
          },
        },
      );
      return { result, ...seen };
    };

    const done = await run([
      progress({ chats: 2 }, { chats: 1 }),
      progress({}, { chats: 1 }),
      progress({ chats: 1 }, {}),
      finished,
    ]);
    expect(done).toMatchObject({
      result: { completed: [{ deletedResources: { chats: 3 } }], failed: [] },
      ended: 2,
      pauses: [250, 5_000, 250],
      reason: "",
    });

    const stuck = await run([progress({ chats: 2 }, {}), progress({}, { chats: 1 })]);
    expect(stuck).toMatchObject({
      result: {
        completed: [],
        failed: [{ reasonCode: "retention_content_in_use", detail: 'still in use: {"chats":1}' }],
      },
      reason: "retention_content_in_use",
    });
    // Two minutes, in which nothing went.
    expect(stuck.pauses.slice(1).reduce((sum, pause) => sum + pause, 0)).toBe(115_000);
  });

  test("dry-run previews without acquiring or deleting", async () => {
    let claimed = false;
    const result = await runOrganizationRetentionSweep(
      { organizationId, limit: 1, dryRun: true },
      {
        ...oneStep,
        preview: async () => [
          {
            membershipId: firstMembershipId,
            retentionUntil: now,
            personalWorkspaceId: null,
            resourceCount: 0,
            objectCount: 0,
          },
        ],
        newOperationId: () => firstOperationId,
        claim: async () => {
          claimed = true;
          return null;
        },
        listObjects: async () => [],
        deleteObject: async () => undefined,
        recordObjectDeleted: async () => true,
        finalizeDatabase: async () => {
          throw new Error("not reached");
        },
        complete: async () => {
          throw new Error("not reached");
        },
        fail: async () => true,
      },
    );
    expect(result).toMatchObject({
      dryRun: true,
      candidates: [{ membershipId: firstMembershipId }],
    });
    expect(claimed).toBe(false);
  });

  test("retries only unfinished object obligations after a partial provider failure", async () => {
    const remaining = new Set([firstObjectId, secondObjectId]);
    const deleted: string[] = [];
    let invocation = 0;
    let failedOnce = false;
    const ports: OrganizationRetentionSweepPorts = {
      ...oneStep,
      preview: async () => [],
      newOperationId: () => (invocation++ === 0 ? firstOperationId : secondOperationId),
      claim: async ({ operationId }) => ({
        organizationId,
        membershipId: firstMembershipId,
        operationId,
        retentionUntil: now,
        claimExpiresAt: now,
        personalWorkspaceId: null,
        objectCount: 2,
        deletedObjectCount: 2 - remaining.size,
      }),
      finalizeDatabase: async ({ operationId }) => ({
        organizationId,
        membershipId: firstMembershipId,
        operationId,
        outcome: "cleanup_pending",
        objectBucket,
        objectCount: 2,
        deletedResources: { personalWorkspaces: 1 },
        databaseFinalizedAt: now,
      }),
      listObjects: async () =>
        [...remaining].map((sourceId) => ({
          objectKind: "file" as const,
          sourceId,
          objectBucket,
          objectKey: `retention/${sourceId}`,
        })),
      deleteObject: async ({ objectKey }) => {
        if (objectKey.endsWith(secondObjectId) && !failedOnce) {
          failedOnce = true;
          throw new Error("transient storage failure");
        }
        deleted.push(objectKey);
      },
      recordObjectDeleted: async ({ sourceId }) => remaining.delete(sourceId),
      complete: async ({ operationId }) => ({
        organizationId,
        membershipId: firstMembershipId,
        operationId,
        outcome: "completed",
        deletedResources: { personalWorkspaces: 1, externalObjects: 2 },
        completedAt: now,
      }),
      fail: async () => true,
    };

    const first = await runOrganizationRetentionSweep(
      { organizationId, limit: 1, dryRun: false, objectBucket },
      ports,
    );
    expect(first).toMatchObject({ dryRun: false, completed: [], failed: [{}] });
    expect(remaining).toEqual(new Set([secondObjectId]));
    const second = await runOrganizationRetentionSweep(
      { organizationId, limit: 1, dryRun: false, objectBucket },
      ports,
    );
    expect(second).toMatchObject({ dryRun: false, completed: [{}], failed: [] });
    expect(remaining.size).toBe(0);
    expect(deleted).toEqual([`retention/${firstObjectId}`, `retention/${secondObjectId}`]);
  });

  test("refuses a resumed cleanup under a changed configured bucket", async () => {
    const frozenBucket = "retention-original";
    const changedBucket = "retention-reconfigured";
    const deleted: Array<{ objectBucket: string; objectKey: string }> = [];
    let invocation = 0;
    const ports: OrganizationRetentionSweepPorts = {
      ...oneStep,
      preview: async () => [],
      newOperationId: () => (invocation++ === 0 ? firstOperationId : secondOperationId),
      claim: async ({ operationId }) => ({
        organizationId,
        membershipId: firstMembershipId,
        operationId,
        retentionUntil: now,
        claimExpiresAt: now,
        personalWorkspaceId: null,
        objectCount: 1,
        deletedObjectCount: 0,
      }),
      finalizeDatabase: async ({ operationId, objectBucket: configuredBucket }) => {
        if (configuredBucket !== frozenBucket) throw new Error("bucket changed");
        return {
          organizationId,
          membershipId: firstMembershipId,
          operationId,
          outcome: "cleanup_pending",
          objectBucket: frozenBucket,
          objectCount: 1,
          deletedResources: { personalWorkspaces: 1 },
          databaseFinalizedAt: now,
        };
      },
      listObjects: async () => [
        {
          objectKind: "file",
          sourceId: firstObjectId,
          objectBucket: frozenBucket,
          objectKey: `retention/${firstObjectId}`,
        },
      ],
      deleteObject: async (object) => {
        deleted.push(object);
        throw new Error("first provider attempt failed");
      },
      recordObjectDeleted: async () => true,
      complete: async () => {
        throw new Error("not reached");
      },
      fail: async () => true,
    };

    await runOrganizationRetentionSweep(
      { organizationId, limit: 1, dryRun: false, objectBucket: frozenBucket },
      ports,
    );
    expect(deleted).toEqual([
      { objectBucket: frozenBucket, objectKey: `retention/${firstObjectId}` },
    ]);
    await runOrganizationRetentionSweep(
      { organizationId, limit: 1, dryRun: false, objectBucket: changedBucket },
      ports,
    );
    expect(deleted).toHaveLength(1);
  });
});
