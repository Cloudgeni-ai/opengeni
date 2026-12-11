/* ----------------------------------------------------------------------------
   M9 component tests: the Machines dashboard + enrollment flow render against
   seed view-model data; every state-matrix cell renders (online / reconnecting /
   offline / consent_required / display_unavailable / enrolling / shared-in-use /
   empty); the connection-status pill maps correctly; the swap affordance gates;
   the consent screen's whole-machine + screen-control toggle render.
   -------------------------------------------------------------------------- */
import { describe, expect, test } from "bun:test";
import { actRun, registerDom, renderComponent, flush } from "./render-hook";
import { MachineCard } from "../src/components/machine-card";
import { MachineDetail } from "../src/components/machines/machine-detail";
import { MachinesDashboard } from "../src/components/machines-dashboard";
import { MachineMetrics } from "../src/components/machine-metrics";
import { ConnectionStatusPill, MachineStatusPill } from "../src/components/machine-status-pill";
import { MachineDockBar, SharedMachineDisclosure } from "../src/components/machine-dock-bar";
import { EnrollmentConsent } from "../src/components/enrollment-consent";
import { EnrollmentDeviceFlow } from "../src/components/enrollment-device-flow";
import {
  connectionStatusForState,
  type MachineState,
  type MachineView,
  type MetricSample,
} from "../src/types/machines";

registerDom();

const GiB = 1024 * 1024 * 1024;
const idle: MetricSample = {
  cpuPct: 7,
  load1: 0.2,
  load5: 0.18,
  load15: 0.15,
  memUsedBytes: 3 * GiB,
  memTotalBytes: 16 * GiB,
  diskUsedBytes: 80 * GiB,
  diskTotalBytes: 512 * GiB,
  gpuUtilPct: null,
  gpuMemBytes: null,
  runQueue: 0,
  sampledAt: "2026-06-26T09:14:00.000Z",
};
const contended: MetricSample = {
  ...idle,
  cpuPct: 96,
  load1: 9.4,
  memUsedBytes: 15 * GiB,
  gpuUtilPct: 88,
  gpuMemBytes: 22 * GiB,
  runQueue: 5,
};

function machine(
  overrides: Partial<MachineView> & Pick<MachineView, "sandboxId" | "state">,
): MachineView {
  return {
    enrollmentId: "enr-" + overrides.sandboxId,
    name: "test-machine",
    kind: "selfhosted",
    workspaceGeneration: null,
    archiveGeneration: null,
    archiveComplete: false,
    active: false,
    isSessionGroup: false,
    os: "linux",
    arch: "x86_64",
    hasDisplay: true,
    allowScreenControl: true,
    sharedSessionCount: 1,
    lastSeenAt: "2026-06-26T09:15:00.000Z",
    connectionAuthority: {
      state: "active",
      generation: 1,
      supersededCount: 0,
      leaseExpiresAt: "2026-06-26T09:16:00.000Z",
      duplicateRunnerDeniedCount: 0,
      duplicateRunnerDeniedAt: null,
    },
    runtime: null,
    metrics: idle,
    ...overrides,
    scope: overrides.scope ?? "workspace",
    generation: overrides.generation ?? 1,
    operationPolicy: overrides.operationPolicy ?? null,
  };
}

function runtimeWith(
  overrides: Pick<
    NonNullable<MachineView["runtime"]>,
    "installedVersion" | "desiredVersion" | "versionState" | "update"
  >,
): NonNullable<MachineView["runtime"]> {
  return {
    binarySha256: "ab".repeat(32),
    updateChannel: "stable",
    macPermissions: null,
    capabilities: {
      exec: true,
      filesystem: true,
      git: true,
      pty: true,
      desktop: true,
      credentialRenew: false,
      screenControl: false,
      opStream: true,
      browserBridge: true,
      operationResourcePolicy: true,
      operationCpuQuota: true,
      transactionalFsWrite: true,
    },
    ...overrides,
  };
}

function failedUpdate(
  targetVersion: string,
  errorCode: string,
): NonNullable<NonNullable<MachineView["runtime"]>["update"]> {
  return {
    operationId: "00000000-0000-4000-8000-000000000002",
    status: "failed",
    targetVersion,
    expectedBinarySha256: null,
    errorCode,
    retryable: true,
    rolledBack: false,
    requestedAt: "2026-06-26T09:00:00.000Z",
    updatedAt: "2026-06-26T09:00:05.000Z",
    completedAt: "2026-06-26T09:00:05.000Z",
  };
}

const ALL_STATES: MachineState[] = [
  "online",
  "reconnecting",
  "offline",
  "consent_required",
  "display_unavailable",
  "enrolling",
];

describe("connectionStatusForState", () => {
  test("maps every state onto a connection pill value", () => {
    expect(connectionStatusForState("online")).toBe("online");
    expect(connectionStatusForState("consent_required")).toBe("online");
    expect(connectionStatusForState("display_unavailable")).toBe("online");
    expect(connectionStatusForState("reconnecting")).toBe("reconnecting");
    expect(connectionStatusForState("enrolling")).toBe("reconnecting");
    expect(connectionStatusForState("offline")).toBe("offline");
  });
});

describe("ConnectionStatusPill", () => {
  test("renders the three connection states with their labels", async () => {
    for (const [status, label] of [
      ["online", "Online"],
      ["reconnecting", "Reconnecting"],
      ["offline", "Offline"],
    ] as const) {
      const r = await renderComponent(<ConnectionStatusPill status={status} />);
      await flush();
      const pill = r.container.querySelector(`[data-connection-status="${status}"]`);
      expect(pill).not.toBeNull();
      expect(r.container.textContent).toContain(label);
      await r.unmount();
    }
  });
});

describe("MachineStatusPill — state matrix", () => {
  test("every state renders without crashing and carries its data attr", async () => {
    for (const state of ALL_STATES) {
      const r = await renderComponent(<MachineStatusPill state={state} />);
      await flush();
      expect(r.container.querySelector(`[data-machine-state="${state}"]`)).not.toBeNull();
      await r.unmount();
    }
  });

  test("consent_required / display_unavailable / enrolling carry a state badge", async () => {
    for (const [state, label] of [
      ["consent_required", "Consent required"],
      ["display_unavailable", "No screen"],
      ["enrolling", "Enrolling"],
    ] as const) {
      const r = await renderComponent(<MachineStatusPill state={state} />);
      await flush();
      expect(r.container.querySelector(`[data-state-badge="${state}"]`)).not.toBeNull();
      expect(r.container.textContent).toContain(label);
      await r.unmount();
    }
  });

  test("shared lease (>1) renders a Shared chip", async () => {
    const r = await renderComponent(<MachineStatusPill state="online" sharedSessionCount={3} />);
    await flush();
    expect(r.container.querySelector("[data-shared-chip]")).not.toBeNull();
    expect(r.container.textContent).toContain("Shared · 3");
    await r.unmount();
  });
});

describe("MachineMetrics", () => {
  test("renders cpu/mem/disk meters from a sample", async () => {
    const r = await renderComponent(<MachineMetrics metrics={idle} />);
    await flush();
    expect(r.container.querySelector("[data-machine-metrics]")).not.toBeNull();
    expect(r.container.querySelector('[data-metric="cpu"]')).not.toBeNull();
    expect(r.container.querySelector('[data-metric="memory"]')).not.toBeNull();
    expect(r.container.querySelector('[data-metric="disk"]')).not.toBeNull();
    await r.unmount();
  });

  test("GPU meter only renders when gpuUtilPct is present", async () => {
    const without = await renderComponent(<MachineMetrics metrics={idle} />);
    await flush();
    expect(without.container.querySelector('[data-metric="gpu"]')).toBeNull();
    await without.unmount();

    const withGpu = await renderComponent(<MachineMetrics metrics={contended} />);
    await flush();
    expect(withGpu.container.querySelector('[data-metric="gpu"]')).not.toBeNull();
    await withGpu.unmount();
  });

  test("load average and run queue show only at full density", async () => {
    const compact = await renderComponent(<MachineMetrics metrics={contended} />);
    await flush();
    expect(compact.container.querySelector('[data-metric="load"]')).toBeNull();
    expect(compact.container.querySelector('[data-metric="runqueue"]')).toBeNull();
    await compact.unmount();

    const full = await renderComponent(<MachineMetrics metrics={contended} density="full" />);
    await flush();
    expect(full.container.querySelector('[data-metric="load"]')).not.toBeNull();
    expect(full.container.querySelector('[data-metric="runqueue"]')).not.toBeNull();
    await full.unmount();
  });

  test("null metrics shows the empty placeholder", async () => {
    const r = await renderComponent(<MachineMetrics metrics={null} />);
    await flush();
    expect(r.container.querySelector("[data-metrics-empty]")).not.toBeNull();
    await r.unmount();
  });
});

describe("MachineCard — attach/swap affordance", () => {
  test("distinguishes personal, workspace, and organization machine scope", async () => {
    for (const [scope, label] of [
      ["user", "Only me"],
      ["workspace", "Workspace"],
      ["organization", "Organization"],
    ] as const) {
      const r = await renderComponent(
        <MachineCard machine={machine({ sandboxId: `scope-${scope}`, state: "online", scope })} />,
      );
      await flush();
      expect(r.container.querySelector(`[data-machine-scope="${scope}"]`)?.textContent).toBe(label);
      await r.unmount();
    }
  });

  test("an outdated agent shows exact build truth and one-click update without opening detail", async () => {
    const updated: MachineView[] = [];
    const opened: MachineView[] = [];
    const m = machine({
      sandboxId: "sh-outdated",
      state: "online",
      runtime: {
        installedVersion: "0.1.15",
        binarySha256: "ab".repeat(32),
        updateChannel: "stable",
        desiredVersion: "0.1.16",
        versionState: "outdated",
        macPermissions: null,
        capabilities: {
          exec: true,
          filesystem: true,
          git: true,
          pty: true,
          desktop: true,
          credentialRenew: false,
          screenControl: false,
          opStream: true,
          browserBridge: true,
          operationResourcePolicy: true,
          operationCpuQuota: true,
          transactionalFsWrite: false,
        },
        update: null,
      },
    });
    const r = await renderComponent(
      <MachineCard
        machine={m}
        onUpdateAgent={(value) => updated.push(value)}
        onOpenDetail={(value) => opened.push(value)}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("Agent v0.1.15");
    expect(r.container.textContent).toContain("v0.1.16 available");
    const button = r.container.querySelector("[data-update-agent]") as HTMLButtonElement;
    button.click();
    await flush();
    expect(updated.map((value) => value.sandboxId)).toEqual(["sh-outdated"]);
    expect(opened).toEqual([]);
    await r.unmount();
  });

  test("legacy Mac app explains the installer requirement without offering an unsafe update", async () => {
    const m = machine({
      sandboxId: "legacy-mac",
      state: "online",
      os: "macos",
      runtime: {
        installedVersion: "0.1.28",
        binarySha256: "ab".repeat(32),
        updateChannel: "stable",
        desiredVersion: "0.1.29",
        versionState: "outdated",
        updateBlockedReason: "Use the official Mac installer to preserve the signed app.",
        macPermissions: null,
        capabilities: {
          exec: true,
          filesystem: true,
          git: true,
          pty: true,
          desktop: true,
          credentialRenew: false,
          screenControl: false,
          opStream: true,
          browserBridge: true,
          operationResourcePolicy: true,
          operationCpuQuota: true,
          transactionalFsWrite: true,
        },
        update: null,
      },
    });
    const r = await renderComponent(
      <MachineCard
        machine={m}
        onUpdateAgent={() => {
          throw Error("must not dispatch");
        }}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("official Mac installer");
    expect(r.container.querySelector("[data-update-agent]")).toBeNull();
    await r.unmount();
  });

  test("a draining update is truthful and cannot be started twice", async () => {
    const m = machine({
      sandboxId: "sh-updating",
      state: "online",
      runtime: {
        installedVersion: "0.1.15",
        binarySha256: "ab".repeat(32),
        updateChannel: "stable",
        desiredVersion: "0.1.16",
        versionState: "updating",
        macPermissions: null,
        capabilities: {
          exec: true,
          filesystem: true,
          git: true,
          pty: true,
          desktop: true,
          credentialRenew: false,
          screenControl: false,
          opStream: true,
          browserBridge: true,
          operationResourcePolicy: true,
          operationCpuQuota: true,
          transactionalFsWrite: false,
        },
        update: {
          operationId: "00000000-0000-4000-8000-000000000001",
          status: "waiting_for_idle",
          targetVersion: "0.1.16",
          expectedBinarySha256: null,
          errorCode: null,
          retryable: false,
          rolledBack: false,
          requestedAt: "2026-08-13T12:00:00.000Z",
          updatedAt: "2026-08-13T12:00:01.000Z",
          completedAt: null,
        },
      },
    });
    const r = await renderComponent(
      <MachineCard
        machine={m}
        onUpdateAgent={() => {}}
        now={Date.parse("2026-08-13T12:01:00.000Z")}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("Updates to v0.1.16 when current work finishes");
    expect(r.container.querySelector("[data-update-agent]")).toBeNull();
    await r.unmount();
  });

  test("an unconfirmed dispatch becomes safely redeliverable with the same operation", async () => {
    const retried: MachineView[] = [];
    const m = machine({
      sandboxId: "sh-awaiting-confirmation",
      state: "online",
      runtime: {
        installedVersion: "0.1.15",
        binarySha256: "ab".repeat(32),
        updateChannel: "stable",
        desiredVersion: "0.1.16",
        versionState: "updating",
        macPermissions: null,
        capabilities: {
          exec: true,
          filesystem: true,
          git: true,
          pty: true,
          desktop: true,
          credentialRenew: false,
          screenControl: false,
          opStream: true,
          browserBridge: true,
          operationResourcePolicy: true,
          operationCpuQuota: true,
          transactionalFsWrite: false,
        },
        update: {
          operationId: "00000000-0000-4000-8000-000000000001",
          status: "requested",
          targetVersion: "0.1.16",
          expectedBinarySha256: null,
          errorCode: null,
          retryable: false,
          rolledBack: false,
          requestedAt: "2026-08-13T12:00:00.000Z",
          updatedAt: "2026-08-13T12:00:00.000Z",
          completedAt: null,
        },
      },
    });
    const r = await renderComponent(
      <MachineCard
        machine={m}
        now={new Date("2026-08-13T12:00:31.000Z").getTime()}
        onUpdateAgent={(value) => retried.push(value)}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("hasn't confirmed the update to v0.1.16");
    const button = r.container.querySelector("[data-update-agent]") as HTMLButtonElement;
    expect(button.textContent).toContain("Send again");
    button.click();
    await flush();
    expect(retried.map((value) => value.sandboxId)).toEqual(["sh-awaiting-confirmation"]);
    await r.unmount();
  });

  test("an online, inactive machine shows an Attach button", async () => {
    const attached: MachineView[] = [];
    const m = machine({ sandboxId: "sh-a", state: "online" });
    const r = await renderComponent(<MachineCard machine={m} onAttach={(x) => attached.push(x)} />);
    await flush();
    const btn = r.container.querySelector("[data-attach]") as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    btn!.click();
    await flush();
    expect(attached.length).toBe(1);
    expect(attached[0]?.sandboxId).toBe("sh-a");
    await r.unmount();
  });

  test("the active machine shows an Active marker and NO attach button", async () => {
    const m = machine({ sandboxId: "sh-active", state: "online", active: true });
    const r = await renderComponent(<MachineCard machine={m} onAttach={() => {}} />);
    await flush();
    expect(r.container.querySelector("[data-active-marker]")).not.toBeNull();
    expect(r.container.querySelector("[data-attach]")).toBeNull();
    await r.unmount();
  });

  test("an offline machine is not attachable", async () => {
    const m = machine({ sandboxId: "sh-off", state: "offline", metrics: null });
    const r = await renderComponent(<MachineCard machine={m} onAttach={() => {}} />);
    await flush();
    expect(r.container.querySelector("[data-attach]")).toBeNull();
    await r.unmount();
  });

  test("a shared machine renders the shared disclosure", async () => {
    const m = machine({ sandboxId: "sh-shared", state: "online", sharedSessionCount: 2 });
    const r = await renderComponent(<MachineCard machine={m} onAttach={() => {}} />);
    await flush();
    expect(r.container.querySelector("[data-shared-disclosure]")).not.toBeNull();
    expect(r.container.textContent).toContain("2\u00a0sessions are on this machine");
    await r.unmount();
  });

  test("a competing runner kept out right now is a calm heads-up on the card", async () => {
    const m = machine({
      sandboxId: "sh-conflict",
      state: "online",
      metrics: { ...idle, sampledAt: "2026-06-26T09:15:38.000Z" },
      connectionAuthority: {
        state: "active",
        generation: 3,
        supersededCount: 2,
        leaseExpiresAt: "2026-06-26T09:16:00.000Z",
        duplicateRunnerDeniedCount: 1,
        duplicateRunnerDeniedAt: "2026-06-26T09:15:30.000Z",
      },
    });
    const r = await renderComponent(
      <MachineCard machine={m} now={new Date("2026-06-26T09:15:40.000Z").getTime()} />,
    );
    await flush();
    expect(r.container.querySelector("[data-runner-conflict]")).not.toBeNull();
    expect(r.container.textContent).toContain("second copy of the agent");
    expect(r.container.textContent).toContain("Healthy");
    await r.unmount();
  });

  test("a competing runner refused days ago is not shown on the card", async () => {
    const m = machine({
      sandboxId: "sh-old-conflict",
      state: "online",
      connectionAuthority: {
        state: "active",
        generation: 4,
        supersededCount: 3,
        leaseExpiresAt: "2026-06-26T09:16:00.000Z",
        duplicateRunnerDeniedCount: 8,
        duplicateRunnerDeniedAt: "2026-06-23T09:15:30.000Z",
      },
    });
    const r = await renderComponent(
      <MachineCard machine={m} now={new Date("2026-06-26T09:15:40.000Z").getTime()} />,
    );
    await flush();
    expect(r.container.querySelector("[data-runner-conflict]")).toBeNull();
    await r.unmount();
  });

  test("an update postponed by busy work reads as postponed, not failed", async () => {
    const m = machine({
      sandboxId: "sh-postponed",
      state: "online",
      runtime: runtimeWith({
        installedVersion: "0.1.53",
        desiredVersion: "0.1.54",
        versionState: "outdated",
        update: failedUpdate("0.1.54", "update_busy_work"),
      }),
    });
    const r = await renderComponent(<MachineCard machine={m} onUpdateAgent={() => {}} />);
    await flush();
    expect(r.container.textContent).toContain("postponed while the machine was busy");
    expect(r.container.textContent).not.toContain("failed");
    expect(
      r.container.querySelector("[data-agent-status]")?.getAttribute("data-agent-status"),
    ).toBe("waiting");
    expect(r.container.querySelector("[data-update-agent]")?.textContent).toBe("Update now");
    await r.unmount();
  });

  test("an automatic update postponed because browsers would close says so", async () => {
    const m = machine({
      sandboxId: "sh-browsers",
      state: "online",
      runtime: runtimeWith({
        installedVersion: "0.1.57",
        desiredVersion: "0.1.58",
        versionState: "outdated",
        update: failedUpdate("0.1.58", "update_busy_browsers"),
      }),
    });
    const r = await renderComponent(<MachineCard machine={m} onUpdateAgent={() => {}} />);
    await flush();
    expect(r.container.textContent).toContain(
      "Update to v0.1.58 postponed: open browsers would close",
    );
    expect(r.container.textContent).toContain("Updating now closes them.");
    expect(r.container.textContent).not.toContain("failed");
    expect(r.container.querySelector("[data-update-agent]")?.textContent).toBe("Update now");
    await r.unmount();
  });

  test("a failed update to the version already installed is not a failure", async () => {
    const m = machine({
      sandboxId: "sh-noop",
      state: "online",
      runtime: runtimeWith({
        installedVersion: "0.1.54",
        desiredVersion: "0.1.54",
        // An older server still reports the moot failure; the card must not.
        versionState: "update_failed",
        update: failedUpdate("0.1.54", "update_busy_work"),
      }),
    });
    const r = await renderComponent(<MachineCard machine={m} onUpdateAgent={() => {}} />);
    await flush();
    expect(r.container.textContent).toContain("Up to date");
    expect(r.container.textContent).not.toContain("failed");
    expect(r.container.querySelector("[data-update-agent]")).toBeNull();
    await r.unmount();
  });

  test("a real update failure says so and offers a retry only when it can help", async () => {
    const retryable = machine({
      sandboxId: "sh-failed",
      state: "online",
      runtime: runtimeWith({
        installedVersion: "0.1.53",
        desiredVersion: "0.1.54",
        versionState: "update_failed",
        update: failedUpdate("0.1.54", "agent_offline"),
      }),
    });
    const r = await renderComponent(<MachineCard machine={retryable} onUpdateAgent={() => {}} />);
    await flush();
    expect(r.container.textContent).toContain("Update to v0.1.54 failed");
    expect(r.container.textContent).toContain("the machine was offline");
    expect(r.container.querySelector("[data-update-agent]")?.textContent).toBe("Try again");
    await r.unmount();

    const final = machine({
      sandboxId: "sh-failed-final",
      state: "online",
      runtime: runtimeWith({
        installedVersion: "0.1.53",
        desiredVersion: "0.1.54",
        versionState: "update_failed",
        update: { ...failedUpdate("0.1.54", "signature_invalid"), retryable: false },
      }),
    });
    const f = await renderComponent(<MachineCard machine={final} onUpdateAgent={() => {}} />);
    await flush();
    expect(f.container.querySelector("[data-update-agent]")).toBeNull();
    await f.unmount();
  });
});

describe("MachineDetail — agent and connection", () => {
  test("an organization machine says where it works; admins open the picker from it", async () => {
    const opened: MachineView[] = [];
    const org = machine({ sandboxId: "sh-org-reach", state: "online", scope: "organization" });
    const editable = await renderComponent(
      <MachineDetail
        machine={org}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        reachSummary="2 workspaces"
        onChangeReach={(changed) => opened.push(changed)}
      />,
    );
    await flush();
    const row = editable.container.querySelector("[data-machine-reach]") as HTMLElement;
    expect(row.tagName).toBe("BUTTON");
    expect(row.textContent).toContain("Available in");
    expect(row.textContent).toContain("2 workspaces");
    expect(row.getAttribute("aria-label")).toBe("Where test-machine is available: 2 workspaces");
    row.click();
    expect(opened.map((changed) => changed.sandboxId)).toEqual(["sh-org-reach"]);
    await editable.unmount();

    // Members see where it works, read-only; a workspace machine has no such row.
    const readOnly = await renderComponent(
      <MachineDetail
        machine={org}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        reachSummary="2 workspaces"
      />,
    );
    await flush();
    expect(readOnly.container.querySelector("[data-machine-reach]")?.tagName).toBe("DIV");
    await readOnly.unmount();
    const own = await renderComponent(
      <MachineDetail
        machine={machine({ sandboxId: "sh-ws-reach", state: "online" })}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        reachSummary="2 workspaces"
        onChangeReach={() => {}}
      />,
    );
    await flush();
    expect(own.container.querySelector("[data-machine-reach]")).toBeNull();
    await own.unmount();
  });

  test("describes the connection plainly and keeps old refusals as quiet history", async () => {
    const m = machine({
      sandboxId: "sh-authority-detail",
      state: "online",
      connectionAuthority: {
        state: "active",
        generation: 4,
        supersededCount: 3,
        leaseExpiresAt: "2026-06-26T09:16:00.000Z",
        duplicateRunnerDeniedCount: 8,
        duplicateRunnerDeniedAt: "2026-06-23T09:15:30.000Z",
      },
    });
    const r = await renderComponent(
      <MachineDetail
        machine={m}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        now={new Date("2026-06-26T09:15:40.000Z").getTime()}
      />,
    );
    await flush();
    expect(r.container.querySelector('[data-connection-authority="active"]')).not.toBeNull();
    expect(r.container.textContent).toContain("Agent connected");
    expect(r.container.textContent).toContain("Reconnected 3\u00a0times since setup");
    expect(r.container.querySelector('[data-runner-conflict="past"]')?.textContent).toContain(
      "Kept out 8\u00a0extra copies of the agent",
    );
    expect(r.container.querySelector('[data-runner-conflict="active"]')).toBeNull();
    expect(r.container.textContent).not.toContain("generation");
    await r.unmount();
  });

  test("shows a live competing runner and the agent update with its action", async () => {
    const updated: MachineView[] = [];
    const m = machine({
      sandboxId: "sh-detail-live",
      state: "online",
      connectionAuthority: {
        state: "active",
        generation: 2,
        supersededCount: 1,
        leaseExpiresAt: "2026-06-26T09:16:00.000Z",
        duplicateRunnerDeniedCount: 2,
        duplicateRunnerDeniedAt: "2026-06-26T09:15:30.000Z",
      },
      runtime: runtimeWith({
        installedVersion: "0.1.53",
        desiredVersion: "0.1.54",
        versionState: "outdated",
        update: null,
      }),
    });
    const r = await renderComponent(
      <MachineDetail
        machine={m}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        onUpdateAgent={(value) => updated.push(value)}
        now={new Date("2026-06-26T09:15:40.000Z").getTime()}
      />,
    );
    await flush();
    expect(r.container.querySelector('[data-runner-conflict="active"]')).not.toBeNull();
    expect(r.container.textContent).toContain("Agent v0.1.53");
    expect(r.container.textContent).toContain("v0.1.54 available");
    (r.container.querySelector("[data-update-agent]") as HTMLButtonElement).click();
    await flush();
    expect(updated.map((value) => value.sandboxId)).toEqual(["sh-detail-live"]);
    await r.unmount();
  });

  test("shows configured policy incompatibility and saves with the current revision", async () => {
    const requests: unknown[] = [];
    const m = machine({
      sandboxId: "policy-machine",
      state: "online",
      operationPolicy: {
        memoryMaxBytes: 1_073_741_824,
        memoryHighBytes: 805_306_368,
        cpuMaxMillicores: 1_500,
        revision: 4,
        updatedAt: "2026-08-14T10:00:00.000Z",
      },
      runtime: {
        installedVersion: "0.1.15",
        binarySha256: "ab".repeat(32),
        updateChannel: "stable",
        desiredVersion: "0.1.16",
        versionState: "outdated",
        macPermissions: null,
        capabilities: {
          exec: true,
          filesystem: true,
          git: true,
          pty: true,
          desktop: true,
          credentialRenew: false,
          screenControl: false,
          opStream: true,
          browserBridge: true,
          operationResourcePolicy: false,
          operationCpuQuota: false,
          transactionalFsWrite: false,
        },
        update: null,
      },
    });
    const r = await renderComponent(
      <MachineDetail
        machine={m}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        onUpdateOperationPolicy={async (_machine, request) => requests.push(request)}
      />,
    );
    await flush();
    expect(r.container.textContent).toContain("Command execution fails closed");
    (
      r.container.querySelector(
        '[data-machine-operation-policy] button[type="submit"]',
      ) as HTMLButtonElement
    ).click();
    await flush();
    expect(requests).toEqual([
      {
        memoryMaxBytes: 1_073_741_824,
        memoryHighBytes: 805_306_368,
        cpuMaxMillicores: 1_500,
        expectedRevision: 4,
      },
    ]);
    await r.unmount();
  });

  test("surfaces an asynchronous policy-save failure", async () => {
    const m = machine({
      sandboxId: "policy-save-failure",
      state: "online",
      operationPolicy: {
        memoryMaxBytes: null,
        memoryHighBytes: null,
        cpuMaxMillicores: null,
        revision: 2,
        updatedAt: null,
      },
    });
    const r = await renderComponent(
      <MachineDetail
        machine={m}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        onUpdateOperationPolicy={async () => {
          throw new Error("policy revision changed");
        }}
      />,
    );
    await flush();
    (
      r.container.querySelector(
        '[data-machine-operation-policy] button[type="submit"]',
      ) as HTMLButtonElement
    ).click();
    await flush();
    expect(
      r.container.querySelector('[data-machine-operation-policy] [role="alert"]')?.textContent,
    ).toBe("policy revision changed");
    await r.unmount();
  });

  test("gates only the configured policy subset", async () => {
    const m = machine({
      sandboxId: "memory-only-policy",
      state: "online",
      operationPolicy: {
        memoryMaxBytes: 1_073_741_824,
        memoryHighBytes: null,
        cpuMaxMillicores: null,
        revision: 1,
        updatedAt: null,
      },
      runtime: {
        installedVersion: "0.1.16",
        binarySha256: "ab".repeat(32),
        updateChannel: "stable",
        desiredVersion: "0.1.16",
        versionState: "current",
        macPermissions: null,
        capabilities: {
          exec: true,
          filesystem: true,
          git: true,
          pty: true,
          desktop: true,
          credentialRenew: false,
          screenControl: false,
          opStream: true,
          browserBridge: true,
          operationResourcePolicy: true,
          operationCpuQuota: false,
          transactionalFsWrite: false,
        },
        update: null,
      },
    });
    const r = await renderComponent(
      <MachineDetail
        machine={m}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        onUpdateOperationPolicy={async () => {}}
      />,
    );
    await flush();
    expect(r.container.textContent).not.toContain("Command execution fails closed");
    await r.unmount();
  });

  test("your own machine says where it works right under who can use it", async () => {
    const m = machine({ sandboxId: "sh-own", state: "online", scope: "user" });
    const r = await renderComponent(
      <MachineDetail
        machine={m}
        series={[]}
        window="1h"
        onWindowChange={() => {}}
        whereItWorks={<section data-where-it-works>Where it works</section>}
      />,
    );
    await flush();
    const audience = r.container.querySelector('[data-machine-audience="user"]');
    expect(audience?.nextElementSibling?.hasAttribute("data-where-it-works")).toBe(true);
    await r.unmount();
  });
});

describe("MachinesDashboard", () => {
  test("empty state renders the connect CTA", async () => {
    let enrolled = false;
    const r = await renderComponent(
      <MachinesDashboard machines={[]} onEnroll={() => (enrolled = true)} />,
    );
    await flush();
    expect(r.container.querySelector("[data-machines-empty]")).not.toBeNull();
    const cta = r.container.querySelector("[data-enroll-cta]") as HTMLButtonElement | null;
    expect(cta).not.toBeNull();
    expect(cta?.textContent).toContain("Connect a machine");
    cta!.click();
    await flush();
    expect(enrolled).toBe(true);
    await r.unmount();
  });

  test("renders a grid of machines with the active marker on the active sandbox", async () => {
    const machines = [
      machine({ sandboxId: "modal-box", state: "online", kind: "modal", isSessionGroup: true }),
      machine({ sandboxId: "sh-1", state: "online" }),
      machine({ sandboxId: "sh-2", state: "reconnecting" }),
    ];
    const r = await renderComponent(
      <MachinesDashboard machines={machines} activeSandboxId="modal-box" onAttach={() => {}} />,
    );
    await flush();
    expect(r.container.querySelector("[data-machines-grid]")).not.toBeNull();
    expect(r.container.querySelectorAll("[data-machine-card]").length).toBe(3);
    const activeCard = r.container.querySelector('[data-machine-card="modal-box"]');
    expect(activeCard?.getAttribute("data-active")).toBe("true");
    await r.unmount();
  });

  test("renders a load error", async () => {
    const r = await renderComponent(
      <MachinesDashboard machines={[]} error={new Error("nats down")} />,
    );
    await flush();
    expect(r.container.querySelector("[data-machines-error]")).not.toBeNull();
    expect(r.container.textContent).toContain("nats down");
    await r.unmount();
  });
});

describe("MachineDockBar + SharedMachineDisclosure (dock parity)", () => {
  test("the dock bar surfaces the active machine + connection pill", async () => {
    const r = await renderComponent(
      <MachineDockBar name="dev-desktop" kind="selfhosted" state="online" />,
    );
    await flush();
    expect(r.container.querySelector("[data-machine-dock-bar]")).not.toBeNull();
    expect(r.container.textContent).toContain("dev-desktop");
    expect(r.container.querySelector('[data-connection-status="online"]')).not.toBeNull();
    await r.unmount();
  });

  test("shared disclosure names the other sessions", async () => {
    const r = await renderComponent(<SharedMachineDisclosure sharedSessionCount={3} />);
    await flush();
    expect(r.container.querySelector("[data-shared-disclosure]")).not.toBeNull();
    expect(r.container.textContent).toContain("2\u00a0other sessions are on this machine");
    await r.unmount();
  });
});

describe("EnrollmentConsent — loud whole-machine consent", () => {
  const display = {
    machineName: "dev-desktop",
    os: "linux",
    arch: "x86_64",
    canOfferDisplay: true,
    requestsScreenControl: true,
  };
  const headless = {
    machineName: "ci-runner",
    os: "linux",
    arch: "x86_64",
    canOfferDisplay: false,
    requestsScreenControl: false,
  };

  test("review phase renders the consent + the screen-control toggle (display machine)", async () => {
    const r = await renderComponent(
      <EnrollmentConsent
        userCode="WXYZ-4821"
        machine={display}
        onApprove={() => {}}
        onDeny={() => {}}
      />,
    );
    await flush();
    expect(r.container.querySelector("[data-enrollment-consent]")).not.toBeNull();
    expect(r.container.textContent).toContain("whole machine");
    expect(r.container.querySelector("[data-screen-control-toggle]")).not.toBeNull();
    expect(r.container.querySelector("[data-approve]")).not.toBeNull();
    expect(r.container.textContent).toContain("WXYZ-4821");
    await r.unmount();
  });

  test("a headless machine hides the screen-control toggle", async () => {
    const r = await renderComponent(
      <EnrollmentConsent userCode="A" machine={headless} onApprove={() => {}} onDeny={() => {}} />,
    );
    await flush();
    expect(r.container.querySelector("[data-screen-control-toggle]")).toBeNull();
    await r.unmount();
  });

  test("approve submits the user scope by default with the screen-control consent", async () => {
    const got: Array<[boolean, string]> = [];
    const r = await renderComponent(
      <EnrollmentConsent
        userCode="A"
        machine={display}
        onApprove={(screenControl, scope) => got.push([screenControl, scope])}
        onDeny={() => {}}
      />,
    );
    await flush();
    (r.container.querySelector("[data-approve]") as HTMLButtonElement).click();
    await flush();
    // The toggle defaults to requestsScreenControl (true) for a display machine.
    expect(got).toEqual([[true, "user"]]);
    await r.unmount();
  });

  test("scope choices are explicit and organization publication is admin-gated", async () => {
    const got: string[] = [];
    const r = await renderComponent(
      <EnrollmentConsent
        userCode="A"
        machine={display}
        onApprove={(_screenControl, scope) => got.push(scope)}
      />,
    );
    await flush();
    expect(
      (r.container.querySelector('[data-enrollment-scope="user"] input') as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(
      (
        r.container.querySelector(
          '[data-enrollment-scope="organization"] input',
        ) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    expect(r.container.textContent).toContain("organization admin required");
    await actRun(() =>
      (
        r.container.querySelector('[data-enrollment-scope="workspace"] input') as HTMLInputElement
      ).click(),
    );
    (r.container.querySelector("[data-approve]") as HTMLButtonElement).click();
    await flush();
    expect(got).toEqual(["workspace"]);
    await r.unmount();

    const admin = await renderComponent(
      <EnrollmentConsent
        userCode="A"
        machine={display}
        allowOrganizationScope
        onApprove={(_screenControl, scope) => got.push(scope)}
      />,
    );
    await flush();
    const organization = admin.container.querySelector(
      '[data-enrollment-scope="organization"] input',
    ) as HTMLInputElement;
    expect(organization.disabled).toBe(false);
    await actRun(() => organization.click());
    (admin.container.querySelector("[data-approve]") as HTMLButtonElement).click();
    await flush();
    expect(got).toEqual(["workspace", "organization"]);
    expect(admin.container.textContent).toContain("Members of this organization");
    await admin.unmount();

    const member = await renderComponent(
      <EnrollmentConsent
        userCode="A"
        machine={display}
        allowWorkspaceScope={false}
        onApprove={(_screenControl, scope) => got.push(scope)}
      />,
    );
    await flush();
    const workspace = member.container.querySelector(
      '[data-enrollment-scope="workspace"] input',
    ) as HTMLInputElement;
    expect(workspace.disabled).toBe(true);
    expect(member.container.textContent).toContain("workspace admin required");
    await actRun(() => workspace.click());
    (member.container.querySelector("[data-approve]") as HTMLButtonElement).click();
    await flush();
    expect(got).toEqual(["workspace", "organization", "user"]);
    await member.unmount();
  });

  test("scope copy truthfully follows the selected audience", async () => {
    const r = await renderComponent(
      <EnrollmentConsent userCode="A" machine={headless} onApprove={() => {}} />,
    );
    await flush();
    expect(r.container.textContent).toContain("Only you can use this machine");
    await actRun(() =>
      (
        r.container.querySelector('[data-enrollment-scope="workspace"] input') as HTMLInputElement
      ).click(),
    );
    await flush();
    expect(r.container.textContent).toContain("Everyone with access to this workspace");
    await r.unmount();
  });

  test("approved / denied / error phases render their result panels", async () => {
    for (const [phase, marker] of [
      ["approved", "ok"],
      ["denied", "muted"],
      ["error", "danger"],
    ] as const) {
      const r = await renderComponent(
        <EnrollmentConsent userCode="A" machine={display} phase={phase} />,
      );
      await flush();
      expect(r.container.querySelector(`[data-enrollment-result="${marker}"]`)).not.toBeNull();
      await r.unmount();
    }
  });
});

describe("EnrollmentDeviceFlow", () => {
  test("shows the user code + verification URI", async () => {
    let copied = false;
    const r = await renderComponent(
      <EnrollmentDeviceFlow
        userCode="WXYZ-4821"
        verificationUri="https://get.opengeni.ai/device"
        installCommand="curl -fsSL https://get.opengeni.ai/install.sh | sh"
        onCopyCode={() => (copied = true)}
      />,
    );
    await flush();
    expect(r.container.querySelector("[data-enrollment-device-flow]")).not.toBeNull();
    expect(r.container.querySelector("[data-user-code]")?.textContent).toContain("WXYZ-4821");
    expect(r.container.textContent).toContain("get.opengeni.ai/device");
    (r.container.querySelector("[data-copy-code]") as HTMLButtonElement).click();
    await flush();
    expect(copied).toBe(true);
    await r.unmount();
  });
});
