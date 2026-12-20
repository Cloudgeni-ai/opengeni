import { expect, test } from "bun:test";
import { createOpenGeniText } from "@opengeni/react/messages";
import type { MachineView } from "@opengeni/sdk";
import {
  defaultRunsOn,
  runsOnAttention,
  runsOnFromDraftOptions,
  runsOnMenu,
  runsOnRequest,
} from "./runs-on";

const t = createOpenGeniText();

const machine = (overrides: Partial<MachineView> & { sandboxId: string }): MachineView =>
  ({
    enrollmentId: `enrollment-${overrides.sandboxId}`,
    scope: "user",
    generation: 1,
    name: overrides.sandboxId,
    kind: "selfhosted",
    state: "online",
    active: false,
    isSessionGroup: false,
    workspaceGeneration: null,
    archiveGeneration: null,
    archiveComplete: false,
    os: "linux",
    arch: "x64",
    hasDisplay: false,
    allowScreenControl: false,
    sharedSessionCount: 0,
    lastSeenAt: null,
    runtime: null,
    operationPolicy: null,
    metrics: null,
    ...overrides,
  }) as MachineView;

// A headless Linux server, a locked Mac, a computer without screen consent
// and a computer that really is offline.
const machines = [
  machine({ sandboxId: "server", name: "build-server", state: "display_unavailable" }),
  machine({
    sandboxId: "laptop",
    name: "laptop",
    os: "macos",
    hasDisplay: true,
    state: "display_unavailable",
    desktopUnavailableReason: "This Mac is locked",
  }),
  machine({ sandboxId: "studio", name: "studio", state: "consent_required" }),
  machine({ sandboxId: "desktop", name: "desktop", os: "windows", state: "offline" }),
  machine({ sandboxId: "mini", name: "mini", state: "reconnecting" }),
];

test("machines that can run chats are selectable and never called offline, as on the web", () => {
  const menu = runsOnMenu(t, { machines, runsOn: null, backend: "modal" });
  expect(menu.value).toBe("Managed sandbox");
  expect(menu.rows).toEqual([
    { id: "managed", title: "Managed sandbox", on: true, disabled: false },
    { id: "server", title: "build-server", on: false, disabled: false },
    { id: "laptop", title: "laptop", on: false, disabled: false },
    { id: "studio", title: "studio", on: false, disabled: false },
    { id: "desktop", title: "desktop · Offline", on: false, disabled: true },
    { id: "mini", title: "mini · Reconnecting", on: false, disabled: true },
  ]);
});

test("two machines with one name say who can use each", () => {
  const twins = [
    machine({ sandboxId: "own", name: "build-box", scope: "user" }),
    machine({ sandboxId: "shared", name: "build-box", scope: "workspace" }),
  ];
  const titles = runsOnMenu(t, { machines: twins, runsOn: null, backend: "modal" }).rows.map(
    (row) => row.title,
  );
  expect(titles).toEqual(["Managed sandbox", "build-box · Only me", "build-box · Workspace"]);
});

test("the default machine is the starting choice: the person's own before the workspace's", () => {
  const workspaceDefault = {
    defaultExecutionTarget: { kind: "machine", targetSandboxId: "server" },
  };
  expect(defaultRunsOn(null, workspaceDefault)).toEqual({ kind: "machine", sandboxId: "server" });
  expect(defaultRunsOn({ kind: "machine", targetSandboxId: "laptop" }, workspaceDefault)).toEqual({
    kind: "machine",
    sandboxId: "laptop",
  });
  expect(defaultRunsOn({ kind: "managed" }, workspaceDefault)).toEqual({ kind: "managed" });
  expect(defaultRunsOn(null, {})).toBeNull();
  const menu = runsOnMenu(t, {
    machines,
    runsOn: defaultRunsOn(null, workspaceDefault),
    backend: "modal",
  });
  expect(menu.value).toBe("build-server");
  expect(menu.rows.filter((row) => row.on).map((row) => row.id)).toEqual(["server"]);
});

test("an explicit managed sandbox names the managed backend so no default machine applies", () => {
  expect(runsOnRequest(null, "modal")).toEqual({});
  expect(runsOnRequest({ kind: "managed" }, "modal")).toEqual({ sandboxBackend: "modal" });
  expect(runsOnRequest({ kind: "machine", sandboxId: "server" }, "modal")).toEqual({
    targetSandboxId: "server",
  });
  // Without a managed sandbox there is nothing to name.
  expect(runsOnRequest({ kind: "managed" }, "selfhosted")).toEqual({});
  expect(runsOnRequest({ kind: "managed" }, undefined)).toEqual({});
  // A saved draft reads back the same choice, on this device or the web.
  expect(runsOnFromDraftOptions({ sandboxBackend: "modal" })).toEqual({ kind: "managed" });
  expect(runsOnFromDraftOptions({ targetSandboxId: "server" })).toEqual({
    kind: "machine",
    sandboxId: "server",
  });
  expect(runsOnFromDraftOptions({ sandboxBackend: "selfhosted" })).toBeNull();
  expect(runsOnFromDraftOptions({})).toBeNull();
});

test("a chat whose machine is offline is held with a named reason, never sent elsewhere", () => {
  const offline = { kind: "machine", sandboxId: "desktop" } as const;
  expect(runsOnAttention(t, { machines, machinesLoaded: true, runsOn: offline })).toBe(
    "desktop is offline. Reconnect it, or choose another place to run this chat.",
  );
  for (const usable of ["server", "laptop", "studio"]) {
    expect(
      runsOnAttention(t, {
        machines,
        machinesLoaded: true,
        runsOn: { kind: "machine", sandboxId: usable },
      }),
    ).toBeNull();
  }
  expect(
    runsOnAttention(t, { machines, machinesLoaded: true, runsOn: { kind: "managed" } }),
  ).toBeNull();
  const gone = { kind: "machine", sandboxId: "removed" } as const;
  expect(runsOnAttention(t, { machines, machinesLoaded: true, runsOn: gone })).toBe(
    "The machine this chat runs on is no longer available. Choose another place to run this chat.",
  );
  // An unreadable machine list knows nothing about the machine: the server decides.
  expect(runsOnAttention(t, { machines: [], machinesLoaded: false, runsOn: gone })).toBeNull();
  expect(runsOnMenu(t, { machines, runsOn: gone, backend: "modal" }).value).toBe(
    "Machine unavailable",
  );
});

test("a deployment without managed sandboxes offers only machines", () => {
  const menu = runsOnMenu(t, {
    machines: machines.slice(0, 1),
    runsOn: null,
    backend: "selfhosted",
  });
  expect(menu.value).toBe("Choose a machine");
  expect(menu.rows.map((row) => row.id)).toEqual(["server"]);
  const chatOnly = runsOnMenu(t, { machines: machines.slice(0, 1), runsOn: null, backend: "none" });
  expect(chatOnly.rows[0]).toEqual({
    id: "managed",
    title: "No computer",
    on: true,
    disabled: false,
  });
});
