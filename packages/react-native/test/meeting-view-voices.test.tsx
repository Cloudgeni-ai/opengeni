import { describe, expect, mock, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bun cannot parse react-native's Flow sources, so its host components are
 * stood in for by DOM elements. The meeting screen, its speaker sheet and the
 * recordings hooks are the real ones, over the shared meetings fixture.
 */
function host(tag: string) {
  return function Host(props: { children?: ReactNode; accessibilityLabel?: string }) {
    return createElement(tag, { "aria-label": props.accessibilityLabel }, props.children);
  };
}

type AlertButton = { text: string; style?: string; onPress?: () => void };
const alerts: { title: string; message?: string; buttons?: AlertButton[] }[] = [];
const announced: string[] = [];

class AnimatedValue {
  setValue() {}
  stopAnimation() {}
  interpolate() {
    return this;
  }
}

// The camera and the upload are not what these tests are about: this stands in
// for the photos the phone still holds.
let phonePhotos: { imageId: string; recordingId: string }[] = [];
const removedPhotos: string[] = [];
mock.module(new URL("../src/meetings/meeting-photos.ts", import.meta.url).pathname, () => ({
  meetingPhotoQueue: () => ({
    photos: () => phonePhotos,
    subscribe: () => () => undefined,
    add: async () => {
      throw new Error("no camera in tests");
    },
    send: async () => true,
    retry: () => undefined,
    remove: (imageId: string) => void removedPhotos.push(imageId),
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
    announceForAccessibility: (text: string) => void announced.push(text),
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
// No storage on this machine: pictures are drawn from their links.
mock.module("expo-file-system", () => ({ Directory: class {}, File: class {}, Paths: {} }));
// The full-screen picture viewer is not what these tests are about.
mock.module(new URL("../src/timeline/image-viewer.tsx", import.meta.url).pathname, () => ({
  NativeImageViewer: () => null,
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
// The screen needs a few timeline pieces, not the whole session timeline.
const timeline = {
  ...(await import("../src/timeline/sheet")),
  ...(await import("../src/timeline/controls")),
  ...(await import("../src/timeline/icon")),
  ...(await import("../src/timeline/theme")),
  ...(await import("../src/timeline/colors")),
};
mock.module(new URL("../src/timeline/index.ts", import.meta.url).pathname, () => timeline);

registerDom();

const { useMeetingView } = await import("../src/meetings/meeting-view");
const { MeetingRecorderProvider } = await import("../src/meetings/recorder");
const { MeetingImageRow, meetingViewerImages } =
  await import("../src/meetings/meeting-view-images");
const { createMeetingsFixture, FAILED_RECORDING_ID } =
  await import("../../react/src/testing/meetings-fixture");

const INGRID = "8a7b6c5d-4e3f-4a1b-9c8d-7e6f5a4b3c2d";

function Screen(props: {
  fixture: ReturnType<typeof createMeetingsFixture>;
  recordings: object;
  voiceRecognition?: boolean;
}) {
  const view = useMeetingView({
    recordings: props.recordings,
    workspaceId: props.fixture.workspaceId,
    recordingId: props.fixture.readyId,
    viewer: { subjectId: props.fixture.viewerSubjectId, name: "Ingrid Solberg" },
    ...(props.voiceRecognition === undefined ? {} : { voiceRecognition: props.voiceRecognition }),
  });
  return <>{view.content}</>;
}

async function settle(milliseconds: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
}

async function waitFor(check: () => boolean, timeout = 4_000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await settle(40);
  }
}

async function renderMeeting(options: { voiceRecognition?: boolean; forgetMine?: boolean } = {}) {
  alerts.length = 0;
  announced.length = 0;
  const fixture = createMeetingsFixture();
  const remembered: { personId: string; consent: string }[] = [];
  const forgotten: string[] = [];
  const recordings = {
    ...fixture.client,
    rememberRecordingPersonVoice: async (
      workspaceId: string,
      personId: string,
      request: { consent: "self" | "attested" },
    ) => {
      remembered.push({ personId, consent: request.consent });
      return await fixture.client.rememberRecordingPersonVoice(workspaceId, personId, request);
    },
    forgetRecordingPersonVoice: async (workspaceId: string, personId: string) => {
      forgotten.push(personId);
      return await fixture.client.forgetRecordingPersonVoice(workspaceId, personId);
    },
  };
  if (options.forgetMine)
    await fixture.client.forgetRecordingPersonVoice(fixture.workspaceId, INGRID);
  const view = await renderComponent(
    <Screen
      fixture={fixture}
      recordings={recordings}
      {...(options.voiceRecognition === undefined
        ? {}
        : { voiceRecognition: options.voiceRecognition })}
    />,
  );
  const text = () => view.container.textContent ?? "";
  const sheet = () => view.container.querySelector('[aria-label="Name speaker"]');
  const sheetText = () => sheet()?.textContent ?? "";
  const buttonIn = (scope: Element | null, name: string) =>
    [...(scope?.querySelectorAll("button") ?? [])].find(
      (element) =>
        element.getAttribute("aria-label") === name || element.textContent?.trim() === name,
    );
  const button = (name: string) => buttonIn(view.container, name);
  const tap = async (name: string) => {
    await waitFor(() => button(name) !== undefined);
    await act(async () => button(name)!.click());
    await settle(20);
  };
  /** Tap a row of the open speaker sheet. */
  const choose = async (name: string) => {
    await waitFor(() => buttonIn(sheet(), name) !== undefined);
    await act(async () => buttonIn(sheet(), name)!.click());
    await settle(20);
  };
  await waitFor(() => button("Speaker 2, name this speaker") !== undefined);
  /** Open a speaker's sheet and wait for the people directory. */
  const openSpeaker = async (name: string) => {
    await tap(name);
    await waitFor(() => buttonIn(sheet(), "Tomas Eriksen") !== undefined);
  };
  return { view, text, sheet, sheetText, button, tap, choose, openSpeaker, remembered, forgotten };
}

function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  const props = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
  (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[props]!.onChange({
    target: input,
  });
}

describe("meeting screen voices", () => {
  test("naming yourself offers to remember your voice", async () => {
    const screen = await renderMeeting({ voiceRecognition: true, forgetMine: true });
    try {
      await screen.openSpeaker("Speaker 2, name this speaker");
      await screen.choose("It's me");
      await waitFor(() => screen.text().includes("Named you"));
      expect(screen.sheet()).toBeNull();
      expect(screen.text()).toContain("Later meetings will suggest your name when you speak.");
      expect(announced.at(-1)).toContain("Named you");
      await screen.tap("Remember my voice");
      await waitFor(() => screen.text().includes("Your voice will be remembered"));
      expect(screen.remembered).toEqual([{ personId: INGRID, consent: "self" }]);
    } finally {
      await screen.view.unmount();
    }
  });

  test("someone new is added to the people directory and asked about before remembering", async () => {
    const screen = await renderMeeting({ voiceRecognition: true });
    try {
      await screen.openSpeaker("Speaker 2, name this speaker");
      const input = screen.view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Speaker name"]',
      )!;
      await act(async () => typeInto(input, "Ola Nordmann"));
      await screen.choose("Use “Ola Nordmann”");
      await waitFor(() => screen.text().includes("Named Ola Nordmann"));
      // A new name joins the people directory, so the chip is a person now.
      expect(screen.button("Ola Nordmann, change who this is")).toBeDefined();
      await screen.tap("Remember voice…");
      // Someone outside the workspace: only with their agreement.
      const asked = alerts.at(-1)!;
      expect(asked.title).toBe("Remember Ola Nordmann's voice?");
      await act(async () =>
        asked.buttons!.find((choice) => choice.text === "They agreed. Remember")!.onPress!(),
      );
      await waitFor(() => screen.text().includes("Ola Nordmann's voice will be remembered"));
      expect(screen.remembered.map((entry) => entry.consent)).toEqual(["attested"]);
    } finally {
      await screen.view.unmount();
    }
  });

  test("a name suggested from a voice is confirmed or turned down, with Undo", async () => {
    const screen = await renderMeeting({ voiceRecognition: true });
    try {
      const suggested = "Lea Haugen, suggested from their voice. Confirm or correct";
      await waitFor(() => screen.button(suggested) !== undefined);
      await screen.tap(suggested);
      await waitFor(() => screen.text().includes("Is this Lea Haugen?"));
      expect(screen.text()).toContain("Sounds like them (86% match)");
      expect(screen.sheetText()).toContain("Yes, it's Lea Haugen");
      await screen.choose("No, leave unnamed");
      await waitFor(() => screen.text().includes("Suggestion dismissed"));
      expect(screen.button(suggested)).toBeUndefined();
      await screen.tap("Undo");
      await waitFor(() => screen.button("Lea Haugen, change who this is") !== undefined);
    } finally {
      await screen.view.unmount();
    }
  });

  test("a remembered voice can be forgotten from its speaker", async () => {
    const screen = await renderMeeting({ voiceRecognition: true });
    try {
      await screen.openSpeaker("Ingrid Solberg, change who this is");
      expect(screen.sheetText()).toContain("Remembered voice");
      // It's already me, so "It's me" isn't offered.
      expect(screen.sheetText()).not.toContain("It's me");
      await screen.choose("Forget my voice");
      await waitFor(() => screen.text().includes("Your voice is forgotten"));
      expect(screen.forgotten).toEqual([INGRID]);
    } finally {
      await screen.view.unmount();
    }
  });

  test("without voice recognition, naming says names aren't suggested later", async () => {
    const screen = await renderMeeting({ voiceRecognition: false });
    try {
      await screen.openSpeaker("Speaker 2, name this speaker");
      await screen.choose("Tomas Eriksen");
      await waitFor(() => screen.text().includes("Names aren't suggested in later meetings"));
      expect(screen.text()).not.toContain("Remember");
    } finally {
      await screen.view.unmount();
    }
  });

  test("without a known setting, naming offers nothing", async () => {
    const screen = await renderMeeting({ forgetMine: true });
    try {
      await screen.openSpeaker("Speaker 2, name this speaker");
      await screen.choose("It's me");
      await waitFor(() => screen.sheet() === null);
      await settle(100);
      expect(screen.text()).not.toContain("Named you");
      expect(screen.text()).not.toContain("Names aren't suggested");
    } finally {
      await screen.view.unmount();
    }
  });
});

describe("meeting screen with no speech", () => {
  test("a meeting where no speech was found offers Delete meeting right there", async () => {
    alerts.length = 0;
    const fixture = createMeetingsFixture({ silent: true });
    const view = await renderComponent(<Screen fixture={fixture} recordings={fixture.client} />);
    try {
      await waitFor(() =>
        (view.container.textContent ?? "").includes("No speech was found in this recording."),
      );
      const button = [...view.container.querySelectorAll("button")].find(
        (element) => element.getAttribute("aria-label") === "Delete meeting",
      );
      expect(button).toBeDefined();
      await act(async () => button!.click());
      expect(alerts.at(-1)?.title).toBe("Delete meeting?");
    } finally {
      await view.unmount();
    }
  });
});

/** The meeting's Delete, as the host's own menu runs it. */
function DeleteFromMenu(props: {
  fixture: ReturnType<typeof createMeetingsFixture>;
  recordings: object;
}) {
  const view = useMeetingView({
    recordings: props.recordings,
    workspaceId: props.fixture.workspaceId,
    recordingId: props.fixture.readyId,
    viewer: { subjectId: props.fixture.viewerSubjectId, name: "Ingrid Solberg" },
  });
  return view.recording ? (
    <button type="button" onClick={() => view.runAction("delete")}>
      Delete
    </button>
  ) : null;
}

describe("deleting a meeting", () => {
  async function deleteMeeting(photos: (readyId: string) => typeof phonePhotos) {
    alerts.length = 0;
    removedPhotos.length = 0;
    const fixture = createMeetingsFixture();
    phonePhotos = photos(fixture.readyId);
    const deleted: string[] = [];
    const recordings = {
      ...fixture.client,
      deleteRecording: async (_workspaceId: string, id: string) => void deleted.push(id),
    };
    const view = await renderComponent(
      // The recorder only holds the photos here, so its own client stays unused.
      <MeetingRecorderProvider
        client={{ requestJson: () => new Promise(() => {}) }}
        workspaceId={fixture.workspaceId}
      >
        <DeleteFromMenu fixture={fixture} recordings={recordings} />
      </MeetingRecorderProvider>,
    );
    const button = () => view.container.querySelector("button");
    try {
      await waitFor(() => button() !== null);
      await act(async () => button()!.click());
      const question = alerts.at(-1)!;
      // Nothing is deleted before the person confirms.
      expect(deleted).toEqual([]);
      expect(removedPhotos).toEqual([]);
      await act(async () => question.buttons!.at(-1)!.onPress!());
      await waitFor(() => deleted.length > 0);
      await settle(20);
      expect(deleted).toEqual([fixture.readyId]);
      return question.message;
    } finally {
      phonePhotos = [];
      await view.unmount();
    }
  }

  test("says so when photos this phone still holds go with it", async () => {
    const message = await deleteMeeting((readyId) => [
      { imageId: "photo-1", recordingId: readyId },
      { imageId: "photo-2", recordingId: "another-meeting" },
    ]);
    expect(message).toBe(
      "The audio, transcript, speaker names and photos that haven't been uploaded are deleted. This can't be undone.",
    );
    expect(removedPhotos).toEqual(["photo-1"]);
  });

  test("doesn't mention photos when the phone holds none of its photos", async () => {
    const message = await deleteMeeting(() => [
      { imageId: "photo-2", recordingId: "another-meeting" },
    ]);
    expect(message).toBe(
      "The audio, transcript and speaker names are deleted. This can't be undone.",
    );
    expect(removedPhotos).toEqual([]);
  });
});

/** The meeting's menu actions, by title. */
function Actions(props: {
  fixture: ReturnType<typeof createMeetingsFixture>;
  recordings: object;
  recordingId: string;
}) {
  const view = useMeetingView({
    recordings: props.recordings,
    workspaceId: props.fixture.workspaceId,
    recordingId: props.recordingId,
    viewer: { subjectId: props.fixture.viewerSubjectId, name: "Ingrid Solberg" },
  });
  return (
    <ul aria-label="Actions">
      {view.recording
        ? view.actions.map((action) => <li key={action.id}>{action.title}</li>)
        : null}
    </ul>
  );
}

describe("meeting screen actions", () => {
  async function actionsOf(recordingId: string, recordings?: object) {
    const fixture = createMeetingsFixture();
    const view = await renderComponent(
      <Actions
        fixture={fixture}
        recordings={recordings ?? fixture.client}
        recordingId={recordingId}
      />,
    );
    try {
      await waitFor(() => view.container.querySelectorAll("li").length > 0);
      // Its phase comes from the meeting and its models, read just after.
      await settle(100);
      return [...view.container.querySelectorAll("li")].map((item) => item.textContent);
    } finally {
      await view.unmount();
    }
  }

  test("a meeting with its audio offers Transcribe again", async () => {
    expect(await actionsOf(createMeetingsFixture().readyId)).toContain("Transcribe again");
  });

  test("a meeting whose audio was deleted doesn't offer Transcribe again", async () => {
    const actions = await actionsOf("7f8a9b0c-1d2e-4f3a-8b4c-5d6e7f8a9b0c");
    expect(actions).toContain("Delete meeting");
    expect(actions.some((title) => title?.startsWith("Transcribe"))).toBe(false);
  });

  test("a failed meeting whose audio was deleted doesn't offer Transcribe again", async () => {
    const fixture = createMeetingsFixture();
    const recordings = {
      ...fixture.client,
      getRecording: async (workspaceId: string, id: string) => ({
        ...(await fixture.client.getRecording(workspaceId, id)),
        audioDeletedAt: "2026-12-16T12:00:00.000Z",
        tracks: [],
      }),
    };
    // Without the deletion, the failed meeting offers it.
    expect(await actionsOf(FAILED_RECORDING_ID)).toContain("Transcribe again");
    const actions = await actionsOf(FAILED_RECORDING_ID, recordings);
    expect(actions).toContain("Delete meeting");
    expect(actions.some((title) => title?.startsWith("Transcribe"))).toBe(false);
  });
});

test("a meeting's image is read again when its link has run out or is refused", async () => {
  const fixture = createMeetingsFixture();
  const { images } = await fixture.client.listRecordingImages!("ws", fixture.readyId);
  const image = images[0]!;
  let reads = 0;
  const linkWith = (minutesLeft: number) =>
    meetingViewerImages(
      [
        {
          kind: "image",
          positionMilliseconds: 0,
          image: {
            ...image,
            url: "https://storage.example/old",
            urlExpiresAt: new Date(Date.now() + minutesLeft * 60_000).toISOString(),
          },
        },
      ],
      {
        label: () => "Image",
        pictureId: (imageId) => imageId,
        readImages: async () => {
          reads += 1;
          return [{ ...image, url: "https://storage.example/new" }];
        },
      },
    )[0]!.link!;
  expect(await linkWith(30)({ refresh: false })).toBe("https://storage.example/old");
  expect(reads).toBe(0);
  expect(await linkWith(-1)({ refresh: false })).toBe("https://storage.example/new");
  expect(await linkWith(30)({ refresh: true })).toBe("https://storage.example/new");
});

describe("a photo taken on this phone", () => {
  async function renderPhoto(failed: boolean) {
    alerts.length = 0;
    const asked: string[] = [];
    const view = await renderComponent(
      <MeetingImageRow
        pictureId="photo-1"
        entry={{
          kind: "photo",
          positionMilliseconds: 60_000,
          photo: {
            imageId: "photo-1",
            workspaceId: "ws",
            recordingId: "rec",
            positionMilliseconds: 60_000,
            capturedAt: "2026-12-08T09:01:00Z",
            mimeType: "image/jpeg",
            width: 4032,
            height: 3024,
            uri: "file:///photo-1.jpg",
            failed,
          },
        }}
        label="Photo at 1:00"
        onOpen={null}
        onRetry={(imageId) => void asked.push(`retry ${imageId}`)}
        onRemove={(imageId) => void asked.push(`remove ${imageId}`)}
      />,
    );
    const tap = async (name: string) =>
      await act(async () =>
        [...view.container.querySelectorAll("button")]
          .find((element) => element.textContent === name)!
          .click(),
      );
    return { view, asked, tap, text: () => view.container.textContent ?? "" };
  }

  test("on its way it says so and offers nothing to do", async () => {
    const { view, text } = await renderPhoto(false);
    expect(text()).toContain("Uploading…");
    expect(text()).not.toContain("Retry");
    expect(text()).not.toContain("Remove");
    await view.unmount();
  });

  test("a screen reader hears that it failed, and which photo each button is for", async () => {
    const { view } = await renderPhoto(true);
    const labels = [...view.container.querySelectorAll("[aria-label]")].map((element) =>
      element.getAttribute("aria-label"),
    );
    expect(labels).toContain("Photo at 1:00. Upload failed");
    expect(labels).toContain("Retry: Photo at 1:00");
    expect(labels).toContain("Remove: Photo at 1:00");
    await view.unmount();
  });

  test("a failed one can be sent again, or removed after asking", async () => {
    const { view, asked, tap, text } = await renderPhoto(true);
    expect(text()).toContain("Upload failed");
    expect(text()).not.toContain("Uploading");
    await tap("Retry");
    expect(asked).toEqual(["retry photo-1"]);
    await tap("Remove");
    // Nothing is deleted before the person confirms.
    expect(asked).toHaveLength(1);
    const question = alerts.at(-1)!;
    expect(question.title).toBe("Remove this photo?");
    expect(question.buttons!.map((button) => button.style)).toEqual(["cancel", "destructive"]);
    question.buttons![1]!.onPress!();
    expect(asked).toEqual(["retry photo-1", "remove photo-1"]);
    await view.unmount();
  });
});
