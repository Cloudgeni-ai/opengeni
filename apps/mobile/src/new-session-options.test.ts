import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { flush, registerDom, renderHook } from "../../../packages/react/test/render-hook";

let canCreatePrivate = true;
// The standalone Expo app has its own React installation; use the renderer's
// instance for this DOM hook test, just as Metro resolves one React on device.
// CI does not install the app's own packages, so the JSX runtime the compiled
// .tsx imports must come from the same React too.
mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);
const { act } = React;
let defaultVisibility = "private";
let capabilitiesFail = false;
let machines: unknown[] = [];
let workspaceSettings: Record<string, unknown> = {};
const client = {
  getSessionTenancyCreateCapabilities: async () => {
    if (capabilitiesFail) throw new Error("unavailable");
    return { canCreatePrivate, defaultVisibility };
  },
  listGitHubRepositories: async () => ({ repositories: [] }),
  listMachines: async () => ({ machines }),
  listChannels: async () => [],
  listCapabilities: async () => ({ items: [] }),
};
mock.module("@/account", () => ({
  useAccount: () => ({
    client,
    config: { defaultSandboxBackend: "modal" },
    workspace: { id: "machines-workspace", settings: workspaceSettings },
  }),
}));
mock.module("@/native-menu", () => ({ NativeMenu: () => null }));
mock.module("@/web-links", () => ({ openOnWeb: () => {}, webPaths: {} }));
mock.module("expo-haptics", () => ({}));
mock.module("react-native", () => ({
  Pressable: () => null,
  ScrollView: () => null,
  Text: () => null,
  View: () => null,
}));
mock.module("@opengeni/react-native/timeline", () => ({
  fontStyle: () => ({}),
  Icon: () => null,
  useNativeTimelineTheme: () => ({}),
}));
const { runsOnMenuAction, useNewSessionOptions } = await import("./new-session-options");
const { createOpenGeniText } = await import("@opengeni/react/messages");
registerDom();

test("privacy label, restored draft and create request agree with the server default", async () => {
  const view = await renderHook(() => useNewSessionOptions("workspace"), undefined);
  try {
    await flush();
    expect(view.result.current.visibility).toBe("private");
    // Unchosen: the server's own default applies.
    expect(view.result.current.visibilityChosen).toBe(false);
    expect(view.result.current.request().visibility).toBeUndefined();
    await act(async () => view.result.current.setVisibility("workspace"));
    expect(view.result.current.visibility).toBe("workspace");
    expect(view.result.current.visibilityChosen).toBe(true);
    expect(view.result.current.request().visibility).toBe("workspace");
    await act(async () => view.result.current.reset());
    expect(view.result.current.visibility).toBe("private");
    expect(view.result.current.visibilityChosen).toBe(false);
    expect(view.result.current.request().visibility).toBeUndefined();
    await act(async () => view.result.current.apply({ visibility: "workspace" }));
    expect(view.result.current.choices.visibility).toBe("workspace");
    expect(view.result.current.request().visibility).toBe("workspace");
  } finally {
    await view.unmount();
  }
});

test("a workspace without private chats cannot restore an unavailable private choice", async () => {
  canCreatePrivate = false;
  defaultVisibility = "workspace";
  const view = await renderHook(() => useNewSessionOptions("public-workspace"), undefined);
  try {
    await flush();
    await act(async () => view.result.current.apply({ visibility: "private" }));
    expect(view.result.current.visibility).toBe("workspace");
    expect(view.result.current.request().visibility).toBeUndefined();
  } finally {
    await view.unmount();
  }
});

test("a failed privacy capability read never widens a private server default", async () => {
  capabilitiesFail = true;
  const view = await renderHook(() => useNewSessionOptions("unreadable-workspace"), undefined);
  try {
    await flush();
    expect(view.result.current.ready).toBe(true);
    expect(view.result.current.request().visibility).toBeUndefined();
    await act(async () => view.result.current.setVisibility("workspace"));
    expect(view.result.current.request().visibility).toBeUndefined();
  } finally {
    capabilitiesFail = false;
    await view.unmount();
  }
});

const fleetMachine = (sandboxId: string, name: string, state: string) => ({
  sandboxId,
  enrollmentId: `enrollment-${sandboxId}`,
  scope: "user",
  name,
  kind: "selfhosted",
  state,
  isSessionGroup: false,
  os: "linux",
  hasDisplay: false,
  allowScreenControl: false,
});

test("an offline default machine holds Send until the person picks a managed sandbox or another machine", async () => {
  const t = createOpenGeniText();
  machines = [
    fleetMachine("11111111-1111-4111-8111-111111111111", "headless-box", "display_unavailable"),
    fleetMachine("22222222-2222-4222-8222-222222222222", "laptop", "offline"),
  ];
  workspaceSettings = {
    defaultExecutionTarget: {
      kind: "machine",
      targetSandboxId: "22222222-2222-4222-8222-222222222222",
    },
  };
  const view = await renderHook(() => useNewSessionOptions("machines-workspace"), undefined);
  try {
    await flush();
    const options = () => view.result.current;
    // The menu starts on the default machine, as the web composer does.
    expect(options().runsOn).toEqual({
      kind: "machine",
      sandboxId: "22222222-2222-4222-8222-222222222222",
    });
    expect(runsOnMenuAction(t, options())).toMatchObject({
      title: "Runs on · laptop",
      subactions: [
        { id: "runs-on:managed", title: "Managed sandbox", state: "off" },
        {
          id: "runs-on:11111111-1111-4111-8111-111111111111",
          title: "headless-box",
          state: "off",
          attributes: { disabled: false },
        },
        {
          id: "runs-on:22222222-2222-4222-8222-222222222222",
          title: "laptop · Offline",
          state: "on",
          attributes: { disabled: true },
        },
      ],
    });
    expect(options().runsOnAttention).toBe(
      "laptop is offline. Reconnect it, or choose another place to run this chat.",
    );
    // Nothing chosen yet: the server applies the same default.
    expect(options().request().targetSandboxId).toBeUndefined();
    expect(options().request().sandboxBackend).toBeUndefined();

    // Managed sandbox is an explicit choice that overrides the default machine.
    await act(async () => options().setRunsOn({ kind: "managed" }));
    expect(options().runsOnAttention).toBeNull();
    expect(options().request().sandboxBackend).toBe("modal");
    expect(options().request().targetSandboxId).toBeUndefined();
    expect(options().choices.runsOn).toEqual({ kind: "managed" });
    expect(runsOnMenuAction(t, options())?.title).toBe("Runs on · Managed sandbox");

    // A machine without a desktop session still runs chats.
    await act(async () =>
      options().setRunsOn({ kind: "machine", sandboxId: "11111111-1111-4111-8111-111111111111" }),
    );
    expect(options().runsOnAttention).toBeNull();
    expect(options().request().targetSandboxId).toBe("11111111-1111-4111-8111-111111111111");
    expect(options().request().sandboxBackend).toBeUndefined();
  } finally {
    machines = [];
    workspaceSettings = {};
    await view.unmount();
  }
});

test("the person's own default machine comes before the workspace default", async () => {
  machines = [
    fleetMachine("11111111-1111-4111-8111-111111111111", "headless-box", "display_unavailable"),
    fleetMachine("22222222-2222-4222-8222-222222222222", "laptop", "offline"),
  ];
  workspaceSettings = {
    defaultExecutionTarget: {
      kind: "machine",
      targetSandboxId: "22222222-2222-4222-8222-222222222222",
    },
  };
  const view = await renderHook(() => useNewSessionOptions("machines-workspace"), undefined);
  try {
    await flush();
    await act(async () =>
      view.result.current.setMemberDefault({
        kind: "machine",
        targetSandboxId: "11111111-1111-4111-8111-111111111111",
      }),
    );
    expect(view.result.current.runsOn).toEqual({
      kind: "machine",
      sandboxId: "11111111-1111-4111-8111-111111111111",
    });
    expect(view.result.current.runsOnAttention).toBeNull();
    // A restored draft that chose the managed sandbox keeps it.
    await act(async () => view.result.current.apply({ runsOn: { kind: "managed" } }));
    expect(view.result.current.request().sandboxBackend).toBe("modal");
  } finally {
    machines = [];
    workspaceSettings = {};
    await view.unmount();
  }
});
