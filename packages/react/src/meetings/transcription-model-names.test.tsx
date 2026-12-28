import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

/*
 * `showTranscriptionModels={false}`: no state of the meetings UI names a
 * transcription model or its provider, in text or in an attribute. The
 * fixture's names are made up, so any trace of them is a leak.
 */

// Whole pages, many times over: a busy machine needs a generous limit.
setDefaultTimeout(60_000);
// The DOM comes first: dialogs and menus portal only where a document existed at load.
const ownsDom = !GlobalRegistrator.isRegistered;
if (ownsDom) GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
window.matchMedia = ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Toaster, toast } = await import("sonner");

afterAll(() => {
  if (ownsDom) GlobalRegistrator.unregister();
});

const { MeetingsListPage } = await import("./meetings-list-page");
const { MeetingDetailPage } = await import("./meeting-detail-page");
const { MeetingDefaultsView } = await import("./meeting-settings");
const { RecorderPanel } = await import("./recorder-panel");
const { createMeetingRecorderStore, MeetingRecorderStoreProvider } =
  await import("./recorder-context");
const { PurchasePresentationProvider } = await import("../lib/purchase-presentation");
const { transcriptErrorText, versionSummary } = await import("../recordings");
const { FAILED_RECORDING_ID, LIVE_RECORDING_ID } = await import("../testing/meetings-fixture");
const {
  createNamedModelsFixture,
  MODEL_NAMES,
  NAMES_A_MODEL,
  RAW_MODEL_ERROR,
  TRANSCRIPT_ERROR_CODES,
} = await import("../../test/named-models-fixture");

type Fixture = ReturnType<typeof createNamedModelsFixture>;
type Recorder = NonNullable<Parameters<typeof RecorderPanel>[0]["recorder"]>;

async function settle(milliseconds = 40) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
}

async function waitFor(check: () => boolean, what: string, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}: ${document.body.textContent}`);
    }
    await settle();
  }
}

const plain = (text: string | null) => (text ?? "").replace(/[\u00a0\u202f]/gu, " ");

/** Everything a person or their screen reader could meet, portals and toasts included. */
function shown(): string {
  const fields = [...document.querySelectorAll("input, textarea, select")].map(
    (field) => (field as HTMLInputElement).value,
  );
  return [document.documentElement.outerHTML, document.title, ...fields].join("\n");
}

function namesShown(): string | null {
  const html = shown();
  const at = html.search(NAMES_A_MODEL);
  return at < 0 ? null : html.slice(Math.max(0, at - 80), at + 80);
}

async function show(node: React.ReactNode, recorder: Recorder | null = null) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const store = createMeetingRecorderStore();
  if (recorder) store.set(recorder, "workspace");
  await act(async () => {
    root.render(
      <MeetingRecorderStoreProvider value={store}>
        {node}
        <Toaster />
      </MeetingRecorderStoreProvider>,
    );
  });
  return {
    /** The words on the page, with the no-break spaces of dates as plain ones. */
    text: () => plain(document.body.textContent),
    has: async (text: string) =>
      await waitFor(() => (document.body.textContent ?? "").includes(text), `"${text}"`),
    press: async (label: string) => {
      const find = () =>
        [...document.querySelectorAll<HTMLElement>("button, [role=menuitem]")]
          .filter((element) => element.textContent?.trim() === label)
          .at(-1);
      await waitFor(() => Boolean(find()), `the ${label} button`);
      await act(async () => find()!.click());
      await settle();
    },
    close: async () => {
      await act(async () => {
        toast.dismiss();
        root.unmount();
      });
      container.remove();
      document.body.replaceChildren();
    },
  };
}

function meetingPage(
  fixture: Fixture,
  recordingId: string,
  props: Partial<Parameters<typeof MeetingDetailPage>[0]> = {},
) {
  return (
    <MeetingDetailPage
      workspaceId={fixture.workspaceId}
      recordingId={recordingId}
      viewerSubjectId={fixture.viewerSubjectId}
      recordings={fixture.client}
      onBack={() => {}}
      showTranscriptionModels={false}
      {...props}
    />
  );
}

function recorderWith(overrides: Partial<Recorder>): Recorder {
  return {
    state: "idle",
    recordingId: null,
    title: null,
    elapsedMilliseconds: 0,
    tracks: [],
    upload: null,
    error: null,
    live: null,
    supported: true,
    systemAudioSupported: false,
    systemAudioKind: null,
    recovered: [],
    uploads: {},
    retryUpload: () => true,
    start: async () => {},
    pause: () => {},
    resume: () => {},
    stop: async () => {},
    discard: async () => {},
    rename: async () => {},
    reconnectTrack: async () => {},
    levels: () => ({}),
    ...overrides,
  } as unknown as Recorder;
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
} as unknown as NonNullable<Recorder["upload"]>;

describe("showTranscriptionModels={false}", () => {
  test("the fixture's names do show without it", async () => {
    const fixture = createNamedModelsFixture();
    const view = await show(
      meetingPage(fixture, fixture.readyId, { showTranscriptionModels: true }),
    );
    try {
      await view.has("Version 1 · Zephyr Nine");
      expect(namesShown()).not.toBeNull();
    } finally {
      await view.close();
    }
  });

  test("a ready meeting's versions read by number, date and language", async () => {
    const fixture = createNamedModelsFixture({
      newer: { state: "complete", createdAt: "2026-01-05T10:00:00Z", completedAt: null },
    });
    const view = await show(meetingPage(fixture, fixture.readyId));
    try {
      await view.has("Version 1 · ");
      expect(view.text()).toMatch(/Version 2 · [^·]*5 Jan[^·]* · English/u);
      expect(view.text()).toMatch(/Version 1 · (?:Today|Yesterday), \d\d:\d\d · English/u);
      expect(namesShown()).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("a version whose model isn't in the list never falls back to its id", async () => {
    const fixture = createNamedModelsFixture({ unlisted: true });
    const view = await show(meetingPage(fixture, fixture.readyId));
    try {
      await view.has("Version 1 · ");
      expect(namesShown()).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("an imported transcript still says so, with its date", async () => {
    const fixture = createNamedModelsFixture({ imported: true });
    const view = await show(meetingPage(fixture, fixture.readyId));
    try {
      await view.has("Version 1 · Imported transcript · ");
      expect(namesShown()).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("transcribing again says so without a model", async () => {
    const fixture = createNamedModelsFixture({ newer: { state: "processing", completedAt: null } });
    const view = await show(meetingPage(fixture, fixture.readyId));
    try {
      await view.has("Transcribing again. The new version replaces this one when it's ready.");
      expect(namesShown()).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("Transcribe again asks for the default model and offers no other", async () => {
    const fixture = createNamedModelsFixture();
    const view = await show(meetingPage(fixture, fixture.readyId));
    try {
      await view.has("Version 1 · ");
      await view.press("Transcribe again");
      await view.has("Makes a new transcript from the audio.");
      expect(view.text()).toContain("About $");
      const labels = [...document.querySelectorAll("label")].map((label) => label.textContent);
      expect(labels.some((label) => label?.startsWith("Model"))).toBe(false);
      expect(labels.some((label) => label?.startsWith("Language"))).toBe(true);
      expect(namesShown()).toBeNull();
      await view.press("Transcribe");
      await waitFor(() => fixture.requested.length === 1, "the request");
      const sent = fixture.requested[0] as { transcription: Record<string, unknown> };
      expect(sent.transcription.language).toBeNull();
      expect("providerId" in sent.transcription || "model" in sent.transcription).toBe(false);
      await view.has("Transcribing again. The new version");
      expect(namesShown()).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("a refusal to transcribe again keeps the server's words out", async () => {
    const fixture = createNamedModelsFixture({ refuse: true });
    const view = await show(meetingPage(fixture, fixture.readyId));
    try {
      await view.has("Version 1 · ");
      await view.press("Transcribe again");
      await view.press("Transcribe");
      await view.has("Try again in a moment. If it keeps happening, ask an admin.");
      expect(namesShown()).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("when nothing can transcribe, the dialog says who can fix it", async () => {
    for (const [options, text] of [
      [{ funding: "workspace_key" }, "An admin can connect it in Organization settings"],
      [{ funding: "deployment" }, "Ask whoever runs this deployment"],
      [{ unavailableReason: "region_restricted" }, "Not supported in EU"],
    ] as const) {
      const fixture = createNamedModelsFixture({ ...options, available: false });
      const view = await show(meetingPage(fixture, fixture.readyId));
      try {
        await view.has("Version 1 · ");
        await view.press("Transcribe again");
        await view.has(text);
        const run = [...document.querySelectorAll("button")].find(
          (button) => button.textContent?.trim() === "Transcribe",
        );
        expect(run?.disabled).toBe(true);
        expect(namesShown()).toBeNull();
      } finally {
        await view.close();
      }
    }
  });

  test("every failure names nothing and never sends the reader to another model", async () => {
    for (const errorCode of TRANSCRIPT_ERROR_CODES) {
      for (const funding of ["workspace_key", "deployment"] as const) {
        const fixture = createNamedModelsFixture({ errorCode, funding, subscription: true });
        const view = await show(
          meetingPage(fixture, FAILED_RECORDING_ID, {
            onConnectModels: () => {},
            onOpenBilling: () => {},
          }),
        );
        try {
          const interrupted =
            errorCode === "capture_interrupted" || errorCode === "no_audio_received";
          await view.has(interrupted ? "The recording was interrupted" : "The transcript failed");
          // The models arrive after the meeting: read the notice once they have.
          await settle(300);
          expect(namesShown()).toBeNull();
          expect(view.text()).not.toMatch(/(?:another|different|this|that) model|a model/iu);
          // With no audio on the server there is nothing to transcribe again.
          expect(view.text().includes("Transcribe again")).toBe(errorCode !== "no_audio_received");
        } finally {
          await view.close();
        }
      }
    }
  });

  test("a newer version that failed names nothing either", async () => {
    for (const errorCode of ["missing_provider_key", "insufficient_credits", "timed_out"]) {
      const fixture = createNamedModelsFixture({
        errorCode,
        subscription: true,
        newer: { state: "failed", completedAt: null },
      });
      const view = await show(meetingPage(fixture, fixture.readyId));
      try {
        await view.has("Transcribing again failed");
        await settle(300);
        expect(namesShown()).toBeNull();
      } finally {
        await view.close();
      }
    }
  });

  test("a refused upload says so without the server's words", async () => {
    const fixture = createNamedModelsFixture();
    const view = await show(
      meetingPage(fixture, LIVE_RECORDING_ID),
      recorderWith({ uploads: { [LIVE_RECORDING_ID]: refusedUpload } }),
    );
    try {
      await view.has("The upload didn't finish");
      expect(view.text()).toContain("The server refused the audio.");
      expect(namesShown()).toBeNull();
    } finally {
      await view.close();
    }
  });

  test("the list, its recorder and their errors name nothing", async () => {
    const track = { trackNumber: 0, source: "microphone", label: "Microphone", lost: null };
    const live = [
      {
        trackNumber: 0,
        state: "unavailable",
        segments: [],
        partial: "",
        error: { code: "auth_error", message: RAW_MODEL_ERROR },
      },
    ];
    const recorders = [
      recorderWith({}),
      recorderWith({ upload: refusedUpload, recordingId: LIVE_RECORDING_ID }),
      recorderWith({
        state: "failed",
        error: { code: "upload_failed", message: RAW_MODEL_ERROR } as never,
      }),
      recorderWith({
        state: "failed",
        error: { code: "capture_failed", message: RAW_MODEL_ERROR } as never,
      }),
      recorderWith({
        state: "recording",
        recordingId: LIVE_RECORDING_ID,
        tracks: [track] as never,
        live: live as never,
        upload: { ...refusedUpload },
      }),
    ];
    for (const recorder of recorders) {
      const fixture = createNamedModelsFixture();
      const view = await show(
        <MeetingsListPage
          workspaceId={fixture.workspaceId}
          recordings={fixture.client}
          meetingHref={(id) => `/meetings/${id}`}
          onOpen={() => {}}
          showTranscriptionModels={false}
        />,
        recorder,
      );
      try {
        await view.has("Interview: platform engineer");
        await settle(200);
        expect(namesShown()).toBeNull();
      } finally {
        await view.close();
      }
      const alone = await show(
        <RecorderPanel recorder={recorder} showTranscriptionModels={false} />,
        recorder,
      );
      try {
        expect(namesShown()).toBeNull();
      } finally {
        await alone.close();
      }
    }
  });

  test("the settings leave out the model and its provider", async () => {
    for (const available of [true, false]) {
      for (const canManage of [true, false]) {
        for (const onConnectModels of [undefined, () => {}]) {
          const fixture = createNamedModelsFixture({ available });
          const view = await show(
            <MeetingDefaultsView
              workspaceId={fixture.workspaceId}
              recordings={fixture.client}
              settings={{
                transcription: { providerId: MODEL_NAMES.providerId, model: MODEL_NAMES.model },
              }}
              personal={false}
              canManage={canManage}
              viewer={{ subjectId: fixture.viewerSubjectId, name: "Ingrid Solberg" }}
              onConnectModels={onConnectModels}
              onSave={async () => true}
              showTranscriptionModels={false}
            />,
          );
          try {
            await view.has("Live transcript");
            await settle(200);
            expect(namesShown()).toBeNull();
            expect(view.text()).not.toContain("Transcription model");
            if (!available) {
              expect(view.text()).toContain(
                onConnectModels
                  ? "Connect a transcription provider"
                  : "An organization admin needs to connect a transcription provider",
              );
            }
          } finally {
            await view.close();
          }
        }
      }
    }
  });
});

describe("name-free words", () => {
  const model = {
    modelName: MODEL_NAMES.name,
    providerName: MODEL_NAMES.providerName,
    funding: "workspace_key",
  };

  test("every failure has its own plain text, with and without purchase prompts", () => {
    for (const code of TRANSCRIPT_ERROR_CODES) {
      for (const funding of ["workspace_key", "workspace_subscription", "deployment"]) {
        for (const purchases of [true, false]) {
          const text = transcriptErrorText(
            code,
            undefined,
            { ...model, funding },
            purchases,
            false,
          );
          expect(text).not.toMatch(NAMES_A_MODEL);
          expect(text).not.toMatch(/(?:another|different|this|that) model|a model/iu);
          expect(text.length).toBeGreaterThan(10);
          if (!purchases) expect(text).not.toContain("Add credits");
        }
      }
    }
  });

  test("versionSummary gives a date instead of a name or id", () => {
    const version = {
      providerId: MODEL_NAMES.providerId,
      model: MODEL_NAMES.model,
      languages: ["en"],
      createdAt: "2025-03-04T09:00:00Z",
      completedAt: "2025-03-04T09:05:00Z",
    } as Parameters<typeof versionSummary>[0];
    expect(versionSummary(version, null)).toEqual([MODEL_NAMES.model, "English"]);
    const later = { ...version, completedAt: "2025-03-04T11:05:00Z" };
    const [date, language] = versionSummary(version, MODEL_NAMES.name, undefined, undefined, false);
    expect(plain(date ?? "")).toContain("4 Mar 2025");
    expect(language).toBe("English");
    expect(versionSummary(later, null, undefined, undefined, false)[0]).not.toBe(date);
  });
});

test("without credits to buy, the hidden texts don't offer them", async () => {
  const fixture = createNamedModelsFixture({
    errorCode: "insufficient_credits",
    creditsOnly: true,
  });
  const view = await show(
    <PurchasePresentationProvider showPurchasePrompts={false}>
      {meetingPage(fixture, FAILED_RECORDING_ID, { onOpenBilling: () => {} })}
    </PurchasePresentationProvider>,
  );
  try {
    await view.has(
      "There aren't enough credits to transcribe this meeting. Ask an admin about it.",
    );
    expect(view.text()).not.toContain("Add credits");
    expect(namesShown()).toBeNull();
  } finally {
    await view.close();
  }
});
