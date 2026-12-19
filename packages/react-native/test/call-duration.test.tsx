import { afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { act, createElement, useState, type ReactNode } from "react";
import type { OpenGeniClient } from "@opengeni/sdk";
import type { NativeCallAdapter } from "../src/realtime/native-call";
import { registerDom, renderComponent } from "../../react/test/render-hook";

registerDom();

const platform = { OS: "ios" };
const host = (props: { children?: ReactNode }) => createElement("div", null, props.children);
mock.module("react-native", () => ({
  View: host,
  ScrollView: host,
  Linking: { openSettings: async () => {} },
  Text: (props: { children?: ReactNode }) => createElement("span", null, props.children),
  Pressable: (props: { accessibilityLabel?: string; onPress?(): void; children?: unknown }) =>
    createElement(
      "button",
      { "aria-label": props.accessibilityLabel, onClick: props.onPress },
      typeof props.children === "function" ? null : (props.children as ReactNode),
    ),
  // Like React Native's Modal, a hidden one renders nothing: the call screen unmounts.
  Modal: (props: { visible: boolean; children?: ReactNode }) =>
    props.visible ? host(props) : null,
  Alert: { alert() {} },
  StyleSheet: { create: (value: unknown) => value, absoluteFill: {} },
  Platform: platform,
  useWindowDimensions: () => ({ width: 400, height: 800 }),
  Keyboard: { dismiss() {} },
  Animated: {
    Value: class {
      interpolate() {
        return this;
      }
    },
    View: host,
    // Slides finish at once: hiding the call screen unmounts it, as on device.
    timing: () => ({
      start(finish: (result: { finished: boolean }) => void) {
        finish({ finished: true });
      },
      stop() {},
    }),
  },
}));
mock.module("react-native-screens", () => ({ FullWindowOverlay: host }));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
mock.module("../src/timeline/theme", () => ({
  BAR_MAX_FONT_SCALE: 1.2,
  HEADING_MAX_FONT_SCALE: 2,
  useNativeTimelineTheme: () => ({ colors: {}, scheme: "light" }),
  fontStyle: () => ({}),
  useLabelLines: (lines = 1) => lines,
  useTextLayoutKey: () => "regular",
}));
mock.module("../src/timeline/icon", () => ({ Icon: () => null }));
mock.module("../src/realtime/call-video-tile", () => ({ NativeCallVideoTile: () => null }));
mock.module("../src/timeline/thinking-orb", () => ({ ThinkingOrb: () => null }));
mock.module("@opengeni/react/session", () => ({
  useSessionEvents: () => ({ events: [], initialLoading: false }),
  useSession: () => ({ session: { title: "Test session", status: "idle" } }),
  useTurnQueue: () => ({ effectiveControl: { state: "active", settlement: null } }),
}));
// Voice goes live as soon as it starts; a test can drop it into a reconnect and back.
type VoiceStatus = "idle" | "active" | "recovering";
let setVoiceStatus: (status: VoiceStatus) => void = () => {};
mock.module("../src/realtime/use-native-session-realtime", () => ({
  useNativeSessionRealtime: () => {
    const [status, setStatus] = useState<VoiceStatus>("idle");
    setVoiceStatus = setStatus;
    return {
      canStart: true,
      admissionBlocker: null,
      prepare: async () => {},
      prepareIncoming: async () => {},
      start: async () => setStatus("active"),
      stop: async () => setStatus("idle"),
      setInputMuted() {},
      snapshot: { status, inputMuted: false, diagnostic: null, error: null },
    };
  },
}));
const { NativeAgentCallProvider, useNativeAgentCall } = await import("../src/realtime/agent-call");

const client = {
  getWorkspaceRealtimeModelCatalog: async () => ({
    models: [{ id: "gpt-live-1-boulder-alpha", label: "Live", available: true }],
  }),
} as unknown as OpenGeniClient;
const adapter: NativeCallAdapter = {
  subscribe: () => () => {},
  takePendingStartRequest: async () => null,
  startCall: async () => {},
  reportConnected() {},
  endCall: async () => {},
  setMuted: async () => {},
  setSpeaker: async () => {},
};

const start = Date.parse("2026-11-27T12:00:00Z");
const at = (seconds: number) => setSystemTime(new Date(start + seconds * 1000));
const press = async (label: string) => {
  const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!button) throw new Error(`No button "${label}"`);
  await act(async () => button.click());
};
const text = () => document.body.textContent ?? "";

/** Renders the provider and starts a call at the current clock; voice goes live at once. */
async function startCall() {
  let calls!: ReturnType<typeof useNativeAgentCall>;
  function Child() {
    calls = useNativeAgentCall();
    return null;
  }
  const rendered = await renderComponent(
    createElement(
      NativeAgentCallProvider,
      {
        client,
        workspaceId: "w",
        codexConnected: true,
        callAdapter: adapter,
        webrtc: {
          createPeerConnection: () => {
            throw Error("mocked");
          },
          getUserMedia: async () => {
            throw Error("mocked");
          },
        },
      },
      createElement(Child),
    ),
  );
  await act(async () => calls.callSession("s"));
  return { expand: () => act(async () => calls.callSession("s")), unmount: rendered.unmount };
}

describe("call duration", () => {
  afterEach(() => {
    setSystemTime();
    platform.OS = "ios";
  });

  // iOS draws the call in a window layer, Android in a Modal; both unmount it when minimized.
  test.each(["ios", "android"])(
    "on %s, minimizing and expanding a call keeps the time running from the call's start",
    async (os) => {
      platform.OS = os;
      at(0);
      const call = await startCall();
      expect(text()).toContain("Listening · 0:00");

      // Minimize 49 seconds in: the pill shows the same running time.
      at(49);
      await press("Back to chat");
      expect(text()).not.toContain("Listening");
      expect(text()).toContain("On call · 0:49 · Test session");

      // Expand again later: the call screen continues from the call's start, not from 0:00.
      at(62);
      await call.expand();
      expect(text()).toContain("Listening · 1:02");

      // And again: no restart on any number of round trips.
      await press("Back to chat");
      at(125);
      await call.expand();
      expect(text()).toContain("Listening · 2:05");
      await call.unmount();
    },
  );

  test("the time ticks on while the call screen stays open", async () => {
    at(0);
    const call = await startCall();
    expect(text()).toContain("Listening · 0:00");
    at(5);
    // The next one-second tick picks up the clock.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 1100)));
    expect(text()).toMatch(/Listening · 0:0[56]/);
    await call.unmount();
  });

  test("a reconnect keeps the call's start time", async () => {
    at(0);
    const call = await startCall();
    at(30);
    await act(async () => setVoiceStatus("recovering"));
    expect(text()).toContain("Reconnecting");
    expect(text()).not.toContain("Listening");
    at(42);
    await act(async () => setVoiceStatus("active"));
    expect(text()).toContain("Listening · 0:42");
    await call.unmount();
  });
});
