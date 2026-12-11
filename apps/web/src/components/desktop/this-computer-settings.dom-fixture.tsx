// Settings > Computer use as people see it: a missing permission is a calm
// line with one action, never red; turning the screen on asks through the
// desktop's own asking; the folders row is macOS only. Run in its own process
// by this-computer-settings.dom.test.ts (it installs a DOM and a desktop bridge).
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import type { Root } from "react-dom/client";
import type {
  DesktopComputerCapabilities,
  DesktopMeetingDetectionStatus,
  ThisComputerPermissionId,
  ThisComputerStatus,
} from "@opengeni/sdk/desktop-bridge";

let ThisComputerAgentSettings: typeof import("./this-computer-settings").ThisComputerAgentSettings;
let ThisComputerMicrophoneSettings: typeof import("./this-computer-settings").ThisComputerMicrophoneSettings;
let AppShotsSettings: typeof import("./app-shots-settings").AppShotsSettings;
let ThisComputerPermissions: typeof import("./this-computer-permissions").ThisComputerPermissions;
let createRoot: typeof import("react-dom/client").createRoot;
/** What App-shots says macOS allows. */
let appShotPermissions: { id: "screenRecording" | "accessibility"; granted: boolean }[] = [];

const permissions = (granted: Partial<Record<ThisComputerPermissionId, boolean>>) =>
  (["screenRecording", "accessibility", "inputMonitoring", "files"] as const).map((id) => ({
    id,
    granted: granted[id] ?? false,
  }));

const base: ThisComputerStatus = {
  state: "connected",
  busy: false,
  error: null,
  machineName: "Bendik's MacBook",
  enrollmentId: "enrollment-1",
  management: "app",
};

let status: ThisComputerStatus = base;
/** What the workspace lists: this computer as agents see it, and connected Chrome profiles. */
let machines: { enrollmentId: string; hasDisplay: boolean; allowScreenControl: boolean }[] = [];
let browsers: { state: string; enrollmentId: string; browserName: string; profileLabel: string }[] =
  [];
/** What the app answers when the page reads the status itself. */
let fresh: ThisComputerStatus | null = null;
let capabilities: DesktopComputerCapabilities;
let capabilitiesStatus: () => Promise<DesktopComputerCapabilities>;
let platform: "macos" | "windows" = "macos";
const updates: unknown[] = [];
let detection: DesktopMeetingDetectionStatus = {
  enabled: true,
  autoRecord: false,
  available: true,
};
const detectionUpdates: unknown[] = [];
const allowPermissions = mock((_status?: ThisComputerStatus | null) => {});
const requestPermission = mock(async (_id: ThisComputerPermissionId) => {});
const connect = mock(async () => status);

function computer() {
  return {
    status,
    acting: false,
    actionError: null,
    canDisconnect: false,
    pending: null,
    asking: null,
    refresh: () => {},
    connect,
    pause: async () => {},
    resume: async () => {},
    disconnect: async () => {},
    turnOn: async () => status,
    turnOff: async () => {},
    allowPermissions,
    requestPermission,
  };
}

beforeAll(async () => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // Read when the desktop module loads, so it's in place first.
  (window as unknown as Record<string, unknown>).opengeniDesktop = {
    version: 1,
    platform: "macos",
    productName: "Opengeni",
    capabilities: [
      "thisComputer",
      "thisComputerPermissions",
      "openExternal",
      "computerCapabilities",
      "meetingDetection",
      "appShots",
    ],
    openExternal: async () => {},
    thisComputer: {
      status: async () => fresh ?? status,
      connect: async () => status,
      pause: async () => {},
      resume: async () => {},
      requestPermission: async () => {},
      onChange: () => () => {},
    },
    computerCapabilities: {
      status: () => capabilitiesStatus(),
      update: async (change: Partial<DesktopComputerCapabilities["settings"]>) => {
        updates.push(change);
        capabilities = { ...capabilities, settings: { ...capabilities.settings, ...change } };
        return capabilities;
      },
      requestMicrophone: async () => capabilities,
      onChange: () => () => {},
    },
    appShots: {
      status: async () => ({
        settings: { enabled: true, shortcut: { kind: "modifierPair", modifier: "shift" } },
        supported: true,
        modifierPairs: ["shift"],
        permissions: appShotPermissions,
        shortcutError: null,
      }),
      update: async () => {
        throw new Error("not in this fixture");
      },
      requestPermission: async () => {},
      onCapture: () => () => {},
      onChange: () => () => {},
    },
    meetingDetection: {
      status: async () => detection,
      update: async (change: Partial<DesktopMeetingDetectionStatus>) => {
        detectionUpdates.push(change);
        detection = { ...detection, ...change };
        return detection;
      },
      setRecording: () => {},
      onRequest: () => () => {},
      onChange: () => () => {},
    },
  };
  const { defaultThisComputerLabels } = await import("@opengeni/react/this-computer");
  mock.module("@opengeni/react/app/components/desktop/this-computer", () => ({
    useDesktopThisComputer: () => ({
      workspaceId: "workspace",
      computer: computer(),
      platform,
      productName: "Opengeni",
      labels: defaultThisComputerLabels(),
      allowPermissions,
      signIn: null,
    }),
  }));
  // One client for the page's life, as the app's context gives it.
  const client = {
    listAttachedBrowsers: async () => ({ devices: browsers }),
    listMachines: async () => ({ activeSandboxId: null, activeEpoch: 0, machines }),
  };
  mock.module("@opengeni/react/app/app-context", () => ({
    useAppContext: () => ({ client }),
  }));
  ({ createRoot } = await import("react-dom/client"));
  ({ ThisComputerAgentSettings, ThisComputerMicrophoneSettings } =
    await import("./this-computer-settings"));
  ({ AppShotsSettings } = await import("./app-shots-settings"));
  ({ ThisComputerPermissions } = await import("./this-computer-permissions"));
});
afterAll(() => GlobalRegistrator.unregister());

let root: Root | null = null;
let container: HTMLElement;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  status = base;
  fresh = null;
  machines = [];
  browsers = [];
  platform = "macos";
  updates.length = 0;
  detection = { enabled: true, autoRecord: false, available: true };
  detectionUpdates.length = 0;
  allowPermissions.mockClear();
  requestPermission.mockClear();
  connect.mockClear();
  appShotPermissions = [];
});

function settings(
  settingsChange: Partial<DesktopComputerCapabilities["settings"]> = {},
): DesktopComputerCapabilities {
  return {
    settings: { screenControl: true, browserExtension: true, microphone: true, ...settingsChange },
    microphone: "granted",
    unavailable: [],
    screenControlConnected: true,
    problems: {},
  };
}

async function render(
  next: ThisComputerStatus,
  caps = settings(),
  view: () => React.ReactElement = () => <ThisComputerAgentSettings />,
) {
  status = next;
  capabilities = caps;
  capabilitiesStatus ??= async () => capabilities;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(view());
  });
  // The capabilities and Chrome reads settle.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const actions = (name: string) =>
  [...container.querySelectorAll("button, a")].filter(
    (element) => element.textContent?.trim() === name,
  );
/** Shown in red now: an unconditional danger colour, not a state variant such as aria-invalid. */
const red = () =>
  [...container.querySelectorAll("*")].filter((element) =>
    [...element.classList].some((name) => /^(text|bg|border)-(danger|destructive)\b/u.test(name)),
  );

describe("a permission macOS hasn't given", () => {
  test("is a calm line with one Open System Settings, and the folders get no second button", async () => {
    capabilitiesStatus = async () => capabilities;
    await render({ ...base, permissions: permissions({ screenRecording: true }) });
    expect(container.textContent).toContain("Not allowed yet.");
    // Input Monitoring is its own step only once Accessibility is allowed.
    expect(container.textContent).toContain("Accessibility");
    expect(container.textContent).not.toContain("Accessibility and Input Monitoring");
    expect(actions("Open System Settings")).toHaveLength(1);
    expect(actions("Allow")).toHaveLength(0);
    expect(red()).toHaveLength(0);

    await act(async () => {
      (actions("Open System Settings")[0] as HTMLElement).click();
    });
    expect(allowPermissions).toHaveBeenCalledTimes(1);
    expect(requestPermission).not.toHaveBeenCalled();
  });

  test("only the folders missing: still the one action, on the Computer use row", async () => {
    await render({
      ...base,
      permissions: permissions({
        screenRecording: true,
        accessibility: true,
        inputMonitoring: true,
      }),
    });
    expect(actions("Open System Settings")).toHaveLength(1);
    expect(actions("Allow")).toHaveLength(0);
    expect(red()).toHaveLength(0);
  });

  test("with screen control off the folders row has its own Allow", async () => {
    await render({ ...base, folders: false }, settings({ screenControl: false }));
    expect(actions("Open System Settings")).toHaveLength(0);
    expect(actions("Allow")).toHaveLength(1);
    await act(async () => {
      (actions("Allow")[0] as HTMLElement).click();
    });
    expect(requestPermission).toHaveBeenCalledWith("files");
  });

  test("red stays for real failures", async () => {
    await render({
      ...base,
      error: "The agent stopped unexpectedly.",
      permissions: permissions({ screenRecording: true }),
    });
    expect(red().length).toBeGreaterThan(0);
  });
});

describe("a computer the separately installed Opengeni Agent runs", () => {
  test("shows what is in effect in words, not switches that look off and won't move", async () => {
    machines = [{ enrollmentId: "enrollment-1", hasDisplay: true, allowScreenControl: true }];
    browsers = [
      {
        state: "connected",
        enrollmentId: "enrollment-1",
        browserName: "Chrome",
        profileLabel: "Work",
      },
    ];
    // The app didn't connect with the screen itself: the agent service did.
    await render(
      { ...base, management: "service" },
      {
        ...settings(),
        unavailable: ["screenControl", "browserExtension"],
        screenControlConnected: false,
      },
    );
    const text = container.textContent ?? "";
    expect(text).toContain("Agents can see the screen and use apps.");
    expect(text).toContain("Browser extension connected · Work.");
    expect(text).toContain("installed on its own on this computer");
    expect(text).not.toContain("Agent service");
    // Only Computer use stays a switch; the restart warning is for switches that work.
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-in-effect="on"]')).toHaveLength(2);
    expect(text).not.toContain("restarts Opengeni");
  });

  test("a screen the person didn't share reads Off", async () => {
    machines = [{ enrollmentId: "enrollment-1", hasDisplay: true, allowScreenControl: false }];
    await render(
      { ...base, management: "service" },
      { ...settings(), unavailable: ["screenControl", "browserExtension"] },
    );
    expect(container.textContent).toContain("Agents can't see the screen or use apps.");
    expect(container.querySelectorAll('[data-in-effect="off"]')).toHaveLength(2);
  });
});

describe("turning Control the screen on", () => {
  test("asks through the desktop's own asking, from what macOS says after the restart", async () => {
    await render({ ...base, folders: false }, settings({ screenControl: false }));
    fresh = { ...base, permissions: permissions({}) };
    const screen = container.querySelectorAll('[role="switch"]')[1] as HTMLElement;
    await act(async () => {
      screen.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(updates).toEqual([{ screenControl: true }]);
    expect(allowPermissions).toHaveBeenCalledTimes(1);
    expect(allowPermissions.mock.calls[0]?.[0]).toEqual(fresh);
    // Never a second asking chain of its own.
    expect(requestPermission).not.toHaveBeenCalled();
  });
});

describe("off macOS and while loading", () => {
  test("Windows has no folders row, even with Computer use off", async () => {
    platform = "windows";
    await render({ ...base, state: "paused" });
    expect(container.textContent).not.toContain("Desktop, Documents and Downloads");
  });

  test("switches wait while the app's answer is on its way, without asking for an update", async () => {
    capabilitiesStatus = () => new Promise(() => {});
    try {
      await render({ ...base, permissions: permissions({ screenRecording: true }) });
      expect(container.textContent).not.toContain("Update the Opengeni app");
    } finally {
      capabilitiesStatus = async () => capabilities;
    }
  });
});

describe("Settings > Voice: recording calls", () => {
  const voice = () => <ThisComputerMicrophoneSettings />;
  const switchFor = (label: string) => {
    const text = [...container.querySelectorAll("label, span, div")].find(
      (element) => element.textContent?.trim() === label,
    );
    const row = text?.closest("[data-setting-row]") ?? text?.parentElement?.parentElement;
    return row?.querySelector<HTMLElement>("[role='switch']") ?? null;
  };

  test("recording without asking sits under offering to record, off until turned on", async () => {
    await render(base, settings(), voice);
    expect(container.textContent).toContain("Offer to record calls");
    expect(container.textContent).toContain("Record without asking");
    expect(container.textContent).toContain("Ask each time before recording a call.");
    const toggle = switchFor("Record without asking");
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle!.click());
    expect(detectionUpdates).toEqual([{ autoRecord: true }]);
    expect(container.textContent).toContain("Meetings in your browser still ask.");
  });

  test("with offering to record off, recording without asking isn't offered", async () => {
    detection = { enabled: false, autoRecord: true, available: true };
    await render(base, settings(), voice);
    expect(container.textContent).toContain("Offer to record calls");
    expect(container.textContent).not.toContain("Record without asking");
  });

  test("an app from before the switch shows only the first", async () => {
    detection = { enabled: true, available: true };
    await render(base, settings(), voice);
    expect(container.textContent).not.toContain("Record without asking");
  });
});

describe("This computer lists each macOS permission once", () => {
  const allGranted = permissions({
    screenRecording: true,
    accessibility: true,
    inputMonitoring: true,
    files: true,
  });

  test("granted, Control the screen and App-shots don't repeat them", async () => {
    appShotPermissions = [
      { id: "screenRecording", granted: true },
      { id: "accessibility", granted: true },
    ];
    await render({ ...base, permissions: allGranted });
    for (const permission of ["Screen Recording", "Accessibility", "Input Monitoring"]) {
      expect(container.textContent).not.toContain(permission);
    }
    act(() => root?.unmount());
    container.remove();
    await render({ ...base, permissions: allGranted }, settings(), () => <AppShotsSettings />);
    expect(container.textContent).toContain("App-shot shortcut");
    expect(container.textContent).not.toContain("Screen Recording");
    expect(container.textContent).not.toContain("Allowed");
  });

  test("App-shots shows only the permission still missing, with its Allow", async () => {
    appShotPermissions = [
      { id: "screenRecording", granted: true },
      { id: "accessibility", granted: false },
    ];
    await render(base, settings(), () => <AppShotsSettings />);
    expect(container.textContent).not.toContain("Screen Recording");
    expect(container.textContent).toContain("Accessibility");
    expect(actions("Allow")).toHaveLength(1);
  });

  test("the permissions list names every feature once per permission", async () => {
    appShotPermissions = [
      { id: "screenRecording", granted: true },
      { id: "accessibility", granted: false },
    ];
    await render({ ...base, permissions: allGranted }, settings(), () => (
      <ThisComputerPermissions />
    ));
    const rows = [...container.querySelectorAll("[data-slot=setting-row]")].map((row) =>
      row.textContent?.trim(),
    );
    expect(rows.filter((row) => row?.startsWith("Screen Recording"))).toHaveLength(1);
    expect(rows.filter((row) => row?.startsWith("Accessibility"))).toHaveLength(1);
    expect(container.textContent).toContain("For computer use and App-shots.");
    // Allowed for computer use but not App-shots: still one Allow, for App-shots.
    expect(actions("Allow")).toHaveLength(1);
  });
});
