import { describe, expect, mock, setDefaultTimeout, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bun cannot parse react-native's Flow sources, so its host components are
 * stood in for by DOM elements. The meeting screen, its speaker sheet and the
 * recordings hooks are the real ones, over the meetings fixture with made-up
 * model names, so any trace of them is a leak.
 */
function host(tag: string) {
  return function Host(props: { children?: ReactNode; accessibilityLabel?: string }) {
    return createElement(tag, { "aria-label": props.accessibilityLabel }, props.children);
  };
}

type AlertButton = { text: string; style?: string; onPress?: () => void };
const alerts: { title: string; message?: string; buttons?: AlertButton[] }[] = [];

class AnimatedValue {
  setValue() {}
  stopAnimation() {}
  interpolate() {
    return this;
  }
}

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
  Switch: () => null,
  ScrollView: host("div"),
  Image: host("img"),
  Modal: host("div"),
  KeyboardAvoidingView: host("div"),
  RefreshControl: () => null,
  ActivityIndicator: () => null,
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
  TextInput(props: { accessibilityLabel?: string; onChangeText?: (value: string) => void }) {
    return createElement("input", {
      "aria-label": props.accessibilityLabel,
      onChange: (event: { target: { value: string } }) => props.onChangeText?.(event.target.value),
    });
  },
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Animated: {
    View: host("div"),
    Value: AnimatedValue,
    add: (value: unknown) => value,
    multiply: (value: unknown) => value,
    timing: () => ({
      start: (done?: (result: { finished: boolean }) => void) => done?.({ finished: true }),
    }),
    spring: () => ({ start: () => {} }),
    sequence: () => ({ start: () => {}, stop: () => {} }),
    loop: () => ({ start: () => {}, stop: () => {} }),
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
    alert: (title: string, message?: string, buttons?: AlertButton[]) =>
      void alerts.push({ title, ...(message ? { message } : {}), ...(buttons ? { buttons } : {}) }),
  },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => true,
    announceForAccessibility: () => {},
  },
  Linking: { openURL: async () => {}, openSettings: async () => {} },
  AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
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
// The full-screen picture viewer is not what these tests are about.
mock.module(new URL("../src/timeline/image-viewer.tsx", import.meta.url).pathname, () => ({
  NativeImageViewer: () => null,
}));
// Recording on the phone is not what these tests are about.
mock.module(new URL("../src/recordings/index.ts", import.meta.url).pathname, () => ({
  useNativeRecorderPlatform: () => ({}),
}));
// The screen needs a few timeline pieces, not the whole session timeline.
const timeline = {
  ...(await import("../src/timeline/sheet")),
  ...(await import("../src/timeline/controls")),
  ...(await import("../src/timeline/icon")),
  ...(await import("../src/timeline/theme")),
  ...(await import("../src/timeline/colors")),
};
mock.module(new URL("../src/timeline/index.ts", import.meta.url).pathname, () => timeline);

mock.module("expo-document-picker", () => ({ getDocumentAsync: async () => ({ canceled: true }) }));
mock.module("expo-file-system", () => ({ Directory: Object, File: Object, Paths: {} }));
let recorder: unknown = null;
const realRecorder = await import("../src/meetings/recorder");
mock.module(new URL("../src/meetings/recorder.tsx", import.meta.url).pathname, () => ({
  ...realRecorder,
  useMeetingRecorder: () => recorder,
}));

registerDom();
// Whole screens, many times over: a busy machine needs a generous limit.
setDefaultTimeout(60_000);

const { useMeetingView } = await import("../src/meetings/meeting-view");
const { MeetingsList } = await import("../src/meetings/meetings-list");
const { phoneRecorderErrorText, phoneUploadLine } = await import("../src/meetings/phone-text");
const { createOpenGeniText } = await import("@opengeni/react/messages");
const { FAILED_RECORDING_ID, LIVE_RECORDING_ID } =
  await import("../../react/src/testing/meetings-fixture");
const {
  createNamedModelsFixture,
  MODEL_NAMES,
  NAMES_A_MODEL,
  RAW_MODEL_ERROR,
  TRANSCRIPT_ERROR_CODES,
} = await import("../../react/test/named-models-fixture");

type Fixture = ReturnType<typeof createNamedModelsFixture>;
type View = ReturnType<typeof useMeetingView>;
let current: View | null = null;

function Screen(props: { fixture: Fixture; recordingId: string; showModels?: boolean }) {
  const view = useMeetingView({
    recordings: props.fixture.client,
    workspaceId: props.fixture.workspaceId,
    recordingId: props.recordingId,
    viewer: { subjectId: props.fixture.viewerSubjectId, name: "Ingrid Solberg" },
    ...(props.showModels === undefined ? {} : { showTranscriptionModels: props.showModels }),
  });
  current = view;
  return <>{view.content}</>;
}

async function settle(milliseconds: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
}

async function waitForText(container: HTMLElement, text: string, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (!(container.textContent ?? "").includes(text)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for "${text}": ${container.textContent}`);
    }
    await settle(40);
  }
}

/** The screen with its labels, its actions menu and any alert. */
function shown(container: HTMLElement): string {
  return [container.outerHTML, JSON.stringify(current?.actions), JSON.stringify(alerts)].join("\n");
}

const refusedUpload = {
  recordingId: LIVE_RECORDING_ID,
  created: true,
  pendingChunks: 0,
  pendingBytes: 0,
  uploading: false,
  retryingAfterError: null,
  failed: { code: "upstream_unavailable", message: RAW_MODEL_ERROR },
  finalized: false,
  discarded: false,
};

function recorderWith(overrides: Record<string, unknown>) {
  return {
    state: "idle",
    recordingId: null,
    title: null,
    elapsedMilliseconds: 0,
    tracks: [],
    upload: null,
    uploads: {},
    recovered: [],
    finished: [],
    error: null,
    live: null,
    photos: [],
    supported: true,
    levels: () => ({}),
    pause: () => {},
    resume: () => {},
    stop: async () => {},
    start: async () => {},
    importAudio: async () => ({ recordingId: "imported" }),
    ...overrides,
  };
}

describe("showTranscriptionModels: false", () => {
  test("a ready meeting shows its date and language instead of the model", async () => {
    recorder = null;
    const fixture = createNamedModelsFixture();
    const named = await renderComponent(<Screen fixture={fixture} recordingId={fixture.readyId} />);
    try {
      await waitForText(named.container, `${MODEL_NAMES.name} · English`);
    } finally {
      await named.unmount();
    }
    for (const unlisted of [false, true]) {
      const other = createNamedModelsFixture({ unlisted });
      const view = await renderComponent(
        <Screen fixture={other} recordingId={other.readyId} showModels={false} />,
      );
      try {
        await waitForText(view.container, " · English");
        await settle(200);
        expect(view.container.textContent).toMatch(/(?:Today|Yesterday), \d\d:\d\d · English/u);
        expect(shown(view.container)).not.toMatch(NAMES_A_MODEL);
      } finally {
        await view.unmount();
      }
    }
  });

  test("an imported transcript says so once, with its date", async () => {
    recorder = null;
    const fixture = createNamedModelsFixture({ imported: true });
    const view = await renderComponent(
      <Screen fixture={fixture} recordingId={fixture.readyId} showModels={false} />,
    );
    try {
      await waitForText(view.container, "Imported transcript · ");
      expect(view.container.textContent?.split("Imported transcript")).toHaveLength(2);
      expect(shown(view.container)).not.toMatch(NAMES_A_MODEL);
    } finally {
      await view.unmount();
    }
  });

  test("every failure says what to do without a model", async () => {
    recorder = null;
    for (const errorCode of TRANSCRIPT_ERROR_CODES) {
      for (const funding of ["workspace_key", "deployment"] as const) {
        const fixture = createNamedModelsFixture({ errorCode, funding });
        const view = await renderComponent(
          <Screen fixture={fixture} recordingId={FAILED_RECORDING_ID} showModels={false} />,
        );
        try {
          await waitForText(view.container, "Interview: platform engineer");
          await settle(300);
          expect(shown(view.container)).not.toMatch(NAMES_A_MODEL);
          expect(view.container.textContent).not.toMatch(/(?:another|this|that) model|a model/iu);
        } finally {
          await view.unmount();
        }
      }
    }
  });

  test("Transcribe again asks for the default model, and a refusal isn't quoted", async () => {
    recorder = null;
    const fixture = createNamedModelsFixture({ refuse: true });
    const view = await renderComponent(
      <Screen fixture={fixture} recordingId={fixture.readyId} showModels={false} />,
    );
    try {
      await waitForText(view.container, " · English");
      alerts.length = 0;
      await act(async () => current!.runAction("rerun"));
      await act(async () => alerts[0]!.buttons!.find((button) => button.onPress)!.onPress!());
      await settle(200);
      expect(fixture.requested).toEqual([{ transcription: { language: null } }]);
      expect(alerts).toHaveLength(2);
      expect(shown(view.container)).not.toMatch(NAMES_A_MODEL);
    } finally {
      await view.unmount();
    }
  });

  test("the recorder's errors name nothing, on the list and on the meeting", async () => {
    const errors = [
      { code: "upload_failed", message: RAW_MODEL_ERROR },
      { code: "capture_failed", message: RAW_MODEL_ERROR },
    ];
    for (const next of [
      recorderWith({}),
      ...errors.map((error) => recorderWith({ state: "failed", error })),
      recorderWith({ upload: refusedUpload, recordingId: LIVE_RECORDING_ID }),
      recorderWith({
        state: "recording",
        recordingId: LIVE_RECORDING_ID,
        tracks: [{ trackNumber: 0, source: "microphone", label: "Microphone", lost: null }],
        upload: refusedUpload,
      }),
    ]) {
      recorder = next;
      const fixture = createNamedModelsFixture();
      const list = await renderComponent(
        <MeetingsList
          client={{ requestJson: async () => ({ recordings: [] }) }}
          workspaceId="ws-1"
          onOpen={() => {}}
          showTranscriptionModels={false}
        />,
      );
      try {
        await waitForText(list.container, "No meetings yet.");
        expect(shown(list.container)).not.toMatch(NAMES_A_MODEL);
      } finally {
        await list.unmount();
      }
      const view = await renderComponent(
        <Screen fixture={fixture} recordingId={LIVE_RECORDING_ID} showModels={false} />,
      );
      try {
        await waitForText(view.container, "Platform standup");
        expect(shown(view.container)).not.toMatch(NAMES_A_MODEL);
      } finally {
        await view.unmount();
      }
    }
    recorder = null;
  });

  test("the phone's own lines quote the server only when told they may", () => {
    const msg = createOpenGeniText();
    const failed = recorderWith({ upload: refusedUpload }) as unknown as Parameters<
      typeof phoneUploadLine
    >[1];
    const error = { code: "capture_failed", message: RAW_MODEL_ERROR } as unknown as Parameters<
      typeof phoneRecorderErrorText
    >[1];
    expect(phoneUploadLine(msg, failed)).toBe(`Upload failed: ${RAW_MODEL_ERROR}`);
    expect(phoneUploadLine(msg, failed, false)).toBe(
      "Upload failed: The server refused the audio.",
    );
    expect(phoneRecorderErrorText(msg, error).body).toBe(RAW_MODEL_ERROR);
    expect(phoneRecorderErrorText(msg, error, false).body).not.toMatch(NAMES_A_MODEL);
  });
});
