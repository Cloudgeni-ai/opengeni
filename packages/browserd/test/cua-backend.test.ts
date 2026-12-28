import { describe, expect, setSystemTime, test } from "bun:test";
import {
  CUA_DESKTOP_TOOLS,
  CUA_LINUX_DESKTOP_TOOLS,
  CUA_WINDOWS_DESKTOP_TOOLS,
  parseSecretReference,
  referenceKey,
} from "@opengeni/contracts";
import { ComputerInteractionController } from "@opengeni/interaction";
import type { ToolResult } from "@trycua/cua-driver";
import { ambiguityForRefs, namedOperation } from "../src/cua/backend/named-steps";
import { CuaComputerBackend } from "../src/cua/backend";
import { menuBarStep, menuRefusal } from "../src/cua/backend/menu-bar";
import { desktopInputLease } from "../src/cua/desktop-input-lease";
import { ComputerDriver } from "../src/computer-driver";
import {
  callDesktop,
  CuaFailure,
  type CuaDesktopRuntime,
  WINDOWS_SET_VALUE_REFUSED,
} from "../src/cua/wire";
import { AgentInput } from "../src/cua/macos-person-input";
import type { MacConsoleState } from "../src/cua/macos-windows";
import {
  ComputerBackendError,
  ComputerHelperStoppedError,
  type ComputerBackendActionCommand,
  type ComputerBackendObservation,
} from "../src/computer-backend";

function result(data: Record<string, unknown>, isError = false): ToolResult {
  return {
    text: "",
    images: [],
    structuredJson: JSON.stringify(data),
    isError,
    degraded: false,
    rawJson: "{}",
  };
}

class Fixture implements CuaDesktopRuntime {
  listToolsJson?: () => Promise<string>;
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  snapshot = 0;
  captures = 0;
  live = true;
  stopped = false;
  applyLabel = "Apply";
  fieldLabel = "Password";
  title = "Fixture";
  /** The name of the window element the reading carries, when it has one. */
  windowName?: string;
  /** Whether the reading shows the Apply button focused. */
  applyFocused = false;
  mutation = result({ effect: "confirmed", route: "accessibility" });
  async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
    const args = JSON.parse(argumentsJson) as Record<string, unknown>;
    this.calls.push({ name, args });
    if (name === "check_permissions")
      return result({ accessibility: true, screen_recording: true });
    if (name === "start_session" || name === "end_session") return result({ status: "ok" });
    if (name === "list_windows")
      return result({
        windows: this.live
          ? [
              {
                pid: 42,
                window_id: 1,
                title: this.title,
                app_name: "Fixture",
                bounds: { x: 50, y: 50, width: 200, height: 100 },
              },
            ]
          : [],
      });
    if (name === "get_window_state") {
      const data: Record<string, unknown> = {
        pid: 42,
        window_id: 1,
        window_bounds: { x: 50, y: 50, width: 200, height: 100 },
      };
      if (args.include_accessibility_tree) {
        // The worker defaults to Markdown on every platform and returns
        // structured elements only when asked; the adapter needs both.
        expect(args.tree_format).toBe("both");
        expect(args.timeout_ms).toBe(this instanceof WindowsFixture ? 5_000 : undefined);
        const snapshot = ++this.snapshot;
        Object.assign(data, {
          snapshot_id: `s${snapshot}`,
          elements: [
            {
              element_index: 0,
              element_token: `s${snapshot}:0`,
              role: "AXButton",
              label: this.applyLabel,
              actions: ["AXPress"],
              frame: { x: 60, y: 60, w: 40, h: 20 },
              ...(this.applyFocused ? { focused: true } : {}),
            },
            {
              element_index: 1,
              element_token: `s${snapshot}:1`,
              role: "AXSecureTextField",
              label: this.fieldLabel,
              value: "must-not-leak",
              actions: [],
            },
            ...(this.windowName === undefined
              ? []
              : [{ element_index: 2, role: "AXWindow", label: this.windowName, actions: [] }]),
          ],
        });
      }
      const response = result(data);
      if (args.include_screenshot) {
        Object.assign(data, {
          capture_id: `capture-${++this.captures}`,
          screenshot_width: 200,
          screenshot_height: 100,
          screenshot_frame_valid: true,
        });
        const png = Buffer.alloc(24);
        png.writeUInt32BE(0x89504e47, 0);
        png.writeUInt32BE(200, 16);
        png.writeUInt32BE(100, 20);
        response.images = [{ mimeType: "image/png", dataBase64: png.toString("base64") }];
        response.structuredJson = JSON.stringify(data);
      }
      return response;
    }
    return this.mutation;
  }
  async shutdown() {
    this.stopped = true;
  }
}

test("friendly cursor metadata never replaces the private control-session keys", async () => {
  const runtime = new Fixture();
  const first = await CuaComputerBackend.open(runtime, "macos", {
    cursorIdentity: { label: "Research", avatarPng: "aWNvbg==" },
  });
  const second = await CuaComputerBackend.open(runtime, "macos", {
    cursorIdentity: { label: "Research" },
  });
  const starts = runtime.calls.filter((call) => call.name === "start_session");
  expect(starts[0]!.args.cursor_identity).toEqual({ label: "Research", avatar_png: "aWNvbg==" });
  expect(starts[1]!.args.cursor_identity).toEqual({ label: "Research" });
  expect(starts[0]!.args.session).not.toBe(starts[1]!.args.session);
  await first.close();
  await second.close();
});

class LinuxPermissionsFixture extends Fixture {
  async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
    if (name === "check_permissions") return result({ atspi: true, x11: true });
    return await super.callTool(name, argumentsJson);
  }
}

class WindowsFixture extends Fixture {
  async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
    const response = await super.callTool(name, argumentsJson);
    if (name === "check_permissions") return result({ uia: true, post_message: true });
    if (name === "get_window_state") {
      const state = JSON.parse(response.structuredJson!);
      delete state.screenshot_frame_valid;
      if (state.elements) {
        state.elements = [
          {
            element_index: 0,
            element_token: `s${this.snapshot}:0`,
            role: "Button",
            label: "Apply",
            actions: ["invoke"],
          },
          {
            element_index: 1,
            element_token: `s${this.snapshot}:1`,
            role: "Edit",
            label: "Value",
            actions: ["set_value"],
            value: "synthetic value",
          },
          {
            element_index: 2,
            element_token: `s${this.snapshot}:2`,
            role: "Edit",
            label: "Read only",
            actions: [],
          },
          { element_index: 3, role: "Button", label: "No token", actions: ["invoke"] },
        ];
      }
      response.structuredJson = JSON.stringify(state);
    }
    return response;
  }
}

function command(observation: ComputerBackendObservation): ComputerBackendActionCommand {
  return {
    targetId: observation.target.id,
    expectedTargetGeneration: observation.target.targetGeneration,
    expectedObservationId: observation.observationId,
    expectedFrameId: null,
    action: {
      type: "semantic",
      locator: { kind: "ref", ref: observation.roots[0]!.ref },
      action: "invoke",
    },
  };
}

describe("CUA desktop boundary", () => {
  test("set_value true or false presses a checkbox only when it reads the other state", async () => {
    class CheckboxFixture extends Fixture {
      checked = false;
      /** "Select all" reads mixed until pressed, then checked. */
      selectAllPressed = false;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "click" && args.element_token === `s${this.snapshot}:2`)
          this.checked = !this.checked;
        if (name === "click" && args.element_token === `s${this.snapshot}:6`)
          this.selectAllPressed = true;
        const response = await super.callTool(name, argumentsJson);
        if (name !== "get_window_state" || !response.structuredJson) return response;
        const data = JSON.parse(response.structuredJson);
        if (data.elements)
          data.elements.push(
            {
              ...data.elements[0],
              element_index: 2,
              element_token: `s${this.snapshot}:2`,
              role: "AXCheckBox",
              label: "Reminders",
              value: this.checked ? "1" : "0",
            },
            {
              ...data.elements[0],
              element_index: 3,
              element_token: `s${this.snapshot}:3`,
              role: "AXCheckBox",
              label: "Unread",
            },
            {
              ...data.elements[0],
              element_index: 4,
              element_token: `s${this.snapshot}:4`,
              role: "AXCheckBox",
              label: "Locked",
              value: "1",
              enabled: false,
            },
            {
              // Its press does not take.
              ...data.elements[0],
              element_index: 5,
              element_token: `s${this.snapshot}:5`,
              role: "AXCheckBox",
              label: "Stuck",
              value: "0",
            },
            {
              ...data.elements[0],
              element_index: 6,
              element_token: `s${this.snapshot}:6`,
              role: "AXCheckBox",
              label: "Select all",
              value: this.selectAllPressed ? "1" : "2",
            },
          );
        response.structuredJson = JSON.stringify(data);
        return response;
      }
    }
    const fixture = new CheckboxFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    const clicks = () => fixture.calls.filter((call) => call.name === "click");
    const toggle = async (
      action: "set_value" | "select" | "deselect",
      value?: string | boolean,
      label = "Reminders",
    ) => {
      const observation = await backend.observe(target.id);
      const node = observation.roots.find((root) => root.name === label)!;
      return await backend.dispatch({
        ...command(observation),
        action: {
          type: "semantic",
          action,
          locator: { kind: "ref", ref: node.ref },
          ...(value === undefined ? {} : { value }),
        },
      });
    };
    const target = (await backend.targets())[0]!;
    try {
      await toggle("set_value", true);
      expect(clicks().at(-1)?.args).toMatchObject({ element_token: "s1:2", button: "left" });
      expect(fixture.checked).toBe(true);
      // Already checked: nothing is pressed, and the state is read back.
      const after = await toggle("set_value", "on");
      expect(clicks()).toHaveLength(1);
      expect(after?.roots.find((node) => node.name === "Reminders")?.value).toBe("1");
      await toggle("select");
      expect(clicks()).toHaveLength(1);
      await toggle("deselect");
      expect(clicks()).toHaveLength(2);
      expect(fixture.checked).toBe(false);
      await toggle("set_value", false);
      expect(clicks()).toHaveLength(2);
      await expect(toggle("set_value", "maybe")).rejects.toMatchObject({
        code: "unsupported",
        message: "A checkbox or switch takes set_value true (checked) or false (not checked)",
      });
      // A checkbox whose state the window does not show cannot be set
      // without the batches that read it as the step runs.
      await expect(toggle("set_value", true, "Unread")).rejects.toMatchObject({
        code: "unsupported",
        message:
          "This window does not show whether this element is checked, so it cannot be set to checked or not: invoke it to toggle it",
      });
      expect(clicks()).toHaveLength(2);
      // A disabled checkbox already in that state needs no press.
      await toggle("set_value", true, "Locked");
      expect(clicks()).toHaveLength(2);
      await expect(toggle("set_value", false, "Locked")).rejects.toMatchObject({
        code: "invalid_action",
      });
      // A press the checkbox does not take is reported, not passed off.
      const stuck = (await backend.observe(target.id)).roots.find((root) => root.name === "Stuck")!;
      await expect(toggle("set_value", true, "Stuck")).rejects.toMatchObject({
        code: "driver_failed",
        message: `The value was written, but the checkbox or switch ${stuck.ref} still reads not checked after its press; observe it before pressing it again`,
      });
      expect(clicks()).toHaveLength(3);
      // A mixed checkbox is in neither state, so either is pressed for, and
      // where the press lands is checked: here checked, not what deselect asks.
      const selectAll = (await backend.observe(target.id)).roots.find(
        (root) => root.name === "Select all",
      )!;
      expect(selectAll.value).toBe("2");
      await expect(toggle("deselect", undefined, "Select all")).rejects.toMatchObject({
        code: "driver_failed",
        message: `The value was written, but the checkbox or switch ${selectAll.ref} still reads checked after its press; observe it before pressing it again`,
      });
      expect(clicks()).toHaveLength(4);
      fixture.selectAllPressed = false;
      await toggle("select", undefined, "Select all");
      expect(clicks()).toHaveLength(5);
      expect(fixture.selectAllPressed).toBe(true);
    } finally {
      await backend.close();
    }
  });

  test("on Linux and Windows set_value true or false reads a checkbox's selected state", async () => {
    const cases: ReadonlyArray<readonly ["linux" | "windows", string, typeof Fixture]> = [
      ["linux", "check box", LinuxPermissionsFixture],
      ["windows", "CheckBox", WindowsFixture],
    ];
    for (const [platform, role, Base] of cases) {
      class SelectedFixture extends Base {
        checked = false;
        presses = 0;
        async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          const args = JSON.parse(argumentsJson) as Record<string, unknown>;
          if (name !== "get_window_state" && args.element_token === `s${this.snapshot}:2`) {
            this.presses += 1;
            this.checked = !this.checked;
          }
          const response = await super.callTool(name, argumentsJson);
          if (name !== "get_window_state" || !response.structuredJson) return response;
          const data = JSON.parse(response.structuredJson);
          if (data.elements)
            data.elements.push({
              element_index: 2,
              element_token: `s${this.snapshot}:2`,
              role,
              label: "Reminders",
              selected: this.checked,
              actions: platform === "linux" ? ["click"] : ["invoke", "toggle"],
            });
          response.structuredJson = JSON.stringify(data);
          return response;
        }
      }
      const fixture = new SelectedFixture();
      const backend = await CuaComputerBackend.open(fixture, platform);
      const clicks = () => ({ length: fixture.presses });
      const target = (await backend.targets())[0]!;
      const setTo = async (value: boolean) => {
        const observation = await backend.observe(target.id);
        const node = observation.roots.find((root) => root.name === "Reminders")!;
        expect(node.value).toBe(fixture.checked ? "1" : "0");
        return await backend.dispatch({
          ...command(observation),
          action: {
            type: "semantic",
            action: "set_value",
            locator: { kind: "ref", ref: node.ref },
            value,
          },
        });
      };
      try {
        await setTo(true);
        expect(fixture.checked).toBe(true);
        expect(clicks()).toHaveLength(1);
        // Already checked: nothing is pressed.
        await setTo(true);
        expect(clicks()).toHaveLength(1);
        await setTo(false);
        expect(fixture.checked).toBe(false);
        expect(clicks()).toHaveLength(2);
      } finally {
        await backend.close();
      }
    }
  });

  test("the screen-sharing indicator CUA lists like a window is never a target, while native calls still list it", async () => {
    // macOS attaches an indicator to an app while something captures its
    // window, and CUA lists it as one of the app's windows, on layer 0, in
    // front of the document being shared.
    const indicator = {
      pid: 42,
      window_id: 7,
      title: "Fixture is sharing this window",
      app_name: "Fixture",
      bounds: { x: 50, y: 50, width: 160, height: 40 },
      layer: 0,
      z_index: 10,
      kind: "window_sharing_indicator",
    };
    class SharingIndicatorFixture extends Fixture {
      override listToolsJson = async () => JSON.stringify({ tools: CUA_DESKTOP_TOOLS });
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "list_windows") {
          const listed = await super.callTool(name, argumentsJson);
          const { windows } = JSON.parse(listed.structuredJson!) as { windows: object[] };
          const data = {
            windows: [indicator, ...windows.map((window) => ({ ...window, layer: 0, z_index: 5 }))],
          };
          return {
            ...result(data),
            rawJson: JSON.stringify({ content: [], structuredContent: data }),
          };
        }
        if (name === "get_window_state") {
          const read = await super.callTool(name, argumentsJson);
          const state = JSON.parse(read.structuredJson!) as Record<string, unknown>;
          read.structuredJson = JSON.stringify({ ...state, window_id: args.window_id });
          return read;
        }
        return await super.callTool(name, argumentsJson);
      }
    }
    const fixture = new SharingIndicatorFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const targets = await backend.targets();
      expect(targets.map((target) => target.id)).toEqual(["cua:window:42:1"]);
      // The document behind it is the front window, not the indicator.
      expect(targets[0]!.focused).toBe(true);
      // Named by its id, it is looked up in its app's own listing, and
      // skipped there too.
      await expect(backend.observe("cua:window:42:7")).rejects.toMatchObject({
        code: "target_not_found",
      });
      expect(
        fixture.calls.some((call) => call.name === "list_windows" && call.args.pid === 42),
      ).toBe(true);
      // A native call returns CUA's listing as it is.
      const native = await backend.callNative({
        operationId: crypto.randomUUID(),
        tool: "list_windows",
        arguments: { pid: 42 },
      });
      expect(native.outcome).toBe("completed");
      expect(
        (native.result.structuredContent as { windows: { kind?: string }[] }).windows.map(
          (window) => window.kind ?? null,
        ),
      ).toEqual(["window_sharing_indicator", null]);
    } finally {
      await backend.close();
    }
  });

  test("a macOS window named by its id is a target while its app lists it on any level", async () => {
    // A dialog an app raises above the levels of its working windows (a
    // sign-in dialog) is left out of the listing of every app, while CUA reads
    // it by its id, and its app's own listing has it.
    class RaisedDialogFixture extends Fixture {
      dialog = true;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "list_windows" && args.pid === 42) {
          this.calls.push({ name, args });
          const listed = await super.callTool("list_windows", "{}");
          this.calls.pop();
          const { windows } = JSON.parse(listed.structuredJson!) as { windows: unknown[] };
          return result({
            windows: [
              ...windows,
              ...(this.dialog
                ? [
                    {
                      pid: 42,
                      window_id: 7,
                      title: "Sign in",
                      app_name: "Fixture",
                      bounds: { x: 80, y: 80, width: 120, height: 60 },
                      layer: 20,
                      is_on_screen: true,
                    },
                  ]
                : []),
            ],
          });
        }
        if (name === "get_window_state") {
          const read = await super.callTool(name, argumentsJson);
          const state = JSON.parse(read.structuredJson!) as Record<string, unknown>;
          read.structuredJson = JSON.stringify({ ...state, window_id: args.window_id });
          return read;
        }
        return await super.callTool(name, argumentsJson);
      }
    }
    const fixture = new RaisedDialogFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      expect((await backend.targets()).map((target) => target.id)).toEqual(["cua:window:42:1"]);
      const observed = await backend.observe("cua:window:42:7");
      expect(observed.target).toMatchObject({ id: "cua:window:42:7", title: "Sign in" });
      expect(
        fixture.calls.some((call) => call.name === "get_window_state" && call.args.window_id === 7),
      ).toBe(true);
      // It stays a target while its app lists it, and is never the focused one.
      const targets = await backend.targets();
      expect(targets.map((target) => target.id)).toEqual(["cua:window:42:1", "cua:window:42:7"]);
      expect(targets.find((target) => target.id === "cua:window:42:7")?.focused).toBe(false);
      // Once its app no longer lists it, it is gone, and only its own pid was asked.
      fixture.dialog = false;
      expect((await backend.targets()).map((target) => target.id)).toEqual(["cua:window:42:1"]);
      await expect(backend.observe("cua:window:42:7")).rejects.toMatchObject({
        code: "target_not_found",
      });
      expect(
        fixture.calls
          .filter((call) => call.name === "list_windows" && call.args.pid !== undefined)
          .every((call) => call.args.pid === 42),
      ).toBe(true);
      // An id that is not a window this app lists is still refused at once.
      await expect(backend.observe("cua:window:43:9")).rejects.toMatchObject({
        code: "target_not_found",
      });
    } finally {
      await backend.close();
    }
  });

  test("macOS listings and observations say when a person used the computer within a minute", async () => {
    let seconds: number | null = 12.7;
    let read = (): number | null => seconds;
    const fixture = new Fixture();
    const backend = await CuaComputerBackend.open(fixture, "macos", {
      personInput: () => read(),
    });
    try {
      const listed = await backend.targets();
      expect(listed.map((target) => target.personInputSecondsAgo)).toEqual([12]);
      expect((await backend.observe(listed[0]!.id)).target.personInputSecondsAgo).toBe(12);
      // Through the driver, as the contract carries it.
      const driver = new ComputerDriver({
        computerSessionId: "2d3cfcc6-0b8c-4a69-9c62-6f84b8c5c9a1",
        controllerGeneration: "generation",
        client: backend,
      });
      expect((await driver.listTargets())[0]).toMatchObject({ personInputSecondsAgo: 12 });
      expect((await driver.observe(listed[0]!.id)).target.personInputSecondsAgo).toBe(12);
      // Input a minute or more ago, a reading that says nothing and one that
      // fails are not mentioned, and the stored target never keeps a reading.
      for (const reading of [60, null]) {
        seconds = reading;
        expect((await backend.targets())[0]).not.toHaveProperty("personInputSecondsAgo");
        expect((await backend.observe(listed[0]!.id)).target).not.toHaveProperty(
          "personInputSecondsAgo",
        );
      }
      read = () => {
        throw new Error("unreadable");
      };
      expect((await backend.targets())[0]).not.toHaveProperty("personInputSecondsAgo");
    } finally {
      await backend.close();
    }
  });

  test("other platforms never read person input", async () => {
    const fixture = new Fixture();
    const backend = await CuaComputerBackend.open(fixture, "linux", { personInput: () => 1 });
    try {
      expect((await backend.targets())[0]).not.toHaveProperty("personInputSecondsAgo");
    } finally {
      await backend.close();
    }
  });

  test("macOS focus is refused before anything is sent while someone else uses the computer", async () => {
    let seconds: number | null = 3.4;
    const fixture = new Fixture();
    const backend = await CuaComputerBackend.open(fixture, "macos", {
      personInput: () => seconds,
    });
    try {
      const focus = async () =>
        backend.dispatch({
          ...command(await backend.observe("cua:window:42:1")),
          action: { type: "focus", targetId: "cua:window:42:1" },
        });
      await expect(focus()).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "Someone other than Opengeni used this computer's keyboard, mouse or trackpad 3 s ago, so this window was not brought to the front: ask them first, or keep working in the background",
      });
      expect(fixture.calls.filter((call) => call.name === "bring_to_front")).toEqual([]);
      // Input a minute or more ago, or none the reading can tell, leaves
      // focus as it was.
      fixture.mutation = result({ status: "activated", activated: true, pid: 42, window_id: 1 });
      for (const reading of [60, null]) {
        seconds = reading;
        expect((await focus())?.target.id).toBe("cua:window:42:1");
      }
      expect(fixture.calls.filter((call) => call.name === "bring_to_front")).toHaveLength(2);
    } finally {
      await backend.close();
    }
  });

  test("input an agent sent in the foreground is not reported as a person's, in any session", async () => {
    // The HID timers the reading comes from see input sent in the foreground
    // as they see a person's; input sent to an app in the background they
    // do not see.
    let now = 100_000;
    let lastInputAt = now - 12_000;
    class InputFixture extends Fixture {
      override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "press_key" && args.delivery_mode === "foreground") lastInputAt = now;
        if (name !== "press_key") return await super.callTool(name, argumentsJson);
        now += 200;
        return { ...result({ effect: "unverifiable" }), rawJson: JSON.stringify({ content: [] }) };
      }
    }
    const agentInput = new AgentInput(() => now);
    const personInput = () => (now - lastInputAt) / 1000;
    const fixture = new InputFixture();
    fixture.listToolsJson = async () => JSON.stringify({ tools: CUA_DESKTOP_TOOLS });
    const backend = await CuaComputerBackend.open(fixture, "macos", { personInput, agentInput });
    const other = await CuaComputerBackend.open(new Fixture(), "macos", {
      personInput,
      agentInput,
    });
    const press = (args: Record<string, unknown>) =>
      backend.callNative({
        operationId: crypto.randomUUID(),
        tool: "press_key",
        arguments: { pid: 42, key: "tab", ...args },
      });
    try {
      const id = (await backend.targets())[0]!.id;
      // Input sent to the app in the background leaves the person's reading.
      await press({});
      expect((await backend.targets())[0]!.personInputSecondsAgo).toBe(12);
      await press({ delivery_mode: "foreground" });
      now += 100;
      expect((await backend.targets())[0]).not.toHaveProperty("personInputSecondsAgo");
      expect((await backend.observe(id)).target).not.toHaveProperty("personInputSecondsAgo");
      // Nor does another session of this process take it for a person's.
      expect((await other.targets())[0]).not.toHaveProperty("personInputSecondsAgo");
      // Input that came clearly after it is reported.
      now += 3_000;
      lastInputAt = now - 1_000;
      expect((await backend.targets())[0]!.personInputSecondsAgo).toBe(1);
      expect((await other.targets())[0]!.personInputSecondsAgo).toBe(1);
    } finally {
      await backend.close();
      await other.close();
    }
  });

  test("the frontmost ordinary window is the focused target", async () => {
    class StackFixture extends LinuxPermissionsFixture {
      windows: Array<Record<string, unknown>> = [];
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        if (name !== "list_windows") return await super.callTool(name, argumentsJson);
        return result({ windows: this.windows });
      }
    }
    const window = (window_id: number, extra: Record<string, unknown>) => ({
      pid: 42,
      window_id,
      title: `Window ${window_id}`,
      app_name: "Fixture",
      bounds: { x: 0, y: 0, width: 200, height: 100 },
      ...extra,
    });
    const fixture = new StackFixture();
    const backend = await CuaComputerBackend.open(fixture, "linux");
    const focused = async () =>
      (await backend.targets()).filter((target) => target.focused).map((target) => target.id);
    try {
      fixture.windows = [window(1, { z_index: 3 }), window(2, { z_index: 7 })];
      expect(await focused()).toEqual(["cua:window:42:2"]);
      // A menu or overlay above the windows is not the window in front.
      fixture.windows = [window(1, { z_index: 3, layer: 0 }), window(2, { z_index: 9, layer: 25 })];
      expect(await focused()).toEqual(["cua:window:42:1"]);
      // Without stacking, no window is marked.
      fixture.windows = [window(1, {}), window(2, { z_index: null })];
      expect(await focused()).toEqual([]);
      // A minimized or unmapped window high in the stack is not in front.
      fixture.windows = [window(1, { z_index: 3 }), window(2, { z_index: 8, is_on_screen: false })];
      expect(await focused()).toEqual(["cua:window:42:1"]);
      // An untitled strip above a window (a status bubble, an emulator's
      // toolbar) is part of that window; a small titled window is not.
      const strip = { title: "", bounds: { x: 0, y: 0, width: 243, height: 22 } };
      fixture.windows = [window(1, { z_index: 3 }), window(2, { z_index: 8, ...strip })];
      expect(await focused()).toEqual(["cua:window:42:1"]);
      const palette = { bounds: { x: 0, y: 0, width: 90, height: 60 } };
      fixture.windows = [window(1, { z_index: 3 }), window(2, { z_index: 8, ...palette })];
      expect(await focused()).toEqual(["cua:window:42:2"]);
      // An untitled window of ordinary size, such as a message dialog, is.
      const dialog = { title: "", bounds: { x: 0, y: 0, width: 300, height: 150 } };
      fixture.windows = [window(1, { z_index: 3 }), window(2, { z_index: 8, ...dialog })];
      expect(await focused()).toEqual(["cua:window:42:2"]);
      // A reading does not carry the mark, which only a listing keeps current.
      expect((await backend.observe("cua:window:42:1")).target.focused).toBe(false);
    } finally {
      await backend.close();
    }
    // Windows stacks cloaked and always-on-top windows as ordinary ones.
    class WindowsStackFixture extends WindowsFixture {
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        if (name !== "list_windows") return await super.callTool(name, argumentsJson);
        return result({ windows: [window(1, { z_index: 3, layer: 0 })] });
      }
    }
    const windows = await CuaComputerBackend.open(new WindowsStackFixture(), "windows");
    try {
      expect((await windows.targets()).filter((target) => target.focused)).toEqual([]);
    } finally {
      await windows.close();
    }
  });

  test("a window target names the app that owns it", async () => {
    class OwnerFixture extends WindowsFixture {
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        if (name !== "list_windows") return await super.callTool(name, argumentsJson);
        const window = (window_id: number, app_name: string) => ({
          pid: 40 + window_id,
          window_id,
          title: `Window ${window_id}`,
          app_name,
          bounds: { x: 0, y: 0, width: 200, height: 100 },
        });
        return result({
          windows: [window(1, "notepad.exe"), window(2, "  "), window(3, "x".repeat(1_025))],
        });
      }
    }
    const backend = await CuaComputerBackend.open(new OwnerFixture(), "windows");
    try {
      expect((await backend.targets()).map((target) => target.applicationId)).toEqual([
        "notepad.exe",
        null,
        null,
      ]);
    } finally {
      await backend.close();
    }
  });

  test("a macOS menu-bar item is never pressed open; its item is chosen from the menu bar", () => {
    const args = { pid: 42, window_id: 7, session: "s" };
    const view = {
      ref: "e61",
      role: "AXMenuBarItem",
      name: "View",
      actions: ["invoke", "show_menu", "focus"],
      states: [],
    } as never;
    const act = (action: string, value?: string) =>
      ({
        type: "semantic",
        locator: { kind: "ref", ref: "e61" },
        action,
        ...(value === undefined ? {} : { value }),
      }) as never;
    // Pressing it would leave an app in the background stuck in its menu.
    for (const action of ["invoke", "show_menu"])
      expect(() => menuBarStep("macos", args, view, act(action))).toThrow(
        /"View" menu was not opened: choose its item with set_value on e61/,
      );
    expect(menuBarStep("macos", args, view, act("set_value", "Zoom In"))).toEqual({
      name: "invoke_menu",
      args: { pid: 42, window_id: 7, path: ["View", "Zoom In"] },
    });
    expect(
      menuBarStep("macos", args, view, act("set_value", " Developer >  JavaScript Console ")),
    ).toMatchObject({ args: { path: ["View", "Developer", "JavaScript Console"] } });
    expect(() => menuBarStep("macos", args, view, act("set_value", " > "))).toThrow(
      /Name the item of the "View" menu/,
    );
    // Other elements and platforms act as before.
    const button = { ref: "e2", role: "button", name: "View", actions: ["invoke"], states: [] };
    expect(menuBarStep("macos", args, button as never, act("invoke"))).toBeNull();
    expect(menuBarStep("windows", args, view, act("invoke"))).toBeNull();
    expect(menuBarStep("macos", args, view, act("focus"))).toBeNull();
  });

  test("CUA's refusal of a menu item is worded for the menu-bar item it was chosen on", () => {
    const missing = new CuaFailure(
      "invalid_action",
      'invoke_menu: path segment 1 "Zoom" was not found under "View". Items there: "Zoom In", "Zoom Out"',
      false,
      undefined,
    );
    expect(menuRefusal(missing)?.message).toBe(
      'The item "Zoom" was not found under "View". Items there: "Zoom In", "Zoom Out"; nothing was chosen',
    );
    const other = new CuaFailure("invalid_action", "window gone", false, undefined);
    expect(menuRefusal(other)).toBeNull();
  });

  test("a checkbox named in a batch step is pressed into its state as the step runs", () => {
    const args = { pid: 42, window_id: 1 };
    const named = (locator: Record<string, unknown>, action: string, value?: unknown) =>
      namedOperation(
        "macos",
        args,
        {
          type: "semantic",
          locator,
          action,
          ...(value === undefined ? {} : { value }),
        } as never,
        null,
      );
    const checkbox = { kind: "role", role: "checkbox", name: "Reminders", exact: true };
    expect(named(checkbox, "set_value", true)).toMatchObject({
      name: "click",
      args: { role: "checkbox", name: "Reminders", exact: true, button: "left" },
      stepOptions: { toggle_to: true },
    });
    expect(named(checkbox, "set_value", "off")?.stepOptions?.toggle_to).toBe(false);
    expect(named({ kind: "label", text: "Reminders" }, "set_value", false)).toMatchObject({
      name: "click",
      stepOptions: { toggle_to: false },
    });
    // A text field keeps its text, even when it reads like a state.
    const field = named({ kind: "role", role: "textbox", name: "Note" }, "set_value", "on");
    expect(field).toMatchObject({ name: "set_value", args: { value: "on" } });
    expect(field?.stepOptions).not.toHaveProperty("toggle_to");
  });

  test("select presses a radio button, and is still refused on a plain button", async () => {
    class RadioFixture extends Fixture {
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const response = await super.callTool(name, argumentsJson);
        if (name !== "get_window_state" || !response.structuredJson) return response;
        const data = JSON.parse(response.structuredJson);
        if (data.elements)
          data.elements.push({
            ...data.elements[0],
            element_index: 2,
            element_token: `s${this.snapshot}:2`,
            role: "AXRadioButton",
            label: "Landscape",
          });
        response.structuredJson = JSON.stringify(data);
        return response;
      }
    }
    const fixture = new RadioFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      const radio = observation.roots.find((node) => node.role === "radio")!;
      expect(radio.actions).toEqual(["invoke", "focus"]);
      await backend.dispatch({
        ...command(observation),
        action: { type: "semantic", action: "select", locator: { kind: "ref", ref: radio.ref } },
      });
      expect(fixture.calls.filter((call) => call.name === "click").at(-1)?.args).toMatchObject({
        element_token: "s1:2",
        button: "left",
      });
      const fresh = await backend.observe(target.id);
      await expect(
        backend.dispatch({
          ...command(fresh),
          action: { ...command(fresh).action, action: "select" } as never,
        }),
      ).rejects.toMatchObject({
        code: "unsupported",
        dispatched: false,
        message: "This element does not offer select; use one it offers: invoke, focus",
      });
    } finally {
      await backend.close();
    }
  });

  test("revives idle owned sessions and retires expired viewer controls before input", async () => {
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    const expired = new Set<string>();
    let refusedSession: string | null = null;
    fixture.listToolsJson = async () => JSON.stringify({ tools: CUA_DESKTOP_TOOLS });
    fixture.callTool = async (name, json) => {
      const args = JSON.parse(json);
      if (name === "start_session") {
        fixture.calls.push({ name, args });
        if (args.session === refusedSession)
          return result({ status: "refused", refusal: { code: "session_unavailable" } }, true);
        return result({ active: true, revived: expired.delete(args.session) });
      }
      if (expired.has(args.session)) throw new Error("expired session reached dispatch");
      if (name === "get_cursor_position") {
        fixture.calls.push({ name, args });
        return {
          ...result({ x: 1, y: 2 }),
          rawJson: JSON.stringify({ content: [], structuredContent: { x: 1, y: 2 } }),
        };
      }
      return original(name, json);
    };
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      const frame = await backend.capture(target.id);
      const viewerSession = fixture.calls.find((call) => call.name === "start_session")!.args
        .session as string;
      expired.add(viewerSession);
      await expect(backend.dispatch(command(observation))).rejects.toMatchObject({
        code: "observation_stale",
        dispatched: false,
      });
      await expect(
        backend.dispatch({
          ...command(observation),
          expectedFrameId: frame.frameId,
          action: { type: "pointer", action: "click", frameId: frame.frameId, x: 10, y: 10 },
        }),
      ).rejects.toMatchObject({ code: "frame_stale", dispatched: false });
      expect(fixture.calls.filter((call) => call.name === "click")).toHaveLength(0);
      const refreshed = await backend.observe(target.id);
      expect(refreshed.target.targetGeneration).toBe(target.targetGeneration);
      await backend.dispatch(command(refreshed));
      expect(fixture.calls.filter((call) => call.name === "click")).toHaveLength(1);
      const native = {
        operationId: crypto.randomUUID(),
        tool: "get_cursor_position",
        arguments: {},
      };
      expect((await backend.callNative(native)).outcome).toBe("completed");
      // Native tools now own element reads: an ordinary observation lists none
      // and says why, instead of looking like an empty window.
      const nativeOwned = await backend.observe(target.id);
      expect(nativeOwned.roots).toEqual([]);
      expect(nativeOwned.readByNativeTools).toBe(true);
      const nativeSession = fixture.calls.find((call) => call.name === "get_cursor_position")!.args
        .session as string;
      expired.add(nativeSession);
      expect(
        (await backend.callNative({ ...native, operationId: crypto.randomUUID() })).outcome,
      ).toBe("completed");
      expect(fixture.calls.filter((call) => call.name === "get_cursor_position")).toHaveLength(2);
      // Quick cursor motion once per session, and again after CUA revives it.
      const motions = fixture.calls.filter((call) => call.name === "set_agent_cursor_motion");
      expect(motions.map((call) => call.args.session)).toEqual([
        viewerSession,
        viewerSession,
        nativeSession,
        nativeSession,
      ]);
      expect(motions[0]!.args).toMatchObject({
        timing: "fixed",
        glide_duration_ms: 150,
        dwell_after_click_ms: 0,
      });
      refusedSession = nativeSession;
      const computerSessionId = crypto.randomUUID();
      const controllerGeneration = "controller-fixture";
      const controller = new ComputerInteractionController({
        computerSessionId,
        controllerGeneration,
        driver: new ComputerDriver({ computerSessionId, controllerGeneration, client: backend }),
      });
      const rejected = await controller.runNative({
        ...native,
        operationId: crypto.randomUUID(),
        protocolVersion: 1,
        computerSessionId,
        controllerGeneration,
        targetId: null,
        actor: { kind: "agent", subjectId: "agent:fixture" },
      });
      expect(rejected.state).toBe("failed");
      expect(rejected.error?.code).toBe("driver_failed");
      expect(fixture.calls.filter((call) => call.name === "get_cursor_position")).toHaveLength(2);
    } finally {
      refusedSession = null;
      await backend.close();
    }
  });

  test("native pixels read before a pointer action on the window wait for a new native read", async () => {
    const fixture = new Fixture();
    fixture.listToolsJson = async () => JSON.stringify({ tools: CUA_DESKTOP_TOOLS });
    const original = fixture.callTool.bind(fixture);
    // Native results carry their MCP content; CUA keeps each session's own
    // frame of a window, so it accepts the old pixels itself.
    fixture.callTool = async (name, json) => {
      const response = await original(name, json);
      return {
        ...response,
        rawJson: JSON.stringify({
          content: [],
          structuredContent: JSON.parse(response.structuredJson ?? "{}"),
        }),
      };
    };
    const backend = await CuaComputerBackend.open(fixture, "macos");
    const native = (tool: string, args: Record<string, unknown>) => ({
      operationId: crypto.randomUUID(),
      tool,
      arguments: { pid: 42, window_id: 1, ...args },
    });
    const clicks = () => fixture.calls.filter((call) => call.name === "click").length;
    try {
      const target = (await backend.targets())[0]!;
      const read = native("get_window_state", { include_screenshot: true });
      expect((await backend.callNative(read)).outcome).toBe("completed");
      expect((await backend.callNative(native("click", { x: 10, y: 10 }))).outcome).toBe(
        "completed",
      );
      expect(clicks()).toBe(1);

      const observation = await backend.observe(target.id);
      const frame = await backend.capture(target.id);
      await backend.dispatch({
        targetId: target.id,
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedObservationId: observation.observationId,
        expectedFrameId: frame.frameId,
        action: { type: "pointer", action: "click", frameId: frame.frameId, x: 20, y: 20 },
      });
      expect(clicks()).toBe(2);

      for (const stale of [
        native("click", { x: 10, y: 10 }),
        native("zoom", { x1: 0, y1: 0, x2: 40, y2: 30 }),
        native("click", { from_zoom: true, x: 5, y: 5 }),
        native("run_steps", { steps: [{ tool: "click", args: { x: 10, y: 10 } }] }),
        {
          ...native("drag", { from_x: 1, from_y: 1, to_x: 9, to_y: 9 }),
          arguments: { pid: 42, from_x: 1, from_y: 1, to_x: 9, to_y: 9 },
        },
      ])
        await expect(backend.callNative(stale)).rejects.toMatchObject({
          code: "frame_stale",
          dispatched: false,
          message: expect.stringContaining("get_window_state(pid:42"),
        });
      expect(clicks()).toBe(2);
      expect(fixture.calls.some((call) => ["zoom", "drag", "run_steps"].includes(call.name))).toBe(
        false,
      );
      // Desktop pixels and element tokens do not use the window's screenshot.
      expect(
        (await backend.callNative(native("click", { x: 10, y: 10, scope: "desktop" }))).outcome,
      ).toBe("completed");
      expect((await backend.callNative(native("click", { element_token: "s1:0" }))).outcome).toBe(
        "completed",
      );
      // A read without a screenshot does not renew the pixels; one with does.
      await backend.callNative(native("get_window_state", { include_screenshot: false }));
      await expect(backend.callNative(native("click", { x: 10, y: 10 }))).rejects.toMatchObject({
        code: "frame_stale",
      });
      expect((await backend.callNative(native("get_window_state", {}))).outcome).toBe("completed");
      expect((await backend.callNative(native("click", { x: 10, y: 10 }))).outcome).toBe(
        "completed",
      );
    } finally {
      await backend.close();
    }
  });

  test("on Linux a read of the pid alone renews its windows' pixels; a display-only read does not", async () => {
    const fixture = new Fixture();
    fixture.listToolsJson = async () => JSON.stringify({ tools: CUA_LINUX_DESKTOP_TOOLS });
    const original = fixture.callTool.bind(fixture);
    fixture.callTool = async (name, json) => {
      const response = await original(name, json);
      return {
        ...response,
        rawJson: JSON.stringify({
          content: [],
          structuredContent: JSON.parse(response.structuredJson ?? "{}"),
        }),
      };
    };
    const backend = await CuaComputerBackend.open(fixture, "linux");
    const native = (tool: string, args: Record<string, unknown>) => ({
      operationId: crypto.randomUUID(),
      tool,
      arguments: { pid: 42, ...args },
    });
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      const frame = await backend.capture(target.id);
      await backend.dispatch({
        targetId: target.id,
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedObservationId: observation.observationId,
        expectedFrameId: frame.frameId,
        action: { type: "pointer", action: "click", frameId: frame.frameId, x: 20, y: 20 },
      });
      const click = native("click", { x: 10, y: 10 });
      await expect(backend.callNative(click)).rejects.toMatchObject({
        code: "frame_stale",
        message: expect.stringContaining("get_window_state(pid:42)"),
      });
      await backend.callNative(native("get_window_state", { display_only: true }));
      await expect(backend.callNative(native("click", { x: 10, y: 10 }))).rejects.toMatchObject({
        code: "frame_stale",
      });
      // The read the refusal asks for, by pid alone, renews the pixels.
      expect((await backend.callNative(native("get_window_state", {}))).outcome).toBe("completed");
      expect((await backend.callNative(native("click", { x: 10, y: 10 }))).outcome).toBe(
        "completed",
      );
    } finally {
      await backend.close();
    }
  });

  test("rejects one-pair continuation before any CUA discovery or input delivery", async () => {
    const fixture = new Fixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      expect(backend.initialCapabilities.pointerClickContinuation === true).toBe(false);
      const before = fixture.calls.length;
      const continuation: ComputerBackendActionCommand = {
        targetId: "synthetic-window",
        expectedTargetGeneration: "generation-1",
        expectedObservationId: null,
        expectedFrameId: "painted-1",
        action: {
          type: "pointer",
          action: "click",
          clickCount: 2,
          frameId: "painted-1",
          x: 20,
          y: 10,
        },
      };
      await expect(backend.validate(continuation)).rejects.toMatchObject({
        code: "unsupported",
        dispatched: false,
      });
      await expect(backend.dispatch(continuation)).rejects.toMatchObject({
        code: "unsupported",
        dispatched: false,
      });
      expect(fixture.calls.slice(before).filter((call) => call.name !== "start_session")).toEqual(
        [],
      );
    } finally {
      await backend.close();
    }
  });

  test("Windows Edit values and value-label fallbacks stay redacted without password metadata", async () => {
    const fixture = new WindowsFixture();
    const original = fixture.callTool.bind(fixture);
    const secret = "synthetic protected value";
    fixture.callTool = async (name, args) => {
      const response = await original(name, args);
      if (name === "get_window_state" && JSON.parse(args).include_accessibility_tree) {
        const state = JSON.parse(response.structuredJson!);
        state.elements = [
          {
            element_index: 0,
            element_token: "s1:0",
            role: "Edit",
            label: "Named field",
            value: secret,
            actions: ["set_value"],
          },
          {
            element_index: 1,
            element_token: "s1:1",
            role: "Edit",
            label: secret,
            value: secret,
            actions: ["set_value"],
          },
          {
            element_index: 2,
            element_token: "s1:2",
            role: "Edit",
            label: "Value unavailable",
            actions: [],
          },
        ];
        response.structuredJson = JSON.stringify(state);
      }
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture, "windows");
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      expect(JSON.stringify(observation)).not.toContain(secret);
      expect(observation.roots.map((node) => node.value)).toEqual([
        { redacted: true, reason: "policy" },
        { redacted: true, reason: "policy" },
        { redacted: true, reason: "policy" },
      ]);
      expect(observation.roots[0]).toMatchObject({
        ref: "e1",
        name: "Named field",
        actions: ["set_value"],
      });
      expect(observation.roots[1]).toMatchObject({ ref: "e2", actions: ["set_value"] });
      expect(observation.roots[1]!.name).toBeUndefined();
      await backend.dispatch({
        ...command(observation),
        action: {
          type: "semantic",
          action: "set_value",
          locator: { kind: "ref", ref: "e2" },
          value: "Replacement",
        },
      });
      expect(fixture.calls.find((call) => call.name === "set_value")?.args).toMatchObject({
        element_token: "s1:1",
        value: "Replacement",
        delivery_mode: "background",
      });
    } finally {
      await backend.close();
    }
  });

  test("Windows retains real platform identity and advertises UIA actions and ordinary input", async () => {
    const fixture = new WindowsFixture();
    const backend = await CuaComputerBackend.open(fixture, "windows");
    try {
      expect(backend.identity).toEqual({
        platform: "windows",
        adapterId: "opengeni.cua.windows.v1",
      });
      expect(await backend.capabilities()).toMatchObject({
        semanticObservation: true,
        semanticActions: true,
        backgroundActions: true,
        windowCapture: true,
        pointerInput: true,
        keyboardInput: true,
        backgroundInput: false,
      });
      expect(
        fixture.calls
          .filter((call) => call.name === "check_permissions")
          .every((call) => Object.keys(call.args).length === 0),
      ).toBe(true);
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      expect(observation.roots.map((node) => [node.role, node.actions])).toEqual([
        ["button", ["invoke"]],
        ["textbox", ["set_value"]],
        ["textbox", []],
        ["button", []],
      ]);
      await backend.dispatch(command(observation));
      const fresh = await backend.observe(target.id);
      await backend.dispatch({
        ...command(fresh),
        action: {
          type: "semantic",
          action: "set_value",
          locator: { kind: "ref", ref: fresh.roots[1]!.ref },
          value: "Synthetic Ω",
        },
      });
      expect(fixture.calls.find((call) => call.name === "set_value")?.args).toMatchObject({
        value: "Synthetic Ω",
        delivery_mode: "background",
        pid: 42,
        window_id: 1,
      });
      const latest = await backend.observe(target.id);
      await expect(
        backend.dispatch({
          ...command(latest),
          action: {
            type: "semantic",
            action: "set_value",
            locator: { kind: "ref", ref: latest.roots[2]!.ref },
            value: "Rejected",
          },
        }),
      ).rejects.toMatchObject({
        code: "unsupported",
        dispatched: false,
        message: "This element offers no actions; act on a nearby control or its window instead",
      });
      expect(fixture.calls.filter((call) => call.name === "set_value")).toHaveLength(1);
    } finally {
      await backend.close();
    }
  });

  test("a click, key press or element press CUA only sent is reported as unconfirmed, unlike confirmed ones", async () => {
    const fixture = new Fixture();
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const reported: string[] = [];
      const click = async (label: string) => {
        const frame = await backend.capture(target.id);
        await backend.dispatch(
          {
            ...command(await backend.observe(target.id)),
            expectedFrameId: frame.frameId,
            action: { type: "pointer", action: "click", frameId: frame.frameId, x: 20, y: 20 },
          },
          undefined,
          () => reported.push(label),
        );
      };
      fixture.mutation = result({ effect: "unverifiable", route: "synthetic_events" });
      await click("click");
      await backend.dispatch(
        {
          ...command(await backend.observe(target.id)),
          action: { type: "keyboard", action: "press", value: "Meta+W" },
        },
        undefined,
        () => reported.push("key"),
      );
      // An app in the background can take a press through accessibility and
      // do nothing, as a toolbar button that opens a menu only while its app
      // is active does.
      const invoke = async (label: string) =>
        await backend.dispatch(command(await backend.observe(target.id)), undefined, () =>
          reported.push(label),
        );
      fixture.mutation = result({ effect: "unverifiable", route: "accessibility" });
      await invoke("invoke");
      fixture.mutation = result({ effect: "confirmed", route: "accessibility" });
      await click("confirmed click");
      await invoke("confirmed invoke");
      expect(reported).toEqual(["click", "key", "invoke"]);
    } finally {
      await backend.close();
    }
  });

  test("a click's receipt names the frame last shown, not the capture the click took", async () => {
    // A viewer is shown the window scaled down, while a click captures it at
    // full size to send its input, and shows no image of that capture. A
    // second click on the frame the receipt names, with the pixels of the
    // screenshot last shown, lands where the same pixels did the first time.
    class ScaledFixture extends Fixture {
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const response = await super.callTool(name, argumentsJson);
        const longEdge = (JSON.parse(argumentsJson) as { max_image_dimension?: number })
          .max_image_dimension;
        if (name !== "get_window_state" || !response.images?.length || !longEdge || longEdge >= 200)
          return response;
        const state = JSON.parse(response.structuredJson!);
        Object.assign(state, { screenshot_width: longEdge, screenshot_height: longEdge / 2 });
        const png = Buffer.alloc(24);
        png.writeUInt32BE(0x89504e47, 0);
        png.writeUInt32BE(longEdge, 16);
        png.writeUInt32BE(longEdge / 2, 20);
        response.images = [{ mimeType: "image/png", dataBase64: png.toString("base64") }];
        response.structuredJson = JSON.stringify(state);
        return response;
      }
    }
    const fixture = new ScaledFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const shown = await backend.capture(target.id, {
        format: "png",
        quality: 80,
        maxWidth: 100,
        maxHeight: 100,
      });
      expect([shown.width, shown.height]).toEqual([100, 50]);
      const click = async (frameId: string) =>
        await backend.dispatch({
          ...command(await backend.observe(target.id)),
          expectedFrameId: frameId,
          action: { type: "pointer", action: "click", frameId, x: 10, y: 10 },
        });
      const receipt = await click(shown.frameId);
      expect(receipt?.frameId).toBe(shown.frameId);
      expect((await backend.observe(target.id)).frameId).toBe(shown.frameId);
      await click(receipt!.frameId!);
      const clicks = fixture.calls.filter((call) => call.name === "click");
      expect(clicks.map((call) => [call.args.x, call.args.y])).toEqual([
        [20, 20],
        [20, 20],
      ]);
    } finally {
      await backend.close();
    }
  });

  test("typing right after a click goes to the clicked point when accessibility shows no focused field", async () => {
    // A Simulator device (or a sign-in sheet in one) is drawn outside the
    // window's accessibility tree: the field a click focused is not seen as
    // focused, and CUA refuses typing at the window without a point.
    class OpaqueFieldFixture extends Fixture {
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "type_text" && args.x === undefined) {
          this.calls.push({ name, args });
          return result(
            { effect: "refused", code: "no_focused_text_input", reason: "CUA's own reason" },
            true,
          );
        }
        return await super.callTool(name, argumentsJson);
      }
    }
    const fixture = new OpaqueFieldFixture();
    fixture.mutation = result({ effect: "unverifiable", route: "synthetic_events" });
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const click = async () => {
        const frame = await backend.capture(target.id);
        await backend.dispatch({
          ...command(await backend.observe(target.id)),
          expectedFrameId: frame.frameId,
          action: { type: "pointer", action: "click", frameId: frame.frameId, x: 30, y: 40 },
        });
      };
      const type = async (value: string) =>
        await backend.dispatch({
          ...command(await backend.observe(target.id)),
          action: { type: "keyboard", action: "type", value },
        });
      const typed = () => fixture.calls.filter((call) => call.name === "type_text");

      await click();
      await type("person@example.test");
      expect(typed().map((call) => [call.args.text, call.args.x, call.args.y])).toEqual([
        ["person@example.test", undefined, undefined],
        ["person@example.test", 30, 40],
      ]);
      expect(typed()[1]!.args).not.toHaveProperty("element_token");
      expect(typed()[1]!.args).toMatchObject({ window_id: 1, delivery_mode: "background" });

      // The click is used once: typing again has no point to go to.
      const before = typed().length;
      const refusal = {
        code: "invalid_action",
        dispatched: false,
        message: expect.stringContaining(
          "click it with a pointer action and then type as the next action in this window",
        ),
      };
      await expect(type("again")).rejects.toMatchObject(refusal);
      expect(typed().length).toBe(before + 1);

      // Another action after the click: its point no longer says where the
      // focus is, so nothing is typed there.
      await click();
      await backend.dispatch({
        ...command(await backend.observe(target.id)),
        action: { type: "keyboard", action: "press", value: "Tab" },
      });
      await expect(type("later")).rejects.toMatchObject(refusal);
      expect(typed().every((call) => call.args.text !== "later" || call.args.x === undefined)).toBe(
        true,
      );

      // A click long ago: the window may have changed by other means since
      // (the person, a device's own tools), so nothing is clicked again at
      // its point.
      await click();
      setSystemTime(new Date(Date.now() + 121_000));
      await expect(type("stale")).rejects.toMatchObject(refusal);
      expect(
        typed()
          .filter((call) => call.args.text === "stale")
          .map((call) => call.args.x),
      ).toEqual([undefined]);
    } finally {
      setSystemTime();
      await backend.close();
    }
  });

  test("keys fenced on a reading another read has since replaced go where that reading showed the focus", async () => {
    const fixture = new Fixture();
    fixture.applyFocused = true;
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      // The caller's reading, then another read of the window before the
      // keys arrive (the person's viewer, or a read run alongside them).
      const planned = await backend.observe(target.id);
      const between = await backend.observe(target.id);
      expect(between.observationId).not.toBe(planned.observationId);
      expect(between.focusedRef).toBe(planned.focusedRef);
      const escape = (observation: ComputerBackendObservation) =>
        backend.dispatch({
          ...command(observation),
          action: { type: "keyboard", action: "press", value: "Escape" },
        });
      await escape(planned);
      // The keys go to the focused element of the latest reading, whose
      // token belongs to the snapshot CUA holds now.
      expect(
        [...fixture.calls].reverse().find((call) => call.name === "press_key")?.args,
      ).toMatchObject({ key: "escape", element_token: `s${fixture.snapshot - 1}:0` });
      // When the focus moved since the caller's reading, no keys are sent.
      const before = await backend.observe(target.id);
      fixture.applyFocused = false;
      await backend.observe(target.id);
      const sent = fixture.calls.filter((call) => call.name === "press_key").length;
      await expect(escape(before)).rejects.toMatchObject({
        code: "observation_stale",
        dispatched: false,
        message:
          "The focused element of this window changed since that observation, so no keys were sent; observe the window again",
      });
      expect(fixture.calls.filter((call) => call.name === "press_key")).toHaveLength(sent);
      // A reading this window never had is still refused as before.
      await expect(
        backend.dispatch({
          ...command(before),
          expectedObservationId: "unknown:s1",
          action: { type: "keyboard", action: "press", value: "Escape" },
        }),
      ).rejects.toMatchObject({
        code: "observation_stale",
        message: "CUA action requires the current semantic observation",
      });
    } finally {
      await backend.close();
    }
  });

  test("keys fenced on a replaced reading are refused when nothing was focused or the document changed", async () => {
    const fixture = new Fixture();
    fixture.windowName = "Report A";
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const type = (observation: ComputerBackendObservation) =>
        backend.dispatch({
          ...command(observation),
          action: { type: "keyboard", action: "type", value: "secret" },
        });
      const typed = () => fixture.calls.filter((call) => call.name === "type_text").length;
      const refused = {
        code: "observation_stale",
        dispatched: false,
        message: "CUA action requires the current semantic observation",
      };
      // Nothing focused, then the window shows another document, still with
      // nothing focused: the keys would land wherever the focus is by then.
      const planned = await backend.observe(target.id);
      expect(planned.focusedRef).toBeNull();
      fixture.windowName = "Report B";
      expect((await backend.observe(target.id)).focusedRef).toBeNull();
      await expect(type(planned)).rejects.toMatchObject(refused);
      expect(typed()).toBe(0);
      // Nothing focused in the same document: only the latest reading fences
      // the keys.
      const same = await backend.observe(target.id);
      await backend.observe(target.id);
      await expect(type(same)).rejects.toMatchObject(refused);
      expect(typed()).toBe(0);
      // An element focused in both readings, but of another document.
      fixture.applyFocused = true;
      const focused = await backend.observe(target.id);
      expect(focused.focusedRef).not.toBeNull();
      fixture.windowName = "Report C";
      expect((await backend.observe(target.id)).focusedRef).not.toBeNull();
      await expect(type(focused)).rejects.toMatchObject(refused);
      expect(typed()).toBe(0);
      // The latest reading still fences them.
      await type(await backend.observe(target.id));
      expect(typed()).toBe(1);
    } finally {
      await backend.close();
    }
  });

  test("Windows delivers pointer and keyboard input in the foreground with Windows modifiers", async () => {
    const fixture = new WindowsFixture();
    const backend = await CuaComputerBackend.open(fixture, "windows");
    try {
      const target = (await backend.targets())[0]!;
      const frame = await backend.capture(target.id);
      const observation = await backend.observe(target.id);
      await backend.dispatch({
        ...command(observation),
        expectedFrameId: frame.frameId,
        action: { type: "pointer", action: "click", frameId: frame.frameId, x: 120, y: 80 },
      });
      expect(fixture.calls.find((call) => call.name === "click")?.args).toMatchObject({
        pid: 42,
        window_id: 1,
        x: 120,
        y: 80,
        button: "left",
        count: 1,
        delivery_mode: "foreground",
      });
      await backend.dispatch({
        ...command(await backend.observe(target.id)),
        action: { type: "keyboard", action: "type", value: "Hello Ω" },
      });
      expect(fixture.calls.find((call) => call.name === "type_text")?.args).toMatchObject({
        text: "Hello Ω",
        delivery_mode: "foreground",
      });
      await backend.dispatch({
        ...command(await backend.observe(target.id)),
        action: { type: "keyboard", action: "press", value: "Meta+Shift+S" },
      });
      expect(fixture.calls.find((call) => call.name === "press_key")?.args).toMatchObject({
        key: "s",
        modifiers: ["win", "shift"],
        delivery_mode: "foreground",
      });
      await expect(
        backend.validate({
          ...command(await backend.observe(target.id)),
          action: { type: "keyboard", action: "press", value: "Fn+A" },
        }),
      ).rejects.toMatchObject({ code: "unsupported", dispatched: false });
    } finally {
      await backend.close();
    }
  });

  test("Sessions on one Windows desktop send foreground input one at a time, from fronting the window to giving it back", async () => {
    // One desktop: one window in front, whichever session fronted it last.
    let inFront = 0;
    const typedInto: { session: number; inFront: number }[] = [];
    const desktopInput = desktopInputLease(null);
    const open = async (session: number) => {
      class SessionFixture extends WindowsFixture {
        async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          if (name === "type_text") {
            // Typing takes a while; the keystrokes go to the window in front.
            await Bun.sleep(20);
            typedInto.push({ session, inFront });
          }
          return await super.callTool(name, argumentsJson);
        }
      }
      const fixture = new SessionFixture();
      const backend = await CuaComputerBackend.open(fixture, "windows", {
        desktopInput,
        frontWindow: {
          front: async () => {
            await Bun.sleep(5);
            inFront = session;
            return { front: true, previous: 7 };
          },
          giveBack: async () => {
            await Bun.sleep(5);
            inFront = 7;
          },
        },
      });
      return backend;
    };
    const sessions = [await open(1), await open(2)];
    try {
      await Promise.all(
        sessions.map(async (backend) => {
          const target = (await backend.targets())[0]!;
          for (let round = 0; round < 3; round++)
            await backend.dispatch({
              ...command(await backend.observe(target.id)),
              action: { type: "keyboard", action: "type", value: "Hello" },
            });
        }),
      );
      expect(typedInto).toHaveLength(6);
      for (const typed of typedInto) expect(typed.inFront).toBe(typed.session);
    } finally {
      await Promise.all(sessions.map((backend) => backend.close()));
    }
  });

  test("Windows brings the window to the front before foreground input, and sends nothing when Windows refuses", async () => {
    const fixture = new WindowsFixture();
    const fronted: number[] = [];
    const givenBack: [number, number][] = [];
    let refuse = false;
    const backend = await CuaComputerBackend.open(fixture, "windows", {
      frontWindow: {
        front: async (windowId) => {
          fronted.push(windowId);
          fixture.calls.push({ name: "(front)", args: { windowId } });
          return refuse
            ? { front: false, inFront: '"Search" (SearchHost)' }
            : { front: true, previous: 7 };
        },
        giveBack: async (windowId, previous) => {
          givenBack.push([windowId, previous]);
          fixture.calls.push({ name: "(give back)", args: { windowId, previous } });
        },
      },
    });
    try {
      const target = (await backend.targets())[0]!;
      await backend.dispatch({
        ...command(await backend.observe(target.id)),
        action: { type: "keyboard", action: "type", value: "Hello" },
      });
      const names = fixture.calls.map((call) => call.name);
      expect(names.indexOf("(front)")).toBeGreaterThan(-1);
      expect(names.indexOf("(front)")).toBeLessThan(names.indexOf("type_text"));
      // Typing gives the foreground back afterwards, as CUA does itself.
      expect(names.indexOf("(give back)")).toBeGreaterThan(names.indexOf("type_text"));
      expect(fronted).toEqual([1]);
      expect(givenBack).toEqual([[1, 7]]);
      // Accessibility actions stay in the background: nothing is fronted.
      await backend.dispatch(command(await backend.observe(target.id)));
      expect(fronted).toEqual([1]);
      // A clicked window stays in front, as after CUA's own clicks.
      const frame = await backend.capture(target.id);
      await backend.dispatch({
        ...command(await backend.observe(target.id)),
        expectedFrameId: frame.frameId,
        action: { type: "pointer", action: "click", frameId: frame.frameId, x: 120, y: 80 },
      });
      expect(fronted).toEqual([1, 1]);
      expect(givenBack).toEqual([[1, 7]]);
      refuse = true;
      const typed = fixture.calls.filter((call) => call.name === "type_text").length;
      await expect(
        backend.dispatch({
          ...command(await backend.observe(target.id)),
          action: { type: "keyboard", action: "type", value: "Refused" },
        }),
      ).rejects.toMatchObject({
        code: "unavailable",
        dispatched: false,
        message:
          'Windows kept "Search" (SearchHost) in front and would not bring this window forward, so none of this action\'s input was sent. Close or dismiss that window first, then try again',
      });
      expect(fixture.calls.filter((call) => call.name === "type_text")).toHaveLength(typed);
      expect(givenBack).toEqual([[1, 7]]);
    } finally {
      await backend.close();
    }
  });

  test("Windows CUA's refusal to act on a window that is not in front is a plain definite failure", async () => {
    const answering = (text: string): CuaDesktopRuntime => ({
      callTool: async () => ({
        text,
        images: [],
        isError: true,
        degraded: false,
        rawJson: "{}",
      }),
      shutdown: async () => undefined,
    });
    for (const [name, text] of [
      [
        "type_text",
        "foreground_unavailable: Windows did not confirm exact target HWND 0x101ca for text delivery within 500 ms (actual foreground HWND 0x30130). Windows refused the foreground change, usually because another window holds the foreground lock; no input was sent.",
      ],
      [
        "click",
        "foreground_unavailable: Windows did not activate exact target HWND 0x101ca (actual foreground HWND 0x30130); no mouse input was sent",
      ],
      [
        "click",
        "foreground_unavailable: exact target HWND 0x101ca disappeared before mouse input could be sent",
      ],
    ] as const)
      await expect(callDesktop(answering(text), name, {}, true)).rejects.toMatchObject({
        code: "unavailable",
        dispatched: false,
        retryable: true,
        message:
          "Windows did not keep this window in front for the input, so none of it was sent; try again",
      });
    // After a click CUA already sent, the same prefix means the click landed
    // but the window it expected was not in front afterwards.
    await expect(
      callDesktop(
        answering(
          "foreground_unavailable: exact target HWND 0x101ca or a verified same-process post-action window was not foreground after the click (actual foreground HWND 0x30130)",
        ),
        "click",
        {},
        true,
      ),
    ).rejects.toMatchObject({
      code: "outcome_unknown",
      dispatched: true,
      retryable: false,
      message:
        "The input was sent, but Windows did not keep this window in front afterwards, so its effect is unknown; observe the window before acting again",
    });
  });

  test("a call to a CUA worker that is gone says the helper stopped, not that input may have run", async () => {
    // As CUA's SDK reports them once its private worker exited.
    const failing = (error: unknown): CuaDesktopRuntime => ({
      callTool: async () => {
        throw error;
      },
      shutdown: async () => undefined,
    });
    const shutdown = Object.assign(new Error("DriverError.Shutdown"), { tag: "Shutdown" });
    const interrupted = Object.assign(new Error("DriverError.ActionInterrupted"), {
      tag: "ActionInterrupted",
      inner: { completion: 0, reason: "private worker exited before the request was written" },
    });
    for (const error of [shutdown, interrupted])
      for (const mutation of [false, true])
        await expect(callDesktop(failing(error), "click", {}, mutation)).rejects.toBeInstanceOf(
          ComputerHelperStoppedError,
        );
    // A worker that stopped while it ran the call may have acted.
    const during = Object.assign(new Error("DriverError.ActionInterrupted"), {
      tag: "ActionInterrupted",
      inner: { completion: 0, reason: "private worker exited while handling the request" },
    });
    await expect(callDesktop(failing(during), "click", {}, true)).rejects.toMatchObject({
      code: "outcome_unknown",
      dispatched: true,
    });
  });

  test("Windows CUA's value-pattern refusal is a definite refusal that says to click and type", async () => {
    const fixture = new WindowsFixture();
    const original = fixture.callTool.bind(fixture);
    fixture.callTool = async (name, args) => {
      const response = await original(name, args);
      if (name === "set_value")
        return {
          text: "set_value: element [1] does not implement ValuePattern or RangeValuePattern.",
          images: [],
          isError: true,
          degraded: false,
          rawJson: "{}",
        };
      if (name === "get_window_state") {
        const state = JSON.parse(response.structuredJson!);
        if (state.elements) state.elements[1].label = "Text Editor";
        response.structuredJson = JSON.stringify(state);
      }
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture, "windows", { frontWindow: null });
    try {
      const observation = await backend.observe((await backend.targets())[0]!.id);
      const field = observation.roots.find((node) => node.name === "Text Editor")!;
      let unconfirmed = 0;
      await expect(
        backend.dispatch(
          {
            ...command(observation),
            action: {
              type: "semantic",
              locator: { kind: "ref", ref: field.ref },
              action: "set_value",
              value: "pannekake",
            },
          },
          undefined,
          () => {
            unconfirmed += 1;
          },
        ),
      ).rejects.toMatchObject({
        code: "unsupported",
        dispatched: false,
        message:
          "Windows would not set this element's value, so nothing was changed: if it is a text field, click into it and type the text instead",
      });
      expect(unconfirmed).toBe(0);
      expect(fixture.calls.filter((call) => call.name === "set_value")).toHaveLength(1);
      expect(fixture.calls.some((call) => call.name === "bring_to_front")).toBe(false);
    } finally {
      await backend.close();
    }
  });

  test("Windows CUA's text-only value-pattern refusal is definitely not dispatched", async () => {
    // Windows CUA refuses set_value on Notepad's document with this text only:
    // it disables the window for the write, and the field then refuses it.
    const refusal =
      "set_value: element [1] does not implement ValuePattern or RangeValuePattern. For controls with TogglePattern (CheckBox) or SelectionItemPattern (RadioButton / ComboBoxItem), use the `click` tool instead.";
    // The refusal on its own is definite: CUA wrote nothing.
    await expect(
      callDesktop(
        {
          callTool: async () => ({
            text: refusal,
            images: [],
            isError: true,
            degraded: false,
            rawJson: "{}",
          }),
          shutdown: async () => undefined,
        },
        "set_value",
        {},
        true,
      ),
    ).rejects.toMatchObject({
      code: "unsupported",
      dispatched: false,
      cuaCode: WINDOWS_SET_VALUE_REFUSED,
    });
  });

  test("Windows capture requires exact native publication, including failed-image envelopes", async () => {
    for (const change of [
      { capture_id: undefined },
      { pid: 43 },
      { window_id: 2 },
      { screenshot_error: "synthetic capture failure" },
      { screenshot_frame_valid: false },
      { screenshot_width: 201 },
    ]) {
      const fixture = new WindowsFixture();
      const original = fixture.callTool.bind(fixture);
      fixture.callTool = async (name, args) => {
        const response = await original(name, args);
        if (name === "get_window_state")
          response.structuredJson = JSON.stringify({
            ...JSON.parse(response.structuredJson!),
            ...change,
          });
        return response;
      };
      const backend = await CuaComputerBackend.open(fixture, "windows");
      try {
        const target = (await backend.targets())[0]!;
        await expect(backend.capture(target.id)).rejects.toMatchObject({
          code: "unsupported",
          dispatched: false,
          message: expect.stringContaining("no usable picture"),
        });
        expect(
          fixture.calls.some((call) => call.name === "click" || call.name === "set_value"),
        ).toBe(false);
      } finally {
        await backend.close();
      }
    }
  });

  test("Windows refuses a picture of a window it does not show, saying how to show it", async () => {
    // CUA lists a cloaked window (another virtual desktop, a suspended app's
    // old frame) or a minimized one as not on screen. Its elements are still
    // read; no picture is asked of it, since CUA has none to give.
    class HiddenWindowFixture extends WindowsFixture {
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const response = await super.callTool(name, argumentsJson);
        if (name === "list_windows") {
          const data = JSON.parse(response.structuredJson!);
          data.windows[0].is_on_screen = false;
          response.structuredJson = JSON.stringify(data);
        }
        return response;
      }
    }
    const fixture = new HiddenWindowFixture();
    const backend = await CuaComputerBackend.open(fixture, "windows");
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      expect(observation.nodeCount).toBeGreaterThan(0);
      const before = fixture.calls.length;
      await expect(backend.capture(target.id)).rejects.toMatchObject({
        code: "unsupported",
        retryable: false,
        dispatched: false,
        message: expect.stringContaining(
          "Windows is not showing it on this screen (it is on another virtual desktop, or its app is suspended), so it has no picture. Its elements can still be read",
        ),
      });
      // It names only what is there to do: the person shows the window. No
      // tool brings a window forward here (focus is macOS only).
      await expect(backend.capture(target.id)).rejects.toMatchObject({
        message: expect.stringMatching(
          /To see it, it has to be shown on screen again, for example by the person from the taskbar; then observe it again\.$/u,
        ),
      });
      await expect(backend.capture(target.id)).rejects.not.toMatchObject({
        message: expect.stringContaining("bring_to_front"),
      });
      expect(
        fixture.calls
          .slice(before)
          .some(
            (call) => call.name === "get_window_state" && call.args.include_screenshot === true,
          ),
      ).toBe(false);
    } finally {
      await backend.close();
    }
  });

  test("a Windows window hidden after it was listed is refused as not shown, not as a failure", async () => {
    // Listed on screen, then cloaked before its picture was taken: CUA
    // refuses the capture, and the listing read afterwards says why.
    class HiddenLaterFixture extends WindowsFixture {
      hidden = false;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        const response = await super.callTool(name, argumentsJson);
        if (name === "list_windows" && this.hidden) {
          const data = JSON.parse(response.structuredJson!);
          data.windows[0].is_on_screen = false;
          response.structuredJson = JSON.stringify(data);
        }
        if (name === "get_window_state" && args.include_screenshot) {
          this.hidden = true;
          response.structuredJson = JSON.stringify({
            ...JSON.parse(response.structuredJson!),
            screenshot_error: "cannot capture window 0x1: Windows is not showing it",
          });
          response.images = [];
        }
        return response;
      }
    }
    const fixture = new HiddenLaterFixture();
    const backend = await CuaComputerBackend.open(fixture, "windows");
    try {
      const target = (await backend.targets())[0]!;
      await expect(backend.capture(target.id)).rejects.toMatchObject({
        code: "unsupported",
        dispatched: false,
        message: expect.stringContaining("so it has no picture"),
      });
      // Refused at once, not tried again as a failed read.
      expect(
        fixture.calls.filter(
          (call) => call.name === "get_window_state" && call.args.include_screenshot === true,
        ),
      ).toHaveLength(1);
    } finally {
      await backend.close();
    }
  });

  test("a window whose picture cannot be verified is still observed through its elements", async () => {
    // A window with a sheet sticking out past it: CUA reads its tree, but the
    // picture it takes does not match the window's size.
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    fixture.callTool = async (name, argumentsJson) => {
      const response = await original(name, argumentsJson);
      const args = JSON.parse(argumentsJson) as Record<string, unknown>;
      if (name === "get_window_state" && args.include_screenshot)
        response.structuredJson = JSON.stringify({
          ...JSON.parse(response.structuredJson!),
          screenshot_frame_valid: false,
        });
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      expect(observation.nodeCount).toBeGreaterThan(0);
      expect(observation.frameId).toBeNull();
      // The picture alone is refused, saying what still works.
      await expect(backend.capture(target.id)).rejects.toMatchObject({
        code: "unsupported",
        retryable: false,
        dispatched: false,
        message: expect.stringContaining("Its elements can still be read"),
      });
    } finally {
      await backend.close();
    }
  });

  test("reports a walk that ran out of time as an incomplete observation", async () => {
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    let partial = true;
    fixture.callTool = async (name, argumentsJson) => {
      const response = await original(name, argumentsJson);
      const args = JSON.parse(argumentsJson) as Record<string, unknown>;
      if (name === "get_window_state" && args.include_accessibility_tree && partial) {
        const state = JSON.parse(response.structuredJson!);
        Object.assign(state, {
          truncated: true,
          truncation_reason: "timeout",
          nodes_visited: 296,
          nodes_pending: 567,
        });
        response.structuredJson = JSON.stringify(state);
      }
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const cut = await backend.observe(target.id);
      expect(cut.incomplete).toEqual({ reason: "time_budget", unreadCount: 567 });
      expect(cut.roots.length).toBeGreaterThan(0);
      // An element named by role that the partial reading never reached may
      // still be there: the refusal says the reading stopped early.
      const cancel = (observation: typeof cut) =>
        backend.dispatch({
          ...command(observation),
          action: {
            type: "semantic",
            action: "invoke",
            locator: { kind: "role", role: "button", name: "Cancel" },
          },
        });
      await expect(cancel(cut)).rejects.toMatchObject({
        code: "locator_not_found",
        dispatched: false,
        message:
          "CUA locator must resolve to exactly one observed element; none matched, but the latest reading of this window stopped early, so the element may be beyond where it stopped: observe the window again, or use the screenshot",
      });
      partial = false;
      const whole = await backend.observe(target.id);
      expect(whole.incomplete).toBeUndefined();
      // A whole reading refuses it as before.
      await expect(cancel(whole)).rejects.toMatchObject({
        code: "locator_not_found",
        message: "CUA locator must resolve to exactly one observed element",
      });
    } finally {
      await backend.close();
    }
  });

  test("reads an app that did not answer in time as an incomplete observation, keeping its refs", async () => {
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    let busy = false;
    fixture.callTool = async (name, argumentsJson) => {
      const response = await original(name, argumentsJson);
      const args = JSON.parse(argumentsJson) as Record<string, unknown>;
      if (name === "get_window_state" && args.include_accessibility_tree && busy) {
        // An app tracking an open menu answers no accessibility request:
        // CUA reads nothing, keeps the last snapshot and says why.
        const state = JSON.parse(response.structuredJson!);
        delete state.snapshot_id;
        Object.assign(state, {
          elements: [],
          tree_markdown: "",
          truncated: true,
          truncation_reason: "timeout",
          nodes_pending: 1,
          degraded: true,
          degraded_reason: "ax_app_unresponsive: pid 42 did not answer accessibility",
        });
        response.structuredJson = JSON.stringify(state);
      }
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const first = await backend.observe(target.id);
      busy = true;
      const unanswered = await backend.observe(target.id);
      expect(unanswered.roots).toEqual([]);
      expect(unanswered.incomplete).toEqual({ reason: "time_budget", unreadCount: 1 });
      expect(unanswered.observationId).not.toBe(first.observationId);
      // It shows no focused element, so keys sent on it are refused rather
      // than sent to the last reading's focused element.
      for (const keys of [
        { type: "keyboard", action: "press", value: "Enter" },
        { type: "keyboard", action: "type", value: "Hello" },
      ] as const)
        await expect(
          backend.dispatch({
            ...command(first),
            expectedObservationId: unanswered.observationId,
            action: keys,
          }),
        ).rejects.toMatchObject({
          code: "invalid_action",
          dispatched: false,
          message:
            "The app did not answer the latest reading of this window, so it shows no focused element and no keys were sent: observe the window again, then send them",
        });
      expect(
        fixture.calls.filter((call) => call.name === "press_key" || call.name === "type_text"),
      ).toEqual([]);
      // A ref of the last reading still acts, naming the unanswered reading.
      await backend.dispatch({
        ...command(first),
        expectedObservationId: unanswered.observationId,
      });
      expect(fixture.calls.filter((call) => call.name === "click").at(-1)?.args).toMatchObject({
        element_token: "s1:0",
      });
    } finally {
      await backend.close();
    }
  });

  test("refuses keys based on a reading the app did not answer, even after a later answered one", async () => {
    const fixture = new Fixture();
    fixture.applyFocused = true;
    const original = fixture.callTool.bind(fixture);
    let busy = false;
    fixture.callTool = async (name, argumentsJson) => {
      const response = await original(name, argumentsJson);
      const args = JSON.parse(argumentsJson) as Record<string, unknown>;
      if (name === "get_window_state" && args.include_accessibility_tree && busy) {
        const state = JSON.parse(response.structuredJson!);
        delete state.snapshot_id;
        Object.assign(state, {
          elements: [],
          tree_markdown: "",
          truncated: true,
          truncation_reason: "timeout",
          nodes_pending: 1,
          degraded: true,
          degraded_reason: "ax_app_unresponsive: pid 42 did not answer accessibility",
        });
        response.structuredJson = JSON.stringify(state);
      }
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const first = await backend.observe(target.id);
      expect(first.focusedRef).not.toBeNull();
      busy = true;
      const unanswered = await backend.observe(target.id);
      expect(unanswered.focusedRef).toBeNull();
      busy = false;
      // The app answers again, with the same element focused as before.
      const answered = await backend.observe(target.id);
      expect(answered.focusedRef).toBe(first.focusedRef);
      // The caller saw no focused element in the reading it names: its keys
      // would go to one it never saw.
      await expect(
        backend.dispatch({
          ...command(first),
          expectedObservationId: unanswered.observationId,
          action: { type: "keyboard", action: "type", value: "Hello" },
        }),
      ).rejects.toMatchObject({
        code: "observation_stale",
        dispatched: false,
        message: "CUA action requires the current semantic observation",
      });
      expect(fixture.calls.filter((call) => call.name === "type_text")).toEqual([]);
      // The answered reading, or the one before the unanswered one, still
      // fences them.
      for (const reading of [answered, first]) {
        await backend.dispatch({
          ...command(first),
          expectedObservationId: reading.observationId,
          action: { type: "keyboard", action: "type", value: "Hello" },
        });
      }
      expect(fixture.calls.filter((call) => call.name === "type_text")).toHaveLength(2);
    } finally {
      await backend.close();
    }
  });

  test("invokes controls and opens their menu through the native button contract", async () => {
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    let invoked = 0,
      menus = 0;
    fixture.callTool = async (name, argumentsJson) => {
      const response = await original(name, argumentsJson);
      const args = JSON.parse(argumentsJson) as Record<string, unknown>;
      if (name === "get_window_state" && args.include_accessibility_tree) {
        const state = JSON.parse(response.structuredJson!);
        state.elements[0].actions.push("AXShowMenu");
        response.structuredJson = JSON.stringify(state);
      }
      if (name === "click") {
        // Current CUA's typed click input refuses the old action field. Both
        // pinned Mac CUA and the current contract use right for AXShowMenu.
        if ("action" in args)
          return result({ status: "refused", refusal: { code: "invalid_arguments" } }, true);
        if (args.button === "right") menus++;
        else invoked++;
      }
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      await backend.dispatch(command(await backend.observe(target.id)));
      const observed = await backend.observe(target.id);
      const menu = command(observed);
      menu.action = {
        type: "semantic",
        locator: { kind: "ref", ref: observed.roots[0]!.ref },
        action: "show_menu",
      };
      await backend.dispatch(menu);
      expect({ invoked, menus }).toEqual({ invoked: 1, menus: 1 });
      expect(fixture.calls.filter((call) => call.name === "click")).toHaveLength(2);
    } finally {
      await backend.close();
    }
  });

  test("focuses a macOS control through CUA's element focus click", async () => {
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    const focused: Record<string, unknown>[] = [];
    fixture.callTool = async (name, argumentsJson) => {
      const args = JSON.parse(argumentsJson) as Record<string, unknown>;
      if (name === "click" && args.action === "focus") focused.push(args);
      return await original(name, argumentsJson);
    };
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const observed = await backend.observe(target.id);
      expect(observed.roots[0]!.actions).toEqual(["invoke", "focus"]);
      expect(observed.roots[1]!.actions).toEqual(["set_value", "focus"]);
      const focus = command(observed);
      focus.action = {
        type: "semantic",
        locator: { kind: "ref", ref: observed.roots[0]!.ref },
        action: "focus",
      };
      await backend.dispatch(focus);
      // The ref is Opengeni's; CUA gets its own token of the latest snapshot.
      expect(focused).toEqual([
        expect.objectContaining({
          element_token: `${observed.observationId.split(":").pop()}:0`,
          action: "focus",
          delivery_mode: "background",
        }),
      ]);
    } finally {
      await backend.close();
    }
  });

  test("an element that cannot take the focus says what to do instead", async () => {
    const fixture = new LinuxPermissionsFixture();
    const backend = await CuaComputerBackend.open(fixture, "linux");
    try {
      const target = (await backend.targets())[0]!;
      const observed = await backend.observe(target.id);
      const focus = command(observed);
      focus.action = {
        type: "semantic",
        locator: { kind: "ref", ref: observed.roots[0]!.ref },
        action: "focus",
      };
      await expect(backend.dispatch(focus)).rejects.toMatchObject({
        code: "unsupported",
        message:
          "Elements cannot be focused on their own here: invoke the element, or set its value",
      });
    } finally {
      await backend.close();
    }
  });

  test("keeps tokens current, redacts protected values and never calls browser tools", async () => {
    const fixture = new Fixture(),
      backend = await CuaComputerBackend.open(fixture);
    try {
      expect(backend.initialCapabilities.backgroundInput).toBe(true);
      expect((await backend.capabilities()).backgroundInput).toBe(true);
      const target = (await backend.targets())[0]!;
      const first = await backend.observe(target.id);
      expect(JSON.stringify(first)).not.toContain("must-not-leak");
      const second = await backend.observe(target.id);
      // CUA honours only its latest tokens: the ref, the same in both
      // readings, is sent as its element's token from the latest one.
      expect(second.roots[0]!.ref).toBe(first.roots[0]!.ref);
      await backend.dispatch(command(first));
      expect(fixture.calls.filter((call) => call.name === "click").at(-1)?.args).toMatchObject({
        element_token: second.observationId.split(":").pop() + ":0",
      });
      const fresh = await backend.observe(target.id);
      await backend.validate(command(fresh));
      await backend.dispatch(command(fresh));
      // The same ref acts again while its element is unchanged, as a page ref
      // does in a browser.
      await backend.dispatch(command(fresh));
      expect(fixture.calls.filter((call) => call.name === "click")).toHaveLength(3);
      expect(
        fixture.calls.every((call) => !call.name.startsWith("browser_") && call.name !== "page"),
      ).toBe(true);
    } finally {
      await backend.close();
    }
    expect(fixture.stopped).toBe(true);
  });

  test("maps viewer coordinates into fresh action captures for repeated scroll/drag", async () => {
    const fixture = new Fixture(),
      backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      const frame = await backend.capture(target.id);
      const capturesBeforeInput = fixture.captures;
      const click: ComputerBackendActionCommand = {
        ...command(observation),
        expectedFrameId: frame.frameId,
        action: { type: "pointer", action: "click", frameId: frame.frameId, x: 120, y: 80 },
      };
      await backend.validate({
        ...click,
        action: {
          type: "pointer",
          action: "drag",
          frameId: frame.frameId,
          x: 120,
          y: 80,
          endX: 130,
          endY: 80,
        },
      });
      await expect(
        backend.validate({ ...click, expectedFrameId: "other-frame" }),
      ).rejects.toMatchObject({ code: "frame_stale" });
      await backend.dispatch(click);
      expect(fixture.calls.find((call) => call.name === "click")?.args).toMatchObject({
        x: 120,
        y: 80,
        delivery_mode: "background",
      });
      await backend.dispatch({
        ...click,
        action: {
          type: "pointer",
          action: "scroll",
          frameId: frame.frameId,
          x: 120,
          y: 80,
          deltaY: 200,
        },
      });
      await backend.dispatch({
        ...click,
        action: {
          type: "pointer",
          action: "drag",
          frameId: frame.frameId,
          x: 120,
          y: 80,
          endX: 130,
          endY: 80,
        },
      });
      expect(fixture.captures).toBe(capturesBeforeInput + 3);
      expect(fixture.calls.find((call) => call.name === "scroll")?.args).toMatchObject({
        direction: "down",
        amount: 2,
      });
      expect(fixture.calls.find((call) => call.name === "drag")?.args).toMatchObject({
        from_x: 120,
        to_x: 130,
      });
    } finally {
      await backend.close();
    }
  });

  test("refreshes target generations after disappearance and does not cross windows", async () => {
    const fixture = new Fixture(),
      backend = await CuaComputerBackend.open(fixture);
    try {
      const first = (await backend.targets())[0]!;
      const observation = await backend.observe(first.id);
      fixture.live = false;
      await backend.targets();
      await expect(backend.dispatch(command(observation))).rejects.toMatchObject({
        code: "target_not_found",
        dispatched: false,
      });
      fixture.live = true;
      expect((await backend.targets())[0]!.targetGeneration).not.toBe(first.targetGeneration);
      await expect(backend.dispatch(command(observation))).rejects.toMatchObject({
        code: "target_stale",
      });
    } finally {
      await backend.close();
    }
  });

  test("refs carry over between readings of the document a window shows, even when its listed title is stale", async () => {
    const fixture = new Fixture();
    fixture.windowName = "Billing - Northwind Admin";
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const billing = await backend.observe(target.id);
      // The observation names the window by the page its reading shows.
      expect(billing.target.title).toBe("Billing - Northwind Admin");
      // An action opened another page: the window still lists the old title
      // until the windows are listed again, but the reading shows the new one.
      fixture.windowName = "Accounts - Northwind Admin";
      const opened = await backend.observe(target.id);
      expect(opened.roots[0]!.ref).not.toBe(billing.roots[0]!.ref);
      expect(opened.target.title).toBe("Accounts - Northwind Admin");
      expect((await backend.targets())[0]!.title).toBe("Fixture");
      fixture.title = "Accounts - Northwind Admin";
      await backend.targets();
      const relisted = await backend.observe(target.id);
      expect(relisted.roots[0]!.ref).toBe(opened.roots[0]!.ref);
      const latest = fixture.snapshot;
      await backend.dispatch({
        ...command(relisted),
        action: {
          type: "semantic",
          locator: { kind: "ref", ref: opened.roots[0]!.ref },
          action: "invoke",
        },
      });
      expect(
        [...fixture.calls].reverse().find((call) => call.name === "click")?.args,
      ).toMatchObject({ element_token: `s${latest}:0` });
    } finally {
      await backend.close();
    }
  });

  test("an observation's title is its window element's own label, clipped, or else the listed title", async () => {
    const fixture = new Fixture();
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      fixture.windowName = "";
      expect((await backend.observe(target.id)).target.title).toBe("Fixture");
      fixture.windowName = "Report ".repeat(1_000);
      const long = await backend.observe(target.id);
      expect(long.target.title).toHaveLength(4_096);
      expect(long.target.title.startsWith("Report Report")).toBe(true);
    } finally {
      await backend.close();
    }
  });

  test("a ref from an earlier observation names the same element in the latest one; an unknown one says what is current", async () => {
    const fixture = new Fixture();
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const seen = await backend.observe(target.id);
      // An action without fences is checked against a fresh observation. CUA
      // mints new tokens for it, but an element that stayed keeps its ref,
      // which now names the fresh token.
      const fresh = await backend.observe(target.id);
      expect(fresh.roots[0]!.ref).toBe(seen.roots[0]!.ref);
      expect(fresh.observationId).not.toBe(seen.observationId);
      await backend.dispatch({
        ...command(fresh),
        action: {
          type: "semantic",
          locator: { kind: "ref", ref: seen.roots[0]!.ref },
          action: "invoke",
        },
      });
      expect(
        [...fixture.calls].reverse().find((call) => call.name === "click")?.args,
      ).toMatchObject({ element_token: expect.stringMatching(/^s[0-9a-f]+:0$/u) });
      const freshToken = (
        [...fixture.calls].reverse().find((call) => call.name === "click")!.args as {
          element_token: string;
        }
      ).element_token;
      // A ref action may name the observation its ref came from, even after
      // the window was read again.
      const again = await backend.observe(target.id);
      await backend.dispatch({ ...command(seen), targetId: again.target.id });
      const againToken = (
        [...fixture.calls].reverse().find((call) => call.name === "click")!.args as {
          element_token: string;
        }
      ).element_token;
      expect(againToken).not.toBe(freshToken);
      // Other actions still need the latest observation.
      await expect(
        backend.dispatch({
          ...command(seen),
          action: { type: "semantic", locator: { kind: "role", role: "button" }, action: "invoke" },
        }),
      ).rejects.toMatchObject({ code: "observation_stale", dispatched: false });
      // Another element changing leaves a ref alone.
      fixture.fieldLabel = "Password again";
      const sibling = await backend.observe(target.id);
      expect(sibling.roots[0]!.ref).toBe(seen.roots[0]!.ref);
      expect(sibling.roots[1]!.ref).not.toBe(seen.roots[1]!.ref);
      fixture.fieldLabel = "Password";
      // Once its element changed, or the window's title did (a Delete button
      // can look the same for another document), an earlier ref is refused
      // before any input, without quoting any label.
      const clicks = fixture.calls.filter((call) => call.name === "click").length;
      for (const change of [
        async () => {
          fixture.applyLabel = "Apply all";
        },
        async () => {
          fixture.title = "Another document";
          await backend.targets();
        },
      ]) {
        const before = await backend.observe(target.id);
        await change();
        const changed = await backend.observe(target.id);
        await expect(
          backend.dispatch({
            ...command(changed),
            action: {
              type: "semantic",
              locator: { kind: "ref", ref: before.roots[0]!.ref },
              action: "invoke",
            },
          }),
        ).rejects.toMatchObject({
          code: "observation_stale",
          dispatched: false,
          message: `CUA ref ${before.roots[0]!.ref} is from an earlier observation, and the window has changed since; use a ref from the latest observation (${changed.observationId.split(":").pop()})`,
        });
      }
      expect(fixture.calls.filter((call) => call.name === "click").length).toBe(clicks);
      // CUA's own stale refusal says what the caller does, not CUA's tool names.
      fixture.mutation = result(
        {
          effect: "refused",
          refusal: {
            code: "stale_element_token",
            message: "element_token is stale; call get_window_state again to refresh",
          },
        },
        true,
      );
      await expect(
        backend.dispatch(command(await backend.observe(target.id))),
      ).rejects.toMatchObject({
        code: "observation_stale",
        dispatched: false,
        message:
          "CUA refused the element reference because the window was read again since; observe it again and act on a ref from that observation",
      });
      // An element CUA places in another window of the app that is not a
      // target here: say nothing was done, without CUA's own tool or a
      // window that cannot be observed.
      fixture.mutation = result(
        {
          effect: "refused",
          refusal: {
            code: "element_outside_target_window",
            message:
              "Background input refused (element_outside_target_window): the addressed element belongs to window 9, a separate window of this app, not to window 1; read window 9 with get_window_state and address the element there",
          },
        },
        true,
      );
      await expect(
        backend.dispatch(command(await backend.observe(target.id))),
      ).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message: `That element is in another window of this app, not in ${target.id}, so nothing was done`,
      });
      fixture.mutation = result({ effect: "confirmed", route: "accessibility" });
      fixture.applyLabel = "Apply";
      fixture.fieldLabel = "Password";
      fixture.title = "Fixture";
      await backend.targets();
      const latest = await backend.observe(target.id);
      await expect(
        backend.dispatch({
          ...command(latest),
          action: { type: "semantic", locator: { kind: "ref", ref: "s99:0" }, action: "invoke" },
        }),
      ).rejects.toMatchObject({
        code: "locator_not_found",
        message: `CUA ref s99:0 is not in a recent observation of this window; observe it again and use a ref from the latest observation (${latest.observationId.split(":").pop()})`,
      });
      // macOS accepts the usual names for the command key, and a shortcut goes
      // through CUA's hotkey, which reaches a background app's menus.
      await backend.dispatch({
        ...command(latest),
        action: { type: "keyboard", action: "press", value: "super+n" },
      });
      expect(
        [...fixture.calls].reverse().find((call) => call.name === "hotkey")?.args,
      ).toMatchObject({
        pid: 42,
        window_id: 1,
        keys: ["cmd", "n"],
        delivery_mode: "background",
      });
      // A single key is still a key press.
      await backend.dispatch({
        ...command(await backend.observe(target.id)),
        action: { type: "keyboard", action: "press", value: "Enter" },
      });
      expect(
        [...fixture.calls].reverse().find((call) => call.name === "press_key")?.args,
      ).toMatchObject({ key: "return", modifiers: [] });
      // A menu item macOS keeps disabled in the background is refused, clearly.
      fixture.mutation = result(
        {
          effect: "refused",
          refusal: {
            code: "background_unavailable",
            message: "Save is disabled while TextEdit is in the background",
          },
        },
        true,
      );
      await expect(
        backend.dispatch({
          ...command(await backend.observe(target.id)),
          action: { type: "keyboard", action: "press", value: "cmd+s" },
        }),
      ).rejects.toMatchObject({
        code: "unsupported",
        dispatched: false,
        message:
          "CUA hotkey refused the operation: Save is disabled while TextEdit is in the background",
      });
    } finally {
      await backend.close();
    }
  });

  test("a macOS sheet is reached through its window, and refusals say how", async () => {
    // A Save sheet has its own window id inside its document window, but its
    // controls are in the document window's tree. While the sheet has focus,
    // CUA refuses background keys to either window.
    class SheetFixture extends Fixture {
      sheet = true;
      showSheet = true;
      other = false;
      withDecoy = true;
      decoyUnreadable = false;
      // Another window of the app that the sheet also lies within.
      decoy = { x: 90, y: 55, width: 130, height: 70 };
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "list_windows") {
          this.calls.push({ name, args });
          return result({
            windows: [
              {
                pid: 42,
                window_id: 1,
                title: "Untitled",
                app_name: "TextEdit",
                bounds: { x: 50, y: 50, width: 200, height: 100 },
              },
              ...(this.sheet
                ? [
                    {
                      pid: 42,
                      window_id: 2,
                      title: "Save",
                      app_name: "TextEdit",
                      bounds: { x: 101, y: 60, width: 100, height: 60 },
                    },
                    ...(this.withDecoy
                      ? [
                          {
                            pid: 42,
                            window_id: 4,
                            title: "Decoy",
                            app_name: "TextEdit",
                            bounds: this.decoy,
                          },
                        ]
                      : []),
                  ]
                : []),
              ...(this.other
                ? [
                    {
                      pid: 42,
                      window_id: 3,
                      title: "Other",
                      app_name: "TextEdit",
                      bounds: { x: 400, y: 50, width: 200, height: 100 },
                    },
                  ]
                : []),
            ],
          });
        }
        if (name === "get_window_state" && args.window_id === 2) {
          // CUA produces neither its pixels nor its accessibility tree.
          if (!args.include_accessibility_tree)
            return {
              text: "No content produced (neither AX tree nor screenshot succeeded)",
              images: [],
              isError: true,
              degraded: false,
              rawJson: "{}",
            };
          this.calls.push({ name, args });
          return result({
            pid: 42,
            window_id: 2,
            degraded_reason:
              "ax_window_unresolved: window_id 2 exists and is owned by pid 42, but none of the AXWindow elements reports it",
          });
        }
        if (name === "get_window_state" && args.window_id === 4 && this.decoyUnreadable)
          return result({ error: { code: "ax_timeout", message: "no answer" } }, true);
        const response = await super.callTool(name, argumentsJson);
        // The other window reads normally, without the sheet.
        if (name === "get_window_state" && args.window_id === 4) {
          const state = JSON.parse(response.structuredJson!);
          response.structuredJson = JSON.stringify({
            ...state,
            window_id: 4,
            window_bounds: this.decoy,
          });
        }
        if (name === "get_window_state" && args.window_id === 1 && this.sheet && this.showSheet) {
          const state = JSON.parse(response.structuredJson!);
          if (state.elements) {
            state.elements.push({
              element_index: 2,
              element_token: `s${this.snapshot}:2`,
              role: "AXSheet",
              label: "save",
              actions: ["AXRaise"],
              frame: { x: 101, y: 60, w: 100, h: 60 },
            });
            response.structuredJson = JSON.stringify(state);
          }
        }
        return response;
      }
    }
    const fixture = new SheetFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      await backend.targets();
      // The sheet's own window has no tree: point at the window it belongs to,
      // the one whose reading now shows the sheet, though another window of
      // the app holds it too and is centered on it exactly.
      fixture.decoy = { x: 76, y: 55, width: 150, height: 70 };
      await backend.targets();
      await expect(backend.observe("cua:window:42:2")).rejects.toMatchObject({
        code: "target_stale",
        message:
          "cua:window:42:2 is a sheet attached to the window cua:window:42:1, and its controls are read and used through that window: observe cua:window:42:1 and act on its refs",
      });
      // The other window was read too, and does not show the sheet.
      expect(
        (await backend.observe("cua:window:42:4")).roots.some((node) => node.role === "AXSheet"),
      ).toBe(false);
      // When no window shows it now, no parent is guessed. While a window it
      // lies within could not be read, that window may still hold it.
      fixture.showSheet = false;
      fixture.decoyUnreadable = true;
      await expect(backend.observe("cua:window:42:2")).rejects.toMatchObject({
        code: "target_stale",
        message:
          "cua:window:42:2 cannot be read on its own. If it is a sheet or panel of another window of this app, its controls are in that window's observation: observe the window it belongs to (one of cua:window:42:1, cua:window:42:4) and act on its refs",
      });
      // Every window it lies within was read and none shows it (a window that
      // leaves its sheet out of its accessibility tree): sending the caller
      // back to those windows would only lead here again.
      fixture.decoyUnreadable = false;
      await expect(backend.observe("cua:window:42:2")).rejects.toMatchObject({
        code: "target_stale",
        message:
          "cua:window:42:2 cannot be read through accessibility, so its controls cannot be used from here: use another way the app offers, or ask the person to finish it at the computer",
      });
      // The same panel with nothing else open: keys refused for the window it
      // is on do not send the caller to the panel, which cannot be read.
      fixture.withDecoy = false;
      await backend.targets();
      await expect(backend.observe("cua:window:42:2")).rejects.toMatchObject({
        code: "target_stale",
        message:
          "cua:window:42:2 cannot be read through accessibility, so its controls cannot be used from here: use another way the app offers, or ask the person to finish it at the computer",
      });
      fixture.mutation = result(
        { effect: "refused", code: "window_not_key", reason: "CUA's own reason" },
        true,
      );
      await expect(
        backend.dispatch({
          ...command(await backend.observe("cua:window:42:1")),
          action: { type: "keyboard", action: "press", value: "Escape" },
        }),
      ).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "Keys reach only the focused window of a background app, and that window (one of cua:window:42:2) cannot be read through accessibility, so no keys were sent: use another way the app offers, or ask the person to finish it at the computer",
      });
      fixture.mutation = result({ effect: "confirmed", route: "accessibility" });
      fixture.withDecoy = true;
      await backend.targets();
      fixture.showSheet = true;
      const keys = (value: string, observation: ComputerBackendObservation) =>
        backend.dispatch({
          ...command(observation),
          action: { type: "keyboard", action: "type", value },
        });
      const refused = (code: string) =>
        result({ effect: "refused", code, reason: "CUA's own reason" }, true);
      // Keys aimed at the document window while its sheet has focus.
      fixture.mutation = refused("window_not_key");
      await expect(
        keys("name.txt", await backend.observe("cua:window:42:1")),
      ).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "Keys cannot reach the sheet open in this window while its app is in the background, so none were sent. Use the sheet's controls from this window's observation instead: in a file dialog invoke a sidebar place or a folder to go into it and invoke a file to choose it; set_value on a text field, invoke on a button",
      });
      // Keys aimed at the sheet's own window, which cannot be observed, stop
      // before any input with the same direction.
      const dispatched = fixture.calls.length;
      await expect(
        backend.dispatch({
          targetId: "cua:window:42:2",
          expectedTargetGeneration: (await backend.targets()).find(
            (target) => target.id === "cua:window:42:2",
          )!.targetGeneration,
          expectedObservationId: null,
          expectedFrameId: null,
          action: { type: "keyboard", action: "press", value: "Enter" },
        }),
      ).rejects.toMatchObject({
        code: "target_stale",
        dispatched: false,
        message: expect.stringContaining("observe cua:window:42:1 and act on its refs"),
      });
      expect(fixture.calls.slice(dispatched).some((call) => call.name === "press_key")).toBe(false);
      // Without a sheet, another window of the app has focus: name it.
      fixture.sheet = false;
      fixture.other = true;
      await backend.targets();
      fixture.mutation = refused("window_not_key");
      await expect(keys("text", await backend.observe("cua:window:42:1"))).rejects.toMatchObject({
        dispatched: false,
        message:
          "Keys reach only the focused window of a background app, and another of its windows has focus (one of cua:window:42:3), so none were sent: act on that window, or close it first",
      });
      // The app named no focused window (or did not answer in time): no
      // other window is said to have focus.
      fixture.mutation = refused("key_focus_unknown");
      await expect(keys("text", await backend.observe("cua:window:42:1"))).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "Keys reach only the focused window of a background app, and the app did not say which of its windows has focus, so none were sent: observe this window and try again, or use its controls instead",
      });
      // An app's shortcuts go to its main window, and this window could not
      // be made main (its app is the one in front): no other window is named,
      // and the caller is not sent to a foreground delivery it does not have.
      fixture.mutation = refused("window_not_main");
      await expect(keys("text", await backend.observe("cua:window:42:1"))).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "Keys to this window could reach another of its app's windows, since an app's shortcuts go to its main window and this window could not be made main (when its app is the one in front, that would move the window the person is using), so none were sent: use this window's controls instead (set_value on a field, invoke on a button)",
      });
      // An element CUA places in another window of the app that is a target
      // here: point at that target.
      fixture.mutation = result(
        {
          effect: "refused",
          refusal: {
            code: "element_outside_target_window",
            message:
              "Background input refused (element_outside_target_window): the addressed element belongs to window 3, a separate window of this app, not to window 1; read window 3 with get_window_state and address the element there",
          },
        },
        true,
      );
      await expect(
        backend.dispatch(command(await backend.observe("cua:window:42:1"))),
      ).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "That element is in another window of this app (cua:window:42:3), not in cua:window:42:1, so nothing was done: observe cua:window:42:3 and act on its refs there",
      });
      // A focus action brings the window to the front and leaves it there,
      // once CUA confirms it as the front app's focused window.
      fixture.mutation = result({ status: "activated", activated: true, pid: 42, window_id: 1 });
      const before = fixture.calls.length;
      const focused = await backend.dispatch({
        ...command(await backend.observe("cua:window:42:1")),
        action: { type: "focus", targetId: "cua:window:42:1" },
      });
      expect(fixture.calls.slice(before).filter((call) => call.name === "bring_to_front")).toEqual([
        { name: "bring_to_front", args: { pid: 42, window_id: 1 } },
      ]);
      expect(focused?.target.id).toBe("cua:window:42:1");
      // macOS took the request but did not confirm the window in front.
      fixture.mutation = result({ status: "partial", activated: false }, true);
      await expect(
        backend.dispatch({
          ...command(await backend.observe("cua:window:42:1")),
          action: { type: "focus", targetId: "cua:window:42:1" },
        }),
      ).rejects.toMatchObject({
        code: "outcome_unknown",
        dispatched: true,
        message:
          "macOS was asked to bring this window to the front, but it was not confirmed as the front app's focused window: observe it before acting on it",
      });
      // A window that is no longer on screen takes nothing, and the refusal
      // says where to act instead.
      fixture.mutation = result(
        {
          effect: "refused",
          refusal: {
            code: "off_space_or_ax_unresolved",
            message:
              "Background input refused (off_space_or_ax_unresolved): window 1 is not among the process's current AXWindows (another Space, or its AX surface is unresolved); background input is refused so a sibling window cannot receive it. Observation (capture/list_windows) remains available",
          },
        },
        true,
      );
      await expect(
        backend.dispatch(command(await backend.observe("cua:window:42:1"))),
      ).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "This window is no longer on screen (an earlier action closed or hid it, or it is on another Space), so nothing was sent to it: list the app's windows and act on one that is shown",
      });
    } finally {
      await backend.close();
    }
  });

  test("a macOS sheet that could not be read stops counting as one once it goes away or reads", async () => {
    class PanelFixture extends Fixture {
      panel: "unreadable" | "readable" = "unreadable";
      onScreen = true;
      panelBounds = { x: 101, y: 60, width: 100, height: 60 };
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "list_windows") {
          this.calls.push({ name, args });
          return result({
            windows: [
              {
                pid: 42,
                window_id: 1,
                title: "Untitled",
                app_name: "TextEdit",
                bounds: { x: 50, y: 50, width: 200, height: 100 },
              },
              {
                pid: 42,
                window_id: 2,
                title: "Open",
                app_name: "TextEdit",
                bounds: this.panelBounds,
                ...(this.onScreen ? {} : { is_on_screen: false, space_ids: [1] }),
              },
            ],
          });
        }
        if (name === "get_window_state" && args.window_id === 2 && this.panel === "unreadable") {
          if (!args.include_accessibility_tree)
            return {
              text: "No content produced (neither AX tree nor screenshot succeeded)",
              images: [],
              isError: true,
              degraded: false,
              rawJson: "{}",
            };
          return result({
            pid: 42,
            window_id: 2,
            degraded_reason:
              "ax_window_unresolved: window_id 2 exists and is owned by pid 42, but none of the AXWindow elements reports it",
          });
        }
        const response = await super.callTool(name, argumentsJson);
        if (name === "get_window_state" && args.window_id === 2 && response.structuredJson) {
          const state = JSON.parse(response.structuredJson);
          response.structuredJson = JSON.stringify({
            ...state,
            window_id: 2,
            window_bounds: this.panelBounds,
          });
        }
        return response;
      }
    }
    const fixture = new PanelFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    const unreadable =
      "Keys reach only the focused window of a background app, and that window (one of cua:window:42:2) cannot be read through accessibility, so no keys were sent: use another way the app offers, or ask the person to finish it at the computer";
    const otherFocused =
      "Keys reach only the focused window of a background app, and another of its windows has focus (one of cua:window:42:2), so none were sent: act on that window, or close it first";
    const keysRefusedWith = async (message: string) => {
      fixture.mutation = result(
        { effect: "refused", code: "window_not_key", reason: "CUA's own reason" },
        true,
      );
      await expect(
        backend.dispatch({
          ...command(await backend.observe("cua:window:42:1")),
          action: { type: "keyboard", action: "press", value: "Escape" },
        }),
      ).rejects.toMatchObject({ dispatched: false, message });
    };
    const provenUnreadable = async () => {
      fixture.panel = "unreadable";
      await backend.targets();
      await expect(backend.observe("cua:window:42:2")).rejects.toMatchObject({
        code: "target_stale",
        message: expect.stringContaining("cannot be read through accessibility"),
      });
      await keysRefusedWith(unreadable);
    };
    try {
      await provenUnreadable();
      // Closed, though AppKit keeps the panel's window off screen for reuse.
      fixture.onScreen = false;
      await backend.targets();
      await keysRefusedWith(otherFocused);
      // Back on screen and unreadable again, then moved off the window it
      // lay within: it is no longer that window's sheet.
      fixture.onScreen = true;
      await provenUnreadable();
      fixture.panelBounds = { x: 400, y: 60, width: 100, height: 60 };
      await backend.targets();
      await keysRefusedWith(otherFocused);
      // Unreadable once more, then a reading of it binds.
      fixture.panelBounds = { x: 101, y: 60, width: 100, height: 60 };
      await provenUnreadable();
      fixture.panel = "readable";
      await backend.observe("cua:window:42:2");
      await keysRefusedWith(otherFocused);
    } finally {
      await backend.close();
    }
  });

  test("invoking a file dialog's folder or file opens it, though macOS does not confirm it", async () => {
    // A folder or file of a file dialog's list opens (AXOpen) rather than
    // presses; macOS answers "cannot complete" even when it went in.
    class FileDialogFixture extends Fixture {
      opened = false;
      opens = true;
      override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "click" && args.action === "open") {
          this.calls.push({ name, args });
          if (this.opens) this.opened = true;
          return result(
            {
              error: {
                code: "ax_action_failed",
                message: "AX action failed: AXUIElementPerformAction(AXOpen) returned -25205",
              },
            },
            true,
          );
        }
        const response = await super.callTool(name, argumentsJson);
        if (name === "get_window_state" && args.include_accessibility_tree) {
          const state = JSON.parse(response.structuredJson!);
          state.elements.push({
            element_index: 2,
            element_token: `${state.snapshot_id}:2`,
            role: "AXTextField",
            label: this.opened ? "pick-me.txt" : "Downloads",
            actions: ["AXOpen", "AXConfirm"],
          });
          response.structuredJson = JSON.stringify(state);
        }
        return response;
      }
    }
    const fixture = new FileDialogFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const open = async () => {
        const observation = await backend.observe(target.id);
        const item = observation.roots.find(
          (node) => node.name === (fixture.opened ? "pick-me.txt" : "Downloads"),
        )!;
        expect(item.actions).toContain("invoke");
        expect(item.actions).not.toContain("set_value");
        return backend.dispatch({
          ...command(observation),
          action: { type: "semantic", locator: { kind: "ref", ref: item.ref }, action: "invoke" },
        });
      };
      // It went into the folder: the reading after it shows that.
      const after = await open();
      expect(after?.roots.some((node) => node.name === "pick-me.txt")).toBe(true);
      expect(fixture.calls.filter((call) => call.name === "click").at(-1)?.args).toMatchObject({
        action: "open",
        button: "left",
      });
      // Nothing changed: the outcome is unknown, not a success.
      fixture.opens = false;
      await expect(open()).rejects.toMatchObject({
        code: "outcome_unknown",
        dispatched: true,
        message: expect.stringContaining(
          "macOS did not confirm the action, and the window reads the same as before",
        ),
      });
      // A button still presses.
      await backend.dispatch(command(await backend.observe(target.id)));
      expect(fixture.calls.filter((call) => call.name === "click").at(-1)?.args).not.toHaveProperty(
        "action",
      );
    } finally {
      await backend.close();
    }
  });

  test("selecting a file dialog's row or file name selects its row without opening it", async () => {
    // An Open panel's rows offer no action of their own, and the file's name
    // opens on invoke. CUA selects the row of a press on either, setting
    // AXSelected and reading it back.
    class OpenPanelFixture extends Fixture {
      selected = false;
      override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "click" && args.element_token !== undefined && args.action === undefined) {
          const index = String(args.element_token).split(":")[1];
          if (index === "2" || index === "3") {
            this.calls.push({ name, args });
            this.selected = true;
            return result({
              summary: `✅ Selected nearest AXRow for [${index}]; confirmed AXSelected=true.`,
              effect: "confirmed",
              verified: true,
              evidence: [{ kind: "accessibility_readback" }],
            });
          }
        }
        const response = await super.callTool(name, argumentsJson);
        if (name === "get_window_state" && args.include_accessibility_tree) {
          const state = JSON.parse(response.structuredJson!);
          state.elements.push(
            {
              element_index: 2,
              element_token: `${state.snapshot_id}:2`,
              role: "AXRow",
              selected: this.selected,
              actions: ["AXShowDefaultUI"],
            },
            {
              element_index: 3,
              element_token: `${state.snapshot_id}:3`,
              parent_index: 2,
              role: "AXTextField",
              value: "pick-me.conf",
              actions: ["AXOpen", "AXShowMenu", "AXConfirm"],
            },
          );
          response.structuredJson = JSON.stringify(state);
        }
        return response;
      }
    }
    for (const which of ["AXRow", "AXTextField"]) {
      const fixture = new OpenPanelFixture();
      const backend = await CuaComputerBackend.open(fixture, "macos");
      try {
        const target = (await backend.targets())[0]!;
        const observation = await backend.observe(target.id);
        const node = observation.roots.find((candidate) =>
          which === "AXRow" ? candidate.role === "AXRow" : candidate.value === "pick-me.conf",
        )!;
        expect(node.actions).toContain("select");
        const after = await backend.dispatch({
          ...command(observation),
          action: { type: "semantic", locator: { kind: "ref", ref: node.ref }, action: "select" },
        });
        const click = fixture.calls.filter((call) => call.name === "click").at(-1)?.args;
        expect(click).toMatchObject({ button: "left" });
        expect(String(click?.element_token)).toMatch(which === "AXRow" ? /:2$/ : /:3$/);
        // Selected, not opened.
        expect(click).not.toHaveProperty("action");
        expect(after?.roots.find((candidate) => candidate.role === "AXRow")?.states).toContain(
          "selected",
        );
      } finally {
        await backend.close();
      }
    }
  });

  test("selecting a file name in a file dialog's column view selects it through its list", async () => {
    // In column view the name's item is not listed and reports nothing
    // selectable; CUA selects it through the column's list and reads the
    // list's selected children back.
    class ColumnViewFixture extends Fixture {
      override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "click" && args.element_token !== undefined && args.action === undefined) {
          const index = String(args.element_token).split(":")[1];
          if (index === "3") {
            this.calls.push({ name, args });
            return result({
              summary: `✅ Selected nearest AXList for [${index}]; confirmed AXSelectedChildren holds the item.`,
              effect: "confirmed",
              verified: true,
              evidence: [{ kind: "accessibility_readback" }],
            });
          }
        }
        const response = await super.callTool(name, argumentsJson);
        if (name === "get_window_state" && args.include_accessibility_tree) {
          const state = JSON.parse(response.structuredJson!);
          state.elements.push(
            {
              element_index: 2,
              element_token: `${state.snapshot_id}:2`,
              role: "AXList",
              actions: [],
            },
            {
              element_index: 3,
              element_token: `${state.snapshot_id}:3`,
              parent_index: 2,
              role: "AXTextField",
              value: "beta.txt",
              actions: ["AXOpen", "AXShowMenu", "AXConfirm"],
            },
          );
          response.structuredJson = JSON.stringify(state);
        }
        return response;
      }
    }
    const fixture = new ColumnViewFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      const node = observation.roots.find((candidate) => candidate.value === "beta.txt")!;
      expect(node.actions).toContain("select");
      await backend.dispatch({
        ...command(observation),
        action: { type: "semantic", locator: { kind: "ref", ref: node.ref }, action: "select" },
      });
      const click = fixture.calls.filter((call) => call.name === "click").at(-1)?.args;
      expect(click).toMatchObject({ button: "left" });
      expect(String(click?.element_token)).toMatch(/:3$/);
      // Selected, not opened.
      expect(click).not.toHaveProperty("action");
    } finally {
      await backend.close();
    }
  });

  test("the first reading of a Chromium app waits until its page accessibility settles", async () => {
    // Chrome builds its page accessibility once something first reads it:
    // the first reading lacks the heading's level, and a press on a page
    // element sent before the tree settles is dropped, though CUA reports
    // it delivered.
    class ChromiumFixture extends Fixture {
      chromium = true;
      /** Tree readings served so far. */
      reads = 0;
      pressed = false;
      override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        // Chrome acts on the press only once its tree has stopped changing,
        // which a reading sees from the third on.
        if (name === "click" && this.reads >= 3) this.pressed = true;
        const response = await super.callTool(name, argumentsJson);
        if (name !== "get_window_state" || !args.include_accessibility_tree) return response;
        this.reads++;
        const state = JSON.parse(response.structuredJson!);
        state.elements.push({
          element_index: 2,
          element_token: `${state.snapshot_id}:2`,
          role: "AXHeading",
          label: "Before you continue",
          ...(this.reads > 1 || !this.chromium ? { value: "1" } : {}),
          actions: [],
        });
        if (this.chromium) state.web_content_takes_press = true;
        response.structuredJson = JSON.stringify(state);
        return response;
      }
    }
    const treeReads = (fixture: Fixture) =>
      fixture.calls.filter(
        (call) => call.name === "get_window_state" && call.args.include_accessibility_tree,
      ).length;

    const fixture = new ChromiumFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const first = await backend.observe(target.id);
      // Read until two readings agreed: the first, a changed one, the same.
      expect(treeReads(fixture)).toBe(3);
      expect(first.roots.find((node) => node.name === "Before you continue")?.value).toBe("1");
      await backend.dispatch(command(first));
      expect(fixture.pressed).toBe(true);
      // The app's later readings are read once.
      const before = treeReads(fixture);
      await backend.observe(target.id);
      expect(treeReads(fixture)).toBe(before + 1);
    } finally {
      await backend.close();
    }

    // Another app reads once.
    const native = new ChromiumFixture();
    native.chromium = false;
    const nativeBackend = await CuaComputerBackend.open(native, "macos");
    try {
      const target = (await nativeBackend.targets())[0]!;
      await nativeBackend.observe(target.id);
      expect(treeReads(native)).toBe(1);
    } finally {
      await nativeBackend.close();
    }
  });

  test("the reading after an action waits for the work it started, such as a save", async () => {
    // Pressing Apply disables it as "Saving..." and shows "Loading…" text for
    // two readings; the third shows the result.
    class SavingFixture extends Fixture {
      pressed = false;
      busyReads = 2;
      /** A "Loading…" text the page shows before the press, too. */
      loadingBefore = false;
      /** How the save shows: the button's own label, or (as Chrome on macOS
       * does) a disabled button folded into the web area with the others the
       * save disables, so the web area reads "Saving... | Delete". Or not
       * as a save: a web menu with a disabled "Move to…" item folded into
       * the web area, or the button ("Options…") turning disabled as it was. */
      shows: "label" | "folded" | "menu" | "disabled" | "typed" = "label";
      /** The press reveals a long preview cut short with "…" instead. */
      preview = false;
      reads = 0;
      override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "click") this.pressed = true;
        const response = await super.callTool(name, argumentsJson);
        if (name !== "get_window_state" || !args.include_accessibility_tree) return response;
        const state = JSON.parse(response.structuredJson!);
        const extra: Record<string, unknown>[] = [];
        if (this.pressed) this.reads++;
        const busy = this.pressed && this.reads <= this.busyReads;
        if (this.preview) {
          if (this.pressed)
            extra.push({
              role: "AXStaticText",
              label: "Quarterly report: revenue grew in every region and…",
              actions: [],
            });
        } else if (busy && this.shows === "folded") {
          extra.push({ role: "AXWebArea", label: "Billing", actions: [] });
          state.tree_markdown =
            '- [2] AXWebArea "Billing"\n  - AXButton "Saving..."\n  - AXButton "Delete"\n';
        } else if (busy && this.shows === "menu") {
          extra.push({ role: "AXWebArea", label: "Billing", actions: [] });
          state.tree_markdown =
            '- [2] AXWebArea "Billing"\n  - AXMenu\n    - AXMenuItem "Move to…"\n';
        } else if (busy && this.shows === "disabled") {
          Object.assign(state.elements[0], { enabled: false });
        } else if (busy && this.shows === "typed") {
          extra.push({ role: "AXTextArea", label: "Reply", actions: [] });
          state.tree_markdown = '- [2] AXTextArea "Reply"\n  - AXStaticText "Let me check..."\n';
        } else if (busy) {
          Object.assign(state.elements[0], { label: "Saving...", enabled: false });
          extra.push({ role: "AXStaticText", label: "Loading billing details…", actions: [] });
        } else if (this.pressed) {
          extra.push({ role: "AXStaticText", label: "Saved: CF-1", actions: [] });
        }
        if (this.loadingBefore)
          extra.push({ role: "AXStaticText", label: "Loading news…", actions: [] });
        extra.forEach((element, index) =>
          state.elements.push({
            ...element,
            element_index: 2 + index,
            element_token: `${state.snapshot_id}:${2 + index}`,
          }),
        );
        response.structuredJson = JSON.stringify(state);
        return response;
      }
    }
    const names = (observation: ComputerBackendObservation | null) =>
      (observation?.roots ?? []).map((node) => node.name);

    const fixture = new SavingFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      const after = await backend.dispatch(command(await backend.observe(target.id)));
      expect(names(after)).toContain("Saved: CF-1");
      expect(names(after)).not.toContain("Saving...");
      expect(fixture.reads).toBe(3);
    } finally {
      await backend.close();
    }

    // A sign of work the page already showed before the action does not hold
    // the reading: an action on a page that is not busy reads it once.
    const idle = new SavingFixture();
    idle.busyReads = 0;
    idle.loadingBefore = true;
    const idleBackend = await CuaComputerBackend.open(idle, "macos");
    try {
      const target = (await idleBackend.targets())[0]!;
      const after = await idleBackend.dispatch(command(await idleBackend.observe(target.id)));
      expect(names(after)).toContain("Saved: CF-1");
      expect(idle.reads).toBe(1);
    } finally {
      await idleBackend.close();
    }

    // Chrome on macOS folds the disabled "Saving..." button, and the other
    // buttons the save disables, into the page's web area: its description
    // reads "Saving... | Delete".
    const folded = new SavingFixture();
    folded.shows = "folded";
    const foldedBackend = await CuaComputerBackend.open(folded, "macos");
    try {
      const target = (await foldedBackend.targets())[0]!;
      const after = await foldedBackend.dispatch(command(await foldedBackend.observe(target.id)));
      expect(names(after)).toContain("Saved: CF-1");
      expect(folded.reads).toBe(3);
    } finally {
      await foldedBackend.close();
    }

    // A long text cut short with "…" is content, not work in progress: the
    // press that reveals it reads the window once.
    const preview = new SavingFixture();
    preview.preview = true;
    const previewBackend = await CuaComputerBackend.open(preview, "macos");
    try {
      const target = (await previewBackend.targets())[0]!;
      const after = await previewBackend.dispatch(command(await previewBackend.observe(target.id)));
      expect(names(after)).toContain("Quarterly report: revenue grew in every region and…");
      expect(preview.reads).toBe(1);
    } finally {
      await previewBackend.close();
    }

    // A disabled menu item ("Move to…"), a control that turns disabled as it
    // was ("Options…") and text typed into a field are not work in progress.
    for (const shows of ["menu", "disabled", "typed"] as const) {
      const quiet = new SavingFixture();
      quiet.shows = shows;
      quiet.busyReads = 1000;
      if (shows === "disabled") quiet.applyLabel = "Options…";
      const quietBackend = await CuaComputerBackend.open(quiet, "macos");
      try {
        const target = (await quietBackend.targets())[0]!;
        await quietBackend.dispatch(command(await quietBackend.observe(target.id)));
        expect(quiet.reads).toBe(1);
      } finally {
        await quietBackend.close();
      }
    }

    // Work shown only by text gets 2.5 s: a "Saving..." that never clears
    // does not hold the reading for the 5 s a busy element gets.
    const stuck = new SavingFixture();
    stuck.busyReads = 1000;
    const stuckBackend = await CuaComputerBackend.open(stuck, "macos");
    try {
      const target = (await stuckBackend.targets())[0]!;
      const started = Date.now();
      const after = await stuckBackend.dispatch(command(await stuckBackend.observe(target.id)));
      expect(Date.now() - started).toBeLessThan(3_500);
      expect(names(after)).toContain("Saving...");
      expect(stuck.reads).toBeGreaterThan(3);
    } finally {
      await stuckBackend.close();
    }

    // The readings taken while waiting do not push out the one the model
    // planned from: after a save that took five readings, a ref of the
    // reading before it still acts, and the button keeps its ref.
    const long = new SavingFixture();
    long.busyReads = 4;
    const longBackend = await CuaComputerBackend.open(long, "macos");
    try {
      const target = (await longBackend.targets())[0]!;
      const planned = await longBackend.observe(target.id);
      const after = await longBackend.dispatch(command(planned));
      expect(long.reads).toBe(5);
      expect(after?.roots[0]!.ref).toBe(planned.roots[0]!.ref);
      await longBackend.dispatch(command(planned));
    } finally {
      await longBackend.close();
    }
  });

  test("a press macOS did not confirm, which closed its window, reads the window it opened", async () => {
    // Excel's start gallery: pressing "Blank Workbook" closes the gallery and
    // opens the workbook, and macOS answers the press with -25205. A dialog
    // button that closes its dialog can get "cannot complete" (-25204).
    class GalleryFixture extends Fixture {
      pressed = false;
      opens = true;
      code = -25205;
      override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "click" && args.element_token !== undefined) {
          this.calls.push({ name, args });
          this.pressed = true;
          return result(
            {
              error: {
                code: "ax_action_failed",
                message: `AX action failed: AXUIElementPerformAction(AXPress) returned ${this.code}`,
              },
            },
            true,
          );
        }
        if (name === "list_windows" && this.pressed) {
          this.calls.push({ name, args });
          return result({
            windows: this.opens
              ? [
                  {
                    pid: 42,
                    window_id: 5,
                    title: "Book1",
                    app_name: "Fixture",
                    bounds: { x: 50, y: 50, width: 200, height: 100 },
                  },
                ]
              : [],
          });
        }
        if (name === "get_window_state" && this.pressed && args.window_id === 1) {
          this.calls.push({ name, args });
          return result({ error: { code: "window_not_found", message: "no such window" } }, true);
        }
        const response = await super.callTool(name, argumentsJson);
        if (name === "get_window_state" && args.window_id === 5) {
          const state = JSON.parse(response.structuredJson!);
          response.structuredJson = JSON.stringify({ ...state, window_id: 5 });
        }
        return response;
      }
    }
    for (const [code, opens] of [
      [-25205, true],
      [-25205, false],
      [-25204, true],
      [-25204, false],
    ] as const) {
      const fixture = new GalleryFixture();
      fixture.opens = opens;
      fixture.code = code;
      const backend = await CuaComputerBackend.open(fixture, "macos");
      try {
        const target = (await backend.targets())[0]!;
        const pressing = backend.dispatch(command(await backend.observe(target.id)));
        if (opens) expect((await pressing)?.target.id).toBe("cua:window:42:5");
        else
          await expect(pressing).rejects.toMatchObject({
            code: "outcome_unknown",
            dispatched: true,
            message:
              "macOS did not confirm the action, but cua:window:42:1 has closed since, so it likely took effect; list the app's windows and observe the one to act on",
          });
      } finally {
        await backend.close();
      }
    }
  });

  test("a macOS launch of an app it cannot find is a definite failure", async () => {
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    fixture.callTool = async (name, json) =>
      name === "launch_app"
        ? {
            ...result({ error: "APP_NOT_INSTALLED", bundle_id: "com.example.portable" }, true),
            text: "No installed macOS app found for bundle_id 'com.example.portable'.",
          }
        : await original(name, json);
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const target = (await backend.targets())[0]!;
      // macOS refused it before launching anything: a definite failure.
      await expect(
        backend.dispatch({
          ...command(await backend.observe(target.id)),
          action: { type: "launch", applicationId: "com.example.portable" },
        }),
      ).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "CUA launch_app refused the operation: No installed macOS app found for bundle_id 'com.example.portable'.",
      });
    } finally {
      await backend.close();
    }
  });

  test("a launch observes the launched app's window, once it appears", async () => {
    // The launched app's window shows up in the second listing after launch.
    class LaunchFixture extends Fixture {
      launched = false;
      listings = 0;
      /** Listings after launch that still lack the app's window. */
      listingsBeforeWindow = 1;
      reportWindows = false;
      // Linux reports the launcher process; the app's window belongs to its
      // child, and an unrelated window appears at the same time.
      linux = false;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "check_permissions" && this.linux) return result({ atspi: true, x11: true });
        if (name === "launch_app") {
          this.calls.push({ name, args });
          this.launched = true;
          if (this.linux) return result({ launcher_pid: 76 });
          const window = { pid: 77, window_id: 9, title: "Untitled", app_name: "TextEdit" };
          return result({
            pid: 77,
            windows: this.reportWindows
              ? [{ ...window, bounds: { x: 0, y: 0, width: 300, height: 200 } }]
              : [],
          });
        }
        const response = await super.callTool(name, argumentsJson);
        if (
          name === "list_windows" &&
          this.launched &&
          ++this.listings > this.listingsBeforeWindow
        ) {
          const data = JSON.parse(response.structuredJson!);
          // Another app opens a window at the same time, listed first.
          if (this.linux)
            data.windows.push({
              pid: 99,
              window_id: 3,
              title: "Unrelated",
              app_name: "Other",
              bounds: { x: 0, y: 0, width: 300, height: 200 },
            });
          data.windows.push({
            pid: 77,
            window_id: 9,
            title: "Untitled",
            app_name: "TextEdit",
            bounds: { x: 0, y: 0, width: 300, height: 200 },
          });
          response.structuredJson = JSON.stringify(data);
        }
        if (name === "get_window_state" && args.pid === 77) {
          const data = JSON.parse(response.structuredJson!);
          Object.assign(data, { pid: 77, window_id: 9 });
          response.structuredJson = JSON.stringify(data);
        }
        return response;
      }
    }
    for (const [reportWindows, linux] of [
      [false, false],
      [true, false],
      [false, true],
    ] as const) {
      const fixture = new LaunchFixture();
      fixture.reportWindows = reportWindows;
      fixture.linux = linux;
      // The app (77) runs as a child of the launcher (76); 99 is unrelated.
      const parents = new Map([
        [77, 76],
        [76, 1],
        [99, 1],
      ]);
      const backend = await CuaComputerBackend.open(fixture, linux ? "linux" : "macos", {
        parentPid: (pid) => parents.get(pid) ?? null,
      });
      try {
        const target = (await backend.targets())[0]!;
        const observation = await backend.observe(target.id);
        const launched = await backend.dispatch({
          ...command(observation),
          action: { type: "launch", applicationId: "com.apple.TextEdit" },
        });
        expect(launched?.target.id).toBe("cua:window:77:9");
        expect(launched?.target.title).toBe("Untitled");
        expect((await backend.targets()).map((listed) => listed.id)).toContain("cua:window:77:9");
      } finally {
        await backend.close();
      }
    }

    // A window already there is observed at once, and a cold app's window,
    // seconds late on macOS, is waited for instead of observing the action's
    // own target. Neither waits out the whole window wait.
    for (const [listingsBeforeWindow, atLeast, below] of [
      [0, 0, 250],
      [7, 1_000, 4_000],
    ] as const) {
      const fixture = new LaunchFixture();
      fixture.listingsBeforeWindow = listingsBeforeWindow;
      const backend = await CuaComputerBackend.open(fixture);
      try {
        const target = (await backend.targets())[0]!;
        const observation = await backend.observe(target.id);
        const started = performance.now();
        const launched = await backend.dispatch({
          ...command(observation),
          action: { type: "launch", applicationId: "com.apple.TextEdit" },
        });
        const elapsed = performance.now() - started;
        expect(launched?.target.id).toBe("cua:window:77:9");
        expect(elapsed).toBeGreaterThanOrEqual(atLeast);
        expect(elapsed).toBeLessThan(below);
      } finally {
        await backend.close();
      }
    }

    // The controller records the launched window's observation in the receipt.
    {
      const fixture = new LaunchFixture();
      fixture.reportWindows = true;
      const backend = await CuaComputerBackend.open(fixture);
      try {
        const computerSessionId = crypto.randomUUID();
        const controllerGeneration = "controller-fixture";
        const controller = new ComputerInteractionController({
          computerSessionId,
          controllerGeneration,
          driver: new ComputerDriver({ computerSessionId, controllerGeneration, client: backend }),
        });
        const target = (await backend.targets())[0]!;
        const observation = await controller.observe(target.id);
        const receipt = await controller.run({
          protocolVersion: 1,
          operationId: crypto.randomUUID(),
          computerSessionId,
          controllerGeneration,
          targetId: target.id,
          expectedTargetGeneration: observation.target.targetGeneration,
          expectedObservationId: null,
          expectedFrameId: null,
          actor: { kind: "agent", subjectId: "agent:fixture" },
          action: { type: "launch", applicationId: "com.apple.TextEdit" },
        });
        expect(receipt.state).toBe("completed");
        expect(receipt.targetId).toBe(target.id);
        expect(receipt.observation?.target.id).toBe("cua:window:77:9");
      } finally {
        await backend.close();
      }
    }

    // A macOS app that keeps running without a window is launched once more,
    // which CUA sends as a reopen, and the window that answers is observed.
    {
      class ReopenFixture extends LaunchFixture {
        override listingsBeforeWindow = Number.POSITIVE_INFINITY;
        override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          const launches = this.calls.filter((call) => call.name === "launch_app").length;
          const response = await super.callTool(name, argumentsJson);
          // The window answers the second launch, the reopen.
          if (name === "launch_app" && launches === 1) this.listingsBeforeWindow = this.listings;
          return response;
        }
      }
      const fixture = new ReopenFixture();
      const backend = await CuaComputerBackend.open(fixture, "macos");
      try {
        const target = (await backend.targets())[0]!;
        const observation = await backend.observe(target.id);
        const started = performance.now();
        const launched = await backend.dispatch({
          ...command(observation),
          action: { type: "launch", applicationId: "com.apple.TextEdit" },
        });
        expect(launched?.target.id).toBe("cua:window:77:9");
        expect(fixture.calls.filter((call) => call.name === "launch_app")).toHaveLength(2);
        // The reopen waits for a slow first window, and then answers at once.
        expect(performance.now() - started).toBeGreaterThanOrEqual(2_000);
        expect(performance.now() - started).toBeLessThan(4_000);
      } finally {
        await backend.close();
      }
    }

    // An app that opens no window observes nothing: the action's own target
    // (another app's window) is never passed off as the launched app's.
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    fixture.callTool = async (name, json) =>
      name === "launch_app" ? result({ pid: 78, windows: [] }) : await original(name, json);
    const backend = await CuaComputerBackend.open(fixture, "macos", { launchWindowWaitMs: 300 });
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      const started = Date.now();
      const launched = await backend.dispatch({
        ...command(observation),
        action: { type: "launch", applicationId: "Menu Bar Helper" },
      });
      expect(launched).toBeNull();
      // It waits out the window wait, and no longer.
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await backend.close();
    }

    // The wait does not hold the queue: previews and observations run between
    // window searches, and closing ends the wait.
    const windowless = new Fixture();
    const listed = windowless.callTool.bind(windowless);
    windowless.callTool = async (name, json) =>
      name === "launch_app" ? result({ pid: 78, windows: [] }) : await listed(name, json);
    const waiting = await CuaComputerBackend.open(windowless);
    try {
      const target = (await waiting.targets())[0]!;
      const before = await waiting.observe(target.id);
      const started = performance.now();
      const launching = waiting.dispatch({
        ...command(before),
        action: { type: "launch", applicationId: "Menu Bar Helper" },
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await waiting.observe(target.id);
      expect(performance.now() - started).toBeLessThan(1_000);
      await waiting.close();
      await launching;
      expect(performance.now() - started).toBeLessThan(2_000);
    } finally {
      await waiting.close();
    }
  }, 20_000);

  test("a launch from one of the app's windows observes that window", async () => {
    // An app already running shows a window someone else works in (9), which
    // launch_app reports first, and the caller's own window (10).
    const theirs = { pid: 77, window_id: 9, title: "Theirs", app_name: "Editor" };
    const mine = { pid: 77, window_id: 10, title: "Mine", app_name: "Editor" };
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    fixture.callTool = async (name, json) => {
      const args = JSON.parse(json) as Record<string, unknown>;
      if (name === "launch_app") return result({ pid: 77, windows: [theirs] });
      const response = await original(name, json);
      if (name === "list_windows") {
        const data = JSON.parse(response.structuredJson!);
        data.windows.push(
          { ...theirs, bounds: { x: 400, y: 50, width: 200, height: 100 } },
          { ...mine, bounds: { x: 700, y: 50, width: 200, height: 100 } },
        );
        response.structuredJson = JSON.stringify(data);
      }
      if (name === "get_window_state" && args.pid === 77) {
        const data = JSON.parse(response.structuredJson!);
        Object.assign(data, { pid: 77, window_id: args.window_id });
        response.structuredJson = JSON.stringify(data);
      }
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const own = await backend.observe("cua:window:77:10");
      const fromOwn = await backend.dispatch({
        ...command(own),
        action: { type: "launch", applicationId: "com.example.Editor" },
      });
      expect(fromOwn?.target.id).toBe("cua:window:77:10");
      // From another app's window, the window the launch reported comes first.
      const other = await backend.observe("cua:window:42:1");
      const fromOther = await backend.dispatch({
        ...command(other),
        action: { type: "launch", applicationId: "com.example.Editor" },
      });
      expect(fromOther?.target.id).toBe("cua:window:77:9");
    } finally {
      await backend.close();
    }
  });

  test("a launch observes the app's own window before a window lying within it", async () => {
    // A document app launching to its Open panel reports the panel's
    // accessory view first; it lies within the panel and cannot be read.
    const accessory = { pid: 77, window_id: 8, title: "Accessory View", app_name: "Editor" };
    const panel = { pid: 77, window_id: 9, title: "Open", app_name: "Editor" };
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    let launched = false;
    fixture.callTool = async (name, json) => {
      const args = JSON.parse(json) as Record<string, unknown>;
      if (name === "launch_app") {
        launched = true;
        return result({ pid: 77, windows: [accessory, panel] });
      }
      const response = await original(name, json);
      if (name === "list_windows" && launched) {
        const data = JSON.parse(response.structuredJson!);
        data.windows.push(
          { ...accessory, bounds: { x: 120, y: 300, width: 300, height: 40 } },
          { ...panel, bounds: { x: 100, y: 100, width: 500, height: 400 } },
        );
        response.structuredJson = JSON.stringify(data);
      }
      if (name === "get_window_state" && args.pid === 77) {
        const data = JSON.parse(response.structuredJson!);
        Object.assign(data, { pid: 77, window_id: args.window_id });
        response.structuredJson = JSON.stringify(data);
      }
      return response;
    };
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      const observation = await backend.observe(target.id);
      const after = await backend.dispatch({
        ...command(observation),
        action: { type: "launch", applicationId: "com.example.Editor" },
      });
      expect(after?.target.id).toBe("cua:window:77:9");
    } finally {
      await backend.close();
    }
  });

  test("an action that opens one window of its app observes that window", async () => {
    // After the action, list_windows adds the windows in `opens`, and the
    // action's result carries CUA's `report` of the windows it opened. With
    // `closes`, the acted window closes and the new one is listed only from
    // the second listing after the action.
    type Opened = { pid: number; window_id: number; title: string; bounds: Record<string, number> };
    class OpeningFixture extends Fixture {
      acted = false;
      closes = false;
      unreadable = false;
      listingsAfter = 0;
      report = "";
      opens: Opened[] = [];
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (
          name === "get_window_state" &&
          args.window_id === 1 &&
          (!this.live || (this.unreadable && this.acted))
        )
          return { ...result({}, true), structuredJson: null, text: "window 1 is gone" } as never;
        const response = await super.callTool(name, argumentsJson);
        if (name === "click") {
          this.acted = true;
          if (this.closes) this.live = false;
          return { ...response, text: `Clicked.${this.report}` };
        }
        if (name === "list_windows" && this.acted && (!this.closes || ++this.listingsAfter > 1)) {
          const data = JSON.parse(response.structuredJson!);
          for (const window of this.opens) data.windows.push({ ...window, app_name: "Fixture" });
          response.structuredJson = JSON.stringify(data);
        }
        if (name === "get_window_state" && args.window_id !== 1) {
          const data = JSON.parse(response.structuredJson!);
          Object.assign(data, { pid: args.pid, window_id: args.window_id });
          response.structuredJson = JSON.stringify(data);
        }
        return response;
      }
    }
    const opened = (title: string) => `\n\n🪟 Action opened new window(s): Fixture ("${title}").`;
    const beside = { x: 300, y: 50, width: 200, height: 100 };
    const within = { x: 60, y: 60, width: 100, height: 50 };
    const document = { pid: 42, window_id: 2, title: "Untitled", bounds: beside };
    for (const { opens, report, observed } of [
      // A new document window of the app, named by CUA's report.
      { opens: [document], report: opened("Untitled"), observed: 2 },
      // An untitled window is named by its app.
      {
        opens: [{ ...document, title: "" }],
        report: "\n\n🪟 Action opened new window(s): Fixture.",
        observed: 2,
      },
      // A window that appeared without CUA reporting it is not the action's.
      { opens: [document], report: "", observed: 1 },
      // Nor is one CUA's report does not name.
      { opens: [{ ...document, title: "Unrelated" }], report: opened("Untitled"), observed: 1 },
      // A window the previous action opened late is not this action's.
      {
        opens: [document],
        report:
          '\n\n🪟 After the previous action returned, it opened new window(s): Fixture ("Untitled").',
        observed: 1,
      },
      // A sheet is read through the window it is attached to, and a window
      // appearing beside it is not the action's.
      {
        opens: [
          { pid: 42, window_id: 2, title: "Save", bounds: within },
          { ...document, window_id: 3, title: "Unrelated" },
        ],
        report: opened("Save"),
        observed: 1,
      },
      // Two candidates are never guessed between.
      {
        opens: [document, { ...document, window_id: 3 }],
        report: opened("Untitled"),
        observed: 1,
      },
      // Another app's window is not this target's.
      { opens: [{ ...document, pid: 43 }], report: opened("Untitled"), observed: 1 },
    ]) {
      const fixture = new OpeningFixture();
      fixture.opens = opens;
      fixture.report = report;
      const backend = await CuaComputerBackend.open(fixture);
      try {
        const target = (await backend.targets())[0]!;
        const observation = await backend.observe(target.id);
        const listings = fixture.calls.filter((call) => call.name === "list_windows").length;
        const after = await backend.dispatch(command(observation));
        expect(after?.target.id).toBe(`cua:window:42:${observed}`);
        // Windows are listed again only for a reported new window.
        expect(fixture.calls.filter((call) => call.name === "list_windows").length).toBe(
          listings + (report.includes("Action opened") ? 1 : 0),
        );
      } finally {
        await backend.close();
      }
    }

    // The acted window closes and a window of its app appears unreported:
    // closing proves nothing about where that window came from, so nothing
    // is observed in its place.
    {
      const fixture = new OpeningFixture();
      fixture.opens = [document];
      fixture.closes = true;
      const backend = await CuaComputerBackend.open(fixture);
      try {
        const target = (await backend.targets())[0]!;
        const observation = await backend.observe(target.id);
        expect(await backend.dispatch(command(observation))).toBeNull();
      } finally {
        await backend.close();
      }
    }

    // The acted window cannot be read after the action but is still listed,
    // and an unrelated window of its app appears unreported: that window is
    // not the action's, so nothing is observed in its place.
    {
      const fixture = new OpeningFixture();
      fixture.opens = [{ ...document, title: "Unrelated" }];
      fixture.unreadable = true;
      const backend = await CuaComputerBackend.open(fixture);
      try {
        const target = (await backend.targets())[0]!;
        const observation = await backend.observe(target.id);
        expect(await backend.dispatch(command(observation))).toBeNull();
      } finally {
        await backend.close();
      }
    }

    // The controller records the opened window's observation in the receipt.
    const fixture = new OpeningFixture();
    fixture.opens = [document];
    fixture.report = opened("Untitled");
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const computerSessionId = crypto.randomUUID();
      const controllerGeneration = "controller-fixture";
      const controller = new ComputerInteractionController({
        computerSessionId,
        controllerGeneration,
        driver: new ComputerDriver({ computerSessionId, controllerGeneration, client: backend }),
      });
      const target = (await backend.targets())[0]!;
      const observation = await controller.observe(target.id);
      const receipt = await controller.run({
        protocolVersion: 1,
        operationId: crypto.randomUUID(),
        computerSessionId,
        controllerGeneration,
        targetId: target.id,
        expectedTargetGeneration: observation.target.targetGeneration,
        expectedObservationId: observation.observationId,
        expectedFrameId: null,
        actor: { kind: "agent", subjectId: "agent:fixture" },
        action: {
          type: "semantic",
          locator: {
            kind: "ref",
            ref:
              observation.semantic?.kind === "snapshot" ? observation.semantic.roots[0]!.ref : "",
          },
          action: "invoke",
        },
      });
      expect(receipt.state).toBe("completed");
      expect(receipt.targetId).toBe(target.id);
      expect(receipt.observation?.target.id).toBe("cua:window:42:2");
    } finally {
      await backend.close();
    }
  });

  test("a shortcut macOS did not confirm observes the one window its app opened late", async () => {
    // CUA runs cmd+n as the menu command behind it: the press comes back
    // unconfirmed, the window it acted on reads as before, and the new
    // window is listed only from the second listing after the press, with
    // no report of it from CUA.
    type Opened = { pid: number; window_id: number; title: string; bounds: Record<string, number> };
    class ShortcutFixture extends Fixture {
      pressed = false;
      listingsAfter = 0;
      opens: Opened[] = [];
      relabels = false;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "hotkey") {
          this.pressed = true;
          if (this.relabels) this.applyLabel = "Applied";
        }
        const response = await super.callTool(name, argumentsJson);
        if (name === "list_windows" && this.pressed && ++this.listingsAfter > 1) {
          const data = JSON.parse(response.structuredJson!);
          for (const window of this.opens) data.windows.push({ ...window, app_name: "Fixture" });
          response.structuredJson = JSON.stringify(data);
        }
        if (name === "get_window_state" && args.window_id !== 1) {
          const data = JSON.parse(response.structuredJson!);
          Object.assign(data, { pid: args.pid, window_id: args.window_id });
          response.structuredJson = JSON.stringify(data);
        }
        return response;
      }
    }
    const beside = { x: 300, y: 50, width: 200, height: 100 };
    const document = { pid: 42, window_id: 2, title: "Start Page", bounds: beside };
    const unconfirmed = result({ effect: "unverifiable", route: "accessibility" });
    for (const { opens, mutation, relabels, observed } of [
      // The one new window of the app is where the shortcut went.
      { opens: [document], mutation: unconfirmed, relabels: false, observed: 2 },
      // A confirmed press needs no other window to show where it went.
      {
        opens: [document],
        mutation: result({ effect: "confirmed", route: "accessibility" }),
        relabels: false,
        observed: 1,
      },
      // The press changed its own window, so that window shows its effect.
      { opens: [document], mutation: unconfirmed, relabels: true, observed: 1 },
      // Two candidates are never guessed between.
      {
        opens: [document, { ...document, window_id: 3 }],
        mutation: unconfirmed,
        relabels: false,
        observed: 1,
      },
      // Another app's window is not this press's.
      { opens: [{ ...document, pid: 43 }], mutation: unconfirmed, relabels: false, observed: 1 },
      // Nor is a sheet, which is read through the window it is attached to.
      {
        opens: [{ ...document, bounds: { x: 60, y: 60, width: 100, height: 50 } }],
        mutation: unconfirmed,
        relabels: false,
        observed: 1,
      },
    ]) {
      const fixture = new ShortcutFixture();
      fixture.opens = opens;
      fixture.mutation = mutation;
      fixture.relabels = relabels;
      const backend = await CuaComputerBackend.open(fixture, "macos");
      try {
        const target = (await backend.targets())[0]!;
        const observation = await backend.observe(target.id);
        const after = await backend.dispatch({
          ...command(observation),
          action: { type: "keyboard", action: "press", value: "Meta+n" },
        });
        expect(after?.target.id).toBe(`cua:window:42:${observed}`);
      } finally {
        await backend.close();
      }
    }
  });

  test("apps launch in the background by each platform's own app name", async () => {
    const fixture = new Fixture();
    const original = fixture.callTool.bind(fixture);
    fixture.callTool = async (name, json) =>
      name === "launch_app"
        ? (fixture.calls.push({ name, args: JSON.parse(json) as Record<string, unknown> }),
          result({ pid: 42, bundle_id: "com.apple.TextEdit", windows: [] }))
        : await original(name, json);
    // These apps open no window here, so the launch need not wait for one.
    const backend = await CuaComputerBackend.open(fixture, "macos", { launchWindowWaitMs: 50 });
    try {
      expect((await backend.capabilities()).appLaunch).toBe(true);
      const target = (await backend.targets())[0]!;
      for (const applicationId of ["com.apple.TextEdit", "TextEdit.app", "System Settings"]) {
        const observation = await backend.observe(target.id);
        const launch = {
          ...command(observation),
          action: { type: "launch" as const, applicationId },
        };
        await backend.validate(launch);
        expect(await backend.dispatch(launch)).not.toBeNull();
      }
      expect(
        fixture.calls.filter((call) => call.name === "launch_app").map((call) => call.args),
      ).toEqual([
        { bundle_id: "com.apple.TextEdit" },
        { name: "TextEdit" },
        { name: "System Settings" },
      ]);

      // Once the app runs, the launch succeeded even if listing its windows fails.
      const observed = await backend.observe(target.id);
      fixture.callTool = async (name, json) =>
        name === "launch_app"
          ? result({ pid: 78 })
          : name === "list_windows"
            ? result({ error: { code: "internal", message: "list failed" } }, true)
            : await original(name, json);
      await expect(
        backend.dispatch({
          ...command(observed),
          action: { type: "launch", applicationId: "Notes" },
        }),
      ).resolves.toBeDefined();

      // A lost response or no reported process may still have launched it.
      for (const lost of [
        async () => {
          throw new Error("lost after delivery");
        },
        async () => result({ windows: [] }),
        async () => result({ error: { code: "internal", message: "launch stalled" } }, true),
      ]) {
        fixture.callTool = async (name, json) =>
          name === "launch_app" ? await lost() : await original(name, json);
        const before = await backend.observe(target.id);
        await expect(
          backend.dispatch({
            ...command(before),
            action: { type: "launch", applicationId: "Notes" },
          }),
        ).rejects.toMatchObject({ code: "outcome_unknown", dispatched: true });
      }
      // An explicit refusal is a definite failure: nothing launched.
      fixture.callTool = async (name, json) =>
        name === "launch_app"
          ? result(
              { effect: "refused", refusal: { code: "unsupported", message: "no such app" } },
              true,
            )
          : await original(name, json);
      const refusedFrom = await backend.observe(target.id);
      await expect(
        backend.dispatch({
          ...command(refusedFrom),
          action: { type: "launch", applicationId: "Nope" },
        }),
      ).rejects.toMatchObject({ code: "unsupported", dispatched: false });
    } finally {
      await backend.close();
    }
    for (const [platform, platformFixture, launches] of [
      [
        "windows",
        new WindowsFixture(),
        [
          ["Notepad", { name: "Notepad" }],
          [
            "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
            {
              aumid: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
            },
          ],
          ["C:\\Program Files\\App\\app.exe", { path: "C:\\Program Files\\App\\app.exe" }],
          ["\\\\server\\share\\tool.exe", { path: "\\\\server\\share\\tool.exe" }],
          ["C:\\Tools\\Acme!\\tool.exe", { path: "C:\\Tools\\Acme!\\tool.exe" }],
          ["\\\\server\\Tools!\\tool.exe", { path: "\\\\server\\Tools!\\tool.exe" }],
        ],
      ],
      [
        "linux",
        new LinuxPermissionsFixture(),
        [
          ["gedit", { name: "gedit" }],
          ["org.gnome.Calculator", { name: "org.gnome.Calculator" }],
        ],
      ],
    ] as const) {
      const platformCall = platformFixture.callTool.bind(platformFixture);
      platformFixture.callTool = async (name, json) =>
        name === "launch_app"
          ? (platformFixture.calls.push({
              name,
              args: JSON.parse(json) as Record<string, unknown>,
            }),
            // Linux reports the launcher process it started the app through.
            result(platform === "linux" ? { launcher_pid: 92 } : { pid: 42, windows: [] }))
          : await platformCall(name, json);
      const other = await CuaComputerBackend.open(platformFixture, platform, {
        launchWindowWaitMs: 50,
      });
      try {
        expect((await other.capabilities()).appLaunch).toBe(true);
        const target = (await other.targets())[0]!;
        for (const [applicationId] of launches) {
          const launch = {
            ...command(await other.observe(target.id)),
            action: { type: "launch" as const, applicationId },
          };
          await other.validate(launch);
          await other.dispatch(launch);
        }
        expect(
          platformFixture.calls
            .filter((call) => call.name === "launch_app")
            .map((call) => call.args),
        ).toEqual(launches.map(([, args]) => args));
      } finally {
        await other.close();
      }
    }
  });

  test("a CUA worker's overlay is not a target", async () => {
    // Windows lists the worker by its executable, and CUA refuses to read it.
    for (const [platform, fixture, appName] of [
      ["macos", new Fixture(), "cua-driver"],
      ["windows", new WindowsFixture(), "cua-driver.exe"],
    ] as const) {
      const original = fixture.callTool.bind(fixture);
      fixture.callTool = async (name, argumentsJson) => {
        const response = await original(name, argumentsJson);
        if (name !== "list_windows") return response;
        const data = JSON.parse(response.structuredJson!);
        data.windows.unshift({
          pid: 77,
          window_id: 9,
          title: "Cua.AgentCursorOverlay.default",
          app_name: appName,
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        });
        response.structuredJson = JSON.stringify(data);
        return response;
      };
      const backend = await CuaComputerBackend.open(fixture, platform);
      try {
        expect((await backend.targets()).map((target) => target.id)).toEqual(["cua:window:42:1"]);
      } finally {
        await backend.close();
      }
    }
  });

  test("a window that is not on screen says so when it cannot be read", async () => {
    // CUA lists the window off screen and, as for a hidden window, produces
    // neither pixels nor a tree for it.
    class OffScreenFixture extends Fixture {
      onScreen = true;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        if (name === "get_window_state" && !this.onScreen)
          return {
            ...result({}, true),
            structuredJson: null,
            text: "No content produced (neither AX tree nor screenshot succeeded)",
          } as never;
        const response = await super.callTool(name, argumentsJson);
        if (name === "list_windows") {
          const data = JSON.parse(response.structuredJson!);
          for (const window of data.windows) window.is_on_screen = this.onScreen;
          response.structuredJson = JSON.stringify(data);
        }
        return response;
      }
    }
    const fixture = new OffScreenFixture();
    const backend = await CuaComputerBackend.open(fixture);
    try {
      const target = (await backend.targets())[0]!;
      expect(target).not.toHaveProperty("offScreen");
      // The window leaves the screen after it was listed.
      fixture.onScreen = false;
      for (const read of [() => backend.observe(target.id), () => backend.capture(target.id)])
        await expect(read()).rejects.toMatchObject({
          code: "unsupported",
          dispatched: false,
          message: expect.stringContaining("not on screen"),
        });
      // Once listed off screen, it is refused without asking CUA to read it.
      const reads = () => fixture.calls.filter((call) => call.name === "get_window_state").length;
      const before = reads();
      await expect(backend.observe(target.id)).rejects.toMatchObject({ code: "unsupported" });
      expect(reads()).toBe(before);
      // The listing marks it, so a caller need not try it to find out.
      expect((await backend.targets())[0]).toMatchObject({ id: target.id, offScreen: true });
      // Back on screen, it is read again.
      fixture.onScreen = true;
      expect((await backend.observe(target.id)).nodeCount).toBeGreaterThan(0);
      // The same failure for a window still listed on screen is tried once
      // more (CUA can fail the first read of a window that is changing
      // size), for the elements and for the pixels alike.
      const original = fixture.callTool.bind(fixture);
      for (const read of [() => backend.observe(target.id), () => backend.capture(target.id)]) {
        let failures = 1;
        fixture.callTool = async (name, argumentsJson) =>
          name === "get_window_state" && failures-- > 0
            ? ({ ...result({}, true), structuredJson: null, text: "No content" } as never)
            : original(name, argumentsJson);
        await read();
        expect(failures).toBe(-1);
      }
      // A second failure is refused with what to do next, never a driver
      // failure (which callers see as an internal error).
      let failed = 0;
      fixture.callTool = async (name, argumentsJson) => {
        if (name !== "get_window_state") return await original(name, argumentsJson);
        failed += 1;
        return { ...result({}, true), structuredJson: null, text: "No content" } as never;
      };
      // It is the window's state, not an outage: refused as unsupported, so
      // callers are shown the message.
      for (const [read, message, calls] of [
        [
          () => backend.observe(target.id),
          `${target.id} is still open, but it could not be read, even when tried again a moment later. Its app may be busy or changing the window: observe it once more in a few seconds, and if it still cannot be read, use another way the app offers or ask the person to finish it at the computer.`,
          2,
        ],
        [
          () => backend.capture(target.id),
          `${target.id} is still open, but no usable picture of it could be taken, even when tried again a moment later, for example while a dialog sticks out past it. Its elements can still be read and used with semantic actions; observe it again for pixels once the dialog is closed.`,
          2,
        ],
      ] as const) {
        const tries = failed;
        await expect(read()).rejects.toMatchObject({
          code: "unsupported",
          retryable: false,
          dispatched: false,
          message,
        });
        expect(failed - tries).toBe(calls);
      }
      // When CUA says why it has no picture, the refusal carries its reason,
      // short and without file paths.
      for (const [screenshotError, reason] of [
        [
          {
            code: "px_frame_mismatch",
            window_id: 1,
            window_bounds: { width: 880, height: 448 },
            capture_size: { width: 1600, height: 1016 },
            scale_x: 1.82,
            scale_y: 2.27,
          },
          "its image (1600x1016 pixels) does not fit the window's size (880x448)",
        ],
        [
          {
            code: "px_capture_unavailable",
            window_id: 1,
            reason: "capture of /var/tmp/capture/x.png failed",
          },
          "px_capture_unavailable: capture of <path> failed",
        ],
      ] as const) {
        fixture.callTool = async (name, argumentsJson) => {
          const response = await original(name, argumentsJson);
          if (name !== "get_window_state" || !JSON.parse(argumentsJson).include_screenshot)
            return response;
          const data = JSON.parse(response.structuredJson!);
          Object.assign(data, {
            screenshot_frame_valid: false,
            screenshot_error: screenshotError,
          });
          response.structuredJson = JSON.stringify(data);
          return response;
        };
        await expect(backend.capture(target.id)).rejects.toMatchObject({
          code: "unsupported",
          message: `${target.id} is still open, but no usable picture of it could be taken, even when tried again a moment later (the screen capture reported: ${reason}), for example while a dialog sticks out past it. Its elements can still be read and used with semantic actions; observe it again for pixels once the dialog is closed.`,
        });
      }
      // A window that closed meanwhile is gone, not unreadable.
      fixture.callTool = async (name, argumentsJson) => {
        if (name === "get_window_state")
          return { ...result({}, true), structuredJson: null, text: "No content" } as never;
        const response = await original(name, argumentsJson);
        if (name === "list_windows") response.structuredJson = JSON.stringify({ windows: [] });
        return response;
      };
      await expect(backend.observe(target.id)).rejects.toMatchObject({
        code: "target_not_found",
        dispatched: false,
      });
    } finally {
      await backend.close();
    }
  });

  test("macOS lists only windows a person can see and brings minimized ones back to read", async () => {
    // A minimized window, a headless browser's page window (on no Space), a
    // popover its app keeps ordered out, and a full-screen window on another
    // Space, as CUA lists them.
    class MacFixture extends Fixture {
      minimized = true;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        if (name === "get_window_state" && this.minimized)
          return { ...result({}, true), structuredJson: null, text: "No content" } as never;
        const response = await super.callTool(name, argumentsJson);
        if (name !== "list_windows") return response;
        const bounds = { x: 0, y: 1079, width: 1280, height: 720 };
        response.structuredJson = JSON.stringify({
          windows: [
            {
              ...JSON.parse(response.structuredJson!).windows[0],
              is_on_screen: !this.minimized,
              space_ids: [1],
              on_current_space: true,
            },
            { pid: 60, window_id: 2, title: "Dashboard", app_name: "Google Chrome", bounds },
            { pid: 61, window_id: 3, title: "", app_name: "Safari", bounds },
            { pid: 62, window_id: 4, title: "Notes", app_name: "TextEdit", bounds },
          ].map((window, index) =>
            index === 0
              ? window
              : {
                  ...window,
                  is_on_screen: false,
                  space_ids: [null, [1], [801]][index - 1],
                  on_current_space: [null, true, false][index - 1],
                },
          ),
        });
        return response;
      }
    }
    const fixture = new MacFixture();
    const asked: number[][] = [];
    const restored: unknown[] = [];
    let presenceFails = false;
    const backend = await CuaComputerBackend.open(fixture, "macos", {
      macWindows: {
        async presence(windows) {
          if (presenceFails) throw new Error("helper unavailable");
          asked.push(windows.map((window) => window.processId));
          return windows.map((window) =>
            window.processId === 61
              ? "not_shown"
              : window.processId === 42 && fixture.minimized
                ? "minimized"
                : "unknown",
          );
        },
        async restore(window) {
          restored.push(window);
          const before = fixture.minimized ? "minimized" : "unknown";
          fixture.minimized = false;
          return before;
        },
        async console() {
          return "available";
        },
      },
    });
    try {
      const targets = await backend.targets();
      // The browser's page window and the popover are never seen, so never
      // listed; the minimized window is listed as readable; only the window
      // on another Space is marked.
      expect(targets.map((target) => [target.id, target.offScreen ?? false])).toEqual([
        ["cua:window:42:1", false],
        ["cua:window:62:4", true],
      ]);
      // Only windows on this Space are asked about, and a never-shown window
      // only once.
      expect(asked).toEqual([[42, 61]]);
      await backend.targets();
      expect(asked).toEqual([[42, 61], [42]]);

      // Reading the minimized window restores it first, then reads it.
      expect((await backend.observe("cua:window:42:1")).nodeCount).toBeGreaterThan(0);
      expect(restored).toEqual([
        { processId: 42, title: "Fixture", bounds: { x: 50, y: 50, width: 200, height: 100 } },
      ]);
      // A window on another Space is refused without restoring anything.
      await expect(backend.observe("cua:window:62:4")).rejects.toMatchObject({
        code: "unsupported",
        message: expect.stringContaining("not on screen"),
      });
      expect(restored).toHaveLength(1);

      // Minimized again, but a restore that does not happen leaves it unread.
      fixture.minimized = true;
      await backend.targets();
      const restore = backend["macWindows"]!.restore;
      backend["macWindows"]!.restore = async () => "unknown";
      await expect(backend.observe("cua:window:42:1")).rejects.toMatchObject({
        code: "unsupported",
      });
      backend["macWindows"]!.restore = restore;

      // Without the helper's answer, windows keep their listing: off screen.
      presenceFails = true;
      expect(
        (await backend.targets()).map((target) => [target.id, target.offScreen ?? false]),
      ).toEqual([
        ["cua:window:42:1", true],
        ["cua:window:62:4", true],
      ]);
    } finally {
      await backend.close();
    }
  });

  test("a Mac window on screen that accessibility does not show is read from its screenshot, and input to it says why none was sent", async () => {
    class AxlessFixture extends Fixture {
      axless = true;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "get_window_state" && args.include_accessibility_tree && this.axless) {
          this.calls.push({ name, args });
          return result({
            pid: 42,
            window_id: args.window_id,
            degraded_reason:
              "ax_window_unresolved: window_id 1 exists and is owned by pid 42, but none of the 0 AXWindow element(s) under that pid reports this CGWindowID",
          });
        }
        if (name === "click" && this.axless) {
          this.calls.push({ name, args });
          return result(
            {
              effect: "refused",
              refusal: {
                code: "off_space_or_ax_unresolved",
                message:
                  "Background input refused (off_space_or_ax_unresolved): window 1 is not among the process's current AXWindows (another Space, or its AX surface is unresolved); background input is refused so a sibling window cannot receive it. Observation (capture/list_windows) remains available",
              },
            },
            true,
          );
        }
        return await super.callTool(name, argumentsJson);
      }
    }
    const fixture = new AxlessFixture();
    const backend = await CuaComputerBackend.open(fixture, "macos");
    try {
      const [target] = await backend.targets();
      const frame = await backend.capture(target!.id);
      // The reading is the window's screenshot with no elements, not a refusal.
      const observation = await backend.observe(target!.id);
      expect(observation).toMatchObject({
        target: { id: target!.id },
        frameId: frame.frameId,
        roots: [],
        nodeCount: 0,
        focusedRef: null,
      });
      // CUA sends nothing that could reach another of the app's windows; the
      // refusal says the window is on screen and what to do instead.
      await expect(
        backend.dispatch({
          targetId: target!.id,
          expectedTargetGeneration: observation.target.targetGeneration,
          expectedObservationId: observation.observationId,
          expectedFrameId: frame.frameId,
          action: { type: "pointer", action: "click", frameId: frame.frameId, x: 20, y: 20 },
        }),
      ).rejects.toMatchObject({
        code: "invalid_action",
        dispatched: false,
        message:
          "This window is on screen but shows no accessibility elements, so input sent to it in the background could reach another window of its app, and none was sent: use the app or menu bar control that opened it, or ask the person to click it at the computer",
      });
      // The click took its own capture, which nobody was shown: the next
      // reading still names the screenshot the agent has.
      expect((await backend.observe(target!.id)).frameId).toBe(frame.frameId);
      // Once accessibility shows it, it reads with its elements again.
      fixture.axless = false;
      expect((await backend.observe(target!.id)).roots.length).toBeGreaterThan(0);
    } finally {
      await backend.close();
    }
  });

  test("macOS offers no window while the screen is locked or shows another user's session", async () => {
    // macOS keeps listing this session's windows meanwhile, but reading one
    // finds no AXWindow for it.
    class LockedFixture extends Fixture {
      console: MacConsoleState | "unreadable" = "available";
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "get_window_state" && this.console !== "available")
          return result({
            pid: 42,
            window_id: args.window_id,
            degraded_reason:
              "ax_window_unresolved: window_id 1 exists and is owned by pid 42, but none of the 0 AXWindow element(s) under that pid reports this CGWindowID",
          });
        return await super.callTool(name, argumentsJson);
      }
    }
    const fixture = new LockedFixture();
    let consoleReads = 0;
    const backend = await CuaComputerBackend.open(fixture, "macos", {
      macWindows: {
        presence: async (windows) => windows.map(() => "unknown"),
        restore: async () => "unknown",
        async console() {
          consoleReads++;
          if (fixture.console === "unreadable") throw new Error("helper unavailable");
          return fixture.console;
        },
      },
    });
    try {
      const [target] = await backend.targets();
      const observation = await backend.observe(target!.id);
      fixture.console = "locked";
      const locked = {
        code: "machine_locked",
        retryable: false,
        dispatched: false,
        message:
          "This Mac's screen is locked, so nothing on it can be read or clicked. Ask a person to unlock it, then try again.",
      };
      // No window is listed as a target, and every read or action says why
      // instead of reporting the empty read.
      await expect(backend.targets()).rejects.toMatchObject(locked);
      await expect(backend.observe(target!.id)).rejects.toMatchObject(locked);
      await expect(backend.validate(command(observation))).rejects.toMatchObject(locked);
      // Native tools are checked before anything runs too.
      const native = {
        operationId: crypto.randomUUID(),
        tool: "type_text",
        arguments: { pid: 42, window_id: 1, text: "secret" },
      };
      await expect(backend.validateNative(native)).rejects.toMatchObject(locked);
      await expect(backend.callNative(native)).rejects.toMatchObject(locked);
      expect(fixture.calls.some((call) => call.name === "type_text")).toBe(false);
      fixture.console = "other_user";
      await expect(backend.targets()).rejects.toMatchObject({
        code: "machine_locked",
        message:
          "Another user's session is on this Mac's screen, so nothing in this user's session can be read or clicked. Ask a person to switch back to this user, then try again.",
      });
      await expect(backend.observe(target!.id)).rejects.toMatchObject({
        code: "machine_locked",
      });
      // A check that cannot run leaves the computer as it was.
      fixture.console = "unreadable";
      expect(await backend.targets()).toHaveLength(1);
      // Back on screen, everything works again in the same computer.
      fixture.console = "available";
      expect(await backend.targets()).toHaveLength(1);
      expect((await backend.observe(target!.id)).nodeCount).toBeGreaterThan(0);
      expect(consoleReads).toBeGreaterThan(0);
    } finally {
      await backend.close();
    }
  });

  test("Windows and Linux still read a window listed off screen", async () => {
    for (const [platform, fixture] of [
      ["windows", new WindowsFixture()],
      ["linux", new LinuxPermissionsFixture()],
    ] as const) {
      const original = fixture.callTool.bind(fixture);
      fixture.callTool = async (name, argumentsJson) => {
        const response = await original(name, argumentsJson);
        if (name !== "list_windows") return response;
        const data = JSON.parse(response.structuredJson!);
        for (const window of data.windows) window.is_on_screen = false;
        response.structuredJson = JSON.stringify(data);
        return response;
      };
      const backend = await CuaComputerBackend.open(fixture, platform);
      try {
        const target = (await backend.targets())[0]!;
        expect(target).not.toHaveProperty("offScreen");
        expect((await backend.observe(target.id)).nodeCount).toBeGreaterThan(0);
      } finally {
        await backend.close();
      }
    }
  });

  test("unknown/partial delivery stays unknown; explicit refusal alone is safe", async () => {
    const fixture = new Fixture();
    for (const effect of ["partial", "suspected_noop", undefined]) {
      fixture.mutation = result({ effect }, true);
      await expect(callDesktop(fixture, "click", {}, true)).rejects.toMatchObject({
        code: "outcome_unknown",
        dispatched: true,
        retryable: false,
      });
    }
    fixture.mutation = result({ effect: "refused", code: "capture_not_found" }, true);
    await expect(callDesktop(fixture, "click", {}, true)).rejects.toMatchObject({
      code: "frame_stale",
      dispatched: false,
    });
    // A value write CUA did not apply (and restored) changed nothing: a
    // definite failure. One that left the control changed stays unknown.
    fixture.mutation = result({ effect: "not_applied", code: "write_not_applied" }, true);
    await expect(callDesktop(fixture, "set_value", {}, true)).rejects.toMatchObject({
      code: "driver_failed",
      dispatched: false,
    });
    for (const [effect, code] of [
      ["cleared", "write_cleared"],
      ["partial", "value_not_reached"],
    ]) {
      fixture.mutation = result({ effect, code }, true);
      await expect(callDesktop(fixture, "set_value", {}, true)).rejects.toMatchObject({
        code: "outcome_unknown",
        dispatched: true,
      });
    }
    // A failure CUA reports only as text keeps CUA's reason.
    fixture.mutation = {
      text: "Failed to launch: The system cannot find the file specified.",
      images: [],
      isError: true,
      degraded: false,
      rawJson: "{}",
    };
    await expect(callDesktop(fixture, "launch_app", {}, "caller-settles")).rejects.toMatchObject({
      code: "outcome_unknown",
      message:
        "CUA launch_app did not return a valid result: Failed to launch: The system cannot find the file specified.",
    });
    // The failure carries CUA's own reason and hint, not only that it refused.
    fixture.mutation = result(
      {
        effect: "refused",
        refusal: {
          code: "no_text_target",
          message: "type_text did not synthesize character events",
        },
        hint: "Use press_key for single keys.",
      },
      true,
    );
    await expect(callDesktop(fixture, "type_text", {}, true)).rejects.toMatchObject({
      message:
        "CUA type_text refused the operation: type_text did not synthesize character events Use press_key for single keys.",
      dispatched: false,
    });
    // The reason is passed on exactly as written, trailing whitespace too, so
    // the driver can still recognize a typed value at its end.
    fixture.mutation = result(
      {
        effect: "refused",
        refusal: { code: "no_text_target", message: "could not type ab cd \n" },
      },
      true,
    );
    await expect(callDesktop(fixture, "type_text", {}, true)).rejects.toMatchObject({
      message: "CUA type_text refused the operation: could not type ab cd \n",
    });
    fixture.callTool = async () => {
      throw new Error("lost after delivery");
    };
    await expect(callDesktop(fixture, "click", {}, true)).rejects.toMatchObject({
      code: "outcome_unknown",
      dispatched: true,
    });
  });

  test("waits for admitted actions before shutdown and rejects later requests", async () => {
    const fixture = new Fixture(),
      backend = await CuaComputerBackend.open(fixture);
    const observation = await backend.observe((await backend.targets())[0]!.id);
    const original = fixture.callTool.bind(fixture);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.callTool = async (name, args) => {
      if (name === "click") await blocked;
      return original(name, args);
    };
    const action = backend.dispatch(command(observation));
    const closing = backend.close();
    expect(fixture.stopped).toBe(false);
    await expect(backend.targets()).rejects.toMatchObject({ code: "unavailable" });
    release();
    await action;
    await closing;
    await backend.close();
    expect(fixture.calls.filter((call) => call.name === "end_session")).toHaveLength(1);
    expect(fixture.stopped).toBe(true);
  });

  describe("a batch runs as one run_steps call", () => {
    class BatchFixture extends Fixture {
      override listToolsJson = async () => JSON.stringify({ tools: CUA_DESKTOP_TOOLS });
      /** What run_steps answers; null runs every step. */
      reply: Record<string, unknown> | null = null;
      /** Window-change lines of the last step. */
      windowChanges: string[] = [];
      /** The effect each step reports, by index. */
      effects: (string | undefined)[] = [];
      /** What each step of a tool reports in `committed`, by tool name. */
      committed: Record<string, string> = {};
      /** What the next set_value steps report, in turn, ahead of `committed`:
       * a `committed` value, "none" for no report, or "fail" for a step that
       * stops run_steps. */
      setValues: string[] = [];
      opens: { pid: number; window_id: number; title: string }[] = [];
      ran = false;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "run_steps") {
          this.calls.push({ name, args });
          this.ran = true;
          const steps = args.steps as { tool: string }[];
          if (this.reply) return result(this.reply, true);
          if (this.setValues.length) {
            const reports: Record<string, unknown>[] = [];
            for (const [index, step] of steps.entries()) {
              const next = step.tool === "set_value" ? this.setValues.shift() : undefined;
              if (next === "fail") {
                reports.push({ index, ok: false, phase: "action", message: "did not set it" });
                return result(
                  {
                    ok: false,
                    total: steps.length,
                    executed: index + 1,
                    failed_step: index,
                    steps: reports,
                  },
                  true,
                );
              }
              const committed = next === undefined ? this.committed[step.tool] : next;
              reports.push({
                index,
                ok: true,
                message: "done",
                ...(committed && committed !== "none" ? { committed } : {}),
                ...(index === steps.length - 1 && this.windowChanges.length
                  ? { window_changes: this.windowChanges }
                  : {}),
              });
            }
            return result({
              ok: true,
              total: steps.length,
              executed: steps.length,
              failed_step: null,
              steps: reports,
            });
          }
          return result({
            ok: true,
            total: steps.length,
            executed: steps.length,
            failed_step: null,
            steps: steps.map((step, index) => ({
              index,
              ok: true,
              message: "done",
              ...(this.effects[index] ? { effect: this.effects[index] } : {}),
              ...(this.committed[step.tool] ? { committed: this.committed[step.tool] } : {}),
              ...(index === steps.length - 1 && this.windowChanges.length
                ? { window_changes: this.windowChanges }
                : {}),
            })),
          });
        }
        const response = await super.callTool(name, argumentsJson);
        if (name === "list_windows" && this.ran) {
          const data = JSON.parse(response.structuredJson!);
          for (const window of this.opens)
            data.windows.push({
              ...window,
              app_name: "Fixture",
              bounds: { x: 300, y: 50, width: 200, height: 100 },
            });
          response.structuredJson = JSON.stringify(data);
        }
        if (name === "get_window_state" && args.window_id !== 1) {
          const data = JSON.parse(response.structuredJson!);
          Object.assign(data, { pid: args.pid, window_id: args.window_id });
          response.structuredJson = JSON.stringify(data);
        }
        return response;
      }
    }
    const batch = (observation: ComputerBackendObservation): ComputerBackendActionCommand => ({
      ...command(observation),
      action: {
        type: "batch",
        actions: [
          {
            type: "semantic",
            locator: { kind: "ref", ref: observation.roots[0]!.ref },
            action: "invoke",
          },
          { type: "keyboard", action: "type", value: "hello" },
          { type: "keyboard", action: "press", value: "enter" },
        ],
      },
    });
    const open = async (fixture: BatchFixture) => {
      const backend = await CuaComputerBackend.open(fixture);
      const target = (await backend.targets())[0]!;
      return { backend, observation: await backend.observe(target.id) };
    };
    const mutations = (fixture: Fixture) =>
      fixture.calls.filter((call) =>
        ["click", "type_text", "press_key", "hotkey", "set_value"].includes(call.name),
      );

    test("every action is checked against the batch's observation and sent at once", async () => {
      const fixture = new BatchFixture();
      const { backend, observation } = await open(fixture);
      try {
        expect(backend.initialCapabilities.actionBatches).toBe(true);
        expect((await backend.capabilities()).actionBatches).toBe(true);
        await backend.validate(batch(observation));
        const after = await backend.dispatch(batch(observation));
        expect(after?.target.id).toBe("cua:window:42:1");
        const calls = fixture.calls.filter((call) => call.name === "run_steps");
        expect(calls).toHaveLength(1);
        expect(mutations(fixture)).toHaveLength(0);
        const { steps, ...window } = calls[0]!.args as {
          steps: { tool: string; args: Record<string, unknown> }[];
        };
        // A stale token stops the batch: CUA does not act on a lookalike.
        expect(window).toMatchObject({ pid: 42, window_id: 1, refind_stale: false });
        expect(steps.map((step) => step.tool)).toEqual(["click", "type_text", "press_key"]);
        expect(steps[0]!.args.element_token).toBe(
          `${observation.observationId.split(":").pop()}:0`,
        );
        // Earlier actions may have moved the focus: later keys go where it is.
        expect(steps[1]!.args).not.toHaveProperty("element_token");
        expect(steps[1]!.args.text).toBe("hello");
        expect(steps[2]!.args).toMatchObject({ key: "return", modifiers: [] });
      } finally {
        await backend.close();
      }
    });

    test("a batch whose key press CUA only sent is reported as unconfirmed, as one action is", async () => {
      const fixture = new BatchFixture();
      const { backend } = await open(fixture);
      try {
        const target = (await backend.targets())[0]!;
        const unconfirmed = async (effects: (string | undefined)[]) => {
          fixture.effects = effects;
          let reported = false;
          await backend.dispatch(batch(await backend.observe(target.id)), undefined, () => {
            reported = true;
          });
          return reported;
        };
        // The Enter after typed text, sent with nothing confirming it.
        expect(await unconfirmed(["confirmed", "confirmed", "unverifiable"])).toBe(true);
        // The element press CUA could only send, as for one action.
        expect(await unconfirmed(["unverifiable", "confirmed", "confirmed"])).toBe(true);
        expect(await unconfirmed(["confirmed", "confirmed", "confirmed"])).toBe(false);
        // A CUA that reports no effects confirms nothing either way.
        expect(await unconfirmed([])).toBe(false);
      } finally {
        await backend.close();
      }
    });

    test("only macOS offers window focus", async () => {
      for (const platform of ["macos", "windows", "linux"] as const) {
        const backend = await CuaComputerBackend.open(new BatchFixture(), platform);
        try {
          expect(backend.initialCapabilities.targetFocus).toBe(platform === "macos");
          expect((await backend.capabilities()).targetFocus).toBe(platform === "macos");
        } finally {
          await backend.close();
        }
      }
    });

    test("a CUA whose run_steps cannot stop at a stale token runs batches one action at a time", async () => {
      for (const listToolsJson of [
        async () => {
          const tools = structuredClone(CUA_WINDOWS_DESKTOP_TOOLS);
          const batchTool = tools.find((tool) => tool.name === "run_steps")!;
          delete (batchTool.inputSchema.properties as Record<string, unknown>).refind_stale;
          return JSON.stringify({ tools });
        },
        undefined,
      ]) {
        const fixture = new BatchFixture();
        fixture.listToolsJson = listToolsJson as BatchFixture["listToolsJson"];
        const backend = await CuaComputerBackend.open(fixture);
        try {
          expect(backend.initialCapabilities.actionBatches).toBe(false);
          expect((await backend.capabilities()).actionBatches).toBe(false);
        } finally {
          await backend.close();
        }
      }
    });

    test("the pinned Windows worker supports stale-fenced native batches", async () => {
      const fixture = new BatchFixture();
      fixture.listToolsJson = async () => JSON.stringify({ tools: CUA_WINDOWS_DESKTOP_TOOLS });
      const backend = await CuaComputerBackend.open(fixture, "windows");
      try {
        expect(backend.initialCapabilities.actionBatches).toBe(true);
        expect((await backend.capabilities()).actionBatches).toBe(true);
      } finally {
        await backend.close();
      }
    });

    test("a batch whose last action opened a window observes that window", async () => {
      const fixture = new BatchFixture();
      fixture.opens = [{ pid: 42, window_id: 2, title: "Untitled" }];
      fixture.windowChanges = ['🪟 Action opened new window(s): Fixture ("Untitled").'];
      const { backend, observation } = await open(fixture);
      try {
        expect((await backend.dispatch(batch(observation)))?.target.id).toBe("cua:window:42:2");
      } finally {
        await backend.close();
      }
      // Without CUA's report, a window that appeared is not the batch's.
      const unreported = new BatchFixture();
      unreported.opens = [{ pid: 42, window_id: 2, title: "Untitled" }];
      const second = await open(unreported);
      try {
        expect((await second.backend.dispatch(batch(second.observation)))?.target.id).toBe(
          "cua:window:42:1",
        );
      } finally {
        await second.backend.close();
      }
    });

    test("an action that fails the batch's checks sends nothing", async () => {
      const fixture = new BatchFixture();
      const { backend, observation } = await open(fixture);
      try {
        const invalid = batch(observation);
        if (invalid.action.type !== "batch") throw new Error("not a batch");
        invalid.action.actions[1] = {
          type: "semantic",
          locator: { kind: "ref", ref: "s404:404" },
          action: "invoke",
        };
        const failure = await backend.dispatch(invalid).catch((error: unknown) => error);
        expect(failure).toMatchObject({ dispatched: false });
        expect(String((failure as Error).message)).toStartWith("Action 2 of the batch: ");
        expect(fixture.ran).toBe(false);
      } finally {
        await backend.close();
      }
    });

    test("a later action may name an element an earlier one brings up, and CUA waits for it", async () => {
      const fixture = new BatchFixture();
      const { backend, observation } = await open(fixture);
      try {
        const crossing = batch(observation);
        if (crossing.action.type !== "batch") throw new Error("not a batch");
        crossing.action.actions = [
          crossing.action.actions[0]!,
          {
            type: "semantic",
            locator: { kind: "role", role: "textbox", name: "Seats" },
            action: "set_value",
            value: 12,
          },
          { type: "semantic", locator: { kind: "label", text: "Save changes" }, action: "invoke" },
        ];
        await backend.validate(crossing);
        await backend.dispatch(crossing);
        const calls = fixture.calls.filter((call) => call.name === "run_steps");
        // The batch pauses after the write, before the press that could submit
        // it, to see whether CUA reported the value taken; it reads nothing.
        expect(calls).toHaveLength(2);
        const steps = calls.flatMap(
          (call) =>
            (
              call.args as {
                steps: { tool: string; args: Record<string, unknown>; [key: string]: unknown }[];
              }
            ).steps,
        );
        expect(steps.map((step) => step.tool)).toEqual(["click", "set_value", "click"]);
        const order = fixture.calls.map((call) => call.name);
        const first = order.indexOf("run_steps");
        expect(order.slice(first + 1, order.indexOf("run_steps", first + 1))).not.toContain(
          "get_window_state",
        );
        expect(steps[0]!.args.element_token).toBeDefined();
        expect(steps[0]).not.toHaveProperty("wait_for");
        expect(steps[1]!.args).not.toHaveProperty("element_token");
        expect(steps[1]).toMatchObject({
          args: { pid: 42, window_id: 1, role: "textfield", name: "Seats", value: "12" },
          timeout_ms: 1_000,
          wait_for: {
            role: "textfield",
            name: "Seats",
            pid: 42,
            window_id: 1,
            enabled: true,
            timeout_ms: 10_000,
          },
        });
        expect(steps[2]).toMatchObject({
          args: { name: "Save changes", button: "left", delivery_mode: "background" },
          wait_for: { name: "Save changes", enabled: true },
        });
        expect(steps[2]!.args).not.toHaveProperty("role");
      } finally {
        await backend.close();
      }
    });

    test("a checkbox after another action of the batch is set by CUA reading it as the step runs", async () => {
      // The first action can change it ("Select all"), so the observation's
      // state before the batch decides nothing for a later action.
      class ToggleBatchFixture extends BatchFixture {
        twin = false;
        async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          const response = await super.callTool(name, argumentsJson);
          if (name !== "get_window_state" || !response.structuredJson) return response;
          const data = JSON.parse(response.structuredJson);
          const checkbox = (index: number) => ({
            ...data.elements[0],
            element_index: index,
            element_token: `s${this.snapshot}:${index}`,
            role: "AXCheckBox",
            label: "Reminders",
            value: "0",
            // Two checkboxes, each in its own place.
            ...(data.elements[0].frame
              ? { frame: { ...data.elements[0].frame, y: data.elements[0].frame.y + index * 30 } }
              : {}),
          });
          if (data.elements) data.elements.push(checkbox(2), ...(this.twin ? [checkbox(3)] : []));
          response.structuredJson = JSON.stringify(data);
          return response;
        }
      }
      const actions = (observation: ComputerBackendObservation) => {
        const reminders = observation.roots.find((root) => root.name === "Reminders")!;
        return {
          ...batch(observation),
          action: {
            type: "batch" as const,
            actions: [
              {
                type: "semantic" as const,
                locator: { kind: "ref" as const, ref: observation.roots[0]!.ref },
                action: "invoke" as const,
              },
              {
                type: "semantic" as const,
                locator: { kind: "ref" as const, ref: reminders.ref },
                action: "set_value" as const,
                value: true,
              },
            ],
          },
        };
      };
      const fixture = new ToggleBatchFixture();
      const { backend, observation } = await open(fixture);
      try {
        await backend.dispatch(actions(observation));
        const { steps } = fixture.calls.find((call) => call.name === "run_steps")!.args as {
          steps: { tool: string; args: Record<string, unknown>; toggle_to?: boolean }[];
        };
        expect(steps).toHaveLength(2);
        expect(steps[1]).toMatchObject({
          tool: "click",
          args: { role: "checkbox", name: "Reminders", exact: true },
          toggle_to: true,
        });
        expect(steps[1]!.args).not.toHaveProperty("element_token");
      } finally {
        await backend.close();
      }
      // Two checkboxes of that label: CUA could not tell which one is meant.
      const twins = new ToggleBatchFixture();
      twins.twin = true;
      const second = await open(twins);
      try {
        await expect(second.backend.dispatch(actions(second.observation))).rejects.toMatchObject({
          code: "unsupported",
          message:
            "Action 2 of the batch: This checkbox or switch cannot be told apart by its label once earlier actions of the batch ran, so it cannot be set to checked or not there: act on it in its own call. No action of the batch ran.",
        });
        expect(twins.calls.some((call) => call.name === "run_steps")).toBe(false);
      } finally {
        await second.backend.close();
      }
    });

    test("after a step found by name, later elements are found by name too", async () => {
      // CUA's lookup re-reads the window, which retires the tokens of the
      // batch's observation, so a later token would stop the batch as stale.
      const fixture = new BatchFixture();
      const { backend, observation } = await open(fixture);
      try {
        const apply = observation.roots[0]!;
        const crossing: ComputerBackendActionCommand = {
          ...batch(observation),
          action: {
            type: "batch",
            actions: [
              { type: "keyboard", action: "press", value: "enter" },
              {
                type: "semantic",
                locator: { kind: "role", role: "textbox", name: "Seats", exact: true },
                action: "set_value",
                value: "4",
              },
              { type: "semantic", locator: { kind: "ref", ref: apply.ref }, action: "invoke" },
            ],
          },
        };
        await backend.dispatch(crossing);
        const steps = fixture.calls
          .filter((call) => call.name === "run_steps")
          .flatMap(
            (call) =>
              (call.args as { steps: { tool: string; args: Record<string, unknown> }[] }).steps,
          );
        expect(steps[1]!.args).toMatchObject({ role: "textfield", name: "Seats", exact: true });
        expect(steps[2]!.args).toMatchObject({ role: "button", name: "Apply", exact: true });
        expect(steps[2]!.args).not.toHaveProperty("element_token");
      } finally {
        await backend.close();
      }
    });

    test("a later select or deselect of a checkbox the batch does not show yet sets its state as the step runs", async () => {
      const fixture = new BatchFixture();
      const { backend, observation } = await open(fixture);
      const later = (role: string, action: "select" | "deselect") => ({
        type: "semantic" as const,
        locator: { kind: "role" as const, role, name: "Newsletter", exact: true },
        action,
      });
      const enter = { type: "keyboard" as const, action: "press" as const, value: "enter" };
      try {
        await backend.dispatch({
          ...batch(observation),
          action: {
            type: "batch",
            actions: [enter, later("checkbox", "deselect"), later("switch", "select")],
          },
        });
        const { steps } = fixture.calls.find((call) => call.name === "run_steps")!.args as {
          steps: { tool: string; args: Record<string, unknown>; toggle_to?: boolean }[];
        };
        expect(steps[1]).toMatchObject({
          tool: "click",
          args: { role: "checkbox", name: "Newsletter", exact: true },
          toggle_to: false,
        });
        expect(steps[2]).toMatchObject({ tool: "click", toggle_to: true });
        // On any other role, select is no press of an element not seen yet.
        fixture.calls.length = 0;
        const fresh = await backend.observe(observation.target.id);
        const failure = await backend
          .dispatch({
            ...batch(fresh),
            action: { type: "batch", actions: [enter, later("button", "select")] },
          })
          .catch((error: unknown) => error);
        expect(failure).toMatchObject({ code: "locator_not_found", dispatched: false });
        expect(fixture.calls.some((call) => call.name === "run_steps")).toBe(false);
      } finally {
        await backend.close();
      }
    });

    test("after a step found by name, an element CUA cannot find by its shown name is refused up front", async () => {
      const crossing = (observation: ComputerBackendObservation): ComputerBackendActionCommand => ({
        ...batch(observation),
        action: {
          type: "batch",
          actions: [
            { type: "keyboard", action: "press", value: "enter" },
            {
              type: "semantic",
              locator: { kind: "role", role: "textbox", name: "Seats" },
              action: "set_value",
              value: "4",
            },
            {
              type: "semantic",
              locator: { kind: "ref", ref: observation.roots[0]!.ref },
              action: "invoke",
            },
          ],
        },
      });
      // Shown without Chrome's live memory figure, which CUA's lookup matches.
      const memory = new BatchFixture();
      memory.applyLabel = "Inbox - Memory usage - 85.2 MB";
      const first = await open(memory);
      try {
        expect(first.observation.roots[0]!.name).toBe("Inbox");
        const failure = await first.backend
          .dispatch(crossing(first.observation))
          .catch((error: unknown) => error);
        expect(failure).toMatchObject({ dispatched: false });
        expect(String((failure as Error).message)).toContain("no label of its own");
        expect(memory.ran).toBe(false);
      } finally {
        await first.backend.close();
      }
      // Two buttons by the same name: the lookup could not tell them apart.
      class TwinFixture extends BatchFixture {
        override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          const response = await super.callTool(name, argumentsJson);
          if (name !== "get_window_state" || !response.structuredJson) return response;
          const data = JSON.parse(response.structuredJson);
          if (data.elements)
            data.elements.push({
              ...data.elements[0],
              element_index: 2,
              element_token: `${data.snapshot_id}:2`,
              frame: { x: 120, y: 60, w: 40, h: 20 },
            });
          response.structuredJson = JSON.stringify(data);
          return response;
        }
      }
      const twins = new TwinFixture();
      const second = await open(twins);
      try {
        const failure = await second.backend
          .dispatch(crossing(second.observation))
          .catch((error: unknown) => error);
        expect(failure).toMatchObject({ dispatched: false });
        expect(String((failure as Error).message)).toContain("Several elements here");
        expect(twins.ran).toBe(false);
      } finally {
        await second.backend.close();
      }
    });

    test("a named step uses the lookup's role names, except AT-SPI roles on Linux", () => {
      const args = { pid: 7, window_id: 3, session: "s" };
      const fill = {
        type: "semantic",
        locator: { kind: "role", role: "text", name: "Email" },
        action: "set_value",
        value: "a@b.c",
      } as const;
      expect(namedOperation("macos", args, fill, null)?.args).toMatchObject({
        role: "statictext",
        name: "Email",
      });
      expect(namedOperation("linux", args, fill, null)?.args).toMatchObject({
        role: "text",
        name: "Email",
      });
      expect(namedOperation("linux", args, fill, null)?.args).not.toHaveProperty("exact");
      // A number field is a spinbutton here and an incrementor to the lookup.
      expect(
        namedOperation(
          "macos",
          args,
          { ...fill, locator: { kind: "role", role: "spinbutton", name: "Seats" }, value: "42" },
          null,
        )?.args,
      ).toMatchObject({ role: "incrementor", name: "Seats", value: "42" });
      // A ref names nothing on its own: without the observed element it stays refused.
      expect(
        namedOperation(
          "macos",
          args,
          { type: "semantic", locator: { kind: "ref", ref: "s1:9" }, action: "invoke" },
          null,
        ),
      ).toBeNull();
    });

    test("an element not yet seen is refused first in a batch, by ref, or for other actions", async () => {
      const fixture = new BatchFixture();
      const { backend, observation } = await open(fixture);
      try {
        const missing = { kind: "role", role: "button", name: "Not there" } as const;
        const variants: ComputerBackendActionCommand["action"][] = [
          { type: "batch", actions: [{ type: "semantic", locator: missing, action: "invoke" }] },
          {
            type: "batch",
            actions: [
              { type: "keyboard", action: "press", value: "enter" },
              {
                type: "semantic",
                locator: { kind: "identifier", value: "nope" },
                action: "invoke",
              },
            ],
          },
          {
            type: "batch",
            actions: [
              { type: "keyboard", action: "press", value: "enter" },
              { type: "semantic", locator: missing, action: "expand" },
            ],
          },
        ];
        for (const action of variants) {
          const failure = await backend
            .dispatch({ ...batch(observation), action })
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({ code: "locator_not_found", dispatched: false });
        }
        expect(fixture.ran).toBe(false);
      } finally {
        await backend.close();
      }
    });

    describe("a button that is a link here, or a link that is a button", () => {
      /** The fixture's window, with a link for each of `links` after its
       * button "Apply" and its password field. */
      class LinkFixture extends BatchFixture {
        links: string[] = [];
        /** The element CUA reports it used for a step of a run that ran. */
        standIns: Record<number, { role: string; name: string }> = {};
        override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          const response = await super.callTool(name, argumentsJson);
          if (name === "run_steps" && !this.reply) {
            const data = JSON.parse(response.structuredJson!);
            for (const step of data.steps)
              if (this.standIns[step.index]) step.target = { stand_in: this.standIns[step.index] };
            response.structuredJson = JSON.stringify(data);
          }
          if (name !== "get_window_state" || !response.structuredJson) return response;
          const data = JSON.parse(response.structuredJson);
          if (data.elements)
            for (const [offset, label] of this.links.entries())
              data.elements.push({
                element_index: 2 + offset,
                element_token: `${data.snapshot_id}:${2 + offset}`,
                role: "AXLink",
                label,
                actions: ["AXPress"],
                frame: { x: 110 + offset * 10, y: 60, w: 40, h: 20 },
              });
          response.structuredJson = JSON.stringify(data);
          return response;
        }
      }
      const named = (
        observation: ComputerBackendObservation,
        role: string,
        name: string,
        action: "invoke" | "set_value" = "invoke",
      ): ComputerBackendActionCommand => ({
        ...command(observation),
        action: {
          type: "semantic",
          locator: { kind: "role", role, name, exact: true },
          action,
          ...(action === "set_value" ? { value: "x" } : {}),
        } as ComputerBackendActionCommand["action"],
      });
      const token = (observation: ComputerBackendObservation, index: number) =>
        `${observation.observationId.split(":").pop()}:${index}`;
      const asBatch = (
        first: ComputerBackendActionCommand,
        ...rest: ComputerBackendActionCommand["action"][]
      ): ComputerBackendActionCommand => ({
        ...first,
        action: {
          type: "batch",
          actions: [first.action, ...rest],
        } as ComputerBackendActionCommand["action"],
      });
      const enter = {
        type: "keyboard",
        action: "press",
        value: "enter",
      } as ComputerBackendActionCommand["action"];

      test("a batch's first action naming a button shown as a link goes to CUA by role and name", async () => {
        const fixture = new LinkFixture();
        fixture.links = ["Edit billing"];
        fixture.standIns = { 0: { role: "AXLink", name: "Edit billing" } };
        const { backend, observation } = await open(fixture);
        try {
          const reported: unknown[] = [];
          await backend.dispatch(
            asBatch(named(observation, "button", "Edit billing"), enter),
            (standIn) => reported.push(standIn),
          );
          const steps = fixture.calls.find((call) => call.name === "run_steps")!.args.steps as {
            tool: string;
            args: Record<string, unknown>;
            wait_for?: Record<string, unknown>;
          }[];
          // CUA decides, once the window has settled, whether the link is the
          // one meant; nothing is retargeted from the batch's observation.
          expect(steps[0]!.tool).toBe("click");
          expect(steps[0]!.args.element_token).toBeUndefined();
          expect(steps[0]!.args).toMatchObject({
            role: "button",
            name: "Edit billing",
            exact: true,
          });
          expect(steps[0]!.wait_for).toMatchObject({ role: "button", name: "Edit billing" });
          expect(reported).toEqual([
            { actionIndex: 0, requestedRole: "button", role: "link", name: "Edit billing" },
          ]);
        } finally {
          await backend.close();
        }
      });

      test("a first action with nothing alike, a value write or a single action fails at once", async () => {
        const fixture = new LinkFixture();
        fixture.links = ["Edit billing"];
        const { backend, observation } = await open(fixture);
        try {
          for (const attempt of [
            // Nothing of either role has the name.
            asBatch(named(observation, "button", "Upgrade"), enter),
            // A value is not pressed: no stand-in.
            asBatch(named(observation, "button", "Edit billing", "set_value")),
            // One action on its own keeps its immediate answer.
            named(observation, "button", "Edit billing"),
          ]) {
            const failure = await backend.dispatch(attempt).catch((error: unknown) => error);
            expect(failure).toMatchObject({ code: "locator_not_found", dispatched: false });
          }
          expect(fixture.ran).toBe(false);
          expect(mutations(fixture)).toHaveLength(0);
          // A button of the name is acted on by its token, as before.
          await backend.dispatch(asBatch(named(observation, "button", "Apply"), enter));
          const steps = fixture.calls.find((call) => call.name === "run_steps")!.args.steps as {
            args: Record<string, unknown>;
          }[];
          expect(steps[0]!.args.element_token).toBe(token(observation, 0));
        } finally {
          await backend.close();
        }
      });

      const upgrade = (observation: ComputerBackendObservation) => ({
        ...batch(observation),
        action: {
          type: "batch",
          actions: [
            { type: "keyboard", action: "press", value: "enter" },
            {
              type: "semantic",
              locator: { kind: "role", role: "button", name: "Upgrade", exact: true },
              action: "invoke",
            },
          ],
        } as ComputerBackendActionCommand["action"],
      });

      test("a stand-in CUA used for a later action is reported once that action ran", async () => {
        const used = { role: "AXLink", name: "Upgrade" };
        const fixture = new LinkFixture();
        fixture.standIns = { 1: used };
        const { backend, observation } = await open(fixture);
        try {
          const reported: unknown[] = [];
          await backend.dispatch(upgrade(observation), (standIn) => reported.push(standIn));
          expect(reported).toEqual([
            { actionIndex: 1, requestedRole: "button", role: "link", name: "Upgrade" },
          ]);
        } finally {
          await backend.close();
        }
        // The batch stopped at that action: nothing is reported for it.
        const stopped = new LinkFixture();
        stopped.reply = {
          ok: false,
          total: 2,
          executed: 2,
          failed_step: 1,
          steps: [
            { index: 0, ok: true, message: "ok" },
            {
              index: 1,
              ok: false,
              phase: "action",
              message: "did not confirm",
              target: { stand_in: used },
            },
          ],
        };
        const second = await open(stopped);
        try {
          const reported: unknown[] = [];
          await second.backend
            .dispatch(upgrade(second.observation), (standIn) => reported.push(standIn))
            .catch(() => undefined);
          expect(reported).toEqual([]);
        } finally {
          await second.backend.close();
        }
      });

      test("a later action naming one of several shown goes to CUA by role and name", async () => {
        const fixture = new LinkFixture();
        fixture.links = ["Juniper Printing", "Juniper Printing"];
        const { backend, observation } = await open(fixture);
        try {
          // An earlier action (a search typed a moment ago) may narrow them:
          // CUA's step waits for the window to settle before it decides.
          await backend.dispatch(
            asBatch(named(observation, "button", "Apply"), {
              type: "semantic",
              locator: { kind: "role", role: "link", name: "Juniper Printing", exact: true },
              action: "invoke",
            } as ComputerBackendActionCommand["action"]),
          );
          const steps = fixture.calls.find((call) => call.name === "run_steps")!.args.steps as {
            args: Record<string, unknown>;
          }[];
          expect(steps[1]!.args.element_token).toBeUndefined();
          expect(steps[1]!.args).toMatchObject({
            role: "link",
            name: "Juniper Printing",
            exact: true,
          });
        } finally {
          await backend.close();
        }
        // The first action has nothing before it to narrow them.
        const first = new LinkFixture();
        first.links = ["Juniper Printing", "Juniper Printing"];
        const opened = await open(first);
        try {
          const failure = await opened.backend
            .dispatch(asBatch(named(opened.observation, "link", "Juniper Printing"), enter))
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({ code: "locator_ambiguous", dispatched: false });
          expect(first.ran).toBe(false);
        } finally {
          await opened.backend.close();
        }
        // Still several once settled: nothing was pressed, and the message
        // points at refs, as an action here has no `nth`.
        const settled = new LinkFixture();
        settled.links = ["Juniper Printing", "Juniper Printing"];
        settled.reply = {
          ok: false,
          total: 2,
          executed: 2,
          failed_step: 1,
          steps: [
            { index: 0, ok: true, message: "ok" },
            {
              index: 1,
              ok: false,
              code: "ambiguous",
              phase: "find",
              message:
                '2 elements match link "Juniper Printing" in window 7; add `nth` or a more exact name: nth 0: [15] AXLink "Juniper Printing"; nth 1: [20] AXLink "Juniper Printing"',
            },
          ],
        };
        const third = await open(settled);
        try {
          const failure = await third.backend
            .dispatch(
              asBatch(named(third.observation, "button", "Apply"), {
                type: "semantic",
                locator: { kind: "role", role: "link", name: "Juniper Printing", exact: true },
                action: "invoke",
              } as ComputerBackendActionCommand["action"]),
            )
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({ code: "locator_ambiguous" });
          const message = (failure as Error).message;
          expect(message).toContain(
            'give a more exact name, or observe the window and act on the one meant by its ref: AXLink "Juniper Printing"; AXLink "Juniper Printing"',
          );
          expect(message).not.toContain("nth");
        } finally {
          await third.backend.close();
        }

        // Elements of other roles with that name are listed without CUA's
        // element numbers too.
        const otherRoles = new LinkFixture();
        otherRoles.links = ["Juniper Printing", "Juniper Printing"];
        otherRoles.reply = {
          ok: false,
          total: 2,
          executed: 2,
          failed_step: 1,
          steps: [
            { index: 0, ok: true, message: "ok" },
            {
              index: 1,
              ok: false,
              code: "ambiguous",
              phase: "find",
              message:
                'no link "Juniper Printing" in window 7, and 2 elements of other roles have that exact name; name the role of the one meant: [15] AXButton "Juniper Printing"; [20] AXStaticText "Juniper Printing"',
            },
          ],
        };
        const fourth = await open(otherRoles);
        try {
          const failure = await fourth.backend
            .dispatch(
              asBatch(named(fourth.observation, "button", "Apply"), {
                type: "semantic",
                locator: { kind: "role", role: "link", name: "Juniper Printing", exact: true },
                action: "invoke",
              } as ComputerBackendActionCommand["action"]),
            )
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({ code: "locator_ambiguous" });
          const message = (failure as Error).message;
          expect(message).toContain(
            'name the role of the one meant: AXButton "Juniper Printing"; AXStaticText "Juniper Printing"',
          );
          expect(message).not.toMatch(/\[\d+\]/);
        } finally {
          await fourth.backend.close();
        }

        // A name or window title that itself reads like a candidate number
        // is kept as it is.
        expect(
          ambiguityForRefs(
            '2 elements match button "Tab: [1] new" in window 7 "Mail: [3] unread"; add `nth` or a more exact name: nth 0: [15] AXButton "Tab: [1] new"; nth 1: [20] AXButton "Tab: [1] new" (waited 1503 ms)',
          ),
        ).toBe(
          '2 elements match button "Tab: [1] new" in window 7 "Mail: [3] unread"; give a more exact name, or observe the window and act on the one meant by its ref: AXButton "Tab: [1] new"; AXButton "Tab: [1] new" (waited 1503 ms)',
        );
      });

      test("the receipt names each stand-in", async () => {
        const secret = "synthetic-pin-4711";
        const fixture = new LinkFixture();
        fixture.standIns = { 1: { role: "AXLink", name: "Upgrade plan" } };
        const backend = await CuaComputerBackend.open(fixture);
        try {
          const computerSessionId = crypto.randomUUID();
          const controllerGeneration = "controller-fixture";
          const controller = new ComputerInteractionController({
            computerSessionId,
            controllerGeneration,
            driver: new ComputerDriver({
              computerSessionId,
              controllerGeneration,
              client: backend,
            }),
          });
          const target = (await backend.targets())[0]!;
          const observation = await controller.observe(target.id);
          const raw = ["{{", "secret:Card/pin", "}}"].join("");
          const receipt = await controller.run({
            protocolVersion: 1,
            operationId: crypto.randomUUID(),
            computerSessionId,
            controllerGeneration,
            targetId: target.id,
            expectedTargetGeneration: observation.target.targetGeneration,
            expectedObservationId: observation.observationId,
            expectedFrameId: null,
            actor: { kind: "agent", subjectId: "agent:fixture" },
            action: {
              type: "batch",
              actions: [
                { type: "keyboard", action: "type", value: raw },
                {
                  type: "semantic",
                  locator: { kind: "role", role: "button", name: "Upgrade", exact: true },
                  action: "invoke",
                },
              ],
            },
            secretValues: { [referenceKey(parseSecretReference(raw))]: secret },
          });
          expect(receipt.state).toBe("completed");
          expect(receipt.roleStandIns).toEqual([
            { actionIndex: 1, requestedRole: "button", role: "link", name: "Upgrade plan" },
          ]);
        } finally {
          await backend.close();
        }
      });
    });

    test("a batch CUA stopped says how far it got", async () => {
      const step = (index: number, fields: Record<string, unknown>) => ({
        ok: true,
        total: 3,
        executed: index + 1,
        failed_step: index,
        steps: [
          ...Array.from({ length: index }, (_, done) => ({ index: done, ok: true, message: "ok" })),
          { index, ok: false, ...fields },
        ],
      });
      for (const { reply, expected, details } of [
        // Nothing ran: refused before the first step.
        {
          reply: { ok: false, code: "invalid_batch", executed: 0, failed_step: 1, detail: "bad" },
          expected: { code: "invalid_action", dispatched: false },
          details: undefined,
        },
        // The first step's element was never found: nothing ran.
        {
          reply: step(0, { phase: "find", code: "not_found", message: "no such element" }),
          expected: { code: "driver_failed", dispatched: false },
          details: undefined,
        },
        // The first step was refused with a refusal code: nothing ran.
        {
          reply: step(0, { phase: "action", code: "stale_element_token", message: "stale" }),
          expected: { code: "observation_stale", dispatched: false },
          details: undefined,
        },
        // A later action failed without proof it did nothing.
        {
          reply: step(1, { phase: "action", message: "did not confirm" }),
          expected: { code: "outcome_unknown", dispatched: true },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
        },
        // Keys of a later action were refused before any was sent: the
        // failure says what to do, not CUA's own options.
        {
          reply: step(1, {
            phase: "action",
            code: "window_not_key",
            message: "CUA's own reason, naming its own delivery options",
          }),
          expected: {
            code: "invalid_action",
            dispatched: true,
            message:
              "CUA stopped the batch at action 2: Keys reach only the focused window of a background app, and another of its windows has focus, so none were sent: act on that window, or close it first",
          },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // A later action was refused: the earlier ones still ran.
        {
          reply: step(2, { phase: "action", code: "stale_element_token", message: "stale" }),
          expected: { code: "observation_stale", dispatched: true },
          details: { batchActionsCompleted: 2, batchStoppedActionState: "failed" },
        },
        // A later value write CUA did not apply changed nothing.
        {
          reply: step(1, {
            phase: "action",
            code: "write_not_applied",
            message: "set_value did not take",
          }),
          expected: { code: "driver_failed", dispatched: true },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // An element of another window of the app was refused before
        // anything was sent: the failure names that window as a target.
        {
          reply: step(1, {
            phase: "action",
            code: "element_outside_target_window",
            message:
              "Background input refused (element_outside_target_window): the addressed element belongs to window 7, a separate window of this app, not to window 1; read window 7 with get_window_state and address the element there",
          }),
          expected: {
            code: "invalid_action",
            dispatched: true,
            message:
              "CUA stopped the batch at action 2: That element is in another window of this app, not in cua:window:42:1, so nothing was done",
          },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // A later action's window was closed or hidden by an earlier one, and
        // CUA refused before sending anything: the earlier actions ran, this
        // one did not, and the failure says where to act instead.
        {
          reply: step(1, {
            phase: "action",
            code: "off_space_or_ax_unresolved",
            message:
              "Background input refused (off_space_or_ax_unresolved): window 1 is not among the process's current AXWindows (another Space, or its AX surface is unresolved); background input is refused so a sibling window cannot receive it. Observation (capture/list_windows) remains available",
          }),
          expected: {
            code: "invalid_action",
            dispatched: true,
            message:
              "CUA stopped the batch at action 2: This window is no longer on screen (an earlier action closed or hid it, or it is on another Space), so nothing was sent to it: list the app's windows and act on one that is shown",
          },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // A later step named by role and name found its window closed by an
        // earlier one while waiting for its element, which will never appear:
        // it fails at once with the same line.
        {
          reply: step(1, {
            phase: "wait_for",
            code: "window_not_on_screen",
            message:
              'menuitem "Minimize" is shown, enabled did not hold: window 1 is closed or not on screen, so nothing in it can be found',
          }),
          expected: {
            code: "invalid_action",
            dispatched: true,
            message:
              "CUA stopped the batch at action 2: This window is no longer on screen (an earlier action closed or hid it, or it is on another Space), so nothing was sent to it: list the app's windows and act on one that is shown",
          },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // Pointer or key input to an element of a bubble the window shows was
        // refused before anything was sent: say what reaches it.
        {
          reply: step(1, {
            phase: "action",
            code: "element_in_attached_window",
            message: "CUA's own reason, naming its own tools",
          }),
          expected: {
            code: "invalid_action",
            dispatched: true,
            message:
              "CUA stopped the batch at action 2: That element is in a bubble or popover shown over this window, which takes only invoke and set_value on its ref; pointer and key input would land on the window under it, so none was sent",
          },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // Pointer or key input to an item of a menu the app has open over the
        // window was refused before anything was sent: say what reaches it.
        {
          reply: step(1, {
            phase: "action",
            code: "element_in_open_menu",
            message: "CUA's own reason, naming its own tools",
          }),
          expected: {
            code: "invalid_action",
            dispatched: true,
            message:
              "CUA stopped the batch at action 2: That element is in a menu this app has open over this window, which takes only invoke on its ref, or set_value on the control that opened it; pointer and key input would not reach the menu, so none was sent",
          },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // A web dropdown whose menu would bring the browser forward was not
        // opened: say how to choose its option, without CUA's input modes.
        {
          reply: step(1, {
            phase: "action",
            code: "select_menu_would_raise_window",
            message: 'Open the menu with delivery_mode:"foreground" only if the user agreed',
          }),
          expected: {
            code: "unsupported",
            dispatched: true,
            message:
              "CUA stopped the batch at action 2: Opening this dropdown's menu would bring its window in front of the person's window, so nothing was sent. Choose an option with set_value on its ref and the option's text; to open the menu itself, first bring the window to the front with the action {type:'focus',targetId:'cua:window:42:1'} (focus on the dropdown's ref only moves the keyboard focus), then invoke it again",
          },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // An option with no text was not pressed: say how to choose one.
        {
          reply: step(1, {
            phase: "action",
            code: "popup_option_without_text",
            message: "Not pressed: CUA's own reason, naming its own tools",
          }),
          expected: {
            code: "unsupported",
            dispatched: true,
            message:
              "CUA stopped the batch at action 2: That option has no text to choose it by, and pressing it in the background can open its dropdown's menu, so nothing was sent. Choose an option with set_value on the dropdown's ref and the option's text",
          },
          details: { batchActionsCompleted: 1, batchStoppedActionState: "failed" },
        },
        // One that could not be proven to be in the window at all keeps
        // CUA's own reason, and is still a definite refusal.
        {
          reply: step(0, {
            phase: "action",
            code: "element_outside_target_window",
            message: "the addressed element could not be proven to belong to window 1",
          }),
          expected: {
            code: "invalid_action",
            dispatched: false,
            message:
              "CUA stopped the batch at action 1: the addressed element could not be proven to belong to window 1",
          },
          details: undefined,
        },
      ]) {
        const fixture = new BatchFixture();
        fixture.reply = reply;
        const { backend, observation } = await open(fixture);
        try {
          const failure = await backend.dispatch(batch(observation)).catch((error) => error);
          expect(failure).toMatchObject(expected);
          expect(failure.details).toEqual(details);
        } finally {
          await backend.close();
        }
      }
    });

    test("a batch that types first right after a click types at the click's point when no field shows focused", async () => {
      // A virtual machine's screen (or a Simulator device) is drawn outside
      // the window's accessibility tree: the field a click focused is not
      // seen as focused, and CUA refuses typing at the window without a
      // point. A batch types there as one typing action does.
      class OpaqueBatchFixture extends BatchFixture {
        override async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          if (name === "run_steps") {
            const args = JSON.parse(argumentsJson) as {
              steps: { tool: string; args: Record<string, unknown> }[];
            };
            const first = args.steps[0];
            this.reply =
              first?.tool === "type_text" && first.args.x === undefined
                ? {
                    ok: false,
                    total: args.steps.length,
                    executed: 0,
                    failed_step: 0,
                    steps: [
                      {
                        index: 0,
                        ok: false,
                        phase: "action",
                        code: "no_focused_text_input",
                        message: "CUA's own reason",
                      },
                    ],
                  }
                : null;
          }
          return await super.callTool(name, argumentsJson);
        }
      }
      const fixture = new OpaqueBatchFixture();
      fixture.mutation = result({ effect: "unverifiable", route: "synthetic_events" });
      const backend = await CuaComputerBackend.open(fixture, "macos");
      try {
        const target = (await backend.targets())[0]!;
        const click = async () => {
          const frame = await backend.capture(target.id);
          await backend.dispatch({
            ...command(await backend.observe(target.id)),
            expectedFrameId: frame.frameId,
            action: { type: "pointer", action: "click", frameId: frame.frameId, x: 30, y: 40 },
          });
        };
        const typeAndEnter = async () =>
          await backend.dispatch({
            ...command(await backend.observe(target.id)),
            action: {
              type: "batch",
              actions: [
                { type: "keyboard", action: "type", value: "ls -l" },
                { type: "keyboard", action: "press", value: "Return" },
              ],
            },
          });
        const runs = () =>
          fixture.calls
            .filter((call) => call.name === "run_steps")
            .map(
              (call) =>
                (call.args as { steps: { tool: string; args: Record<string, unknown> }[] }).steps,
            );

        await click();
        await typeAndEnter();
        expect(runs().map(([typed]) => [typed!.args.text, typed!.args.x, typed!.args.y])).toEqual([
          ["ls -l", undefined, undefined],
          ["ls -l", 30, 40],
        ]);
        const [typed, enter] = runs().at(-1)!;
        expect(typed!.args).not.toHaveProperty("element_token");
        expect(typed!.args).toMatchObject({ window_id: 1, delivery_mode: "background" });
        expect(enter).toMatchObject({ tool: "press_key", args: { key: "return" } });

        // The click is used once: the next batch has no point to type at.
        const before = runs().length;
        await expect(typeAndEnter()).rejects.toMatchObject({
          code: "invalid_action",
          message: expect.stringContaining(
            "click it with a pointer action and then type as the next action in this window",
          ),
        });
        expect(runs().length).toBe(before + 1);
      } finally {
        await backend.close();
      }
    });

    test("a dropdown refusal offers the window's focus only while focus would bring it forward", async () => {
      const fixture = new BatchFixture();
      fixture.reply = {
        ok: true,
        total: 3,
        executed: 1,
        failed_step: 0,
        steps: [
          {
            index: 0,
            ok: false,
            phase: "action",
            code: "select_menu_would_raise_window",
            message: 'Open the menu with delivery_mode:"foreground" only if the user agreed',
          },
        ],
      };
      // Someone used the computer moments ago: focus would be refused, so
      // the refusal names only the way that works.
      const backend = await CuaComputerBackend.open(fixture, "macos", { personInput: () => 3 });
      try {
        const target = (await backend.targets())[0]!;
        const failure = await backend
          .dispatch(batch(await backend.observe(target.id)))
          .catch((error) => error);
        expect(failure.message).toBe(
          "CUA stopped the batch at action 1: Opening this dropdown's menu would bring its window in front of the person's window, so nothing was sent. Choose an option with set_value on its ref and the option's text",
        );
      } finally {
        await backend.close();
      }
    });

    test("the receipt of a stopped batch keeps how many actions completed", async () => {
      const fixture = new BatchFixture();
      fixture.reply = {
        ok: false,
        total: 3,
        executed: 2,
        failed_step: 1,
        steps: [
          { index: 0, ok: true, message: "ok" },
          { index: 1, ok: false, phase: "action", message: "did not confirm" },
        ],
      };
      const backend = await CuaComputerBackend.open(fixture);
      try {
        const computerSessionId = crypto.randomUUID();
        const controllerGeneration = "controller-fixture";
        const controller = new ComputerInteractionController({
          computerSessionId,
          controllerGeneration,
          driver: new ComputerDriver({ computerSessionId, controllerGeneration, client: backend }),
        });
        const target = (await backend.targets())[0]!;
        const observation = await controller.observe(target.id);
        const ref =
          observation.semantic?.kind === "snapshot" ? observation.semantic.roots[0]!.ref : "";
        const receipt = await controller.run({
          protocolVersion: 1,
          operationId: crypto.randomUUID(),
          computerSessionId,
          controllerGeneration,
          targetId: target.id,
          expectedTargetGeneration: observation.target.targetGeneration,
          expectedObservationId: observation.observationId,
          expectedFrameId: null,
          actor: { kind: "agent", subjectId: "agent:fixture" },
          action: {
            type: "batch",
            actions: [
              { type: "semantic", locator: { kind: "ref", ref }, action: "invoke" },
              { type: "keyboard", action: "type", value: "hello" },
              { type: "keyboard", action: "press", value: "enter" },
            ],
          },
        });
        expect(receipt.state).toBe("outcome_unknown");
        expect(receipt.error).toMatchObject({
          code: "outcome_unknown",
          details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
        });
      } finally {
        await backend.close();
      }
    });

    describe("a web date field is filled by typing each of its parts", () => {
      /** A page with one datetime-local field (day, month, year, hours,
       * minutes), which reads `afterRun` once run_steps ran. */
      class DateFixture extends BatchFixture {
        value: string | undefined = undefined;
        afterRun = "2027-03-07T14:05";
        /** What the parts read once run_steps ran, when Chrome leaves the
         * field itself without a value. */
        partsAfterRun: string[] | null = null;
        /** Whether the field shows Chrome's "Show date picker" button. */
        picker = false;
        /** Whether CUA gives the field's parts their own tokens. */
        partTokens = true;
        async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          const response = await super.callTool(name, argumentsJson);
          if (name === "run_steps" && !this.reply && !this.partsAfterRun)
            this.value = this.afterRun;
          const ran = this.ran && !this.reply;
          const args = JSON.parse(argumentsJson) as Record<string, unknown>;
          if (name !== "get_window_state" || !args.include_accessibility_tree) return response;
          const data = JSON.parse(response.structuredJson!);
          const s = data.snapshot_id as string;
          const parts = ["Day", "Month", "Year", "Hours", "Minutes"];
          data.elements = [
            { element_index: 0, role: "AXWebArea", label: "Page", actions: [] },
            {
              element_index: 1,
              element_token: `${s}:1`,
              parent_index: 0,
              role: "AXDateField",
              label: "Meeting",
              ...(this.value === undefined ? {} : { value: this.value }),
              actions: ["AXPress"],
            },
            ...parts.map((part, index) => ({
              element_index: 2 + index,
              ...(this.partTokens ? { element_token: `${s}:${2 + index}` } : {}),
              parent_index: 1,
              role: "AXIncrementor",
              label: `${part} Meeting`,
              value: (ran && this.partsAfterRun?.[index]) || "--",
              actions: ["AXIncrement", "AXDecrement"],
            })),
            ...(this.picker
              ? [
                  {
                    element_index: 2 + parts.length,
                    element_token: `${s}:${2 + parts.length}`,
                    parent_index: 1,
                    role: "AXPopUpButton",
                    label: "Show date picker Meeting",
                    actions: ["AXPress"],
                  },
                ]
              : []),
          ];
          response.structuredJson = JSON.stringify(data);
          return response;
        }
      }
      const setDate = (
        observation: ComputerBackendObservation,
        ref: string,
        value: string,
      ): ComputerBackendActionCommand => ({
        ...command(observation),
        action: { type: "semantic", locator: { kind: "ref", ref }, action: "set_value", value },
      });
      const field = (observation: ComputerBackendObservation) =>
        observation.roots.find((node) => node.role === "AXDateField")!;

      test("set_value focuses and types each part, as one run_steps", async () => {
        const fixture = new DateFixture();
        const { backend, observation } = await open(fixture);
        try {
          expect(field(observation).actions).toContain("set_value");
          const after = await backend.dispatch(
            setDate(observation, field(observation).ref, "2027-03-07T14:05"),
          );
          expect(field(after!).value).toBe("2027-03-07T14:05");
          const calls = fixture.calls.filter((call) => call.name === "run_steps");
          expect(calls).toHaveLength(1);
          expect(mutations(fixture)).toHaveLength(0);
          const steps = calls[0]!.args.steps as { tool: string; args: Record<string, unknown> }[];
          const s = observation.observationId.split(":").pop();
          // Pressing the field focuses no part while Chrome is in the
          // background, so each part is focused through accessibility.
          expect(
            steps.map((step) =>
              step.tool === "type_text"
                ? String(step.args.text)
                : `${step.tool}:${String(step.args.action)}:${String(step.args.element_token)}:${String(step.args.delivery_mode)}`,
            ),
          ).toEqual([
            `click:focus:${s}:2:background`,
            "07",
            `click:focus:${s}:3:background`,
            "03",
            `click:focus:${s}:4:background`,
            "2027",
            `click:focus:${s}:5:background`,
            "14",
            `click:focus:${s}:6:background`,
            "05",
          ]);
          expect(steps.some((step) => step.tool === "press_key")).toBe(false);
        } finally {
          await backend.close();
        }
      });

      test("parts without tokens are reached from the pressed field with Left and Right", async () => {
        const fixture = new DateFixture();
        fixture.partTokens = false;
        const { backend, observation } = await open(fixture);
        try {
          await backend.dispatch(setDate(observation, field(observation).ref, "2027-03-07T14:05"));
          const steps = fixture.calls.find((call) => call.name === "run_steps")!.args.steps as {
            tool: string;
            args: Record<string, unknown>;
          }[];
          const s = observation.observationId.split(":").pop();
          expect(steps[0]).toMatchObject({
            tool: "click",
            args: { element_token: `${s}:1`, delivery_mode: "background" },
          });
          const compact = steps
            .slice(1)
            .map((step) =>
              step.tool === "type_text" ? String(step.args.text) : String(step.args.key)[0],
            )
            .join(" ");
          expect(compact).toBe(
            [
              "l l l l 07",
              "l l l l r 03",
              "l l l l r r 2027",
              "l l l l r r r 14",
              "l l l l r r r r 05",
            ].join(" "),
          );
        } finally {
          await backend.close();
        }
      });

      test("a value in another form is refused before any key is sent", async () => {
        const fixture = new DateFixture();
        const { backend, observation } = await open(fixture);
        try {
          const failure = await backend
            .dispatch(setDate(observation, field(observation).ref, "03/07/2027 2:05 PM"))
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({
            code: "invalid_action",
            dispatched: false,
            message: "This date or time field takes its whole value in the form YYYY-MM-DDTHH:MM",
          });
          expect(fixture.ran).toBe(false);
        } finally {
          await backend.close();
        }
      });

      test("a part of the field points to the field", async () => {
        const fixture = new DateFixture();
        const { backend, observation } = await open(fixture);
        try {
          const day = observation.roots.find((node) => node.name === "Day Meeting")!;
          for (const action of ["set_value", "focus"] as const) {
            const failure = await backend
              .dispatch({
                ...setDate(observation, day.ref, "07"),
                action: {
                  type: "semantic",
                  locator: { kind: "ref", ref: day.ref },
                  action,
                  value: "07",
                },
              })
              .catch((error: unknown) => error);
            expect(failure).toMatchObject({
              code: "unsupported",
              dispatched: false,
              message: `This is one part of the date or time field ${field(observation).ref} ("Meeting"), which is filled as a whole: set_value on ${field(observation).ref} with its value in the form YYYY-MM-DDTHH:MM`,
            });
          }
        } finally {
          await backend.close();
        }
      });

      test("the field's date picker button points to the field, and nothing is sent", async () => {
        const fixture = new DateFixture();
        fixture.picker = true;
        const { backend, observation } = await open(fixture);
        try {
          const picker = observation.roots.find(
            (node) => node.name === "Show date picker Meeting",
          )!;
          const ref = field(observation).ref;
          const before = fixture.calls.length;
          const failure = await backend
            .dispatch({
              ...command(observation),
              action: {
                type: "semantic",
                locator: { kind: "ref", ref: picker.ref },
                action: "invoke",
              },
            })
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({
            code: "unsupported",
            dispatched: false,
            message: `This button opens the date picker of the date or time field ${ref} ("Meeting"), which would bring the browser in front of the person's window, so nothing was sent: set_value on ${ref} with its value in the form YYYY-MM-DDTHH:MM`,
          });
          expect(mutations(fixture)).toHaveLength(0);
          expect(fixture.calls.slice(before).some((call) => call.name === "click")).toBe(false);
          const typed = await backend
            .dispatch({ ...setDate(observation, picker.ref, "2027-03-07") })
            .catch((error: unknown) => error);
          expect(typed).toMatchObject({
            code: "unsupported",
            dispatched: false,
            message: `This button opens the date picker of the date or time field ${ref} ("Meeting"), which would bring the browser in front of the person's window, so nothing was sent: set_value on ${ref} with its value in the form YYYY-MM-DDTHH:MM`,
          });
          expect(mutations(fixture)).toHaveLength(0);
        } finally {
          await backend.close();
        }
      });

      test("a field that reads another value afterwards says so", async () => {
        const fixture = new DateFixture();
        fixture.afterRun = "0012-03-07T14:05";
        const { backend, observation } = await open(fixture);
        try {
          const failure = await backend
            .dispatch(setDate(observation, field(observation).ref, "2027-03-07T14:05"))
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            message: `The keys were typed, but the date field ${field(observation).ref} reads "0012-03-07T14:05" instead of the value it was given; observe it and set its value again`,
          });
        } finally {
          await backend.close();
        }
      });

      test("a field Chrome left without a value reads what its parts read", async () => {
        const fixture = new DateFixture();
        fixture.partsAfterRun = ["07", "03", "2027", "14", "05"];
        const { backend, observation } = await open(fixture);
        try {
          const after = await backend.dispatch(
            setDate(observation, field(observation).ref, "2027-03-07T14:05"),
          );
          expect(field(after!).value).toBe("2027-03-07T14:05");
        } finally {
          await backend.close();
        }
      });

      test("a field whose parts read nothing either still says it reads empty", async () => {
        const fixture = new DateFixture();
        fixture.partsAfterRun = ["", "", "", "", ""];
        const { backend, observation } = await open(fixture);
        try {
          const failure = await backend
            .dispatch(setDate(observation, field(observation).ref, "2027-03-07T14:05"))
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            message: `The keys were typed, but the date field ${field(observation).ref} reads empty instead of the value it was given; observe it and set its value again`,
          });
        } finally {
          await backend.close();
        }
      });

      test("a field that reads wrong stops the batch before the key after it", async () => {
        const fixture = new DateFixture();
        fixture.afterRun = "0012-03-07T14:05";
        const { backend, observation } = await open(fixture);
        try {
          const one = setDate(observation, field(observation).ref, "2027-03-07T14:05").action;
          const failure = await backend
            .dispatch({
              ...command(observation),
              action: {
                type: "batch",
                actions: [one, { type: "keyboard", action: "press", value: "tab" }] as never,
              },
            })
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            message: `Action 1 of the batch ran, but the date field ${field(observation).ref} reads "0012-03-07T14:05" instead of the value it was given; observe it and set its value again. The batch stopped there`,
            details: { batchActionsCompleted: 0, batchStoppedActionState: "outcome_unknown" },
          });
          // The key was never sent.
          const sent = fixture.calls.filter((call) => call.name === "run_steps") as unknown as {
            args: { steps: { tool: string }[] };
          }[];
          expect(sent.flatMap((call) => call.args.steps.map((step) => step.tool))).not.toContain(
            "press_key",
          );
        } finally {
          await backend.close();
        }
      });

      test("a batch longer than one run_steps call runs in several, and reports by action", async () => {
        const fixture = new DateFixture();
        const { backend, observation } = await open(fixture);
        try {
          const one = setDate(observation, field(observation).ref, "2027-03-07T14:05").action;
          const many: ComputerBackendActionCommand = {
            ...command(observation),
            action: { type: "batch", actions: Array.from({ length: 7 }, () => one) as never },
          };
          await backend.dispatch(many);
          const calls = fixture.calls.filter((call) => call.name === "run_steps");
          // Ten steps for each action, at most 64 for each run_steps call.
          expect(calls.map((call) => (call.args.steps as unknown[]).length)).toEqual([64, 6]);
          // Stopped inside the second action's input: it ran in part.
          const stopping = new DateFixture();
          stopping.reply = {
            ok: true,
            total: 64,
            executed: 16,
            failed_step: 15,
            steps: [
              ...Array.from({ length: 15 }, (_, index) => ({ index, ok: true, message: "ok" })),
              {
                index: 15,
                ok: false,
                phase: "action",
                code: "stale_element_token",
                message: "stale",
              },
            ],
          };
          const second = await open(stopping);
          try {
            const failure = await second.backend
              .dispatch({ ...many, ...command(second.observation), action: many.action })
              .catch((error: unknown) => error);
            expect(failure).toMatchObject({
              code: "outcome_unknown",
              dispatched: true,
              details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
            });
            expect(String((failure as Error).message)).toStartWith(
              "CUA stopped the batch at action 2: ",
            );
          } finally {
            await second.backend.close();
          }
        } finally {
          await backend.close();
        }
      });
    });

    describe("a text field that does not take set_value says so", () => {
      /** A field that reads `text`, and takes what set_value writes only
       * when `takes` (Chrome ignores a number written to a web text field
       * as a number). Enter submits the form and empties it. */
      class TextFixture extends BatchFixture {
        text = "";
        takes = false;
        /** Readings that still show the value from before the last write. */
        lateReads = 0;
        previous = "";
        /** Whether the window also shows a Pay button after the field. */
        button = false;
        /** A second text field, "Name", when not null: what it shows. */
        name: string | null = null;
        async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          const args = JSON.parse(argumentsJson) as Record<string, unknown>;
          const steps =
            name === "run_steps"
              ? (args.steps as { tool: string; args: Record<string, unknown> }[])
              : [{ tool: name, args }];
          for (const step of steps) {
            if (
              step.tool === "set_value" &&
              this.name !== null &&
              String(step.args.element_token).endsWith(":2")
            ) {
              this.name = String(step.args.value);
              continue;
            }
            if (step.tool === "set_value" && this.takes) {
              this.previous = this.text;
              this.text = String(step.args.value);
            }
            if (step.tool === "press_key" && step.args.key === "enter") this.text = "";
          }
          const response = await super.callTool(name, argumentsJson);
          if (name !== "get_window_state" || !args.include_accessibility_tree) return response;
          const data = JSON.parse(response.structuredJson!);
          const s = data.snapshot_id as string;
          const shown = this.lateReads > 0 ? this.previous : this.text;
          if (this.lateReads > 0) this.lateReads -= 1;
          data.elements = [
            {
              element_index: 0,
              element_token: `${s}:0`,
              role: "AXTextField",
              label: "CVC",
              value: shown,
              actions: ["AXConfirm"],
            },
            ...(this.button
              ? [
                  {
                    element_index: 1,
                    element_token: `${s}:1`,
                    role: "AXButton",
                    label: "Pay",
                    actions: ["AXPress"],
                  },
                ]
              : []),
            ...(this.name !== null
              ? [
                  {
                    element_index: 2,
                    element_token: `${s}:2`,
                    role: "AXTextField",
                    label: "Name",
                    value: this.name,
                    actions: ["AXConfirm"],
                  },
                ]
              : []),
          ];
          response.structuredJson = JSON.stringify(data);
          return response;
        }
      }
      const setText = (
        observation: ComputerBackendObservation,
        value: string,
      ): ComputerBackendActionCommand["action"] => ({
        type: "semantic",
        locator: { kind: "ref", ref: observation.roots[0]!.ref },
        action: "set_value",
        value,
      });

      test("set_value that the field ignores fails without repeating the value", async () => {
        const fixture = new TextFixture();
        const { backend, observation } = await open(fixture);
        try {
          expect(observation.roots[0]).toMatchObject({ role: "textbox" });
          const failure = await backend
            .dispatch({ ...command(observation), action: setText(observation, "312") })
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            message: `The value was written, but the text field ${observation.roots[0]!.ref} still reads empty: the app did not take the value; invoke the field and type the text instead`,
          });
          expect(String((failure as Error).message)).not.toContain("312");
        } finally {
          await backend.close();
        }
      });

      test("a field that takes the value, or already read it, passes", async () => {
        const fixture = new TextFixture();
        fixture.takes = true;
        const { backend, observation } = await open(fixture);
        try {
          const after = await backend.dispatch({
            ...command(observation),
            action: setText(observation, "312"),
          });
          expect(after!.roots[0]!.value).toBe("312");
          fixture.takes = false;
          await backend.dispatch({ ...command(after!), action: setText(after!, "312") });
        } finally {
          await backend.close();
        }
      });

      test("a field that shows the value a moment late passes", async () => {
        const fixture = new TextFixture();
        fixture.takes = true;
        const { backend, observation } = await open(fixture);
        try {
          fixture.lateReads = 1;
          const after = await backend.dispatch({
            ...command(observation),
            action: setText(observation, "312"),
          });
          expect(after!.roots[0]!.value).toBe("312");
        } finally {
          await backend.close();
        }
      });

      test("in a batch, a field is judged before a later press that may submit it", async () => {
        const fixture = new TextFixture();
        fixture.button = true;
        const { backend, observation } = await open(fixture);
        try {
          const field = observation.roots.find((node) => node.role === "textbox")!;
          const pay = observation.roots.find((node) => node.name === "Pay")!;
          const fillAndPay = (current: ComputerBackendObservation, value: string) => ({
            ...command(current),
            action: {
              type: "batch" as const,
              actions: [
                { ...setText(current, value), locator: { kind: "ref" as const, ref: field.ref } },
                {
                  type: "semantic" as const,
                  locator: { kind: "ref" as const, ref: pay.ref },
                  action: "invoke" as const,
                },
              ] as never,
            },
          });
          const runs = () =>
            fixture.calls.filter((call) => call.name === "run_steps") as unknown as {
              args: { steps: { tool: string; args: Record<string, unknown> }[] };
            }[];
          // The field does not take the value: the window is read before the
          // press, and the press is never sent.
          const failure = await backend
            .dispatch(fillAndPay(observation, "312"))
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            details: { batchActionsCompleted: 0, batchStoppedActionState: "outcome_unknown" },
          });
          expect(String((failure as Error).message)).toBe(
            `Action 1 of the batch ran, but the text field ${field.ref} still reads empty: the app did not take the value; invoke the field and type the text instead. The batch stopped there`,
          );
          expect(String((failure as Error).message)).not.toContain("312");
          expect(runs()).toHaveLength(1);
          expect(runs()[0]!.args.steps.map((step) => step.tool)).toEqual(["set_value"]);
          // It takes the value: the press runs in a call of its own, on the
          // button's token from the reading taken midway.
          fixture.takes = true;
          const fresh = await backend.observe(observation.target.id);
          const before = runs().length;
          const after = await backend.dispatch(fillAndPay(fresh, "312"));
          expect(after!.roots.find((node) => node.ref === field.ref)!.value).toBe("312");
          const [fill, press] = runs().slice(before);
          expect(fill!.args.steps.map((step) => step.tool)).toEqual(["set_value"]);
          expect(press!.args.steps.map((step) => step.tool)).toEqual(["click"]);
          const pressed = String(press!.args.steps[0]!.args.element_token);
          const filled = String(fill!.args.steps[0]!.args.element_token);
          expect(pressed.endsWith(":1")).toBe(true);
          expect(pressed.split(":")[0]).not.toBe(filled.split(":")[0]);
        } finally {
          await backend.close();
        }
      });

      test("in a batch, a field a later step may submit or clear is not judged after it", async () => {
        const fixture = new TextFixture();
        fixture.takes = true;
        const { backend, observation } = await open(fixture);
        try {
          await backend.dispatch({
            ...command(observation),
            action: {
              type: "batch",
              actions: [
                setText(observation, "hello"),
                { type: "keyboard", action: "press", value: "enter" },
              ] as never,
            },
          });
          fixture.takes = false;
          const fresh = await backend.observe(observation.target.id);
          const failure = await backend
            .dispatch({
              ...command(fresh),
              action: {
                type: "batch",
                actions: [setText(fresh, "312"), setText(fresh, "313")] as never,
              },
            })
            .catch((error: unknown) => error);
          expect(failure).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
          });
          expect(String((failure as Error).message)).toStartWith(
            "All 2 actions of the batch ran, but the text field ",
          );
        } finally {
          await backend.close();
        }
      });

      // CUA confirms a write by reading the field back, which a field bound
      // to its app's data does whether or not the app took the value, and
      // says in `committed` when nothing else shows the app took it.
      const confirmedWrite = (committed?: string) =>
        result({
          effect: "confirmed",
          verified: true,
          route: "accessibility",
          ...(committed ? { committed } : {}),
        });

      const notKept = (value: string) =>
        `the app did not keep ${value}: its edit could not be ended, or the app replaced the value when it did; observe the window before setting it again`;
      const notShown = (value: string) =>
        `nothing shows the app took ${value} beyond the field reading it back; check what the app shows before setting it again`;

      test("a value set the app is not known to have taken ends with its outcome unknown, and typed text so is reported, unlike one committed or unreported", async () => {
        const fixture = new TextFixture();
        fixture.takes = true;
        const { backend, observation } = await open(fixture);
        try {
          const target = observation.target.id;
          const ref = observation.roots[0]!.ref;
          const reported: string[] = [];
          const write = async (committed: string | undefined, value: string) => {
            fixture.mutation = confirmedWrite(committed);
            const current = await backend.observe(target);
            const outcome = await backend
              .dispatch(
                { ...command(current), action: setText(current, value) },
                undefined,
                undefined,
                (commit) => reported.push(`${value}:${commit}`),
              )
              .catch((error: unknown) => error);
            // The field reads the value back either way.
            expect((await backend.observe(target)).roots[0]!.value).toBe(value);
            return outcome;
          };
          // Sent, and its outcome unknown: the receipt keeps that, so a retry
          // of a batch never reads the write as done and submits it.
          for (const [committed, value, message] of [
            ["not_committed", "1", notKept(`the value set on ${ref}`)],
            ["unproven", "2", notShown(`the value set on ${ref}`)],
          ] as const) {
            const failure = await write(committed, value);
            expect(failure).toBeInstanceOf(ComputerBackendError);
            expect(failure).toMatchObject({
              code: "driver_failed",
              retryable: false,
              dispatched: true,
              message: `The value was written, but ${message}`,
            });
          }
          expect(await write("committed", "3")).not.toBeInstanceOf(Error);
          expect(await write(undefined, "4")).not.toBeInstanceOf(Error);
          // Typed text the app takes only when its edit ends completes, and
          // says so, so the Tab or Return that ends the edit can follow.
          fixture.mutation = confirmedWrite("unproven");
          const current = await backend.observe(target);
          const typed = await backend.dispatch(
            { ...command(current), action: { type: "keyboard", action: "type", value: "5" } },
            undefined,
            undefined,
            (commit) => reported.push(`typed:${commit}`),
          );
          expect(typed).not.toBeNull();
          expect(reported).toEqual(["typed:unproven"]);
        } finally {
          await backend.close();
        }
      });

      test("a batch whose last values set the app is not known to have taken ends with its outcome unknown", async () => {
        const fixture = new TextFixture();
        fixture.takes = true;
        const { backend, observation } = await open(fixture);
        try {
          const ref = observation.roots[0]!.ref;
          const fill = async (committed: string | undefined) => {
            fixture.committed = committed ? { set_value: committed } : {};
            const current = await backend.observe(observation.target.id);
            return await backend
              .dispatch({
                ...command(current),
                action: {
                  type: "batch",
                  actions: [setText(current, "7"), setText(current, "7")] as never,
                },
              })
              .catch((error: unknown) => error);
          };
          // The first stops it, before the second runs.
          const failure = await fill("unproven");
          expect(failure).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            message: `Action 1 of the batch ran, but ${notShown(`the value set on ${ref}`)}. The batch stopped there`,
            details: { batchActionsCompleted: 0, batchStoppedActionState: "outcome_unknown" },
          });
          expect(await fill("not_committed")).toMatchObject({
            message: `Action 1 of the batch ran, but ${notKept(`the value set on ${ref}`)}. The batch stopped there`,
          });
          // Only the last: all ran, the last unknown.
          fixture.committed = {};
          fixture.setValues = ["committed", "unproven"];
          const current = await backend.observe(observation.target.id);
          expect(
            await backend
              .dispatch({
                ...command(current),
                action: {
                  type: "batch",
                  actions: [setText(current, "7"), setText(current, "7")] as never,
                },
              })
              .catch((error: unknown) => error),
          ).toMatchObject({
            message: `All 2 actions of the batch ran, but ${notShown(`the value set on ${ref}`)}`,
            details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
          });
          // Values the app took, or that CUA said nothing of, complete.
          for (const committed of ["committed", undefined]) {
            const done = await fill(committed);
            expect(done).not.toBeInstanceOf(Error);
            expect((done as ComputerBackendObservation).roots[0]!.value).toBe("7");
          }
        } finally {
          await backend.close();
        }
      });

      test("a value set the app is not known to have taken stays unknown when its operation runs again or is read back after a restart", async () => {
        const fixture = new TextFixture();
        fixture.takes = true;
        const { backend, observation } = await open(fixture);
        try {
          const computerSessionId = crypto.randomUUID();
          const controllerGeneration = "controller-fixture";
          const driver = new ComputerDriver({
            computerSessionId,
            controllerGeneration,
            client: backend,
          });
          const controller = new ComputerInteractionController({
            computerSessionId,
            controllerGeneration,
            driver,
          });
          const target = observation.target.id;
          const writes = () => fixture.calls.filter((call) => call.name === "set_value").length;
          const sentCommands = new Map<string, Parameters<typeof controller.run>[0]>();
          const run = async (operationId: string, value: string) => {
            // A replay sends the very command of the first try.
            const prior = sentCommands.get(operationId);
            if (prior) return await controller.run(prior);
            const current = await controller.observe(target);
            const ref = current.semantic?.kind === "snapshot" ? current.semantic.roots[0]!.ref : "";
            const sent: Parameters<typeof controller.run>[0] = {
              protocolVersion: 1,
              operationId,
              computerSessionId,
              controllerGeneration,
              targetId: target,
              expectedTargetGeneration: current.target.targetGeneration,
              expectedObservationId: current.observationId,
              expectedFrameId: null,
              actor: { kind: "agent", subjectId: "agent:fixture" },
              action: {
                type: "semantic",
                locator: { kind: "ref", ref },
                action: "set_value",
                value,
              },
            };
            sentCommands.set(operationId, sent);
            return await controller.run(sent);
          };
          const unknown = crypto.randomUUID();
          fixture.mutation = confirmedWrite("not_committed");
          const first = await run(unknown, "8");
          expect(first.state).toBe("outcome_unknown");
          expect(first.error?.message).toContain("the app did not keep the value set on");
          // With the reading taken after the write, as a completed write has.
          expect(first.observation?.target.id).toBe(target);
          const reading = first.observation?.semantic;
          expect(reading?.kind === "snapshot" ? reading.roots[0]?.value : null).toBe("8");
          const sent = writes();
          // The same operation again answers from the journal, unknown, and
          // writes nothing more.
          fixture.mutation = confirmedWrite();
          const again = await run(unknown, "8");
          expect(again).toMatchObject({
            state: "outcome_unknown",
            error: first.error,
            observation: first.observation,
          });
          expect(controller.receipt(unknown)).toMatchObject({ state: "outcome_unknown" });
          // A value the app took completes, and so does its replay.
          const committed = crypto.randomUUID();
          fixture.mutation = confirmedWrite("committed");
          expect((await run(committed, "9")).state).toBe("completed");
          expect((await run(committed, "9")).state).toBe("completed");
          expect(writes()).toBe(sent + 1);
          // A controller restored from the journal reads the same states.
          const restored = new ComputerInteractionController({
            computerSessionId,
            controllerGeneration,
            driver,
            initialJournal: controller.journalSnapshot(),
          });
          expect(restored.receipt(unknown)).toMatchObject({
            state: "outcome_unknown",
            error: first.error,
          });
          expect(restored.receipt(committed)).toMatchObject({ state: "completed" });
        } finally {
          await backend.close();
        }
      });

      test("in a batch, a value the app is not known to have taken stops it before a press that may submit it", async () => {
        const fixture = new TextFixture();
        fixture.button = true;
        fixture.takes = true;
        const { backend, observation } = await open(fixture);
        try {
          const field = observation.roots.find((node) => node.role === "textbox")!;
          const pay = observation.roots.find((node) => node.name === "Pay")!;
          const runs = () =>
            fixture.calls.filter((call) => call.name === "run_steps") as unknown as {
              args: { steps: { tool: string }[] };
            }[];
          const fillAndPay = async (committed: string | undefined, value: string) => {
            if (committed) fixture.committed = { set_value: committed };
            else fixture.committed = {};
            const current = await backend.observe(observation.target.id);
            const before = runs().length;
            const reported: string[] = [];
            const outcome = await backend
              .dispatch(
                {
                  ...command(current),
                  action: {
                    type: "batch",
                    actions: [
                      { ...setText(current, value), locator: { kind: "ref", ref: field.ref } },
                      {
                        type: "semantic",
                        locator: { kind: "ref", ref: pay.ref },
                        action: "invoke",
                      },
                    ] as never,
                  },
                },
                undefined,
                undefined,
                (commit) => reported.push(commit),
              )
              .catch((error: unknown) => error);
            return {
              outcome,
              reported,
              tools: runs()
                .slice(before)
                .map((run) => run.args.steps.map((step) => step.tool)),
            };
          };
          // The field reads the value back, but CUA says the app did not keep
          // it: the press is never sent.
          const notCommitted = await fillAndPay("not_committed", "312");
          expect(notCommitted.outcome).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            details: { batchActionsCompleted: 0, batchStoppedActionState: "outcome_unknown" },
          });
          expect(String((notCommitted.outcome as Error).message)).toBe(
            `Action 1 of the batch ran, but the app did not keep the value set on ${field.ref}: its edit could not be ended, or the app replaced the value when it did; observe the window before setting it again. The batch stopped there`,
          );
          expect(String((notCommitted.outcome as Error).message)).not.toContain("312");
          expect(notCommitted.tools).toEqual([["set_value"]]);
          expect(notCommitted.reported).toEqual(["not_committed"]);
          const unproven = await fillAndPay("unproven", "313");
          expect(String((unproven.outcome as Error).message)).toBe(
            `Action 1 of the batch ran, but nothing shows the app took the value set on ${field.ref} beyond the field reading it back; check what the app shows before setting it again. The batch stopped there`,
          );
          expect(unproven.tools).toEqual([["set_value"]]);
          expect(unproven.reported).toEqual(["unproven"]);
          // Committed, or not reported at all: the press runs.
          for (const committed of ["committed", undefined]) {
            const ran = await fillAndPay(committed, "314");
            expect(ran.outcome).not.toBeInstanceOf(Error);
            expect(ran.tools).toEqual([["set_value"], ["click"]]);
            expect(ran.reported).toEqual([]);
          }
        } finally {
          await backend.close();
        }
      });

      test("in a batch, any value set the app is not known to have taken stops it before a key that may submit it", async () => {
        // A combo box's write and a field named by role and name have no
        // reading to check, yet CUA can still report the app did not take
        // the value: the batch pauses after them without reading the window.
        class ComboFixture extends TextFixture {
          async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
            const response = await super.callTool(name, argumentsJson);
            if (name !== "get_window_state" || !response.structuredJson) return response;
            const data = JSON.parse(response.structuredJson);
            if (data.elements?.[0]) data.elements[0].role = "AXComboBox";
            response.structuredJson = JSON.stringify(data);
            return response;
          }
        }
        const fixture = new ComboFixture();
        fixture.takes = true;
        const { backend, observation } = await open(fixture);
        try {
          const combo = observation.roots[0]!;
          expect(combo.role).toBe("combobox");
          const run = async (
            committed: string | undefined,
            actions: (current: ComputerBackendObservation) => unknown[],
          ) => {
            fixture.committed = committed ? { set_value: committed } : {};
            const current = await backend.observe(observation.target.id);
            const before = fixture.calls.length;
            const outcome = await backend
              .dispatch({
                ...command(current),
                action: { type: "batch", actions: actions(current) as never },
              })
              .catch((error: unknown) => error);
            const calls = fixture.calls.slice(before);
            return {
              outcome,
              tools: calls
                .filter((call) => call.name === "run_steps")
                .map((call) => (call.args.steps as { tool: string }[]).map((step) => step.tool)),
              reads: calls.filter((call) => call.name === "get_window_state").length,
            };
          };
          const enter = { type: "keyboard", action: "press", value: "enter" };
          const pickThenEnter = (current: ComputerBackendObservation) => [
            {
              type: "semantic",
              locator: { kind: "ref", ref: current.roots[0]!.ref },
              action: "set_value",
              value: "Oslo",
            },
            enter,
          ];
          const stopped = await run("not_committed", pickThenEnter);
          expect(stopped.outcome).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            details: { batchActionsCompleted: 0, batchStoppedActionState: "outcome_unknown" },
          });
          expect(String((stopped.outcome as Error).message)).toBe(
            `Action 1 of the batch ran, but the app did not keep the value set on ${combo.ref}: its edit could not be ended, or the app replaced the value when it did; observe the window before setting it again. The batch stopped there`,
          );
          expect(stopped.tools).toEqual([["set_value"]]);
          // Nothing is read midway: only the reading after the batch, if any.
          expect(stopped.reads).toBe(0);
          // A field the observation does not show yet, named by role and name.
          const tabFillEnter = () => [
            { type: "keyboard", action: "press", value: "Tab" },
            {
              type: "semantic",
              locator: { kind: "role", role: "textbox", name: "Seats", exact: true },
              action: "set_value",
              value: "4",
            },
            enter,
          ];
          const named = await run("unproven", tabFillEnter);
          expect(named.outcome).toMatchObject({
            code: "driver_failed",
            details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
          });
          expect(String((named.outcome as Error).message)).toBe(
            "Actions 1 to 2 of the batch ran, but nothing shows the app took the value action 2 set beyond the field reading it back; check what the app shows before setting it again. The batch stopped there",
          );
          expect(named.tools).toEqual([["press_key", "set_value"]]);
          // Committed or unreported: both run on, the key after the write.
          for (const committed of ["committed", undefined]) {
            const picked = await run(committed, pickThenEnter);
            expect(picked.outcome).not.toBeInstanceOf(Error);
            expect(picked.tools).toEqual([["set_value"], ["press_key"]]);
            const field = await run(committed, tabFillEnter);
            expect(field.outcome).not.toBeInstanceOf(Error);
            expect(field.tools).toEqual([["press_key", "set_value"], ["press_key"]]);
          }
        } finally {
          await backend.close();
        }
      });

      test("in a batch, a value the app is not known to have taken stops it at the action that set it", async () => {
        // Each action that sets a value runs before the next action is sent,
        // without reading the window, so the first value not known to be
        // taken is always the action the batch stopped at.
        const fixture = new TextFixture();
        fixture.takes = true;
        fixture.name = "";
        const { backend, observation } = await open(fixture);
        try {
          const target = observation.target.id;
          const enter = { type: "keyboard", action: "press", value: "enter" };
          const refs = (current: ComputerBackendObservation) => ({
            cvc: current.roots.find((node) => node.name === "CVC")!.ref,
            name: current.roots.find((node) => node.name === "Name")!.ref,
          });
          const fills = (current: ComputerBackendObservation, submit: boolean) => {
            const { cvc, name } = refs(current);
            return [
              {
                type: "semantic",
                locator: { kind: "ref", ref: cvc },
                action: "set_value",
                value: "312",
              },
              {
                type: "semantic",
                locator: { kind: "ref", ref: name },
                action: "set_value",
                value: "Ada",
              },
              ...(submit ? [enter] : []),
            ];
          };
          const run = async (setValues: string[], submit: boolean) => {
            fixture.setValues = [...setValues];
            const current = await backend.observe(target);
            const before = fixture.calls.length;
            const outcome = await backend
              .dispatch({
                ...command(current),
                action: { type: "batch", actions: fills(current, submit) as never },
              })
              .catch((error: unknown) => error);
            const calls = fixture.calls.slice(before);
            const runs = calls.flatMap((call, index) => (call.name === "run_steps" ? [index] : []));
            const unsent = fixture.setValues;
            fixture.setValues = [];
            return {
              outcome,
              refs: refs(current),
              unsent,
              tools: runs.map((index) =>
                (calls[index]!.args.steps as { tool: string }[]).map((step) => step.tool),
              ),
              // Readings between the first two run_steps calls.
              midReads:
                runs.length > 1
                  ? calls
                      .slice(runs[0]! + 1, runs[1]!)
                      .filter((call) => call.name === "get_window_state").length
                  : 0,
            };
          };
          // Only the first value is not known to be taken: the batch stops at
          // action 1, and the second fill (committed, or one that would fail)
          // and the Enter are never sent.
          for (const second of ["committed", "fail"])
            for (const submit of [false, true]) {
              const stopped = await run(["unproven", second], submit);
              expect(stopped.outcome).toMatchObject({
                code: "driver_failed",
                retryable: false,
                dispatched: true,
                message: `Action 1 of the batch ran, but ${notShown(`the value set on ${stopped.refs.cvc}`)}. The batch stopped there`,
                details: { batchActionsCompleted: 0, batchStoppedActionState: "outcome_unknown" },
              });
              expect(stopped.tools).toEqual([["set_value"]]);
              expect(stopped.unsent).toEqual([second]);
            }
          // Only the second: actions 1 and 2 ran, action 2 unknown.
          const second = await run(["committed", "not_committed"], true);
          expect(second.outcome).toMatchObject({
            message: `Actions 1 to 2 of the batch ran, but ${notKept(`the value set on ${second.refs.name}`)}. The batch stopped there`,
            details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
          });
          expect(second.tools).toEqual([["set_value"], ["set_value"]]);
          expect(second.midReads).toBe(0);
          const last = await run(["committed", "unproven"], false);
          expect(last.outcome).toMatchObject({
            message: `All 2 actions of the batch ran, but ${notShown(`the value set on ${last.refs.name}`)}`,
            details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
          });
          // A second fill that fails stops the batch there, as before.
          const failed = await run(["committed", "fail"], true);
          expect(failed.outcome).toMatchObject({ details: { batchActionsCompleted: 1 } });
          expect(failed.tools).toEqual([["set_value"], ["set_value"]]);
          // Committed or unreported: everything runs, nothing read between
          // the fills, the Enter last.
          for (const committed of ["committed", "none"]) {
            const ran = await run([committed, committed], true);
            expect(ran.outcome).not.toBeInstanceOf(Error);
            expect(ran.tools).toEqual([["set_value"], ["set_value"], ["press_key"]]);
            expect(ran.midReads).toBe(0);
          }

          // Through the controller: the stopped batch is journaled with action
          // 1 unknown, and the same operation again sends nothing more.
          const computerSessionId = crypto.randomUUID();
          const controllerGeneration = "controller-fixture";
          const driver = new ComputerDriver({
            computerSessionId,
            controllerGeneration,
            client: backend,
          });
          const controller = new ComputerInteractionController({
            computerSessionId,
            controllerGeneration,
            driver,
          });
          const current = await controller.observe(target);
          const read = await backend.observe(target);
          const sent: Parameters<typeof controller.run>[0] = {
            protocolVersion: 1,
            operationId: crypto.randomUUID(),
            computerSessionId,
            controllerGeneration,
            targetId: target,
            expectedTargetGeneration: current.target.targetGeneration,
            expectedObservationId: current.observationId,
            expectedFrameId: null,
            actor: { kind: "agent", subjectId: "agent:fixture" },
            action: { type: "batch", actions: fills(read, true) as never },
          };
          // The controller's observation is the backend's latest reading.
          sent.expectedObservationId = (await controller.observe(target)).observationId;
          fixture.setValues = ["unproven", "committed"];
          const runsBefore = fixture.calls.filter((call) => call.name === "run_steps").length;
          const first = await controller.run(sent);
          expect(first.state).toBe("outcome_unknown");
          expect(first.error?.details).toMatchObject({
            batchActionsCompleted: 0,
            batchStoppedActionState: "outcome_unknown",
          });
          expect(first.error?.message).toStartWith("Action 1 of the batch ran, but nothing shows");
          const again = await controller.run(sent);
          expect(again).toMatchObject({ state: "outcome_unknown", error: first.error });
          const restored = new ComputerInteractionController({
            computerSessionId,
            controllerGeneration,
            driver,
            initialJournal: controller.journalSnapshot(),
          });
          expect(restored.receipt(sent.operationId)).toMatchObject({
            state: "outcome_unknown",
            error: first.error,
          });
          expect(fixture.calls.filter((call) => call.name === "run_steps").length).toBe(
            runsBefore + 1,
          );
          expect(fixture.setValues).toEqual(["committed"]);
        } finally {
          await backend.close();
        }
      });

      test("a value set last that the app is not known to have taken keeps the reading after it, and a field that does not show it says so instead", async () => {
        const fixture = new TextFixture();
        fixture.name = "";
        const { backend, observation } = await open(fixture);
        try {
          const target = observation.target.id;
          const run = async (takes: boolean) => {
            fixture.takes = takes;
            fixture.setValues = ["committed", "unproven"];
            const current = await backend.observe(target);
            const cvc = current.roots.find((node) => node.name === "CVC")!.ref;
            const name = current.roots.find((node) => node.name === "Name")!.ref;
            const failure = await backend
              .dispatch({
                ...command(current),
                action: {
                  type: "batch",
                  actions: [
                    {
                      type: "semantic",
                      locator: { kind: "ref", ref: name },
                      action: "set_value",
                      value: "Ada",
                    },
                    {
                      type: "semantic",
                      locator: { kind: "ref", ref: cvc },
                      action: "set_value",
                      value: "7",
                    },
                  ] as never,
                },
              })
              .catch((error: unknown) => error);
            expect(failure).toBeInstanceOf(ComputerBackendError);
            return { failure: failure as ComputerBackendError, cvc };
          };
          const shown = await run(true);
          expect(shown.failure).toMatchObject({
            message: `All 2 actions of the batch ran, but ${notShown(`the value set on ${shown.cvc}`)}`,
            details: { batchActionsCompleted: 1, batchStoppedActionState: "outcome_unknown" },
          });
          expect(shown.failure.observation?.target.id).toBe(target);
          expect(shown.failure.observation?.roots.find((node) => node.name === "CVC")?.value).toBe(
            "7",
          );
          // The field does not show the value: the reading says so, and
          // nothing claims it read the value back.
          fixture.text = "";
          const empty = await run(false);
          expect(empty.failure.message).toStartWith(
            "All 2 actions of the batch ran, but the text field ",
          );
          expect(empty.failure.message).not.toContain("reading it back");
          expect(empty.failure.details).toEqual({
            batchActionsCompleted: 1,
            batchStoppedActionState: "outcome_unknown",
          });
        } finally {
          await backend.close();
        }
      });

      test("a value set that opens a window, which the app is not known to have taken, keeps that window's reading", async () => {
        // The window appears once the value is written.
        class OpeningFixture extends TextFixture {
          async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
            if (name === "set_value") this.ran = true;
            return await super.callTool(name, argumentsJson);
          }
        }
        const opened = '🪟 Action opened new window(s): Fixture ("Suggestions").';
        // One value set, or a batch whose last value set opened it.
        for (const inBatch of [false, true]) {
          const fixture = new OpeningFixture();
          fixture.takes = true;
          fixture.name = "";
          fixture.opens = [{ pid: 42, window_id: 2, title: "Suggestions" }];
          const { backend, observation } = await open(fixture);
          try {
            const computerSessionId = crypto.randomUUID();
            const controllerGeneration = "controller-fixture";
            const driver = new ComputerDriver({
              computerSessionId,
              controllerGeneration,
              client: backend,
            });
            const controller = new ComputerInteractionController({
              computerSessionId,
              controllerGeneration,
              driver,
            });
            const current = await controller.observe(observation.target.id);
            const roots = current.semantic?.kind === "snapshot" ? current.semantic.roots : [];
            const set = (name: string, value: string) => ({
              type: "semantic" as const,
              locator: { kind: "ref" as const, ref: roots.find((node) => node.name === name)!.ref },
              action: "set_value" as const,
              value,
            });
            fixture.windowChanges = [opened];
            fixture.setValues = inBatch ? ["committed", "unproven"] : [];
            fixture.mutation = { ...confirmedWrite("unproven"), text: opened };
            const receipt = await controller.run({
              protocolVersion: 1,
              operationId: crypto.randomUUID(),
              computerSessionId,
              controllerGeneration,
              targetId: observation.target.id,
              expectedTargetGeneration: current.target.targetGeneration,
              expectedObservationId: current.observationId,
              expectedFrameId: null,
              actor: { kind: "agent", subjectId: "agent:fixture" },
              action: inBatch
                ? { type: "batch", actions: [set("Name", "Ada"), set("CVC", "Os")] }
                : set("CVC", "Os"),
            });
            expect(receipt.state).toBe("outcome_unknown");
            expect(receipt.error?.message).toStartWith(
              inBatch
                ? "All 2 actions of the batch ran, but nothing shows"
                : "The value was written, but nothing shows",
            );
            expect(receipt.observation?.target.id).toBe("cua:window:42:2");
          } finally {
            await backend.close();
          }
        }
      });

      test("in a batch, typed text the app is not known to have taken does not stop a Return after it", async () => {
        // A field can take typed text only when its edit ends, which is what
        // a Tab or Return after it is often for.
        const fixture = new TextFixture();
        fixture.takes = true;
        fixture.committed = { type_text: "unproven" };
        const { backend, observation } = await open(fixture);
        try {
          const reported: string[] = [];
          await backend.dispatch(
            {
              ...command(observation),
              action: {
                type: "batch",
                actions: [
                  { type: "keyboard", action: "type", value: "hello" },
                  { type: "keyboard", action: "press", value: "enter" },
                ] as never,
              },
            },
            undefined,
            undefined,
            (commit) => reported.push(commit),
          );
          const runs = fixture.calls.filter((call) => call.name === "run_steps") as unknown as {
            args: { steps: { tool: string }[] };
          }[];
          expect(runs.map((run) => run.args.steps.map((step) => step.tool))).toEqual([
            ["type_text", "press_key"],
          ]);
          expect(reported).toEqual(["unproven"]);
        } finally {
          await backend.close();
        }
      });
    });

    describe("a web number field takes set_value and says when it did not", () => {
      /** Chrome's `<input type=number>` "Seats" as macOS reads it: an
       * AXIncrementor in web content, next to a date field whose parts are
       * AXIncrementors too. `shows` is what it reads after a write. */
      class NumberFixture extends BatchFixture {
        value = "5";
        shows: ((written: string) => string) | null = (written) => written;
        /** A range input "Volume" from 0 to 100 in steps of 7. */
        volume = "14";
        /** Whether the window reads Volume's value, as many native sliders don't. */
        volumeReadable = true;
        async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
          const args = JSON.parse(argumentsJson) as Record<string, unknown>;
          const steps =
            name === "run_steps"
              ? (args.steps as { tool: string; args: Record<string, unknown> }[])
              : [{ tool: name, args }];
          for (const step of steps)
            if (step.tool === "set_value" && String(step.args.element_token).endsWith(":4"))
              this.volume = String(
                Math.min(98, Math.max(0, Math.round(Number(step.args.value) / 7) * 7)),
              );
            else if (step.tool === "set_value" && this.shows)
              this.value = this.shows(String(step.args.value));
          const response = await super.callTool(name, argumentsJson);
          if (name !== "get_window_state" || !args.include_accessibility_tree) return response;
          const data = JSON.parse(response.structuredJson!);
          const s = data.snapshot_id as string;
          data.elements = [
            { element_index: 0, role: "AXWebArea", label: "Page", actions: [] },
            {
              element_index: 1,
              element_token: `${s}:1`,
              parent_index: 0,
              role: "AXIncrementor",
              label: "Seats",
              value: this.value,
              actions: ["AXPress", "AXShowMenu", "AXIncrement", "AXDecrement"],
            },
            {
              element_index: 2,
              element_token: `${s}:2`,
              parent_index: 0,
              role: "AXDateField",
              label: "Start",
              actions: ["AXPress"],
            },
            {
              element_index: 3,
              element_token: `${s}:3`,
              parent_index: 2,
              role: "AXIncrementor",
              label: "Day Start",
              value: "--",
              actions: ["AXIncrement", "AXDecrement"],
            },
            {
              element_index: 4,
              element_token: `${s}:4`,
              parent_index: 0,
              role: "AXSlider",
              label: "Volume",
              ...(this.volumeReadable ? { value: this.volume } : {}),
              actions: ["AXIncrement", "AXDecrement"],
            },
          ];
          response.structuredJson = JSON.stringify(data);
          return response;
        }
      }
      const seats = (observation: ComputerBackendObservation) =>
        observation.roots.find((node) => node.name === "Seats")!;
      const setSeats = (
        observation: ComputerBackendObservation,
        value: string,
      ): ComputerBackendActionCommand => ({
        ...command(observation),
        action: {
          type: "semantic",
          locator: { kind: "ref", ref: seats(observation).ref },
          action: "set_value",
          value,
        },
      });

      test("it is a spinbutton that offers set_value; a date part stays as it was", async () => {
        const { backend, observation } = await open(new NumberFixture());
        try {
          expect(seats(observation)).toMatchObject({
            role: "spinbutton",
            value: "5",
            actions: ["invoke", "set_value", "focus"],
          });
          expect(observation.roots.find((node) => node.name === "Day Start")).toMatchObject({
            role: "AXIncrementor",
            actions: [],
          });
        } finally {
          await backend.close();
        }
      });

      test("a number it shows, as a number, passes", async () => {
        const fixture = new NumberFixture();
        // Chrome reads 7.50 back as the number 7.5.
        fixture.shows = (written) => String(Number(written));
        const { backend, observation } = await open(fixture);
        try {
          const after = await backend.dispatch(setSeats(observation, "42"));
          expect(seats(after!).value).toBe("42");
          const again = await backend.dispatch(setSeats(after!, "7.50"));
          expect(seats(again!).value).toBe("7.5");
          // The value goes to the field as it was given.
          expect(JSON.stringify(fixture.calls)).toContain('"value":"7.50"');
        } finally {
          await backend.close();
        }
      });

      test("a write it emptied, or did not take, fails", async () => {
        const fixture = new NumberFixture();
        fixture.shows = () => "";
        const { backend, observation } = await open(fixture);
        try {
          const emptied = await backend
            .dispatch(setSeats(observation, "42"))
            .catch((error: unknown) => error);
          expect(emptied).toMatchObject({
            code: "driver_failed",
            dispatched: true,
            message: `The value was written, but the number field ${seats(observation).ref} reads empty instead of the value it was given; give it a plain number, such as 42 or 7.5`,
          });
          fixture.shows = null;
          fixture.value = "5";
          const fresh = await backend.observe(observation.target.id);
          const ignored = await backend
            .dispatch(setSeats(fresh, "42"))
            .catch((error: unknown) => error);
          expect(String((ignored as Error).message)).toContain(
            `the number field ${seats(fresh).ref} reads "5" instead of the value it was given`,
          );
          // Emptying it on purpose is what it was asked.
          fixture.shows = (written) => written;
          await backend.dispatch(setSeats(fresh, ""));
        } finally {
          await backend.close();
        }
      });

      test("a slider its steps or range stop short of the value fails", async () => {
        const fixture = new NumberFixture();
        const { backend, observation } = await open(fixture);
        const setVolume = (current: ComputerBackendObservation, value: string) =>
          backend.dispatch({
            ...command(current),
            action: {
              type: "semantic",
              locator: { kind: "role", role: "slider", name: "Volume" },
              action: "set_value",
              value,
            },
          });
        try {
          const after = await setVolume(observation, "28");
          expect(after!.roots.find((node) => node.name === "Volume")!.value).toBe("28");
          for (const [value, reads] of [
            ["30", "28"],
            ["150", "98"],
          ]) {
            const failure = await setVolume(
              await backend.observe(observation.target.id),
              value!,
            ).catch((error: unknown) => error);
            expect(String((failure as Error).message)).toContain(
              `the slider ${observation.roots.find((node) => node.name === "Volume")!.ref} reads "${reads}" instead of the value it was given; give it a value within its range that its steps reach`,
            );
          }
        } finally {
          await backend.close();
        }
      });

      test("a slider whose value the window does not read is not checked", async () => {
        const fixture = new NumberFixture();
        fixture.volumeReadable = false;
        const { backend, observation } = await open(fixture);
        try {
          const after = await backend.dispatch({
            ...command(observation),
            action: {
              type: "semantic",
              locator: {
                kind: "ref",
                ref: observation.roots.find((node) => node.name === "Volume")!.ref,
              },
              action: "set_value",
              value: "28",
            },
          });
          expect(after!.roots.find((node) => node.name === "Volume")!.value).toBeUndefined();
          expect(fixture.volume).toBe("28");
        } finally {
          await backend.close();
        }
      });
    });
  });
});

test("a Windows launch of a packaged app observes the window it shows, not an old frame", async () => {
  // Calculator runs in a frame owned by the frame host (1156). After it was
  // minimized, its old frame stays parked far off screen; after it closed, a
  // frame with nothing in it lingers a moment. Launching it again shows it
  // in a new frame a moment later.
  const shown = {
    pid: 1156,
    window_id: 328414,
    title: "Calculator",
    app_name: "ApplicationFrameHost.exe",
    bounds: { x: 47, y: 32, width: 322, height: 534 },
  };
  const parked = {
    ...shown,
    window_id: 393476,
    bounds: { x: -31993, y: -32000, width: 146, height: 28 },
  };
  const closed = { ...shown, window_id: 787828 };
  for (const old of [parked, closed]) {
    class PackagedAppFixture extends WindowsFixture {
      launched = false;
      listingsAfterLaunch = 0;
      async callTool(name: string, argumentsJson: string): Promise<ToolResult> {
        const args = JSON.parse(argumentsJson) as Record<string, unknown>;
        if (name === "launch_app") {
          this.calls.push({ name, args });
          this.launched = true;
          return result({ pid: 1156, windows: [old] });
        }
        const response = await super.callTool(name, argumentsJson);
        if (name === "list_windows") {
          const data = JSON.parse(response.structuredJson!);
          data.windows.push(old);
          if (this.launched && ++this.listingsAfterLaunch > 2) data.windows.push(shown);
          response.structuredJson = JSON.stringify(data);
        }
        if (name === "get_window_state" && args.pid === 1156) {
          const data = JSON.parse(response.structuredJson!);
          const window = args.window_id === parked.window_id ? parked : shown;
          Object.assign(data, {
            pid: 1156,
            window_id: args.window_id,
            window_bounds: window.bounds,
          });
          if (args.window_id === closed.window_id && data.elements) data.elements = [];
          response.structuredJson = JSON.stringify(data);
        }
        return response;
      }
    }
    const fixture = new PackagedAppFixture();
    const backend = await CuaComputerBackend.open(fixture, "windows");
    try {
      const desktop = (await backend.targets()).find((target) => target.processId === 42)!;
      const observation = await backend.observe(desktop.id);
      const launched = await backend.dispatch({
        ...command(observation),
        action: { type: "launch", applicationId: "calc.exe" },
      });
      expect(launched?.target.id).toBe("cua:window:1156:328414");
      expect(launched?.roots.length).toBeGreaterThan(0);
    } finally {
      await backend.close();
    }
  }
});
