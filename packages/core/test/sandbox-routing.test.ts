import { describe, expect, test } from "bun:test";
import {
  directRetainedProcessBackgroundCommand,
  directRetainedProcessMatchesBackend,
  retainedProcessBackgroundSettlement,
} from "../src/sandbox/routing";
import {
  managedSessionGroupBackend,
  managedSessionGroupOs,
  sessionGroupMachinePresentation,
} from "../src/sandbox/runtime-settings";

describe("managed session-group backend", () => {
  test("uses the deployment provider only for an explicit machine-home fallback", () => {
    expect(managedSessionGroupBackend("modal", "selfhosted")).toBe("modal");
    expect(managedSessionGroupBackend("local", "modal")).toBe("modal");
    expect(managedSessionGroupBackend("modal", "none")).toBeNull();
    expect(managedSessionGroupBackend("none", "selfhosted")).toBeNull();
    expect(managedSessionGroupBackend("selfhosted", "selfhosted")).toBeNull();
    expect(managedSessionGroupOs("selfhosted", "macos")).toBe("linux");
    expect(managedSessionGroupOs("modal", "windows")).toBe("windows");
  });

  test("a session stored on the removed OpenSandbox backend continues on the deployment's backend", () => {
    expect(managedSessionGroupBackend("compute", "opensandbox")).toBe("compute");
    expect(managedSessionGroupBackend("docker", "opensandbox")).toBe("docker");
    // A deployment without a managed backend has no box for it, as for a
    // machine-home session.
    expect(managedSessionGroupBackend("selfhosted", "opensandbox")).toBeNull();
    expect(managedSessionGroupBackend("none", "opensandbox")).toBeNull();
    // Never a removed backend, whatever a hand-built caller passes.
    expect(managedSessionGroupBackend("opensandbox", "selfhosted")).toBeNull();
  });

  test("names the session box after its real provider", () => {
    expect(sessionGroupMachinePresentation("local")).toEqual({
      name: "this computer",
      kind: "local",
    });
    expect(sessionGroupMachinePresentation("docker")).toEqual({
      name: "Docker",
      kind: "docker",
    });
    expect(sessionGroupMachinePresentation("modal")).toEqual({
      name: "Modal",
      kind: "modal",
    });
  });
});

describe("API-direct retained-process route identity", () => {
  test("keeps inline filesystem processes and transfer jobs out of session background commands", () => {
    expect(
      directRetainedProcessBackgroundCommand(
        { id: "inline-process" },
        "exec",
        "synchronous_filesystem",
      ),
    ).toBeUndefined();
    expect(
      directRetainedProcessBackgroundCommand({ id: "transfer-job" }, "exec", "workspace_transfer"),
    ).toBeUndefined();

    expect(directRetainedProcessBackgroundCommand({ id: "visible-process" }, "exec")).toEqual({
      commandId: "visible-process",
      command: "exec",
    });
  });

  test("accepts the default active pointer without misclassifying it as a home route", () => {
    const process = { id: "process-id", providerSessionId: 7 };
    const backend = {
      session: {},
      sandboxId: null,
      kind: "modal",
      leaseEpoch: 3,
      providerInstanceId: "modal-instance",
      activeEpoch: 0,
    };

    expect(
      directRetainedProcessMatchesBackend(
        {
          providerSessionId: 7,
          providerBackend: "modal",
          providerInstanceId: "modal-instance",
          leaseEpoch: 3,
          routeKind: "active",
          routeTargetId: null,
          routeEpoch: 0,
        },
        process,
        backend,
      ),
    ).toBe(true);

    expect(
      directRetainedProcessMatchesBackend(
        {
          providerSessionId: 7,
          providerBackend: "modal",
          providerInstanceId: "modal-instance",
          leaseEpoch: 3,
          routeKind: "home",
          routeTargetId: null,
          routeEpoch: 0,
        },
        process,
        backend,
      ),
    ).toBe(false);
  });

  test("matches a local process, whose route carries the SDK's name for the backend", () => {
    const matches = (providerBackend: string, kind: string) =>
      directRetainedProcessMatchesBackend(
        {
          providerSessionId: 7,
          providerBackend,
          providerInstanceId: "/tmp/box",
          leaseEpoch: 1,
          routeKind: "active",
          routeTargetId: null,
          routeEpoch: 0,
        },
        { id: "process-id", providerSessionId: 7 },
        {
          session: {},
          sandboxId: null,
          kind,
          leaseEpoch: 1,
          providerInstanceId: "/tmp/box",
          activeEpoch: 0,
        },
      );
    expect(matches("local", "unix_local")).toBe(true);
    expect(matches("docker", "unix_local")).toBe(false);
    expect(matches("local", "unknown_backend")).toBe(false);
  });

  test("propagates the first durable terminal reason to background-command settlement", () => {
    expect(
      retainedProcessBackgroundSettlement(
        {
          state: "lost",
          exitCode: null,
          settlementReason: "provider_instance_not_found",
        },
        {
          outcome: "lost",
          exitCode: null,
          reason: "provider_session_lost_banner",
        },
      ),
    ).toEqual({
      outcome: "lost",
      exitCode: null,
      reason: "provider_instance_not_found",
    });
  });

  test("rejects an impossible active process returned from terminal settlement", () => {
    expect(() =>
      retainedProcessBackgroundSettlement(
        { state: "active", exitCode: null, settlementReason: null },
        {
          outcome: "lost",
          exitCode: null,
          reason: "provider_session_lost_banner",
        },
      ),
    ).toThrow("active durable process");
  });
});
