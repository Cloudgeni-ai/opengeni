import { describe, expect, test } from "bun:test";
import {
  describeAgentConnection,
  describeAgentRuntime,
  runnerConflict,
  RUNNER_CONFLICT_ACTIVE_MS,
} from "../src/components/machines/machine-status";
import type { MachineView } from "../src/types/machines";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

type Runtime = NonNullable<MachineView["runtime"]>;
type Update = NonNullable<Runtime["update"]>;

const NOW = new Date("2026-10-13T12:00:00.000Z").getTime();

function runtime(overrides: Partial<Runtime>): Runtime {
  return {
    installedVersion: "0.1.53",
    binarySha256: null,
    updateChannel: "stable",
    desiredVersion: "0.1.54",
    versionState: "outdated",
    capabilities: {
      exec: true,
      filesystem: true,
      git: true,
      pty: true,
      desktop: false,
      opStream: true,
      browserBridge: false,
      operationResourcePolicy: false,
      operationCpuQuota: false,
      transactionalFsWrite: false,
      credentialRenew: false,
      screenControl: null,
    },
    update: null,
    macPermissions: null,
    ...overrides,
  };
}

function update(overrides: Partial<Update>): Update {
  return {
    operationId: "00000000-0000-4000-8000-000000000003",
    status: "failed",
    targetVersion: "0.1.54",
    expectedBinarySha256: null,
    errorCode: null,
    retryable: true,
    rolledBack: false,
    requestedAt: "2026-10-13T11:59:00.000Z",
    updatedAt: "2026-10-13T11:59:30.000Z",
    completedAt: null,
    ...overrides,
  };
}

describe("describeAgentRuntime", () => {
  test("an offline hold is historical and overlapping machine counters are not added", () => {
    const status = describeAgentRuntime(
      englishText,
      runtime({
        update: update({
          status: "waiting_for_idle",
          requestedAt: new Date(NOW - 17 * 3600_000).toISOString(),
          updatedAt: new Date(NOW - 2 * 3600_000).toISOString(),
          blockers: [
            { kind: "native_request", count: 1 },
            { kind: "native_heavy_running", count: 1 },
          ],
        }),
      }),
      NOW,
      false,
    );
    expect(status.tone).toBe("muted");
    expect(status.status).toContain("not connected");
    expect(status.note).toContain("2h ago");
    expect(status.note).toContain("overlapping counters): 1");
    expect(status.note).not.toContain("; ");
    expect(status.action).toBeNull();
  });
  test("a long hold names the reported work without exposing private owners or interrupting it", () => {
    const status = describeAgentRuntime(
      englishText,
      runtime({
        versionState: "updating",
        update: update({
          status: "waiting_for_idle",
          requestedAt: new Date(NOW - 17 * 60 * 60_000).toISOString(),
          updatedAt: new Date(NOW - 60_000).toISOString(),
          errorCode: "update_busy_interactions",
          blockers: [{ kind: "browser_action", count: 1 }],
        }),
      }),
      NOW,
    );
    expect(status.tone).toBe("attention");
    expect(status.status).toContain("17h");
    expect(status.note).toContain("Browser action");
    expect(status.note).not.toContain("session ");
    expect(status.note).toContain("Last reported");
    expect(status.note).toContain("Nothing will be stopped");
    expect(status.action).toBeNull();
  });

  test("old ambiguous busy-work receipts do not invent a command or session culprit", () => {
    const status = describeAgentRuntime(
      englishText,
      runtime({
        versionState: "updating",
        update: update({ status: "waiting_for_idle", errorCode: "update_busy_work" }),
      }),
      NOW,
    );
    expect(status.note).toContain("does not identify it");
    expect(status.note).not.toContain("command");
  });

  test("lost cleanup explains the cause and recovery without hiding the retry", () => {
    for (const errorCode of ["update_cleanup_unconfirmed", "update_state_unavailable"]) {
      const status = describeAgentRuntime(
        englishText,
        runtime({
          update: update({ errorCode }),
        }),
        NOW,
      );
      expect(status.note).toContain("agent log");
      expect(status.note).toContain("active commands");
      expect(status.note).toContain("restart the agent service");
      expect(status.action?.kind).toBe("retry");
      expect(status.note).not.toContain("update_cleanup_unconfirmed");
    }
  });
  test("waiting for idle promises the update truthfully, with no action", () => {
    const status = describeAgentRuntime(
      englishText,
      runtime({ versionState: "updating", update: update({ status: "waiting_for_idle" }) }),
      NOW,
    );
    expect(status.status).toBe("Updates to v0.1.54 when current work finishes");
    expect(status.action).toBeNull();
  });

  test("a rolled-back update says the current version was kept", () => {
    const status = describeAgentRuntime(
      englishText,
      runtime({
        versionState: "update_failed",
        update: update({ rolledBack: true, errorCode: "health_check_failed" }),
      }),
      NOW,
    );
    expect(status.status).toContain("so the current version was kept");
    expect(status.note).toBe("Reason: health check failed.");
    expect(status.tone).toBe("attention");
  });

  test("a blocked update explains why and offers nothing it cannot do", () => {
    const status = describeAgentRuntime(
      englishText,
      runtime({
        updateBlockedReason: "Use the installer first.",
        update: update({ errorCode: "update_busy_work" }),
      }),
      NOW,
    );
    expect(status.note).toBe("Use the installer first.");
    expect(status.action).toBeNull();
  });

  test("a beta agent on the latest build is up to date", () => {
    const status = describeAgentRuntime(
      englishText,
      runtime({ installedVersion: "0.1.54", versionState: "current", updateChannel: "beta" }),
      NOW,
    );
    expect(status.status).toBe("Up to date · beta");
    expect(status.tone).toBe("ok");
  });
});

describe("runnerConflict and describeAgentConnection", () => {
  const authority = {
    state: "active" as const,
    generation: 4,
    supersededCount: 3,
    leaseExpiresAt: null,
    duplicateRunnerDeniedCount: 8,
    duplicateRunnerDeniedAt: new Date(NOW - RUNNER_CONFLICT_ACTIVE_MS - 1).toISOString(),
  };

  test("a refusal older than the retry window is history", () => {
    expect(runnerConflict(authority, NOW)?.active).toBe(false);
    expect(
      runnerConflict(
        { ...authority, duplicateRunnerDeniedAt: new Date(NOW - 5_000).toISOString() },
        NOW,
      )?.active,
    ).toBe(true);
    expect(runnerConflict({ ...authority, duplicateRunnerDeniedCount: 0 }, NOW)).toBeNull();
  });

  test("the connection reads in plain words", () => {
    expect(describeAgentConnection(englishText, authority)).toEqual({
      label: "Agent connected",
      detail: "Reconnected 3\u00a0times since setup",
    });
    expect(
      describeAgentConnection(englishText, { ...authority, state: "expired", supersededCount: 0 }),
    ).toEqual({
      label: "Agent connection lapsed",
      detail: expect.stringContaining("opengeni-agent connections"),
    });
  });

  test("expired credentials have actionable status, but stale diagnostics never override a live connection", () => {
    expect(
      describeAgentConnection(englishText, {
        ...authority,
        state: "expired",
        authenticationError: "credentials_expired",
      }),
    ).toEqual({
      label: "Agent credentials expired",
      detail: expect.stringContaining("reconnection is required"),
    });
    expect(
      describeAgentConnection(englishText, {
        ...authority,
        authenticationError: "credentials_expired",
      }).label,
    ).toBe("Agent connected");
  });
});
