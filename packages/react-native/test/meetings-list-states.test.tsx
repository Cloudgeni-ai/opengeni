import { describe, expect, mock, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";
import type { PendingMeetingPhoto } from "../src/meetings/meeting-photo-queue";
import type { MeetingRecorder } from "../src/meetings/recorder";

/*
 * The meetings list's empty and error states, with and without the host's own.
 * Bun cannot parse react-native's Flow sources, so its host components are
 * stood in for by DOM elements; the list and the recordings hooks are the real
 * ones, over a client whose list answers or fails as each test says.
 */
function host(tag: string) {
  return function Host(props: { children?: ReactNode; accessibilityLabel?: string }) {
    return createElement(tag, { "aria-label": props.accessibilityLabel }, props.children);
  };
}

class AnimatedValue {
  setValue() {}
  stopAnimation() {}
  interpolate() {
    return this;
  }
}
const idle = () => ({ start: () => {}, stop: () => {} });

// The photos this phone still holds; the camera and the upload are stood in for.
let phonePhotos: PendingMeetingPhoto[] = [];
const photoListeners = new Set<() => void>();
const asked: string[] = [];
const alerts: { title: string; buttons?: { text: string; onPress?: () => void }[] }[] = [];
mock.module(new URL("../src/meetings/meeting-photos.ts", import.meta.url).pathname, () => ({
  meetingPhotoQueue: () => ({
    photos: () => phonePhotos,
    subscribe: (listener: () => void) => {
      photoListeners.add(listener);
      return () => photoListeners.delete(listener);
    },
    add: async () => {
      throw new Error("no camera in tests");
    },
    send: async () => true,
    retry: (imageId: string) => void asked.push(`retry ${imageId}`),
    remove: (imageId: string) => void asked.push(`remove ${imageId}`),
  }),
  meetingPhotoSender: () => null,
  forgetMeetingPhotos: () => undefined,
  takeMeetingPhoto: async () => ({ kind: "cancelled" }),
}));
mock.module("react-native", () => ({
  View: host("div"),
  Text: host("span"),
  ScrollView: host("div"),
  Image: host("img"),
  Modal: host("div"),
  KeyboardAvoidingView: host("div"),
  RefreshControl: () => null,
  ActivityIndicator: () => createElement("progress"),
  Switch: () => null,
  Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        "aria-label": props.accessibilityLabel,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  },
  TextInput: host("input"),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Animated: {
    View: host("div"),
    Text: host("span"),
    Value: AnimatedValue,
    add: (value: unknown) => value,
    multiply: (value: unknown) => value,
    loop: idle,
    sequence: idle,
    timing: idle,
    spring: idle,
  },
  Easing: {
    bezier: () => (value: number) => value,
    in: () => (value: number) => value,
    out: () => (value: number) => value,
    quad: (value: number) => value,
    cubic: (value: number) => value,
  },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Alert: {
    alert: (title: string, _message?: string, buttons?: { text: string; onPress?: () => void }[]) =>
      void alerts.push({ title, ...(buttons ? { buttons } : {}) }),
  },
  Linking: { openURL: async () => {} },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => true,
    announceForAccessibility: () => {},
  },
  AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    default: nothing,
    Circle: nothing,
    Line: nothing,
    Path: nothing,
    Polyline: nothing,
    Rect: nothing,
  };
});
mock.module("expo-document-picker", () => ({ getDocumentAsync: async () => ({ canceled: true }) }));
mock.module("expo-file-system", () => ({
  Directory: function Directory() {},
  File: function File() {},
  Paths: {},
}));
// Recording on the phone is not what these tests are about.
const recorderPlatform = {
  supported: false,
  systemAudioSupported: false,
  createStore: () => ({ listRecordings: async () => [] }),
};
mock.module(new URL("../src/recordings/index.ts", import.meta.url).pathname, () => ({
  useNativeRecorderPlatform: () => recorderPlatform,
}));
// The list needs a few timeline pieces, not the whole session timeline.
const timeline = {
  ...(await import("../src/timeline/controls")),
  ...(await import("../src/timeline/icon")),
  ...(await import("../src/timeline/theme")),
  ...(await import("../src/timeline/colors")),
};
mock.module(new URL("../src/timeline/index.ts", import.meta.url).pathname, () => timeline);

registerDom();

const { MeetingsList } = await import("../src/meetings/meetings-list");
const { isOnItsWay, MeetingRecorderProvider } = await import("../src/meetings/recorder");
const { OpenGeniProvider } = await import("../../react/src/provider");
const { LiveRecorderCard } = await import("../src/meetings/recorder-controls");

/**
 * A client whose meetings list answers from `answers`, one per read, the last
 * one repeating. A "pending" read waits until `release()` is called.
 */
function client(answers: ("empty" | "fail" | "one" | "pending")[]) {
  let reads = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    get reads() {
      return reads;
    },
    release: () => release(),
    requestJson: async () => {
      const answer = answers[Math.min(reads, answers.length - 1)];
      reads += 1;
      if (answer === "pending") {
        await held;
        return { recordings: [] };
      }
      if (answer === "fail") throw new Error("The network is offline");
      if (answer === "empty") return { recordings: [] };
      return {
        recordings: [
          {
            id: "rec-1",
            workspaceId: "ws-1",
            title: "Weekly planning",
            state: "ready",
            startedAt: "2026-11-30T09:00:00.000Z",
            endedAt: "2026-11-30T09:30:00.000Z",
            durationMs: 1_800_000,
          },
        ],
      };
    },
  };
}

async function waitFor(check: () => boolean, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

function list(sdk: object, props: Record<string, unknown> = {}) {
  return (
    <MeetingsList
      client={sdk}
      workspaceId="ws-1"
      onOpen={() => {}}
      liveTranscript={false}
      {...props}
    />
  );
}

/** Whether the "Recent" section heading is drawn. */
function hasHeading(root: HTMLElement) {
  return [...root.querySelectorAll("span")].some((node) => node.textContent === "Recent");
}

describe("MeetingsList empty and error states", () => {
  test("without overrides it shows its own empty line", async () => {
    const view = await renderComponent(list(client(["empty"])));
    try {
      await waitFor(() => (view.container.textContent ?? "").includes("No meetings yet."));
      expect(hasHeading(view.container)).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("renderEmpty replaces the empty line and says whether recording is off", async () => {
    const seen: { recordingOff: boolean }[] = [];
    const view = await renderComponent(
      list(client(["empty"]), {
        recordingOff: <span>Recording is off</span>,
        renderEmpty: (state: { recordingOff: boolean }) => {
          seen.push(state);
          return <span>Nothing recorded here</span>;
        },
      }),
    );
    try {
      await waitFor(() => (view.container.textContent ?? "").includes("Nothing recorded here"));
      expect(view.container.textContent).not.toContain("No meetings yet");
      expect(seen.at(-1)).toEqual({ recordingOff: true });
      expect(hasHeading(view.container)).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("without overrides a failed list shows its own error line", async () => {
    const view = await renderComponent(list(client(["fail"])));
    try {
      await waitFor(() => (view.container.textContent ?? "").includes("couldn't load"));
      expect(view.container.textContent).not.toContain("No meetings yet");
      expect(hasHeading(view.container)).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("renderError gets the error and a retry that loads the list again", async () => {
    const sdk = client(["fail", "one"]);
    let hostRefreshes = 0;
    let retry: (() => Promise<void>) | null = null;
    const view = await renderComponent(
      list(sdk, {
        onRefresh: () => void (hostRefreshes += 1),
        renderError: (state: { error: Error; retry: () => Promise<void> }) => {
          retry = state.retry;
          return <span>{`Host error: ${state.error.message}`}</span>;
        },
      }),
    );
    try {
      await waitFor(() =>
        (view.container.textContent ?? "").includes("Host error: The network is offline"),
      );
      expect(view.container.textContent).not.toContain("couldn't load");
      expect(hasHeading(view.container)).toBe(false);
      const before = hostRefreshes;
      await act(async () => {
        await retry?.();
      });
      await waitFor(() => (view.container.textContent ?? "").includes("Weekly planning"));
      expect(view.container.textContent).not.toContain("Host error");
      expect(hostRefreshes).toBe(before + 1);
      expect(hasHeading(view.container)).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("the Recent heading shows over listed meetings", async () => {
    const view = await renderComponent(list(client(["one"])));
    try {
      await waitFor(() => (view.container.textContent ?? "").includes("Weekly planning"));
      expect(hasHeading(view.container)).toBe(true);
    } finally {
      await view.unmount();
    }
  });

  test("while the first page loads there is a spinner and no heading", async () => {
    const sdk = client(["pending"]);
    const view = await renderComponent(list(sdk));
    try {
      await waitFor(() => view.container.querySelector("progress") !== null);
      expect(hasHeading(view.container)).toBe(false);
      sdk.release();
      await waitFor(() => (view.container.textContent ?? "").includes("No meetings yet."));
      expect(hasHeading(view.container)).toBe(false);
    } finally {
      await view.unmount();
    }
  });
});

function phonePhoto(imageId: string, more: Partial<PendingMeetingPhoto> = {}): PendingMeetingPhoto {
  return {
    imageId,
    workspaceId: "ws-1",
    recordingId: "deleted-elsewhere",
    positionMilliseconds: 60_000,
    capturedAt: "2025-12-08T09:01:00Z",
    mimeType: "image/jpeg",
    width: 4032,
    height: 3024,
    uri: `file:///${imageId}.jpg`,
    ...more,
  };
}

describe("photos not uploaded yet", () => {
  const HEADING = "Photos not uploaded yet";
  async function renderPhotos(
    photos: PendingMeetingPhoto[],
    props: Record<string, unknown> = {},
    answer: "one" | "fail" = "one",
  ) {
    phonePhotos = photos;
    asked.length = 0;
    alerts.length = 0;
    const sdk = client([answer]);
    const view = await renderComponent(
      <MeetingRecorderProvider client={sdk} workspaceId="ws-1" storeScope="account">
        {list(sdk, props)}
      </MeetingRecorderProvider>,
    );
    const text = () => view.container.textContent ?? "";
    await waitFor(() => text().includes(answer === "one" ? "Weekly planning" : "couldn't load"));
    const labels = () =>
      [...view.container.querySelectorAll("[aria-label]")].map((each) =>
        each.getAttribute("aria-label"),
      );
    const tap = async (label: string) =>
      await act(async () =>
        view.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(),
      );
    return { view, text, labels, tap };
  }

  test("one of a meeting deleted elsewhere can be sent again or removed", async () => {
    const { view, text, labels, tap } = await renderPhotos([
      phonePhoto("a", { failed: true }),
      phonePhoto("b", { recordingId: "rec-1" }),
    ]);
    try {
      expect(text()).toContain(HEADING);
      expect(labels()).toContain("Photo from Dec 8, 2025. Upload failed");
      expect(text()).not.toContain("Uploading");
      await tap("Retry: Photo from Dec 8, 2025");
      expect(asked).toEqual(["retry a"]);
      await tap("Remove: Photo from Dec 8, 2025");
      // Nothing is deleted before the person confirms.
      expect(asked).toEqual(["retry a"]);
      expect(alerts.at(-1)!.title).toBe("Remove this photo?");
      alerts.at(-1)!.buttons![1]!.onPress!();
      expect(asked).toEqual(["retry a", "remove a"]);
    } finally {
      await view.unmount();
    }
  });

  test("one whose details can't be read can only be removed", async () => {
    const { view, labels } = await renderPhotos([
      phonePhoto("a", { failed: true, unreadable: true, workspaceId: "", recordingId: "" }),
    ]);
    try {
      expect(labels()).toContain("Remove: Photo from Dec 8, 2025");
      expect(labels()).not.toContain("Retry: Photo from Dec 8, 2025");
    } finally {
      await view.unmount();
    }
  });

  test("one sent again stays listed until it is sent", async () => {
    // Its meeting is in the list, so only the tap here keeps it.
    const { view, text, tap } = await renderPhotos([
      phonePhoto("a", { failed: true, recordingId: "rec-1" }),
    ]);
    try {
      await tap("Retry: Photo from Dec 8, 2025");
      const change = async (photos: PendingMeetingPhoto[]) =>
        await act(async () => {
          phonePhotos = photos;
          for (const listener of photoListeners) listener();
        });
      await change([phonePhoto("a", { failed: false, recordingId: "rec-1" })]);
      expect(text()).toContain(HEADING);
      expect(text()).toContain("Uploading");
      await change([]);
      expect(text()).not.toContain(HEADING);
    } finally {
      await view.unmount();
    }
  });

  test("a waiting one shows when its meeting isn't listed", async () => {
    // Such as after opening the app again, which forgets that it failed.
    const gone = await renderPhotos([phonePhoto("a")]);
    expect(gone.text()).toContain(HEADING);
    expect(gone.text()).toContain("Uploading");
    await gone.view.unmount();
    const offline = await renderPhotos([phonePhoto("a", { recordingId: "rec-1" })], {}, "fail");
    expect(offline.text()).toContain(HEADING);
    await offline.view.unmount();
    const elsewhere = await renderPhotos([phonePhoto("a", { workspaceId: "ws-2" })]);
    expect(elsewhere.text()).not.toContain(HEADING);
    await elsewhere.view.unmount();
  });

  test("the provider's workspace counts when the list gets none", async () => {
    phonePhotos = [phonePhoto("a", { workspaceId: "ws-2" })];
    const sdk = client(["one"]);
    const view = await renderComponent(
      <OpenGeniProvider client={sdk as never} workspaceId="ws-1">
        <MeetingRecorderProvider storeScope="account">
          <MeetingsList onOpen={() => {}} liveTranscript={false} />
        </MeetingRecorderProvider>
      </OpenGeniProvider>,
    );
    try {
      await waitFor(() => (view.container.textContent ?? "").includes("Weekly planning"));
      expect(view.container.textContent).not.toContain(HEADING);
    } finally {
      await view.unmount();
    }
  });

  test("a meeting counts as on its way only until its upload has ended", () => {
    const upload = { finalized: false, discarded: false, failed: null };
    const recorder = (state: string, status?: object) =>
      ({
        state,
        recordingId: "rec",
        uploads: status ? { rec: status } : {},
      }) as unknown as MeetingRecorder;
    expect(isOnItsWay(recorder("recording"), "rec")).toBe(true);
    expect(isOnItsWay(recorder("stopped", upload), "rec")).toBe(true);
    // The recorder keeps the last meeting's id and upload.
    expect(isOnItsWay(recorder("stopped"), "rec")).toBe(false);
    for (const ended of [{ finalized: true }, { discarded: true }, { failed: "refused" }]) {
      expect(isOnItsWay(recorder("stopped", { ...upload, ...ended }), "rec")).toBe(false);
    }
    expect(isOnItsWay(recorder("recording"), "another")).toBe(false);
  });

  test("they show where recording is turned off, and not when the meeting has them", async () => {
    const off = await renderPhotos([phonePhoto("a", { failed: true })], {
      recordingOff: <span>Recording is off</span>,
    });
    expect(off.text()).toContain(HEADING);
    await off.view.unmount();
    const none = await renderPhotos([phonePhoto("a", { recordingId: "rec-1" })]);
    expect(none.text()).not.toContain(HEADING);
    await none.view.unmount();
  });
});

describe("the recorder card's photos", () => {
  /** A recorder an app builds itself: Retry and Remove came later, so it has neither. */
  function hostRecorder(photos: PendingMeetingPhoto[]): MeetingRecorder {
    const nothing = async () => undefined;
    const recorder = {
      state: "paused",
      supported: true,
      recordingId: "rec",
      elapsedMilliseconds: 60_000,
      error: null,
      upload: null,
      uploads: {},
      recovered: [],
      live: null,
      tracks: [],
      start: nothing,
      pause: nothing,
      resume: nothing,
      stop: nothing,
      discard: nothing,
      importAudio: async () => "rec",
    } as unknown as Omit<
      MeetingRecorder,
      "finished" | "photos" | "takePhoto" | "retryPhoto" | "removePhoto"
    >;
    return { ...recorder, finished: [], photos, takePhoto: null };
  }

  async function cardText(photos: PendingMeetingPhoto[]) {
    const view = await renderComponent(<LiveRecorderCard recorder={hostRecorder(photos)} />);
    const text = (view.container.textContent ?? "").replace(/\s/gu, " ");
    await view.unmount();
    return text;
  }
  const here = (imageId: string, failed = false) =>
    phonePhoto(imageId, { recordingId: "rec", failed });

  test("counts the ones that failed, without saying they are on their way", async () => {
    expect(await cardText([here("a"), here("b")])).toContain("2 photos are waiting to upload.");
    expect(await cardText([here("a"), here("b", true)])).toContain(
      "2 photos haven't been uploaded.",
    );
    expect(await cardText([here("a", true)])).toContain("A photo hasn't been uploaded.");
    expect(await cardText([phonePhoto("a", { failed: true })])).not.toContain("photo");
  });
});
