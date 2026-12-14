import { describe, expect, test } from "bun:test";

import { MacAppShots, parseWindowList, type RunProcess } from "../src/main/app-shots/mac";
import { AppShotError, type CapturedWindow } from "../src/main/app-shots/platform";
import {
  macWindowNumber,
  PICKER_THUMBNAIL_SIZE,
  ScreenPicker,
  type PickerImage,
  type PickerSource,
  type ScreenPickerDeps,
} from "../src/main/app-shots/screen-picker";

function image(bytes: number[]): PickerImage {
  return {
    isEmpty: () => bytes.length === 0,
    toPNG: () => new Uint8Array(bytes),
    toJPEG: () => new Uint8Array(bytes.map((byte) => byte + 1)),
  };
}

function source(id: string, name: string, extra: Partial<PickerSource> = {}): PickerSource {
  return { id, name, display_id: "", thumbnail: image([1, 2]), appIcon: null, ...extra };
}

const granted = async () => [
  { id: "screenRecording", granted: true },
  { id: "accessibility", granted: true },
];

function picker(overrides: Partial<ScreenPickerDeps> = {}) {
  const calls: Parameters<ScreenPickerDeps["getSources"]>[0][] = [];
  const deps: ScreenPickerDeps = {
    platform: "windows",
    getSources: async (options) => {
      calls.push(options);
      return [];
    },
    displays: () => [
      { id: 1, label: "Built-in Display", size: { width: 1512, height: 982 }, scaleFactor: 2 },
    ],
    ownSourceIds: () => ["window:99:0"],
    now: () => new Date("2026-12-14T12:00:00.000Z"),
    ...overrides,
  };
  return { picker: new ScreenPicker(deps), calls };
}

describe("the window list", () => {
  test("reads the macOS window list and leaves out anything malformed", () => {
    expect(
      parseWindowList(
        JSON.stringify([
          { windowId: 7, app: "Safari", bundleId: "com.apple.Safari" },
          { windowId: "8", app: "Bad" },
          { windowId: 0, app: "Zero" },
          { windowId: 9 },
        ]),
      ),
    ).toEqual([
      { windowId: 7, app: "Safari", bundleId: "com.apple.Safari" },
      { windowId: 9, app: "", bundleId: "" },
    ]);
    expect(parseWindowList("")).toEqual([]);
    expect(parseWindowList('{"windowId":7}')).toEqual([]);
  });

  test("reads a macOS window's number from its media source id", () => {
    expect(macWindowNumber("window:12345:0")).toBe(12345);
    expect(macWindowNumber("screen:1:0")).toBeNull();
    expect(macWindowNumber("window:abc:0")).toBeNull();
  });
});

describe("listing what to pick", () => {
  test("lists other apps' windows, then the screens, with small pictures", async () => {
    const { picker: subject, calls } = picker({
      getSources: async (options) => {
        calls.push(options);
        return [
          source("window:99:0", "Opengeni"),
          source("window:5:0", "Pricing - Docs", { appIcon: image([9]) }),
          source("window:6:0", "Minimized", { thumbnail: image([]) }),
          source("screen:1:0", "Entire screen", { display_id: "1" }),
          source("screen:2:0", "Screen 2", { display_id: "2" }),
          source("bogus id", "Nope"),
        ];
      },
    });
    const result = await subject.sources();
    expect(calls).toEqual([
      { types: ["window", "screen"], thumbnailSize: PICKER_THUMBNAIL_SIZE, fetchWindowIcons: true },
    ]);
    expect(result).toEqual({
      ok: true,
      sources: [
        {
          id: "window:5:0",
          kind: "window",
          name: "Pricing - Docs",
          thumbnail: `data:image/jpeg;base64,${Buffer.from([2, 3]).toString("base64")}`,
          appIcon: `data:image/png;base64,${Buffer.from([9]).toString("base64")}`,
        },
        {
          id: "screen:1:0",
          kind: "screen",
          name: "Built-in Display",
          thumbnail: `data:image/jpeg;base64,${Buffer.from([2, 3]).toString("base64")}`,
        },
        {
          id: "screen:2:0",
          kind: "screen",
          name: "Screen 2",
          thumbnail: `data:image/jpeg;base64,${Buffer.from([2, 3]).toString("base64")}`,
        },
      ],
    });
  });

  test("on macOS, in the window list's order with each window's app, leaving out helpers", async () => {
    const { picker: subject } = picker({
      platform: "macos",
      getSources: async () => [
        source("window:5:0", "Docs"),
        source("window:6:0", "Overlay"),
        source("window:7:0", "Inbox"),
      ],
      mac: {
        permissions: granted,
        listWindows: async () => [
          { windowId: 7, app: "Mail", bundleId: "com.apple.mail" },
          { windowId: 5, app: "Safari", bundleId: "com.apple.Safari" },
        ],
        capture: async () => {
          throw new Error("not used");
        },
        playCaptureSound: () => undefined,
      },
    });
    const result = await subject.sources();
    expect(result.ok && result.sources.map((entry) => [entry.id, entry.app])).toEqual([
      ["window:7:0", "Mail"],
      ["window:5:0", "Safari"],
    ]);
  });

  test("asks for Screen Recording on macOS before listing anything", async () => {
    let listed = false;
    const { picker: subject } = picker({
      platform: "macos",
      getSources: async () => {
        listed = true;
        return [];
      },
      mac: {
        permissions: async () => [{ id: "screenRecording", granted: false }],
        listWindows: async () => [],
        capture: async () => {
          throw new Error("not used");
        },
        playCaptureSound: () => undefined,
      },
    });
    expect(await subject.sources()).toEqual({
      ok: false,
      code: "permission",
      permission: "screenRecording",
      message: "Allow Screen Recording to take screenshots.",
    });
    expect(listed).toBe(false);
  });

  test("says so when the system can't list them", async () => {
    const logged: string[] = [];
    const { picker: subject } = picker({
      getSources: async () => {
        throw new Error("portal closed");
      },
      log: (message) => logged.push(message),
    });
    expect(await subject.sources()).toEqual({
      ok: false,
      code: "failed",
      message: "Couldn't list the windows and screens.",
    });
    expect(logged).toEqual(["screen picker failed"]);
  });
});

describe("taking the picture", () => {
  test("a macOS window goes through the app-shot capture, with its app and text", async () => {
    const asked: number[] = [];
    const window: CapturedWindow = {
      image: new Uint8Array([137, 80]),
      app: "Safari",
      bundleId: "com.apple.Safari",
      title: "Pricing",
      text: "Plans",
      window: { processId: 4, windowId: 5 },
      browser: { url: "https://example.com/", chromium: false },
    };
    const { picker: subject, calls } = picker({
      platform: "macos",
      mac: {
        permissions: granted,
        listWindows: async () => [],
        capture: async ({ windowId }) => {
          asked.push(windowId);
          return window;
        },
        playCaptureSound: () => undefined,
      },
    });
    expect(await subject.capture("window:5:0")).toEqual({
      ok: true,
      shot: {
        image: new Uint8Array([137, 80]),
        mimeType: "image/png",
        app: "Safari",
        bundleId: "com.apple.Safari",
        title: "Pricing",
        capturedAt: "2026-12-14T12:00:00.000Z",
        platform: "macos",
        text: "Plans",
        window: { processId: 4, windowId: 5 },
        browser: { url: "https://example.com/", chromium: false },
      },
    });
    expect(asked).toEqual([5]);
    expect(calls).toEqual([]);
  });

  test("a screen comes at its own pixels, with the capture sound on macOS", async () => {
    let sounds = 0;
    const { picker: subject, calls } = picker({
      platform: "macos",
      displays: () => [
        { id: 1, label: "Built-in Display", size: { width: 1512, height: 982 }, scaleFactor: 2 },
        { id: 2, label: "", size: { width: 2560, height: 1440 }, scaleFactor: 1 },
      ],
      getSources: async (options) => {
        calls.push(options);
        return [
          source("screen:1:0", "Screen 1", { display_id: "1", thumbnail: image([7, 7, 7]) }),
          source("screen:2:0", "Screen 2", { display_id: "2" }),
        ];
      },
      mac: {
        permissions: granted,
        listWindows: async () => [],
        capture: async () => {
          throw new Error("not used");
        },
        playCaptureSound: () => {
          sounds += 1;
        },
      },
    });
    const result = await subject.capture("screen:1:0");
    expect(calls).toEqual([{ types: ["screen"], thumbnailSize: { width: 3024, height: 1964 } }]);
    expect(result).toEqual({
      ok: true,
      shot: {
        image: new Uint8Array([7, 7, 7]),
        mimeType: "image/png",
        app: "",
        title: "Built-in Display",
        capturedAt: "2026-12-14T12:00:00.000Z",
        platform: "macos",
      },
    });
    expect(sounds).toBe(1);
  });

  test("a window elsewhere comes through desktopCapturer with its title", async () => {
    const { picker: subject, calls } = picker({
      getSources: async (options) => {
        calls.push(options);
        return [source("window:123:0", "Budget.xlsx - Excel", { thumbnail: image([5]) })];
      },
    });
    const result = await subject.capture("window:123:0");
    expect(calls[0]?.types).toEqual(["window"]);
    expect(result).toMatchObject({
      ok: true,
      shot: { image: new Uint8Array([5]), title: "Budget.xlsx - Excel", platform: "windows" },
    });
  });

  test("refuses its own windows and malformed ids, and says when a source has gone", async () => {
    const { picker: subject } = picker({ getSources: async () => [] });
    expect(await subject.capture("window:99:0")).toMatchObject({ ok: false, code: "failed" });
    expect(await subject.capture("../etc")).toMatchObject({ ok: false, code: "failed" });
    expect(await subject.capture(42)).toMatchObject({ ok: false, code: "failed" });
    expect(await subject.capture("window:5:0")).toEqual({
      ok: false,
      code: "no_window",
      message: "That window has closed.",
    });
    expect(await subject.capture("screen:3:0")).toEqual({
      ok: false,
      code: "no_window",
      message: "That screen isn't connected anymore.",
    });
  });

  test("passes on the app-shot capture's own errors", async () => {
    const { picker: subject } = picker({
      platform: "macos",
      mac: {
        permissions: granted,
        listWindows: async () => [],
        capture: async () => {
          throw new AppShotError("no_window", "That window has closed.");
        },
        playCaptureSound: () => undefined,
      },
    });
    expect(await subject.capture("window:5:0")).toEqual({
      ok: false,
      code: "no_window",
      message: "That window has closed.",
    });
  });
});

describe("the macOS capture of a picked window", () => {
  test("names the picked window to the capture script", async () => {
    let scriptArguments: readonly string[] = [];
    const run: RunProcess = async (file, args, options) => {
      if (args.includes("check")) {
        return { code: 0, stdout: '{"screenRecording":true,"accessibility":true}', stderr: "" };
      }
      if (file === "/usr/sbin/screencapture") {
        await Bun.write(args.at(-1)!, new Uint8Array([137, 80, 78, 71]));
        return { code: 0, stdout: "", stderr: "" };
      }
      scriptArguments = args;
      options.onStderrLine?.(
        'window {"pid":42,"windowId":5,"app":"Notes","bundleId":"com.apple.Notes","title":"Plan"}',
      );
      return { code: 0, stdout: '{"text":"Plan","truncated":false}', stderr: "" };
    };
    const subject = new MacAppShots({
      ownPid: 1,
      run,
      openSystemSettings: () => undefined,
      guide: () => undefined,
      requested: () => [],
      markRequested: () => undefined,
      onPermissionsChange: () => undefined,
    });
    const window = await subject.capture({ windowId: 5 });
    expect(scriptArguments.at(-1)).toBe("5");
    expect(window).toMatchObject({ app: "Notes", title: "Plan", text: "Plan" });
  });

  test("says the picked window has closed", async () => {
    const run: RunProcess = async (_file, args) =>
      args.includes("check")
        ? { code: 0, stdout: '{"screenRecording":true,"accessibility":true}', stderr: "" }
        : { code: 0, stdout: '{"error":"no_window"}', stderr: "" };
    const subject = new MacAppShots({
      ownPid: 1,
      run,
      openSystemSettings: () => undefined,
      guide: () => undefined,
      requested: () => [],
      markRequested: () => undefined,
      onPermissionsChange: () => undefined,
    });
    await expect(subject.capture({ windowId: 5 })).rejects.toMatchObject({
      code: "no_window",
      message: "That window has closed.",
    });
  });
});
