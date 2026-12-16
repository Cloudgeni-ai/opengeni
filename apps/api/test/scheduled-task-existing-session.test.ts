import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import type {
  AccessGrant,
  ScheduledTask,
  ScheduledTaskAgentConfig,
  Session,
} from "@opengeni/contracts";
import * as db from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import {
  scheduledTaskForGrant,
  scheduledTaskRunForGrant,
  validateScheduledTaskMachineTarget,
  validateScheduledTaskTarget,
} from "@opengeni/core";

const accountId = "00000000-0000-4000-8000-000000000001";
const workspaceId = "00000000-0000-4000-8000-000000000002";
const targetSessionId = "00000000-0000-4000-8000-000000000003";
const baseConfig: ScheduledTaskAgentConfig = {
  prompt: "Continue the current work",
  resources: [],
  tools: [],
  metadata: {},
};
const manageOnly: AccessGrant = {
  accountId,
  workspaceId,
  subjectId: "subject-1",
  permissions: ["scheduled_tasks:manage", "scheduled_tasks:run"],
};
const manageAndControl: AccessGrant = {
  ...manageOnly,
  permissions: [...manageOnly.permissions, "sessions:control"],
};
const baseSession = {
  id: targetSessionId,
  accountId,
  workspaceId,
  status: "idle",
  sandboxBackend: "none",
  rigId: null,
  metadata: {},
} as Session;

function task(): ScheduledTask {
  return {
    id: "00000000-0000-4000-8000-000000000004",
    accountId,
    workspaceId,
    name: "Continue one session",
    status: "active",
    schedule: { type: "interval", everySeconds: 3600 },
    temporalScheduleId: "scheduled-task-existing-session",
    runMode: "existing_session",
    overlapPolicy: "allow_concurrent",
    agentConfig: baseConfig,
    targetSessionId,
    reusableSessionId: null,
    rigId: null,
    metadata: {},
    createdAt: "2026-08-05T00:00:00.000Z",
    updatedAt: "2026-08-05T00:00:00.000Z",
  };
}

afterEach(() => mock.restore());

describe("scheduled existing-session authorization", () => {
  test("redacts target and run session IDs without sessions:control", () => {
    expect(scheduledTaskForGrant(task(), manageOnly).targetSessionId).toBeNull();
    expect(scheduledTaskForGrant(task(), manageAndControl).targetSessionId).toBe(targetSessionId);
    expect(
      scheduledTaskRunForGrant({ sessionId: targetSessionId, status: "dispatched" }, manageOnly)
        .sessionId,
    ).toBeNull();
  });

  test("requires sessions:control before any target lookup", async () => {
    const lookup = spyOn(db, "getSession").mockResolvedValue(baseSession);
    await expect(
      validateScheduledTaskTarget({
        db: {} as never,
        grant: manageOnly,
        targetSessionId,
        runMode: "existing_session",
        rigId: null,
        agentConfig: baseConfig,
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(lookup).not.toHaveBeenCalled();
  });

  test("accepts only a revivable matching target and fails closed otherwise", async () => {
    spyOn(db, "getSessionAuthorizationFacts").mockResolvedValue({
      target: {
        sessionId: targetSessionId,
        rootSessionId: targetSessionId,
        visibility: "workspace_shared",
        ownerSubjectId: null,
        slackAccess: null,
      },
      caller: null,
    } as unknown as db.SessionAuthorizationFacts);
    const lookup = spyOn(db, "getSession").mockResolvedValue(baseSession);
    await expect(
      validateScheduledTaskTarget({
        db: {} as never,
        grant: manageAndControl,
        targetSessionId,
        runMode: "existing_session",
        rigId: null,
        agentConfig: baseConfig,
      }),
    ).resolves.toEqual(baseSession);

    lookup.mockResolvedValue(null);
    await expect(
      validateScheduledTaskTarget({
        db: {} as never,
        grant: manageAndControl,
        targetSessionId,
        runMode: "existing_session",
        rigId: null,
        agentConfig: baseConfig,
      }),
    ).rejects.toMatchObject({ status: 404 });

    lookup.mockResolvedValue({ ...baseSession, status: "cancelled" });
    await expect(
      validateScheduledTaskTarget({
        db: {} as never,
        grant: manageAndControl,
        targetSessionId,
        runMode: "existing_session",
        rigId: null,
        agentConfig: baseConfig,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const attachedSession = {
      ...baseSession,
      sandboxBackend: "selfhosted" as const,
      rigId: crypto.randomUUID(),
    };
    lookup.mockResolvedValue(attachedSession);
    await expect(
      validateScheduledTaskTarget({
        db: {} as never,
        grant: manageAndControl,
        targetSessionId,
        runMode: "existing_session",
        rigId: null,
        agentConfig: baseConfig,
      }),
    ).resolves.toEqual(attachedSession);
  });

  test("rejects goal replacement and orphaned trigger targets", async () => {
    await expect(
      validateScheduledTaskTarget({
        db: {} as never,
        grant: manageAndControl,
        targetSessionId,
        runMode: "existing_session",
        rigId: null,
        agentConfig: { ...baseConfig, goal: { text: "Replace the target goal" } },
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      validateScheduledTaskTarget({
        db: {} as never,
        grant: manageAndControl,
        targetSessionId: null,
        runMode: "existing_session",
        rigId: null,
        agentConfig: baseConfig,
        missingTargetStatus: 404,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("scheduled Connected Machine targeting", () => {
  const machineSandboxId = "00000000-0000-4000-8000-000000000005";
  const enrollmentId = "00000000-0000-4000-8000-000000000006";
  const settings = testSettings({
    sandboxBackend: "selfhosted",
    sandboxOwnershipEnabled: true,
    sandboxSelfhostedEnabled: true,
  });
  const sandbox = {
    id: machineSandboxId,
    accountId,
    workspaceId,
    kind: "selfhosted" as const,
    name: "Build machine",
    enrollmentId,
    scope: "workspace" as const,
    generation: 1,
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
  };
  const enrollment = {
    id: enrollmentId,
    accountId,
    workspaceId,
    scope: "workspace" as const,
    status: "active" as const,
    os: "linux" as const,
    workspaceRoot: "/srv/opengeni/workspaces",
  } as db.EnrollmentRecord;

  test("rejects targetless self-hosted generated sessions before database access", async () => {
    const lookup = spyOn(db, "getSandbox").mockResolvedValue(sandbox);
    await expect(
      validateScheduledTaskMachineTarget({
        settings,
        db: {} as never,
        grant: manageOnly,
        runMode: "new_session_per_run",
        agentConfig: baseConfig,
      }),
    ).rejects.toMatchObject({ status: 422 });
    expect(lookup).not.toHaveBeenCalled();
  });

  test("accepts an available workspace machine and returns its execution OS", async () => {
    spyOn(db, "getSandbox").mockResolvedValue(sandbox);
    spyOn(db, "getLiveEnrollmentConnection").mockResolvedValue(enrollment);
    await expect(
      validateScheduledTaskMachineTarget({
        settings,
        db: {} as never,
        grant: manageOnly,
        runMode: "new_session_per_run",
        agentConfig: {
          ...baseConfig,
          machineTarget: { targetSandboxId: machineSandboxId, workingDir: "repos/app" },
        },
        requireOnline: true,
      }),
    ).resolves.toEqual({
      sandboxId: machineSandboxId,
      enrollmentId,
      sandboxOs: "linux",
    });
  });

  test("a picked personal machine runs its owner's schedule whoever can see it; offline machines never run", async () => {
    const sandboxLookup = spyOn(db, "getSandbox");
    sandboxLookup.mockResolvedValue({ ...sandbox, scope: "user" });
    spyOn(db, "getEnrollment").mockResolvedValue(enrollment);
    await expect(
      validateScheduledTaskMachineTarget({
        settings,
        db: {} as never,
        grant: manageOnly,
        runMode: "new_session_per_run",
        agentConfig: {
          ...baseConfig,
          machineTarget: { targetSandboxId: machineSandboxId },
        },
      }),
    ).resolves.toEqual({ sandboxId: machineSandboxId, enrollmentId, sandboxOs: "linux" });
    // Following a workspace default that is a personal machine never counts.
    spyOn(db, "requireWorkspace").mockResolvedValue({
      settings: { defaultExecutionTarget: { kind: "machine", targetSandboxId: machineSandboxId } },
    } as never);
    await expect(
      validateScheduledTaskMachineTarget({
        settings,
        db: {} as never,
        grant: manageOnly,
        runMode: "new_session_per_run",
        agentConfig: { ...baseConfig, executionTarget: "workspace_default" },
      }),
    ).rejects.toMatchObject({ status: 422 });

    sandboxLookup.mockResolvedValue(sandbox);
    spyOn(db, "getLiveEnrollmentConnection").mockResolvedValue(null);
    await expect(
      validateScheduledTaskMachineTarget({
        settings,
        db: {} as never,
        grant: manageOnly,
        runMode: "new_session_per_run",
        agentConfig: {
          ...baseConfig,
          machineTarget: { targetSandboxId: machineSandboxId },
        },
        requireOnline: true,
      }),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe("scheduled sandbox backend", () => {
  const cloud = testSettings({
    sandboxBackend: "modal",
    modalTokenId: "test-modal-token-id",
    modalTokenSecret: "test-modal-token-secret",
  });

  test("refuses a backend the deployment does not serve before any lookup", async () => {
    const lookup = spyOn(db, "getSandbox");
    for (const runMode of ["new_session_per_run", "reusable_session"] as const) {
      for (const sandboxBackend of ["local", "docker", "compute"] as const) {
        await expect(
          validateScheduledTaskMachineTarget({
            settings: cloud,
            db: {} as never,
            grant: manageOnly,
            runMode,
            agentConfig: { ...baseConfig, sandboxBackend },
          }),
        ).rejects.toMatchObject({
          status: 422,
          message: expect.stringContaining(
            `sandboxBackend "${sandboxBackend}" is not available in this deployment`,
          ),
        });
      }
    }
    expect(lookup).not.toHaveBeenCalled();
  });

  test("a reusable schedule whose chat exists keeps that chat's placement", async () => {
    await expect(
      validateScheduledTaskMachineTarget({
        settings: cloud,
        db: {} as never,
        grant: manageOnly,
        runMode: "reusable_session",
        reusableSessionId: targetSessionId,
        agentConfig: { ...baseConfig, sandboxBackend: "local" },
      }),
    ).resolves.toBeNull();
  });

  test("keeps served backends and the omitted default", async () => {
    for (const agentConfig of [
      baseConfig,
      { ...baseConfig, sandboxBackend: "modal" as const },
      { ...baseConfig, sandboxBackend: "none" as const },
    ]) {
      await expect(
        validateScheduledTaskMachineTarget({
          settings: cloud,
          db: {} as never,
          grant: manageOnly,
          runMode: "new_session_per_run",
          agentConfig,
        }),
      ).resolves.toBeNull();
    }
  });

  test("a saved schedule on the removed OpenSandbox backend runs and edits on the current one", async () => {
    const agentConfig = { ...baseConfig, sandboxBackend: "opensandbox" as const };
    // Run now and edits that keep the saved setting: judged as the backend it runs on.
    await expect(
      validateScheduledTaskMachineTarget({
        settings: cloud,
        db: {} as never,
        grant: manageOnly,
        runMode: "new_session_per_run",
        agentConfig,
        savedSandboxBackend: "opensandbox",
        requireOnline: true,
      }),
    ).resolves.toBeNull();
    // Choosing it anew is refused with the removal message.
    for (const savedSandboxBackend of [undefined, "modal" as const]) {
      await expect(
        validateScheduledTaskMachineTarget({
          settings: cloud,
          db: {} as never,
          grant: manageOnly,
          runMode: "new_session_per_run",
          agentConfig,
          savedSandboxBackend,
        }),
      ).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining('sandboxBackend "opensandbox" was removed from Opengeni'),
      });
    }
  });
});
