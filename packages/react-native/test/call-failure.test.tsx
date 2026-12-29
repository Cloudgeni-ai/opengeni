import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, createElement, useEffect, useState, type ReactNode } from "react";
import type { OpenGeniClient } from "@opengeni/sdk";
import type { SessionRealtimeControllerSnapshot } from "@opengeni/sdk/realtime";
import type { NativeCallAdapter } from "../src/realtime/native-call";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * A call whose microphone is refused once voice has begun: the SDK ends it
 * with an `error` status rather than rejecting the start. The call screen must
 * then show the failure as its state (not "Connecting…") with a way out.
 */
registerDom();

const openedSettings: string[] = [];
const announced: string[] = [];
const host = (props: { children?: ReactNode; testID?: string }) =>
  createElement("div", { "data-testid": props.testID }, props.children);
mock.module("react-native", () => ({
  View: host,
  ScrollView: host,
  Text: (props: { children?: ReactNode }) => createElement("span", null, props.children),
  Pressable: (props: {
    accessibilityLabel?: string;
    onPress?(): void;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  }) =>
    createElement(
      "button",
      { "aria-label": props.accessibilityLabel, onClick: props.onPress },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    ),
  Modal: (props: { visible: boolean; children?: ReactNode }) =>
    props.visible ? host(props) : null,
  Alert: { alert() {} },
  AccessibilityInfo: { announceForAccessibility: (said: string) => void announced.push(said) },
  Linking: { openSettings: async () => void openedSettings.push("settings") },
  StyleSheet: { create: (value: unknown) => value, absoluteFill: {} },
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: 375, height: 667, fontScale: 1 }),
  Keyboard: { dismiss() {} },
  Animated: {
    Value: class {
      interpolate() {
        return this;
      }
    },
    View: host,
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
mock.module("../src/timeline/icon", () => ({ Icon: () => null }));
mock.module("../src/realtime/call-video-tile", () => ({ NativeCallVideoTile: () => null }));
mock.module("../src/timeline/thinking-orb", () => ({ ThinkingOrb: () => null }));
mock.module("@opengeni/react/session", () => ({
  useSessionEvents: () => ({ events: [], initialLoading: false }),
  useSession: () => ({ session: { title: "Test session", status: "idle" } }),
  useTurnQueue: () => ({ effectiveControl: { state: "active", settlement: null } }),
}));
type Voice = Pick<SessionRealtimeControllerSnapshot, "status" | "error" | "microphone"> & {
  voiceQuiet?: boolean;
};
let setVoice: (voice: Voice) => void = () => {};
let realtimeOptions: { canShowVoiceQuiet?: boolean } = {};
mock.module("../src/realtime/use-native-session-realtime", () => ({
  useNativeSessionRealtime: (options: { canShowVoiceQuiet?: boolean }) => {
    realtimeOptions = options;
    // Voice starts connecting and stays there until a test fails it.
    const [voice, set] = useState<Voice>({ status: "idle", error: null, microphone: "inactive" });
    setVoice = set;
    return {
      canStart: true,
      admissionBlocker: null,
      prepare: async () => {},
      prepareIncoming: async () => {},
      start: async () => set({ status: "starting", error: null, microphone: "acquiring" }),
      stop: async () => set({ status: "idle", error: null, microphone: "inactive" }),
      setInputMuted() {},
      hearVoiceAgain: () => set((current) => ({ ...current, voiceQuiet: false })),
      snapshot: { ...voice, inputMuted: false, diagnostic: null },
    };
  },
}));
const { NativeAgentCallProvider, useNativeAgentCall } = await import("../src/realtime/agent-call");

const client = {
  getWorkspaceRealtimeModelCatalog: async () => ({
    models: [{ id: "gpt-live-1-boulder-alpha", label: "Live", available: true }],
  }),
} as unknown as OpenGeniClient;
const ended: string[] = [];
const adapter: NativeCallAdapter = {
  subscribe: () => () => {},
  takePendingStartRequest: async () => null,
  startCall: async () => {},
  reportConnected() {},
  endCall: async (_id, reason) => void ended.push(reason ?? "ended"),
  setMuted: async () => {},
  setSpeaker: async () => {},
};
const text = () => document.body.textContent ?? "";
const press = async (label: string) => {
  const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!button) throw new Error(`No button "${label}"`);
  await act(async () => button.click());
};
const labels = () =>
  [...document.querySelectorAll("button")].map((button) => button.getAttribute("aria-label"));

let calls!: ReturnType<typeof useNativeAgentCall>;
async function startCall() {
  function Child() {
    calls = useNativeAgentCall();
    // As a chat does: its own call button returns to the call, not the pill.
    const { hidePillFor } = calls;
    const onCall = calls.sessionId === "s";
    useEffect(() => (onCall ? hidePillFor("s") : undefined), [hidePillFor, onCall]);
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
  return rendered;
}

describe("a call whose microphone fails", () => {
  afterEach(() => {
    openedSettings.length = 0;
    ended.length = 0;
  });

  test("shows the failure as its state with Open settings and Close", async () => {
    const rendered = await startCall();
    expect(text()).toContain("Connecting…");
    await act(async () =>
      setVoice({
        status: "error",
        error: "Microphone access is blocked. Allow it in site settings, then try again.",
        microphone: "permission_denied",
      }),
    );
    expect(ended).toEqual(["failed"]);
    expect(text()).toContain("Call failed");
    expect(text()).not.toContain("Connecting…");
    expect(text()).toContain(
      "Microphone access is off for this app. Allow it in Settings, then try again.",
    );
    expect(labels()).toEqual(["Back to chat", "Open settings", "Close"]);
    await press("Open settings");
    expect(openedSettings).toEqual(["settings"]);
    // Still there after visiting settings; Close then ends it.
    expect(text()).toContain("Call failed");
    await press("Close");
    expect(document.querySelector('[data-testid="opengeni-call"]')).toBeNull();
    expect(text()).not.toContain("Call failed");
    await rendered.unmount();
  });

  test("a failure while minimized shows on the pill", async () => {
    const rendered = await startCall();
    await press("Back to chat");
    // In the call's own chat the call button says it is on, and the pill hides.
    expect(calls.sessionId).toBe("s");
    expect(text()).toBe("");
    await act(async () =>
      setVoice({
        status: "error",
        error: "The microphone was disconnected.",
        microphone: "track_ended",
      }),
    );
    // The chat is no longer on a call, so its button is the ordinary one.
    expect(calls.sessionId).toBeNull();
    expect(text()).toContain("Call failed · Test session");
    // Pressing the button shows why, and Close ends it.
    await act(async () => calls.callSession("s"));
    expect(document.querySelector('[data-testid="opengeni-call"]')).not.toBeNull();
    expect(text()).toContain("Call failed");
    await press("Close");
    expect(text()).toBe("");
    // The next press starts a new call.
    await act(async () => calls.callSession("s"));
    expect(text()).toContain("Connecting…");
    expect(calls.sessionId).toBe("s");
    await rendered.unmount();
  });
});

describe("a voice muted because the person asked it to be quiet", () => {
  const live = { status: "active", error: null, microphone: "active" } as const;
  const line = "Voice muted, as you asked";

  test("is explained on the call screen, with a button that turns it on", async () => {
    const rendered = await startCall();
    expect(realtimeOptions.canShowVoiceQuiet).toBe(true);
    await act(async () => setVoice(live));
    expect(text()).not.toContain(line);
    announced.length = 0;
    await act(async () => setVoice({ ...live, voiceQuiet: true }));
    expect(text()).toContain(line);
    expect(announced).toEqual([line]);
    await press("Turn on");
    expect(text()).not.toContain(line);
    // A lost connection hears nothing they say, which matters more.
    await act(async () => setVoice({ ...live, status: "recovering", voiceQuiet: true }));
    expect(text()).toContain("Reconnecting");
    expect(text()).not.toContain(line);
    await rendered.unmount();
  });

  test("is explained beside the chat too, also where the chat hides the pill", async () => {
    const rendered = await startCall();
    await act(async () => setVoice(live));
    await press("Back to chat");
    let release!: () => void;
    await act(async () => {
      release = calls.hidePillFor("s");
    });
    expect(text()).not.toContain("Test session");
    announced.length = 0;
    await act(async () => setVoice({ ...live, voiceQuiet: true }));
    expect(text()).toContain(line);
    expect(announced).toEqual([line]);
    await press("Turn on");
    expect(text()).not.toContain(line);
    await act(async () => release());
    expect(text()).toContain("Test session");
    await rendered.unmount();
  });
});
