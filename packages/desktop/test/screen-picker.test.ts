import { describe, expect, test } from "bun:test";

import { MacAppShots, parseWindowList, type RunProcess } from "../src/main/app-shots/mac";
import { AppShotError, type CapturedWindow } from "../src/main/app-shots/platform";
import { DESKTOP_IPC } from "../src/contract";
import { handleScreenPickerIpc } from "../src/main/app-shots/screen-picker-ipc";
import {
  macWindowNumber,
  PICKER_THUMBNAIL_SIZE,
  ScreenPicker,
  stepAside,
  type PickerImage,
  type PickerSource,
  type ScreenPickerDeps,
  type SteppingWindow,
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

  test("asks once more for a screen's empty picture, and lists the screen even without one", async () => {
    const { picker: subject, calls } = picker({
      getSources: async (options) => {
        calls.push(options);
        return calls.length === 1
          ? [
              source("screen:1:0", "Entire screen", { display_id: "1", thumbnail: image([]) }),
              source("screen:2:0", "Screen 2", { display_id: "2", thumbnail: image([]) }),
            ]
          : [
              source("screen:1:0", "Entire screen", { display_id: "1" }),
              source("screen:2:0", "Screen 2", { display_id: "2", thumbnail: image([]) }),
            ];
      },
    });
    const result = await subject.sources();
    expect(calls[1]).toEqual({ types: ["screen"], thumbnailSize: PICKER_THUMBNAIL_SIZE });
    expect(calls).toHaveLength(2);
    expect(result).toEqual({
      ok: true,
      sources: [
        {
          id: "screen:1:0",
          kind: "screen",
          name: "Built-in Display",
          thumbnail: `data:image/jpeg;base64,${Buffer.from([2, 3]).toString("base64")}`,
        },
        { id: "screen:2:0", kind: "screen", name: "Screen 2" },
      ],
    });
  });

  test("treats a picture that encodes to nothing as missing", async () => {
    const blank: PickerImage = {
      isEmpty: () => false,
      toPNG: () => new Uint8Array(),
      toJPEG: () => new Uint8Array(),
    };
    const { picker: subject, calls } = picker({
      getSources: async (options) => {
        calls.push(options);
        return [source("screen:1:0", "Entire screen", { display_id: "1", thumbnail: blank })];
      },
    });
    const result = await subject.sources();
    expect(calls).toHaveLength(2);
    expect(result).toEqual({
      ok: true,
      sources: [{ id: "screen:1:0", kind: "screen", name: "Built-in Display" }],
    });
  });

  test("on macOS, asks once more for a listed window's empty picture", async () => {
    const { picker: subject, calls } = picker({
      platform: "macos",
      getSources: async (options) => {
        calls.push(options);
        return calls.length === 1
          ? [
              source("window:5:0", "Docs", { thumbnail: image([]) }),
              source("window:6:0", "Helper", { thumbnail: image([]) }),
              source("window:7:0", "Inbox", { thumbnail: image([]) }),
            ]
          : [source("window:5:0", "Docs"), source("window:7:0", "Inbox", { thumbnail: image([]) })];
      },
      mac: {
        permissions: granted,
        listWindows: async () => [
          { windowId: 5, app: "Safari", bundleId: "com.apple.Safari" },
          { windowId: 7, app: "Mail", bundleId: "com.apple.mail" },
        ],
        capture: async () => {
          throw new Error("not used");
        },
        playCaptureSound: () => undefined,
      },
    });
    const result = await subject.sources();
    expect(calls[1]).toEqual({ types: ["window"], thumbnailSize: PICKER_THUMBNAIL_SIZE });
    expect(result).toEqual({
      ok: true,
      sources: [
        {
          id: "window:5:0",
          kind: "window",
          name: "Docs",
          app: "Safari",
          thumbnail: `data:image/jpeg;base64,${Buffer.from([2, 3]).toString("base64")}`,
        },
        { id: "window:7:0", kind: "window", name: "Inbox", app: "Mail" },
      ],
    });
  });

  test("lists everything it has when asking again fails", async () => {
    const { picker: subject, calls } = picker({
      getSources: async (options) => {
        calls.push(options);
        if (calls.length > 1) throw new Error("gone");
        return [source("screen:1:0", "Entire screen", { display_id: "1", thumbnail: image([]) })];
      },
    });
    expect(await subject.sources()).toEqual({
      ok: true,
      sources: [{ id: "screen:1:0", kind: "screen", name: "Built-in Display" }],
    });
  });

  test("lists only the kind asked for, without the macOS window list for screens", async () => {
    let listedWindows = 0;
    const { picker: subject, calls } = picker({
      platform: "macos",
      getSources: async (options) => {
        calls.push(options);
        return options.types.includes("window")
          ? [source("window:5:0", "Docs")]
          : [source("screen:1:0", "Entire screen", { display_id: "1" })];
      },
      mac: {
        permissions: granted,
        listWindows: async () => {
          listedWindows += 1;
          return [{ windowId: 5, app: "Safari", bundleId: "com.apple.Safari" }];
        },
        capture: async () => {
          throw new Error("not used");
        },
        playCaptureSound: () => undefined,
      },
    });
    const screens = await subject.sources("screen");
    expect(calls).toEqual([{ types: ["screen"], thumbnailSize: PICKER_THUMBNAIL_SIZE }]);
    expect(listedWindows).toBe(0);
    expect(screens.ok && screens.sources.map((entry) => entry.id)).toEqual(["screen:1:0"]);
    const windows = await subject.sources("window");
    expect(calls[1]).toEqual({
      types: ["window"],
      thumbnailSize: PICKER_THUMBNAIL_SIZE,
      fetchWindowIcons: true,
    });
    expect(listedWindows).toBe(1);
    expect(windows.ok && windows.sources.map((entry) => [entry.id, entry.app])).toEqual([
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
    const logged: string[] = [];
    const { picker: subject, calls } = picker({
      getSources: async (options) => {
        calls.push(options);
        return [];
      },
      log: (message) => logged.push(message),
    });
    expect(await subject.capture("window:99:0")).toMatchObject({ ok: false, code: "failed" });
    expect(await subject.capture("../etc")).toMatchObject({ ok: false, code: "failed" });
    expect(await subject.capture(42)).toMatchObject({ ok: false, code: "failed" });
    expect(calls).toEqual([]);
    expect(await subject.capture("window:5:0")).toEqual({
      ok: false,
      code: "no_window",
      message: "That window has closed.",
    });
    // Asked twice before saying it has gone.
    expect(calls.map((call) => call.types)).toEqual([["window"], ["window"]]);
    expect(await subject.capture("screen:3:0")).toEqual({
      ok: false,
      code: "no_window",
      message: "That screen isn't connected anymore.",
    });
    expect(logged.filter((line) => line.startsWith("screen picker capture failed"))).toEqual([
      expect.stringMatching(/^screen picker capture failed: failed for window after \d+ ms$/u),
      expect.stringMatching(/^screen picker capture failed: failed for an unknown source after/u),
      expect.stringMatching(/^screen picker capture failed: failed for an unknown source after/u),
      expect.stringMatching(/^screen picker capture failed: no_window for window after \d+ ms$/u),
      expect.stringMatching(/^screen picker capture failed: no_window for screen after \d+ ms$/u),
    ]);
  });

  test("asks once more when the system gives a screen no picture, stepping aside each time", async () => {
    const events: string[] = [];
    let asked = 0;
    const { picker: subject } = picker({
      stepAside: async () => {
        events.push("aside");
        return () => void events.push("back");
      },
      getSources: async () => {
        asked += 1;
        events.push("picture");
        return [
          source("screen:1:0", "Entire screen", {
            display_id: "1",
            thumbnail: image(asked === 1 ? [] : [9, 9]),
          }),
        ];
      },
    });
    expect(await subject.capture("screen:1:0")).toMatchObject({
      ok: true,
      shot: { image: new Uint8Array([9, 9]), title: "Built-in Display" },
    });
    expect(events).toEqual(["aside", "picture", "back", "aside", "picture", "back"]);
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

function steppingWindow(visible = true, destroyed = false) {
  const events: string[] = [];
  let opacity = 1;
  const window: SteppingWindow = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    getOpacity: () => opacity,
    setOpacity: (value) => {
      opacity = value;
      events.push(`opacity ${value}`);
    },
    hide: () => void events.push("hide"),
    show: () => void events.push("show"),
  };
  return { window, events };
}

describe("stepping aside for a screen's picture", () => {
  test("turns the app's visible windows see-through, and back once", async () => {
    const shown = steppingWindow();
    const hidden = steppingWindow(false);
    const gone = steppingWindow(true, true);
    const restore = await stepAside([shown.window, hidden.window, gone.window], "macos", 0);
    expect(shown.events).toEqual(["opacity 0"]);
    restore();
    restore();
    expect(shown.events).toEqual(["opacity 0", "opacity 1"]);
    expect(hidden.events).toEqual([]);
    expect(gone.events).toEqual([]);
  });

  test("hides and shows them on Linux, which has no see-through windows", async () => {
    const shown = steppingWindow();
    const restore = await stepAside([shown.window], "linux", 0);
    expect(shown.events).toEqual(["hide"]);
    restore();
    expect(shown.events).toEqual(["hide", "show"]);
  });

  test("steps aside only while a screen's picture is taken, even when it fails", async () => {
    const events: string[] = [];
    const { picker: subject } = picker({
      stepAside: async () => {
        events.push("aside");
        return () => void events.push("back");
      },
      getSources: async (options) => {
        events.push(`picture ${options.types.join()}`);
        if (events.length > 4) throw new Error("gone");
        return options.types.includes("screen")
          ? [source("screen:1:0", "Entire screen", { display_id: "1" })]
          : [source("window:5:0", "Docs")];
      },
    });
    expect((await subject.capture("screen:1:0")).ok).toBe(true);
    expect((await subject.capture("window:5:0")).ok).toBe(true);
    expect(events).toEqual(["aside", "picture screen", "back", "picture window"]);
    expect((await subject.capture("screen:1:0")).ok).toBe(false);
    expect(events.slice(4)).toEqual(["aside", "picture screen", "back"]);
  });
});

describe("the picker in any Electron app", () => {
  type Listener = (event: unknown, arg?: unknown) => unknown;

  function page() {
    const sent: string[] = [];
    let destroyed = false;
    let onDestroyed: (() => void) | null = null;
    return {
      sent,
      sender: {
        isDestroyed: () => destroyed,
        send: (channel: string) => void sent.push(channel),
        once: (name: string, listener: () => void) => {
          if (name === "destroyed") onDestroyed = listener;
        },
      },
      destroy: () => {
        destroyed = true;
        onDestroyed?.();
      },
    };
  }

  test("answers the preload's calls only for allowed pages, and tells them when Screen Recording changes", async () => {
    const asked: (string | undefined)[] = [];
    const requested: string[] = [];
    const { picker: subject } = picker({
      getSources: async (options) => {
        asked.push(options.types.join(","));
        return [source("window:5:0", "Pricing")];
      },
      requestPermission: async () => void requested.push("screenRecording"),
    });
    const handlers = new Map<string, Listener>();
    handleScreenPickerIpc({
      ipcMain: {
        handle: (channel: string, listener: Listener) => void handlers.set(channel, listener),
      } as never,
      picker: subject,
      allow: (event) => {
        if ((event as { trusted?: boolean }).trusted !== true) throw new Error("Not allowed");
      },
    });
    const sources = handlers.get(DESKTOP_IPC.screenPickerSources)!;
    const capture = handlers.get(DESKTOP_IPC.screenPickerCapture)!;
    const request = handlers.get(DESKTOP_IPC.screenPickerRequestPermission)!;
    const first = page();
    const other = page();

    expect(() => sources({ trusted: false, sender: other.sender }, "window")).toThrow(
      "Not allowed",
    );
    const listed = (await sources({ trusted: true, sender: first.sender }, "window")) as {
      ok: boolean;
    };
    expect(listed.ok).toBe(true);
    // Anything but a known kind asks for both.
    await sources({ trusted: true, sender: first.sender }, "everything");
    expect(asked).toEqual(["window", "window,screen"]);
    const shot = (await capture({ trusted: true, sender: first.sender }, "window:5:0")) as {
      ok: boolean;
    };
    expect(shot.ok).toBe(true);
    await request({ trusted: true, sender: first.sender });
    expect(requested).toEqual(["screenRecording"]);

    // Only the pages that asked hear of a change, and a closed one no longer does.
    subject.changed();
    expect(first.sent).toEqual([DESKTOP_IPC.screenPickerChanged]);
    expect(other.sent).toEqual([]);
    first.destroy();
    subject.changed();
    expect(first.sent).toEqual([DESKTOP_IPC.screenPickerChanged]);
  });

  test("asking for Screen Recording does nothing where no permission is needed", async () => {
    const { picker: subject } = picker();
    await subject.requestPermission();
    let heard = 0;
    const stop = subject.onChange(() => {
      heard += 1;
    });
    subject.changed();
    stop();
    subject.changed();
    expect(heard).toBe(1);
  });
});
