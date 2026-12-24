import { describe, expect, mock, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * The meetings list's empty and error states, with and without the host's own.
 * Bun cannot parse react-native's Flow sources, so its host components are
 * stood in for by DOM elements; the list and the recordings hooks are the real
 * ones, over a client whose list answers or fails as each test says.
 */
function host(tag: string) {
  return function Host(props: { children?: ReactNode }) {
    return createElement(tag, {}, props.children);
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

// Photos from the camera are not what these tests are about.
mock.module(new URL("../src/meetings/meeting-photos.ts", import.meta.url).pathname, () => ({
  meetingPhotoQueue: () => ({
    photos: () => [],
    subscribe: () => () => undefined,
    add: async () => {
      throw new Error("no camera in tests");
    },
    send: async () => true,
    retry: () => undefined,
    remove: () => undefined,
  }),
  meetingPhotoSender: () => null,
  forgetMeetingPhotos: () => undefined,
  takeMeetingPhoto: async () => ({ kind: "cancelled" }),
}));
mock.module("react-native", () => ({
  View: host("div"),
  Text: host("span"),
  ScrollView: host("div"),
  Modal: host("div"),
  KeyboardAvoidingView: host("div"),
  RefreshControl: () => null,
  ActivityIndicator: () => createElement("progress"),
  Switch: () => null,
  Pressable(props: { children?: ReactNode | ((state: { pressed: boolean }) => ReactNode) }) {
    return createElement(
      "button",
      { type: "button" },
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
  Alert: { alert: () => {} },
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
mock.module(new URL("../src/recordings/index.ts", import.meta.url).pathname, () => ({
  useNativeRecorderPlatform: () => ({}),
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
