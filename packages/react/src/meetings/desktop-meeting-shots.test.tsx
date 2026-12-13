// The desktop app's screenshot shortcut during a meeting, in any host built on
// the meetings package: the capture goes to the meeting recorded when the
// shortcut was pressed, a host with chats gets everything else, and a host
// without chats is told what happened. The capture host, the image upload and
// toasts are fakes; these tests are about where each capture goes.
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  DesktopAppShot,
  DesktopAppShotMeetingImage,
  DesktopAppShotResult,
} from "@opengeni/sdk/desktop-bridge";

import type { MeetingRecorder, MeetingRecorderStore } from "./recorder-context";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  delete (globalThis as Record<string, unknown>).opengeniDesktop;
  mock.restore();
  GlobalRegistrator.unregister();
});

type State = MeetingRecorder["state"];
let setRecorderState: ((state: State) => void) | null = null;

mock.module("./recorder-host", () => ({
  default: function FakeRecorderHost({
    store,
    workspaceId,
  }: {
    store: MeetingRecorderStore;
    workspaceId: string;
  }) {
    const [state, setState] = useState<State>("idle");
    const recorder = useMemo(
      () =>
        ({
          state,
          recordingId: state === "idle" ? null : "recording-1",
          stop: async () => setState("stopped"),
        }) as unknown as MeetingRecorder,
      [state],
    );
    useLayoutEffect(() => {
      store.set(recorder, workspaceId);
    });
    useEffect(() => {
      setRecorderState = setState;
      return () => {
        setRecorderState = null;
      };
    }, []);
    return null;
  },
}));

mock.module("./meeting-image-file", () => ({
  prepareMeetingImage: async (image: Blob) => ({
    image,
    mimeType: "image/png",
    width: 640,
    height: 400,
  }),
}));

const toasts: string[] = [];
const realSonner = await import("sonner");
const fakeToast = Object.assign((message: string) => void toasts.push(`info: ${message}`), {
  success: (message: string, options?: { action?: { label: string } }) =>
    void toasts.push(`success: ${message}${options?.action ? ` [${options.action.label}]` : ""}`),
  error: (message: string) => void toasts.push(`error: ${message}`),
});
mock.module("sonner", () => ({ ...realSonner, toast: fakeToast }));

const uploads: { recordingId: string; workspaceId: string; positionMilliseconds: number }[] = [];
let failUploads = false;
const realRecordings = await import("@opengeni/sdk/recordings");
mock.module("@opengeni/sdk/recordings", () => ({
  ...realRecordings,
  addRecordingImage: async (options: {
    recordingId: string;
    workspaceId: string;
    positionMilliseconds: number;
  }) => {
    if (failUploads) throw new Error("upload failed");
    uploads.push({
      recordingId: options.recordingId,
      workspaceId: options.workspaceId,
      positionMilliseconds: options.positionMilliseconds,
    });
    return { id: `image-${uploads.length}` };
  },
}));

const { MeetingRecorderProvider, useMeetingRecorder } = await import("./recorder-context");
const {
  APP_SHOT_ORDER,
  handleDesktopAppShots,
  passDesktopAppShot,
  resetDesktopAppShotHandlersForTest,
} = await import("../lib/desktop-app-shots");
const { meetingImageContext } = await import("./desktop-meeting-shots");
const { ScreenshotShortcutLine } = await import("./screenshot-shortcut");

type FakeDesktop = {
  capture: ((result: DesktopAppShotResult) => void) | null;
  sendToChat: ((imageId: string) => void) | null;
  listeners: number;
  notices: DesktopAppShotMeetingImage[];
};

function installDesktop(): FakeDesktop {
  const desktop: FakeDesktop = { capture: null, sendToChat: null, listeners: 0, notices: [] };
  (globalThis as Record<string, unknown>).opengeniDesktop = {
    version: 1,
    platform: "macos",
    capabilities: ["appShots"],
    appShots: {
      status: async () => ({}),
      update: async () => ({}),
      requestPermission: async () => undefined,
      onChange: () => () => undefined,
      onCapture(listener: FakeDesktop["capture"]) {
        desktop.capture = listener;
        desktop.listeners += 1;
        return () => {
          desktop.listeners -= 1;
          if (desktop.capture === listener) desktop.capture = null;
        };
      },
      meetingImage(notice: DesktopAppShotMeetingImage) {
        desktop.notices.push(notice);
      },
      onSendToChat(listener: FakeDesktop["sendToChat"]) {
        desktop.sendToChat = listener;
        return () => {
          if (desktop.sendToChat === listener) desktop.sendToChat = null;
        };
      },
    },
  };
  return desktop;
}

const shot: DesktopAppShot = {
  image: new Uint8Array([1, 2, 3]),
  mimeType: "image/png",
  app: "Safari",
  bundleId: "com.apple.Safari",
  title: "Example Domain",
  capturedAt: "2026-10-20T09:15:00.000Z",
  platform: "macos",
  text: "Example Domain\nMore information...",
};

async function settle(milliseconds = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await settle();
  }
}

afterEach(() => {
  resetDesktopAppShotHandlersForTest();
  delete (globalThis as Record<string, unknown>).opengeniDesktop;
  toasts.length = 0;
  uploads.length = 0;
  failUploads = false;
  document.body.innerHTML = "";
});

describe("the capture chain", () => {
  test("listens to the app once, runs handlers in order and stops with the last one", () => {
    const desktop = installDesktop();
    const seen: string[] = [];
    const stopChat = handleDesktopAppShots(APP_SHOT_ORDER.chat, (result) => {
      seen.push(`chat ${result.ok ? result.shot.app : "error"}`);
    });
    const stopMeeting = handleDesktopAppShots(APP_SHOT_ORDER.meeting, (result, next) => {
      seen.push("meeting");
      if (result.ok && result.shot.app === "Notes") return;
      next(result);
    });
    expect(desktop.listeners).toBe(1);
    desktop.capture!({ ok: true, shot });
    desktop.capture!({ ok: true, shot: { ...shot, app: "Notes" } });
    expect(seen).toEqual(["meeting", "chat Safari", "meeting"]);
    stopMeeting();
    expect(desktop.listeners).toBe(1);
    stopChat();
    expect(desktop.listeners).toBe(0);
  });

  test("passing on returns false when nothing later takes the capture", () => {
    installDesktop();
    const seen: { passed: boolean | null } = { passed: null };
    handleDesktopAppShots(APP_SHOT_ORDER.meeting, (result, next) => {
      seen.passed = next(result);
    });
    passDesktopAppShot({ ok: true, shot });
    expect(seen.passed).toBe(false);
    const stopChat = handleDesktopAppShots(APP_SHOT_ORDER.chat, () => false);
    passDesktopAppShot({ ok: true, shot });
    expect(seen.passed).toBe(false);
    stopChat();
    handleDesktopAppShots(APP_SHOT_ORDER.chat, () => undefined);
    passDesktopAppShot({ ok: true, shot });
    expect(seen.passed).toBe(true);
  });

  test("does nothing outside a desktop app with app-shots", () => {
    const stop = handleDesktopAppShots(APP_SHOT_ORDER.chat, () => undefined);
    expect(passDesktopAppShot({ ok: true, shot })).toBe(false);
    stop();
  });
});

test("a meeting keeps the window's app, title, text and page", () => {
  expect(
    meetingImageContext({ ...shot, browser: { url: "https://example.com/", chromium: false } }),
  ).toEqual({
    app: "Safari",
    title: "Example Domain",
    text: "Example Domain\nMore information...",
    url: "https://example.com/",
  });
  const long = meetingImageContext({ ...shot, text: "x".repeat(40_000), title: "" });
  expect(long.text).toHaveLength(32_000);
  expect(long.textTruncated).toBe(true);
  expect(long.title).toBeUndefined();
  expect(meetingImageContext({ ...shot, text: "  " }).text).toBeUndefined();
});

describe("screenshots while a meeting records", () => {
  test("under the controls, the line names the keys, or turns the shortcut on", async () => {
    installDesktop();
    const calls: string[] = [];
    let enabled = false;
    const status = () => ({
      supported: true,
      settings: { enabled, shortcut: { kind: "modifierPair", modifier: "command" } },
      permissions: [{ id: "screenRecording", granted: false }],
    });
    const changed: (() => void)[] = [];
    const appShots = (
      globalThis as unknown as { opengeniDesktop: { appShots: Record<string, unknown> } }
    ).opengeniDesktop.appShots;
    Object.assign(appShots, {
      status: async () => status(),
      update: async (settings: { enabled: boolean }) => {
        calls.push(`update ${settings.enabled}`);
        enabled = settings.enabled;
        return status();
      },
      requestPermission: async (id: string) => void calls.push(`ask ${id}`),
      onChange: (listener: () => void) => {
        changed.push(listener);
        return () => undefined;
      },
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ScreenshotShortcutLine />));
      await until(() => (container.textContent ?? "").includes("Turn on"));
      const turnOn = [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Turn on",
      )!;
      await act(async () => turnOn.click());
      await until(() => calls.length === 2);
      expect(calls).toEqual(["update true", "ask screenRecording"]);
      await act(async () => changed.forEach((listener) => listener()));
      await until(() => (container.textContent ?? "").includes("Command"));
      expect(container.querySelector("button")).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  test("the line stays away where the shortcut can't work", async () => {
    installDesktop();
    const appShots = (
      globalThis as unknown as { opengeniDesktop: { appShots: Record<string, unknown> } }
    ).opengeniDesktop.appShots;
    appShots.status = async () => ({ supported: false, settings: {}, permissions: [] });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ScreenshotShortcutLine />));
      await settle(30);
      expect(container.textContent).toBe("");
    } finally {
      await act(async () => root.unmount());
    }
  });

  // A page showing the recorder, which mounts its capture host.
  function RecorderShown() {
    useMeetingRecorder();
    return null;
  }

  async function mountRecorder() {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MeetingRecorderProvider
          workspaceId="workspace-a"
          client={{ requestJson: async () => ({}) }}
        >
          <RecorderShown />
        </MeetingRecorderProvider>,
      );
    });
    // The provider mounts its capture host once something asks to record.
    await until(() => setRecorderState !== null);
    return {
      record: async () => {
        await act(async () => setRecorderState!("recording"));
        await settle(5);
      },
      unmount: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  }

  test("a host without chats adds the capture to the meeting and says so", async () => {
    const desktop = installDesktop();
    const view = await mountRecorder();
    try {
      await view.record();
      desktop.capture!({
        ok: true,
        shot: { ...shot, capturedAt: new Date().toISOString() },
        meeting: { positionMilliseconds: 65_000 },
      });
      await until(() => desktop.notices.length > 0);
      expect(uploads).toEqual([
        { recordingId: "recording-1", workspaceId: "workspace-a", positionMilliseconds: 65_000 },
      ]);
      expect(desktop.notices).toEqual([
        {
          kind: "added",
          imageId: "image-1",
          positionMilliseconds: 65_000,
          app: "Safari",
          toChat: false,
        },
      ]);
      expect(toasts).toEqual(["success: Screenshot added to the meeting at 1:05"]);
    } finally {
      await view.unmount();
    }
  });

  test("a capture outside a recording, in a host without chats, explains itself", async () => {
    const desktop = installDesktop();
    const view = await mountRecorder();
    try {
      desktop.capture!({ ok: true, shot });
      await until(() => toasts.length > 0);
      expect(uploads).toEqual([]);
      expect(toasts[0]).toStartWith("info: ");
    } finally {
      await view.unmount();
    }
  });

  test("with chats, the rest goes to a chat and an added image can move there", async () => {
    const desktop = installDesktop();
    const view = await mountRecorder();
    const inChat: string[] = [];
    const stopChat = handleDesktopAppShots(APP_SHOT_ORDER.chat, (result) => {
      if (result.ok) inChat.push(result.shot.title);
    });
    try {
      desktop.capture!({ ok: true, shot: { ...shot, title: "Before the meeting" } });
      expect(inChat).toEqual(["Before the meeting"]);

      await view.record();
      desktop.capture!({
        ok: true,
        shot: { ...shot, capturedAt: new Date().toISOString() },
        meeting: { positionMilliseconds: 3_000 },
      });
      await until(() => desktop.notices.length > 0);
      expect(desktop.notices[0]).toMatchObject({ kind: "added", imageId: "image-1", toChat: true });
      expect(toasts).toEqual([
        "success: Screenshot added to the meeting at 0:03 [Send to chat instead]",
      ]);

      desktop.sendToChat!("image-1");
      await until(() => inChat.length === 2);
      expect(inChat).toEqual(["Before the meeting", "Example Domain"]);
    } finally {
      stopChat();
      await view.unmount();
    }
  });

  test("a capture the meeting couldn't keep goes to the chat instead of being lost", async () => {
    const desktop = installDesktop();
    const view = await mountRecorder();
    const inChat: string[] = [];
    const stopChat = handleDesktopAppShots(APP_SHOT_ORDER.chat, (result) => {
      if (result.ok) inChat.push(result.shot.title);
    });
    try {
      await view.record();
      failUploads = true;
      desktop.capture!({
        ok: true,
        shot: { ...shot, capturedAt: new Date().toISOString() },
        meeting: { positionMilliseconds: 3_000 },
      });
      await until(() => desktop.notices.length > 0);
      expect(inChat).toEqual(["Example Domain"]);
      expect(desktop.notices[0]?.kind).toBe("failed");
    } finally {
      stopChat();
      await view.unmount();
    }
  });
});
