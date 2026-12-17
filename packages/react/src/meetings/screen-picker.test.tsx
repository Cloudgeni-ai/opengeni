// "Add image" while recording in a desktop app: the picker lists the windows
// and screens, a click adds that screenshot at the moment of the click, and a
// file can still be chosen. The desktop bridge and the image adder are fakes.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  DesktopAppShotResult,
  DesktopBridge,
  DesktopScreenSourcesResult,
} from "@opengeni/sdk/desktop-bridge";
import type { RecordingImageContext, RecordingImageSource } from "@opengeni/contracts";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

const toasts: string[] = [];
const realSonner = await import("sonner");
mock.module("sonner", () => ({
  ...realSonner,
  toast: Object.assign((message: string) => void toasts.push(message), {
    success: (message: string) => void toasts.push(`success: ${message}`),
    error: (message: string) => void toasts.push(`error: ${message}`),
  }),
}));

const { MeetingScreenPickerDialog, useMeetingScreenPicker } = await import("./screen-picker");

const SOURCES: DesktopScreenSourcesResult = {
  ok: true,
  sources: [
    {
      id: "window:5:0",
      kind: "window",
      name: "Pricing",
      app: "Safari",
      thumbnail: "data:image/jpeg;base64,AA==",
    },
    {
      id: "screen:1:0",
      kind: "screen",
      name: "Built-in Display",
      thumbnail: "data:image/jpeg;base64,AA==",
    },
  ],
};

function shot(): DesktopAppShotResult {
  return {
    ok: true,
    shot: {
      image: new Uint8Array([137, 80, 78, 71]),
      mimeType: "image/png",
      app: "Safari",
      title: "Pricing",
      text: "Plans and prices",
      capturedAt: "2026-12-14T12:00:00.000Z",
      platform: "macos",
      browser: { url: "https://example.com/pricing", chromium: false },
    },
  };
}

function setup(options: {
  sources?: (kind?: "window" | "screen") => Promise<DesktopScreenSourcesResult>;
  capture?: (id: string) => Promise<DesktopAppShotResult>;
  /** An app that exposes only the picker (no app-shots), with its own permission call. */
  standalone?: boolean;
}) {
  const captured: string[] = [];
  const added: {
    files: readonly Blob[];
    at: number;
    options?: { source?: RecordingImageSource; context?: RecordingImageContext };
  }[] = [];
  const permissions: string[] = [];
  let changeListener: (() => void) | null = null;
  const onChange = (listener: () => void) => {
    changeListener = listener;
    return () => {
      changeListener = null;
    };
  };
  const basePicker = {
    sources: options.sources ?? (async () => SOURCES),
    capture: async (id: string) => {
      captured.push(id);
      return (options.capture ?? (async () => shot()))(id);
    },
  };
  const bridge = options.standalone
    ? {
        picker: {
          ...basePicker,
          requestPermission: async () => void permissions.push("picker"),
          onChange,
        },
        appShots: undefined,
      }
    : {
        picker: basePicker,
        appShots: {
          requestPermission: async (id: string) => void permissions.push(id),
          onChange,
        } as unknown as DesktopBridge["appShots"],
      };
  let now = 61_000;
  let opened = true;
  let filesChosen = 0;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = () =>
    root.render(
      <MeetingScreenPickerDialog
        open={opened}
        onOpenChange={(open) => {
          opened = open;
          render();
        }}
        bridge={bridge}
        adder={{
          pending: [],
          addFiles: (files, at, addOptions) =>
            void added.push({ files, at, ...(addOptions ? { options: addOptions } : {}) }),
        }}
        position={() => now}
        chooseFile={() => {
          filesChosen += 1;
        }}
      />,
    );
  return {
    captured,
    added,
    permissions,
    render,
    root,
    container,
    isOpen: () => opened,
    filesChosen: () => filesChosen,
    setNow: (value: number) => {
      now = value;
    },
    changed: () => changeListener?.(),
  };
}

const flush = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
const picker = () => document.querySelector("[data-meeting-screen-picker]");
const button = (label: string) =>
  [...(picker()?.querySelectorAll("button") ?? [])].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;

describe("the screen picker", () => {
  test("lists the windows and screens, and adds the one clicked at the moment of the click", async () => {
    const view = setup({});
    await act(async () => view.render());
    await flush();
    expect(picker()?.textContent).toContain("Windows");
    expect(picker()?.textContent).toContain("Screens");
    expect(button("Add a screenshot of Safari: Pricing")).toBeDefined();
    expect(button("Add a screenshot of Built-in Display")).toBeDefined();
    view.setNow(83_500);
    await act(async () => button("Add a screenshot of Safari: Pricing")!.click());
    await flush();
    expect(view.captured).toEqual(["window:5:0"]);
    expect(view.added).toHaveLength(1);
    expect(view.added[0]!.at).toBe(83_500);
    expect(view.added[0]!.files[0]!.type).toBe("image/png");
    expect(view.added[0]!.options).toEqual({
      source: "screenshot",
      context: {
        app: "Safari",
        title: "Pricing",
        text: "Plans and prices",
        url: "https://example.com/pricing",
      },
    });
    expect(view.isOpen()).toBe(false);
    await act(async () => view.root.unmount());
    view.container.remove();
  });

  test("shows the screens while the windows are still coming", async () => {
    let windowsReady: (() => void) | null = null;
    const asked: (string | undefined)[] = [];
    const view = setup({
      sources: async (kind) => {
        asked.push(kind);
        if (kind === "window") {
          await new Promise<void>((resolve) => {
            windowsReady = resolve;
          });
        }
        return SOURCES;
      },
    });
    await act(async () => view.render());
    await flush();
    expect(asked.sort()).toEqual(["screen", "window"]);
    expect(button("Add a screenshot of Built-in Display")).toBeDefined();
    expect(button("Add a screenshot of Safari: Pricing")).toBeUndefined();
    expect(picker()?.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => windowsReady?.());
    await flush();
    expect(button("Add a screenshot of Safari: Pricing")).toBeDefined();
    expect(picker()?.querySelector('[role="status"]')).toBeNull();
    await act(async () => view.root.unmount());
    view.container.remove();
  });

  test("asks for Screen Recording, and lists them once it is allowed", async () => {
    let allowed = false;
    const view = setup({
      sources: async () =>
        allowed
          ? SOURCES
          : {
              ok: false,
              code: "permission",
              permission: "screenRecording",
              message: "Allow Screen Recording to take screenshots.",
            },
    });
    await act(async () => view.render());
    await flush();
    expect(picker()?.textContent).toContain(
      "Allow Screen Recording so Opengeni can show your windows and screens.",
    );
    await act(async () => button("Allow")!.click());
    await flush();
    expect(view.permissions).toEqual(["screenRecording"]);
    allowed = true;
    await act(async () => view.changed());
    await flush();
    expect(button("Add a screenshot of Safari: Pricing")).toBeDefined();
    await act(async () => view.root.unmount());
    view.container.remove();
  });

  test("in an app with only the picker, asks for Screen Recording through the picker itself", async () => {
    let allowed = false;
    const view = setup({
      standalone: true,
      sources: async () =>
        allowed
          ? SOURCES
          : {
              ok: false,
              code: "permission",
              permission: "screenRecording",
              message: "Allow Screen Recording to take screenshots.",
            },
    });
    await act(async () => view.render());
    await flush();
    await act(async () => button("Allow")!.click());
    await flush();
    expect(view.permissions).toEqual(["picker"]);
    allowed = true;
    await act(async () => view.changed());
    await flush();
    expect(button("Add a screenshot of Safari: Pricing")).toBeDefined();
    await act(async () => view.root.unmount());
    view.container.remove();
  });

  test("says a window that closed meanwhile is gone, and still offers a file", async () => {
    toasts.length = 0;
    const view = setup({
      capture: async () => ({ ok: false, code: "no_window", message: "That window has closed." }),
    });
    await act(async () => view.render());
    await flush();
    await act(async () => button("Add a screenshot of Safari: Pricing")!.click());
    await flush();
    expect(toasts).toEqual(["error: That window or screen is gone. Pick another one."]);
    expect(view.added).toEqual([]);
    expect(view.isOpen()).toBe(true);
    await act(async () => button("Choose a file…")!.click());
    expect(view.filesChosen()).toBe(1);
    expect(view.isOpen()).toBe(false);
    await act(async () => view.root.unmount());
    view.container.remove();
  });

  test("is not offered outside a desktop app with a screen picker", async () => {
    let result: unknown = "unset";
    function Probe() {
      result = useMeetingScreenPicker(
        { pending: [], addFiles: () => undefined },
        () => 0,
        () => undefined,
      );
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    expect(result).toBeNull();
    await act(async () => root.unmount());
  });

  test("is offered in any Electron app whose preload exposes the picker on its own", async () => {
    const global = globalThis as Record<string, unknown>;
    global.opengeniScreenPicker = {
      sources: async () => SOURCES,
      capture: async () => shot(),
    };
    let result: unknown = null;
    function Probe() {
      result = useMeetingScreenPicker(
        { pending: [], addFiles: () => undefined },
        () => 0,
        () => undefined,
      );
      return null;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Probe />));
      expect(result).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      delete global.opengeniScreenPicker;
    }
  });
});
