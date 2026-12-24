import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { electronStub, FakeBrowserWindow, FakeWebContents } from "./electron-stub";

mock.module("electron", () => electronStub);

import { DESKTOP_IPC, type DesktopMeetingRequest } from "../src/contract";
import {
  CANNOT_RECORD_AFTER_MS,
  ENDED_AFTER_MS,
  identifyCallApp,
  isOwnApp,
  joinPrompt,
  MeetingDetection,
  MeetingDetectionStore,
  MeetingPrompter,
  type MeetingDetectionOptions,
  ownAppRoot,
  parseWatchLine,
  PROMPT_AFTER_MS,
  promptRequest,
  promptText,
  recordedMilliseconds,
  recordingMeeting,
  REQUEST_WAIT_MS,
  STOP_UNANSWERED_MS,
  type MeetingPage,
  type MeetingPrompt,
  type MeetingPromptOutcome,
  type MicrophoneUser,
  type OwnApp,
} from "../src/main/meeting-detection";
import { MEETING_CARD_HTML, MEETING_CARD_MARGIN } from "../src/main/meeting-detection/card-page";
import { handleMeetingDetectionIpc } from "../src/main/meeting-detection/ipc";
import { ENGLISH_MEETING_WORDS } from "../src/main/meeting-detection/words";

// These import Electron, which the stub stands in for.
const { cardAnswer, cardBounds, MeetingPromptCard, MEETING_CARD_TIMEOUT_MS } =
  await import("../src/main/meeting-detection/card");
const { meetingDetectionFileLog } = await import("../src/main/meeting-detection/electron");
const { meetingDetectionBridge } = await import("../src/preload/meeting-detection");

/** Wait until `check` holds, failing after a generous deadline rather than a fixed sleep. */
async function eventually(check: () => boolean, deadlineMs = 5_000): Promise<void> {
  const until = Date.now() + deadlineMs;
  while (!check()) {
    if (Date.now() > until) throw new Error("Timed out waiting for the condition.");
    await Bun.sleep(5);
  }
}

function user(partial: Partial<MicrophoneUser> & { name: string }): MicrophoneUser {
  return { pid: 100, path: null, bundleId: null, owners: [], ...partial };
}

const own: OwnApp = {
  pid: 1,
  bundlePrefix: "com.example.desktop",
  root: "/Applications/Example.app/",
  platform: "darwin",
};

const zoom = user({ pid: 200, name: "zoom.us", bundleId: "us.zoom.xos" });
const chrome = user({
  pid: 300,
  name: "Google Chrome Helper",
  bundleId: "com.google.Chrome.helper",
});

describe("identifyCallApp", () => {
  test("names call apps by bundle id, path, name or owner", () => {
    expect(identifyCallApp(zoom)?.id).toBe("zoom");
    expect(identifyCallApp(chrome)).toMatchObject({ id: "chrome", browser: true });
    expect(
      identifyCallApp(
        user({ name: "Slack Helper", path: "/Applications/Slack.app/Contents/Frameworks/x" }),
      )?.id,
    ).toBe("slack");
    expect(identifyCallApp(user({ name: "ms-teams.exe" }))?.title).toBe("Teams meeting");
    expect(
      identifyCallApp(user({ name: "renderer", owners: ["C:\\Program Files\\Zoom\\Zoom.exe"] }))
        ?.id,
    ).toBe("zoom");
  });

  test("leaves other microphone users alone", () => {
    expect(identifyCallApp(user({ name: "Voice Memos", bundleId: "com.apple.VoiceMemos" }))).toBe(
      null,
    );
    expect(identifyCallApp(user({ name: "obs" }))).toBe(null);
  });
});

describe("own app", () => {
  test("finds the app's root folder", () => {
    expect(ownAppRoot("/Applications/Example.app/Contents/MacOS/Example", "darwin")).toBe(
      "/Applications/Example.app/",
    );
    expect(ownAppRoot("C:\\Apps\\Example\\Example.exe", "win32")).toBe("C:\\Apps\\Example\\");
    expect(ownAppRoot("/opt/Example/example", "linux")).toBe("/opt/Example/");
  });

  test("its own processes and helpers never count", () => {
    expect(isOwnApp(user({ pid: 1, name: "Example" }), own)).toBe(true);
    expect(isOwnApp(user({ name: "x", bundleId: "com.example.desktop.helper" }), own)).toBe(true);
    expect(
      isOwnApp(user({ name: "x", path: "/Applications/Example.app/Contents/Frameworks/h" }), own),
    ).toBe(true);
    expect(isOwnApp(zoom, own)).toBe(false);
    // Only the nearest owner: further up is a shell or the desktop.
    expect(
      isOwnApp(user({ name: "x", owners: ["/bin/zsh", "/Applications/Example.app/"] }), own),
    ).toBe(false);
  });
});

describe("parseWatchLine", () => {
  test("reads microphone users and errors", () => {
    expect(
      parseWatchLine(
        '{"event":"microphone","users":[{"pid":5,"name":"zoom.us","bundleId":"us.zoom.xos","owners":["/a"]},{"pid":"bad"}]}',
      ),
    ).toEqual({
      kind: "users",
      users: [{ pid: 5, name: "zoom.us", path: null, bundleId: "us.zoom.xos", owners: ["/a"] }],
    });
    expect(parseWatchLine('{"event":"error","code":"sound_server_unavailable"}')).toEqual({
      kind: "error",
      code: "sound_server_unavailable",
      message: "",
    });
    expect(parseWatchLine("not json")).toBe(null);
    expect(parseWatchLine('{"event":"other"}')).toBe(null);
  });
});

function prompter() {
  const shown: MeetingPrompt[] = [];
  const closed: MeetingPrompt[] = [];
  const auto = { on: false, started: [] as string[], stopped: [] as string[] };
  const subject = new MeetingPrompter(
    own,
    (prompt) => {
      shown.push(prompt);
      return { close: () => closed.push(prompt) };
    },
    {
      enabled: () => auto.on,
      start: (app) => auto.started.push(app.id),
      stop: (app) => auto.stopped.push(app.id),
    },
  );
  return { subject, shown, closed, auto };
}

describe("MeetingPrompter", () => {
  test("recording without asking records a call app's call and stops it when it ends", () => {
    const { subject, shown, closed, auto } = prompter();
    auto.on = true;
    subject.observe([zoom], 0);
    subject.evaluate(PROMPT_AFTER_MS);
    expect(auto.started).toEqual(["zoom"]);
    expect(shown).toEqual([]);
    // A browser joining before the page records joins that recording, unasked.
    subject.observe([zoom, chrome], PROMPT_AFTER_MS + 500);
    subject.evaluate(PROMPT_AFTER_MS * 3);
    expect(shown).toEqual([]);
    // Once the page records, the card says so; until then it claims nothing.
    subject.setRecording(true, PROMPT_AFTER_MS * 3 + 100);
    expect(shown.map((prompt) => [prompt.kind, prompt.app.id])).toEqual([["recording", "zoom"]]);
    subject.observe([], 20_000);
    subject.evaluate(20_000 + ENDED_AFTER_MS);
    expect(auto.stopped).toEqual(["chrome"]);
    expect(shown.map((prompt) => prompt.kind)).toEqual(["recording"]);
    expect(closed.map((prompt) => prompt.kind)).toEqual(["recording"]);
    subject.setRecording(false, 30_000);
    expect(auto.started).toEqual(["zoom"]);
  });

  test("a meeting in a browser still asks, and a recording started by hand asks to stop", () => {
    const { subject, shown, auto } = prompter();
    auto.on = true;
    subject.observe([chrome], 0);
    subject.evaluate(PROMPT_AFTER_MS);
    expect(shown.map((prompt) => prompt.kind)).toEqual(["record"]);
    subject.setRecording(true, PROMPT_AFTER_MS + 100);
    subject.observe([], 10_000);
    subject.evaluate(10_000 + ENDED_AFTER_MS);
    expect(shown.map((prompt) => prompt.kind)).toEqual(["record", "stop"]);
    expect(auto).toMatchObject({ started: [], stopped: [] });
  });

  test("a start without asking that never began recording doesn't make a later one automatic", () => {
    const { subject, shown, auto } = prompter();
    auto.on = true;
    subject.observe([zoom], 0);
    subject.evaluate(PROMPT_AFTER_MS);
    expect(auto.started).toEqual(["zoom"]);
    // Much later the person starts recording by hand during the same call.
    subject.setRecording(true, PROMPT_AFTER_MS + 120_000);
    expect(shown).toEqual([]);
    subject.observe([], 200_000);
    subject.evaluate(200_000 + ENDED_AFTER_MS);
    expect(auto.stopped).toEqual([]);
    expect(shown.at(-1)?.kind).toBe("stop");
  });

  test("asks once a call has held the microphone a few seconds", () => {
    const { subject, shown } = prompter();
    subject.observe([zoom], 0);
    subject.evaluate(PROMPT_AFTER_MS - 1);
    expect(shown).toEqual([]);
    subject.evaluate(PROMPT_AFTER_MS);
    expect(shown.map((prompt) => [prompt.kind, prompt.app.id])).toEqual([["record", "zoom"]]);
    // Once per call, even with the microphone muted and back.
    subject.observe([], PROMPT_AFTER_MS + 1_000);
    subject.observe([zoom], PROMPT_AFTER_MS + 2_000);
    subject.evaluate(PROMPT_AFTER_MS * 3);
    expect(shown).toHaveLength(1);
  });

  test("a short microphone use and the app itself are not calls", () => {
    const { subject, shown } = prompter();
    subject.observe([zoom, user({ pid: 1, name: "Example" })], 0);
    subject.observe([], 1_000);
    subject.evaluate(PROMPT_AFTER_MS + ENDED_AFTER_MS);
    expect(shown).toEqual([]);
    expect(subject.activeCalls()).toEqual([]);
  });

  test("doesn't ask while recording, and offers to stop when the recorded call ends", () => {
    const { subject, shown, closed } = prompter();
    subject.observe([zoom], 0);
    subject.evaluate(PROMPT_AFTER_MS);
    subject.setRecording(true, PROMPT_AFTER_MS + 100);
    // The record prompt no longer applies.
    expect(closed.map((prompt) => prompt.kind)).toEqual(["record"]);
    // A browser joining during the recording isn't asked about.
    subject.observe([zoom, chrome], 5_000);
    subject.evaluate(10_000);
    expect(shown).toHaveLength(1);
    // Zoom ends; Chrome still holds the microphone, so the recording goes on.
    subject.observe([chrome], 11_000);
    subject.evaluate(11_000 + ENDED_AFTER_MS);
    expect(shown).toHaveLength(1);
    subject.observe([], 20_000);
    subject.evaluate(20_000 + ENDED_AFTER_MS - 1);
    expect(shown).toHaveLength(1);
    subject.evaluate(20_000 + ENDED_AFTER_MS);
    expect(shown.at(-1)).toMatchObject({ kind: "stop", app: { id: "chrome" } });
  });

  test("a call already going on when recording starts isn't offered after it", () => {
    const { subject, shown } = prompter();
    subject.setRecording(true, 0);
    subject.observe([zoom], 1_000);
    subject.setRecording(false, 2_000);
    subject.evaluate(10_000);
    expect(shown).toEqual([]);
  });

  test("turned off, it forgets calls and closes its prompt", () => {
    const { subject, shown, closed } = prompter();
    subject.observe([zoom], 0);
    subject.evaluate(PROMPT_AFTER_MS);
    subject.setEnabled(false, PROMPT_AFTER_MS + 1);
    expect(closed).toHaveLength(1);
    subject.observe([chrome], PROMPT_AFTER_MS + 2);
    subject.evaluate(PROMPT_AFTER_MS * 4);
    expect(shown).toHaveLength(1);
  });
});

describe("prompt words", () => {
  const record: MeetingPrompt = { kind: "record", app: identifyCallApp(zoom)! };
  const browser: MeetingPrompt = { kind: "record", app: identifyCallApp(chrome)! };
  const stop: MeetingPrompt = { kind: "stop", app: identifyCallApp(chrome)! };

  test("a call recorded without asking says so, and its button stops it", () => {
    const recording: MeetingPrompt = { kind: "recording", app: identifyCallApp(zoom)! };
    expect(promptText(recording)).toEqual({
      question: "Recording this call",
      reason: "A call in Zoom started, so it's being recorded.",
      action: "Stop recording",
      dismiss: "OK",
    });
    expect(promptRequest(recording)).toEqual({ kind: "stop", app: "Zoom" });
    // An app's words from before this card fall back to English for it.
    const { recordingStarted, callRecording, ok, ...older } = ENGLISH_MEETING_WORDS;
    void [recordingStarted, callRecording, ok];
    expect(promptText(recording, { ...older, stop: "Stopp opptak" })).toMatchObject({
      question: "Recording this call",
      action: "Stopp opptak",
    });
  });

  test("the card asks, says why, and names its two buttons", () => {
    expect(promptText(record)).toEqual({
      question: "Record this meeting?",
      reason: "A call in Zoom started.",
      action: "Record",
      dismiss: "Not now",
    });
    expect(promptText(browser).reason).toBe("Google Chrome is using your microphone.");
    expect(promptText(stop)).toEqual({
      question: "Meeting over?",
      reason: "Google Chrome stopped using your microphone. Still recording.",
      action: "Stop recording",
      dismiss: "Keep recording",
    });
  });

  test("an app gives its own words", () => {
    const words = {
      ...ENGLISH_MEETING_WORDS,
      recordQuestion: "Ta opp dette møtet?",
      callStarted: "En samtale i {app} startet.",
      record: "Ta opp",
    };
    expect(promptText(record, words)).toMatchObject({
      question: "Ta opp dette møtet?",
      reason: "En samtale i Zoom startet.",
      action: "Ta opp",
    });
  });

  test("the page gets the app and a meeting name", () => {
    expect(promptRequest(record)).toEqual({
      kind: "record",
      app: "Zoom",
      title: "Zoom meeting",
      callApp: "Zoom",
    });
    expect(promptRequest(stop)).toEqual({ kind: "stop", app: "Google Chrome" });
  });

  test("a call app's call says which app it is in, so another service's meeting never names it", () => {
    const slack = identifyCallApp(
      user({ pid: 300, name: "Slack", bundleId: "com.tinyspeck.slackmacgap" }),
    )!;
    expect(promptRequest({ kind: "record", app: slack })).toEqual({
      kind: "record",
      app: "Slack",
      title: "Slack huddle",
      callApp: "Slack",
    });
    // A browser can join any service: it names none.
    expect(promptRequest(browser)).toEqual({
      kind: "record",
      app: "Google Chrome",
      title: "Meeting",
    });
  });

  test("a recording is named in the host's words", () => {
    const browserRecord = { ...record, app: browser.app };
    const norwegian = { ...ENGLISH_MEETING_WORDS, untitledMeeting: "Møte" };
    // Words from before callTitle existed: the host's untitled name, never English.
    const { callTitle: _unused, ...older } = norwegian;
    expect(promptRequest(record, older)).toMatchObject({ title: "Møte" });
    expect(promptRequest(browserRecord, older)).toMatchObject({ title: "Møte" });
    expect(promptRequest(record, norwegian)).toMatchObject({ title: "Møte" });
    // With its own call name, a native app's call is named after the app.
    const named = { ...norwegian, callTitle: "{app}-møte" };
    expect(promptRequest(record, named)).toMatchObject({ title: "Zoom-møte" });
    expect(promptRequest(browserRecord, named)).toMatchObject({ title: "Møte" });
    // English keeps each app's own name.
    expect(promptRequest(browserRecord)).toMatchObject({ title: "Meeting" });
  });
});

describe("MeetingDetectionStore", () => {
  test("recording without asking is off unless turned on, beside the other switch", () => {
    const dir = mkdtempSync(join(tmpdir(), "meetings-"));
    try {
      expect(new MeetingDetectionStore(dir).autoRecord()).toBe(false);
      new MeetingDetectionStore(dir).setAutoRecord(true);
      new MeetingDetectionStore(dir).setEnabled(false);
      expect(new MeetingDetectionStore(dir).autoRecord()).toBe(true);
      expect(new MeetingDetectionStore(dir).enabled()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("on unless turned off, and remembered", () => {
    const dir = mkdtempSync(join(tmpdir(), "meetings-"));
    try {
      expect(new MeetingDetectionStore(dir).enabled()).toBe(true);
      new MeetingDetectionStore(dir).setEnabled(false);
      expect(new MeetingDetectionStore(dir).enabled()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("whether a page can record is remembered beside the switch, no until one says so", () => {
    const dir = mkdtempSync(join(tmpdir(), "meetings-"));
    try {
      expect(new MeetingDetectionStore(dir).canRecord()).toBe(false);
      new MeetingDetectionStore(dir).setEnabled(false);
      new MeetingDetectionStore(dir).setCanRecord(true);
      expect(new MeetingDetectionStore(dir).canRecord()).toBe(true);
      expect(new MeetingDetectionStore(dir).enabled()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

class FakePage implements MeetingPage {
  readonly sent: DesktopMeetingRequest[] = [];
  destroyed = false;
  /** Throws on send, as Electron does for a page whose frame is gone. */
  unreachable = false;
  constructor(readonly id: number) {}
  isDestroyed() {
    return this.destroyed;
  }
  send(channel: string, request: unknown) {
    if (this.unreachable) throw new Error("Render frame was disposed");
    if (channel === DESKTOP_IPC.meetingDetectionRequest)
      this.sent.push(request as DesktopMeetingRequest);
  }
}

/** Detection with a fake helper the test feeds, a fake card and a clock it sets. */
function detection(
  options: {
    chooseTarget?: (pages: readonly MeetingPage[]) => MeetingPage | undefined;
    /** Whether a page said it can record, before this run. Yes by default. */
    canRecord?: boolean;
    /** Recording without asking. Off by default. */
    autoRecord?: boolean;
    revealPage?: (page: MeetingPage) => void;
    describePage?: (page: MeetingPage) => string | null;
    recordingChanged?: () => void;
    stopConfirmMs?: number;
    /** Posts notifications; by default the test keeps them. */
    notify?: MeetingDetectionOptions["notify"];
  } = {},
) {
  let now = 0;
  let enabled = true;
  let autoRecord = options.autoRecord ?? false;
  let canRecord = options.canRecord ?? true;
  let helpers = 0;
  const helper = Object.assign(new EventEmitter(), {
    stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
    stdin: { end() {} },
    exitCode: null,
    signalCode: null,
    kill() {},
  });
  const cards: Array<{
    prompt: MeetingPrompt;
    done: (outcome: MeetingPromptOutcome) => void;
    closed: boolean;
  }> = [];
  const log: string[] = [];
  let revealed = 0;
  const notices: Array<{ title: string; body: string; click(): void; closed: boolean }> = [];
  const subject = new MeetingDetection({
    helperPath: "/fake/helper",
    available: true,
    own,
    store: {
      enabled: () => enabled,
      setEnabled: (value) => {
        enabled = value;
      },
      autoRecord: () => autoRecord,
      setAutoRecord: (value) => {
        autoRecord = value;
      },
      canRecord: () => canRecord,
      setCanRecord: (value) => {
        canRecord = value;
      },
    },
    view: {
      show: (prompt, done) => {
        const card = { prompt, done, closed: false };
        cards.push(card);
        return { close: () => (card.closed = true) };
      },
    },
    reveal: () => {
      revealed += 1;
    },
    notify:
      options.notify ??
      ((notice) => {
        const posted = { ...notice, closed: false };
        notices.push(posted);
        return { close: () => (posted.closed = true) };
      }),
    ...(options.chooseTarget ? { chooseTarget: options.chooseTarget } : {}),
    ...(options.revealPage ? { revealPage: options.revealPage } : {}),
    ...(options.describePage ? { describePage: options.describePage } : {}),
    ...(options.recordingChanged ? { recordingChanged: options.recordingChanged } : {}),
    ...(options.stopConfirmMs !== undefined ? { stopConfirmMs: options.stopConfirmMs } : {}),
    log: (message) => log.push(message),
    spawnProcess: (() => {
      helpers += 1;
      return helper;
    }) as never,
    now: () => now,
  });
  subject.start();
  const microphone = (users: MicrophoneUser[], at: number) => {
    now = at;
    helper.stdout.emit("data", `${JSON.stringify({ event: "microphone", users })}\n`);
  };
  return {
    subject,
    cards,
    notices,
    helper,
    /** The clock moves, and nothing is reported. */
    setNow: (at: number) => {
      now = at;
    },
    log,
    microphone,
    revealed: () => revealed,
    helpers: () => helpers,
    canRecord: () => canRecord,
    /** A call in Zoom long enough to be asked about. */
    call: (app: MicrophoneUser = zoom, at = 0) => {
      microphone([app], at);
      microphone([app], at + PROMPT_AFTER_MS);
    },
  };
}

describe("MeetingDetection", () => {
  test("a helper that couldn't be started is tried again", async () => {
    const { subject, helper, helpers } = detection();
    // Node reports a failed start with "error" alone: no "exit" follows.
    helper.emit("error", new Error("spawn EAGAIN"));
    await Bun.sleep(1_200);
    expect(helpers()).toBe(2);
    subject.stop();
  });

  test("asks on the card, and Record goes to the page that listens, with the window up", () => {
    const { subject, cards, log, call, revealed } = detection();
    const older = new FakePage(1);
    const page = new FakePage(2);
    subject.listen(older, true);
    subject.listen(page, true);
    call();
    expect(cards.map((card) => card.prompt.kind)).toEqual(["record"]);
    expect(log).toContain("Meeting detection: asked to record a call (zoom).");
    cards[0]!.done("chosen");
    expect(revealed()).toBe(1);
    expect(page.sent).toEqual([
      { kind: "record", app: "Zoom", title: "Zoom meeting", callApp: "Zoom" },
    ]);
    expect(older.sent).toEqual([]);
    expect(log).toContain("Meeting detection: the person chose it (zoom).");
    subject.stop();
  });

  test("a choice waits for the page the app picks to listen", () => {
    const shown = new FakePage(2);
    const { subject, cards, call } = detection({
      chooseTarget: (pages) => pages.find((page) => page === shown),
    });
    const other = new FakePage(1);
    subject.listen(other, true);
    call();
    cards[0]!.done("chosen");
    expect(other.sent).toEqual([]);
    // The window opened; its page loads and listens.
    subject.listen(shown, true);
    expect(shown.sent.map((request) => request.kind)).toEqual(["record"]);
    // Delivered once.
    subject.listen(shown, true);
    expect(shown.sent).toHaveLength(1);
    subject.stop();
  });

  test("Stop recording goes to the page that records", () => {
    const { subject, cards, call, microphone } = detection();
    const recording = new FakePage(1);
    const newer = new FakePage(2);
    subject.listen(recording, true);
    subject.listen(newer, true);
    call();
    subject.setRecording(recording, true);
    // The question to record no longer applies once a recording starts.
    expect(cards[0]!.closed).toBe(true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    expect(cards.at(-1)!.prompt.kind).toBe("stop");
    cards.at(-1)!.done("chosen");
    expect(recording.sent).toEqual([{ kind: "stop", app: "Zoom" }]);
    expect(newer.sent).toEqual([]);
    subject.stop();
  });

  test("Stop reaches a recording in another account, even when its page stopped taking choices", () => {
    // Recording in one account (hidden) while the window shows another.
    const recording = new FakePage(1);
    const shown = new FakePage(2);
    const { subject, cards, call, microphone } = detection({
      chooseTarget: (pages) => pages.find((page) => page === shown),
    });
    subject.listen(recording, true);
    subject.listen(shown, true);
    call();
    subject.setRecording(recording, true);
    subject.listen(recording, false);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    cards.at(-1)!.done("chosen");
    // Not to the account on screen, which records nothing and would ignore it.
    expect(recording.sent).toEqual([{ kind: "stop", app: "Zoom" }]);
    expect(shown.sent).toEqual([]);
    subject.stop();
  });

  test("a page Stop can't reach doesn't keep it from the other recording pages", () => {
    const { subject, cards, call, microphone, log } = detection();
    const broken = new FakePage(1);
    const recording = new FakePage(2);
    broken.unreachable = true;
    call();
    subject.setRecording(broken, true);
    subject.setRecording(recording, true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    expect(() => cards.at(-1)!.done("chosen")).not.toThrow();
    expect(recording.sent).toEqual([{ kind: "stop", app: "Zoom" }]);
    expect(log).toContain("Meeting detection: couldn't reach a page.");
    subject.stop();
  });

  test("a Stop from the app's menu that the recording doesn't take shows its account and asks again", async () => {
    const shownPages: MeetingPage[] = [];
    const { subject, log } = detection({
      revealPage: (page) => shownPages.push(page),
      stopConfirmMs: 20,
    });
    const recording = new FakePage(1);
    subject.setRecording(recording, true);
    expect(subject.stopRecording()).toBe(true);
    await eventually(() => shownPages.length > 0);
    expect(shownPages).toEqual([recording]);
    expect(recording.sent).toEqual([
      { kind: "stop", app: "" },
      { kind: "stop", app: "" },
    ]);
    expect(log).toContain("Meeting detection: the recording didn't stop; showing it.");
    subject.stop();
  });

  test("a Stop the recording doesn't take shows its account and asks again", async () => {
    const shownPages: MeetingPage[] = [];
    const { subject, cards, call, microphone, log, revealed } = detection({
      revealPage: (page) => shownPages.push(page),
      stopConfirmMs: 20,
    });
    const recording = new FakePage(1);
    const shown = new FakePage(2);
    subject.listen(shown, true);
    call();
    subject.setRecording(recording, true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    cards.at(-1)!.done("chosen");
    const stop: DesktopMeetingRequest = { kind: "stop", app: "Zoom" };
    expect(recording.sent).toEqual([stop]);
    // Choosing Stop brings the window up as it is; its account changes only if the recording doesn't stop.
    expect(revealed()).toBe(1);
    expect(shownPages).toEqual([]);
    await eventually(() => shownPages.length > 0);
    expect(log).toContain("Meeting detection: the recording didn't stop; showing it.");
    expect(shownPages).toEqual([recording]);
    expect(recording.sent).toEqual([stop, stop]);
    expect(shown.sent).toEqual([]);
    expect(revealed()).toBe(1);
    subject.stop();
  });

  test("a recording that stops when asked leaves the window alone", async () => {
    const shownPages: MeetingPage[] = [];
    const { subject, cards, call, microphone, log, revealed } = detection({
      revealPage: (page) => shownPages.push(page),
      stopConfirmMs: 20,
    });
    const recording = new FakePage(1);
    subject.listen(recording, true);
    call();
    subject.setRecording(recording, true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    cards.at(-1)!.done("chosen");
    subject.setRecording(recording, false);
    // Well past the 20 ms check; a slow run can only make this pass, never fail falsely.
    await Bun.sleep(200);
    expect(shownPages).toEqual([]);
    expect(revealed()).toBe(1);
    expect(recording.sent).toEqual([{ kind: "stop", app: "Zoom" }]);
    expect(log.filter((line) => line.includes("didn't stop"))).toEqual([]);
    subject.stop();
  });

  test("a page that stopped and started a new recording before the check isn't stopped again", async () => {
    const shownPages: MeetingPage[] = [];
    const { subject, cards, call, microphone, revealed } = detection({
      revealPage: (page) => shownPages.push(page),
      stopConfirmMs: 20,
    });
    const recording = new FakePage(1);
    subject.listen(recording, true);
    call();
    subject.setRecording(recording, true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    cards.at(-1)!.done("chosen");
    subject.setRecording(recording, false);
    subject.setRecording(recording, true);
    // Well past the 20 ms check; a slow run can only make this pass, never fail falsely.
    await Bun.sleep(200);
    expect(shownPages).toEqual([]);
    expect(revealed()).toBe(1);
    expect(recording.sent).toEqual([{ kind: "stop", app: "Zoom" }]);
    subject.stop();
  });

  test("without a way to show the recording's account, an unanswered Stop brings the window up", async () => {
    const { subject, cards, call, microphone, revealed } = detection({ stopConfirmMs: 20 });
    const recording = new FakePage(1);
    call();
    subject.setRecording(recording, true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    cards.at(-1)!.done("chosen");
    expect(revealed()).toBe(1);
    await eventually(() => revealed() === 2);
    subject.stop();
  });

  test("the stop card names the account that records, when the app tells accounts apart", () => {
    const recording = new FakePage(1);
    const { subject, cards, call, microphone } = detection({
      describePage: (page) => (page === recording ? "staging.app.opengeni.ai" : null),
    });
    call();
    subject.setRecording(recording, true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    const prompt = cards.at(-1)!.prompt;
    expect(prompt).toMatchObject({ kind: "stop", where: "staging.app.opengeni.ai" });
    expect(promptText(prompt).reason).toBe(
      "Zoom stopped using your microphone. Still recording in staging.app.opengeni.ai.",
    );
    subject.stop();
  });

  test("with one account the stop card names none, and an app's own words without it keep theirs", () => {
    const { subject, cards, call, microphone } = detection({ describePage: () => null });
    const recording = new FakePage(1);
    call();
    subject.setRecording(recording, true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    const prompt = cards.at(-1)!.prompt;
    expect(prompt).not.toHaveProperty("where");
    expect(promptText(prompt).reason).toBe("Zoom stopped using your microphone. Still recording.");
    const { callEndedIn: _unused, ...older } = ENGLISH_MEETING_WORDS;
    expect(
      promptText({ kind: "stop", app: prompt.app, where: "app.opengeni.ai" }, older).reason,
    ).toBe("Zoom stopped using your microphone. Still recording.");
    subject.stop();
  });

  test("the app hears when a page starts or stops recording, and can ask which does", () => {
    let changes = 0;
    const { subject } = detection({ recordingChanged: () => (changes += 1) });
    const page = new FakePage(1);
    subject.setRecording(page, true);
    subject.setRecording(page, true);
    expect(changes).toBe(1);
    expect(subject.isRecording(page)).toBe(true);
    subject.pageGone(page);
    expect(changes).toBe(2);
    expect(subject.isRecording(page)).toBe(false);
    subject.stop();
  });

  test("a closed or timed out question doesn't hold back the next call's", () => {
    const { subject, cards, call, log } = detection();
    call(zoom, 0);
    cards[0]!.done("expired");
    expect(log).toContain("Meeting detection: the question timed out (zoom).");
    // Zoom's question is gone, so a browser call is asked about.
    call(chrome, 1_000);
    expect(cards.map((card) => card.prompt.app.id)).toEqual(["zoom", "chrome"]);
    cards[1]!.done("dismissed");
    expect(log).toContain("Meeting detection: the person closed the question (chrome).");
    // A late second outcome for the same card changes nothing.
    cards[1]!.done("chosen");
    expect(log.filter((line) => line.includes("chose"))).toEqual([]);
    subject.stop();
  });

  test("a page that goes away neither records nor takes choices", () => {
    const { subject, cards, call, microphone } = detection();
    const page = new FakePage(1);
    subject.listen(page, true);
    subject.setRecording(page, true);
    subject.pageGone(page);
    // Not recording any more: a new call is asked about.
    call(zoom, 1_000);
    expect(cards.map((card) => card.prompt.kind)).toEqual(["record"]);
    microphone([zoom], 10_000);
    cards[0]!.done("chosen");
    expect(page.sent).toEqual([]);
    subject.stop();
  });

  test("asks only once a page that can record has taken choices", () => {
    const { subject, cards, call, helpers, canRecord, log } = detection({ canRecord: false });
    call(zoom, 0);
    expect(cards).toEqual([]);
    expect(helpers()).toBe(0);
    // A signed-in page with meetings loads and takes choices.
    subject.listen(new FakePage(1), true);
    expect(canRecord()).toBe(true);
    expect(log).toContain("Meeting detection: a page can record here.");
    expect(helpers()).toBe(1);
    call(zoom, 10_000);
    expect(cards.map((card) => card.prompt.kind)).toEqual(["record"]);
    subject.stop();
  });

  test("a closed window keeps asking; the last page to stop taking choices while open stops it", async () => {
    const { subject, cards, call, canRecord, log } = detection();
    const closed = new FakePage(1);
    subject.listen(closed, true);
    subject.pageGone(closed);
    // Record opens the window again, so the app still asks.
    call(zoom, 0);
    expect(cards).toHaveLength(1);
    expect(canRecord()).toBe(true);
    // A page that stops and starts again at once (a re-render) changes nothing.
    const page = new FakePage(2);
    subject.listen(page, true);
    subject.listen(page, false);
    subject.listen(page, true);
    await Bun.sleep(CANNOT_RECORD_AFTER_MS + 100);
    expect(canRecord()).toBe(true);
    // Signed out, or a company without meetings: the page stays but stops taking choices.
    subject.listen(page, false);
    expect(canRecord()).toBe(true);
    await Bun.sleep(CANNOT_RECORD_AFTER_MS + 100);
    expect(canRecord()).toBe(false);
    expect(log).toContain("Meeting detection: no page can record here.");
    // The question that was up goes, and no new call is asked about.
    expect(cards[0]!.closed).toBe(true);
    call(chrome, 20_000);
    expect(cards).toHaveLength(1);
    subject.stop();
  });

  test("turning it off is remembered, logged and announced", () => {
    const { subject, log } = detection();
    let changes = 0;
    subject.onChange(() => (changes += 1));
    expect(subject.update({ enabled: false })).toMatchObject({ enabled: false, available: true });
    expect(changes).toBe(1);
    expect(log).toContain("Meeting detection: turned off.");
    subject.update({ enabled: false });
    expect(changes).toBe(1);
    subject.stop();
  });

  test("recording without asking starts and stops in the background, and its card stops it", () => {
    const { subject, cards, call, microphone, log, revealed } = detection({ autoRecord: true });
    const page = new FakePage(1);
    subject.listen(page, true);
    call();
    // No question: the page records and the window stays where it is.
    expect(page.sent).toEqual([
      { kind: "record", app: "Zoom", title: "Zoom meeting", callApp: "Zoom" },
    ]);
    expect(revealed()).toBe(0);
    expect(cards).toEqual([]);
    expect(log).toContain("Meeting detection: recording a call without asking (zoom).");
    // Once it records, the card says so.
    subject.setRecording(page, true);
    expect(cards.map((card) => card.prompt.kind)).toEqual(["recording"]);
    // The call ends: the recording stops without a question.
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    expect(page.sent.at(-1)).toEqual({ kind: "stop", app: "Zoom" });
    expect(cards.map((card) => card.prompt.kind)).toEqual(["recording"]);
    subject.setRecording(page, false);
    // The card's Stop recording stops it too.
    call(zoom, 30_000);
    subject.setRecording(page, true);
    cards.at(-1)!.done("chosen");
    expect(page.sent.at(-1)).toEqual({ kind: "stop", app: "Zoom" });
    expect(revealed()).toBe(0);
    subject.stop();
  });

  test("with no page open, a start without asking opens the window to record", () => {
    const { subject, call, revealed } = detection({ autoRecord: true });
    call();
    expect(revealed()).toBe(1);
    const page = new FakePage(1);
    subject.listen(page, true);
    expect(page.sent.map((request) => request.kind)).toEqual(["record"]);
    subject.stop();
  });

  test("recording without asking is a switch of its own, remembered and announced", () => {
    const { subject, log } = detection();
    let changes = 0;
    subject.onChange(() => (changes += 1));
    expect(subject.status()).toMatchObject({ enabled: true, autoRecord: false });
    expect(subject.update({ autoRecord: true })).toMatchObject({ enabled: true, autoRecord: true });
    expect(changes).toBe(1);
    expect(log).toContain("Meeting detection: recording without asking turned on.");
    subject.update({ autoRecord: true });
    expect(changes).toBe(1);
    subject.stop();
  });
});

describe("when the meeting seems over", () => {
  /** A Zoom call recorded by hand that just ended: the stop card is up at the time returned. */
  function ended(options: { describe?: boolean } = {}) {
    const run = detection();
    const page = new FakePage(1);
    run.subject.listen(page, true);
    run.call();
    run.subject.setRecording(
      page,
      true,
      options.describe ? { title: null, elapsedMilliseconds: 0, paused: false } : null,
    );
    run.microphone([], 10_000);
    const askedAt = 10_000 + ENDED_AFTER_MS;
    run.microphone([], askedAt);
    const stop = run.cards.at(-1)!;
    expect(stop.prompt.kind).toBe("stop");
    return { ...run, page, stop, askedAt };
  }

  test("the question stays until answered, with a notification beside it that Keep recording withdraws", () => {
    const { subject, stop, notices, page, microphone, askedAt } = ended();
    expect(notices).toEqual([
      expect.objectContaining({
        title: "Meeting over?",
        body: "Zoom stopped using your microphone. Still recording.",
        closed: false,
      }),
    ]);
    microphone([], askedAt + STOP_UNANSWERED_MS - 1);
    expect(stop.closed).toBe(false);
    expect(notices[0]!.closed).toBe(false);
    expect(page.sent).toEqual([]);

    stop.done("dismissed");
    expect(notices[0]!.closed).toBe(true);
    // Keep recording: it never stops by itself after that.
    microphone([], askedAt + 3 * STOP_UNANSWERED_MS);
    expect(page.sent).toEqual([]);
    expect(subject.isRecording(page)).toBe(true);
    subject.stop();
  });

  test("unanswered for 10 minutes, the recording stops by itself, and the card and a notification say so", () => {
    const { subject, stop, notices, page, microphone, askedAt, cards, log } = ended();
    microphone([], askedAt + STOP_UNANSWERED_MS);
    expect(stop.closed).toBe(true);
    expect(notices[0]!.closed).toBe(true);
    expect(page.sent).toEqual([{ kind: "stop", app: "Zoom" }]);
    expect(log).toContain(
      "Meeting detection: nobody answered whether the meeting is over; stopping its recording (zoom).",
    );
    // Nothing says it stopped until the page has.
    expect(cards.at(-1)).toBe(stop);
    expect(notices).toHaveLength(1);

    subject.setRecording(page, false);
    const stopped = cards.at(-1)!;
    expect(stopped.prompt.kind).toBe("stopped");
    expect(promptText(stopped.prompt)).toEqual({
      question: "Recording stopped",
      reason: "The meeting seemed over, with no answer for 10 minutes.",
      action: "",
      dismiss: "OK",
    });
    expect(notices.at(-1)).toMatchObject({
      title: "Recording stopped",
      body: "The meeting seemed over, with no answer for 10 minutes.",
      closed: false,
    });
    // Its OK doesn't stop anything else.
    stopped.done("dismissed");
    expect(page.sent).toHaveLength(1);
    // The next recording takes the notification away.
    subject.setRecording(page, true);
    expect(notices.at(-1)!.closed).toBe(true);
    subject.stop();
  });

  test("the notification goes when the recording stops otherwise; clicking it shows the recording", () => {
    const { subject, stop, notices, page, revealed, cards } = ended({ describe: true });
    notices[0]!.click();
    expect(revealed()).toBe(1);
    expect(page.sent).toEqual([{ kind: "open" }]);
    // Stopped in the app: the card and the notification go, and nothing says it stopped by itself.
    subject.setRecording(page, false);
    expect(stop.closed).toBe(true);
    expect(notices[0]!.closed).toBe(true);
    expect(notices).toHaveLength(1);
    expect(cards.at(-1)).toBe(stop);
    subject.stop();
  });

  test("a call back on the microphone takes the question back, not a blip; when it ends again it asks again", () => {
    const { subject, stop, notices, page, microphone, askedAt, cards } = ended();
    // A blip: the question stays, and so does its notification.
    microphone([zoom], askedAt + 30_000);
    microphone([], askedAt + 31_000);
    microphone([], askedAt + 31_000 + ENDED_AFTER_MS);
    expect(stop.closed).toBe(false);
    expect(notices[0]!.closed).toBe(false);
    expect(cards.at(-1)).toBe(stop);
    // A rejoin: back for a few seconds.
    microphone([zoom], askedAt + 60_000);
    expect(stop.closed).toBe(false);
    microphone([zoom], askedAt + 60_000 + PROMPT_AFTER_MS);
    expect(stop.closed).toBe(true);
    expect(notices[0]!.closed).toBe(true);
    microphone([zoom], askedAt + 2 * STOP_UNANSWERED_MS);
    expect(page.sent).toEqual([]);
    microphone([], askedAt + 2 * STOP_UNANSWERED_MS + 1);
    microphone([], askedAt + 2 * STOP_UNANSWERED_MS + 1 + ENDED_AFTER_MS);
    expect(cards.at(-1)!.prompt.kind).toBe("stop");
    expect(cards.at(-1)).not.toBe(stop);
    expect(notices.filter((notice) => !notice.closed)).toHaveLength(1);
    subject.stop();
  });

  test("while the microphone can't be watched, an unanswered question doesn't stop the recording", async () => {
    const { subject, stop, page, microphone, askedAt, helper, setNow } = ended();
    // The helper stops, and is started again: until it reports, the call may still be on.
    helper.emit("exit", 1, null);
    setNow(askedAt + 2 * STOP_UNANSWERED_MS);
    // The once-a-second check, and the helper's restart, run meanwhile.
    await Bun.sleep(1_300);
    expect(page.sent).toEqual([]);
    expect(stop.closed).toBe(false);
    // Its first report says no call is on: now it stops.
    microphone([], askedAt + 2 * STOP_UNANSWERED_MS + 2_000);
    expect(page.sent).toEqual([{ kind: "stop", app: "Zoom" }]);
    subject.stop();
  });

  test("two blips in a row don't count as a rejoin", () => {
    const { subject, stop, notices, microphone, askedAt } = ended();
    microphone([zoom], askedAt + 30_000);
    microphone([], askedAt + 31_000);
    // Back within the grace period, more than a few seconds after the first blip began.
    microphone([zoom], askedAt + 34_000);
    microphone([], askedAt + 35_000);
    expect(stop.closed).toBe(false);
    expect(notices[0]!.closed).toBe(false);
    subject.stop();
  });

  test("a stop that didn't take, then a stop by hand much later, doesn't say it stopped by itself", () => {
    const { subject, page, microphone, askedAt, cards, notices } = ended();
    microphone([], askedAt + STOP_UNANSWERED_MS);
    expect(page.sent).toEqual([{ kind: "stop", app: "Zoom" }]);
    microphone([], askedAt + STOP_UNANSWERED_MS + REQUEST_WAIT_MS);
    subject.setRecording(page, false);
    expect(cards.map((card) => card.prompt.kind)).not.toContain("stopped");
    expect(notices.map((notice) => notice.title)).not.toContain("Recording stopped");
    subject.stop();
  });

  test("a notification that fails to post leaves the card", () => {
    const run = detection({
      notify: () => {
        throw new Error("no notification service");
      },
    });
    const page = new FakePage(1);
    run.subject.listen(page, true);
    run.call();
    run.subject.setRecording(page, true);
    run.microphone([], 10_000);
    run.microphone([], 10_000 + ENDED_AFTER_MS);
    expect(run.cards.at(-1)!.prompt.kind).toBe("stop");
    expect(run.log).toContain("Meeting detection: couldn't post a notification.");
    run.subject.stop();
  });

  test("OK on the stopped card takes its notification away; a new recording takes the card away", () => {
    const first = ended();
    first.microphone([], first.askedAt + STOP_UNANSWERED_MS);
    first.subject.setRecording(first.page, false);
    first.cards.at(-1)!.done("dismissed");
    expect(first.notices.at(-1)).toMatchObject({ title: "Recording stopped", closed: true });
    first.subject.stop();

    const second = ended();
    second.microphone([], second.askedAt + STOP_UNANSWERED_MS);
    second.subject.setRecording(second.page, false);
    const stopped = second.cards.at(-1)!;
    second.subject.setRecording(second.page, true);
    expect(stopped.closed).toBe(true);
    expect(second.notices.at(-1)!.closed).toBe(true);
    second.subject.stop();
  });

  test("a recording started without asking still stops when its call ends, with no question", () => {
    const { subject, cards, notices, microphone, call } = detection({ autoRecord: true });
    const page = new FakePage(1);
    subject.listen(page, true);
    call();
    subject.setRecording(page, true);
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS);
    expect(page.sent.at(-1)).toEqual({ kind: "stop", app: "Zoom" });
    expect(cards.map((card) => card.prompt.kind)).not.toContain("stop");
    expect(notices).toEqual([]);
    subject.stop();
  });
});

describe("the meeting being recorded, for the menu", () => {
  test("a page that describes its recording shows in the menu, opens and stops it", () => {
    const { subject, microphone } = detection();
    const other = new FakePage(1);
    const page = new FakePage(2);
    subject.listen(other, true);
    subject.listen(page, true);
    let changes = 0;
    subject.onRecording(() => {
      changes += 1;
    });
    expect(subject.recording()).toBeNull();
    microphone([], 10_000);
    subject.setRecording(page, true, {
      title: "Weekly sync",
      elapsedMilliseconds: 4_000,
      paused: false,
    });
    const recording = subject.recording()!;
    expect(recording).toMatchObject({ page, title: "Weekly sync", paused: false, canOpen: true });
    expect(recordedMilliseconds(recording, 70_000)).toBe(64_000);
    expect(changes).toBe(1);
    // A pause freezes the time.
    microphone([], 20_000);
    subject.setRecording(page, true, {
      title: "Weekly sync",
      elapsedMilliseconds: 14_000,
      paused: true,
    });
    expect(recordedMilliseconds(subject.recording()!, 90_000)).toBe(14_000);
    expect(changes).toBe(2);

    expect(subject.openRecording(subject.recording()!)).toBe(true);
    expect(page.sent).toEqual([{ kind: "open" }]);
    expect(subject.stopRecording()).toBe(true);
    // Stopping goes only to the page that records.
    expect(page.sent.at(-1)).toEqual({ kind: "stop", app: "" });
    expect(other.sent).toEqual([]);

    subject.setRecording(page, false);
    expect(subject.recording()).toBeNull();
    expect(changes).toBe(3);
    expect(subject.stopRecording()).toBe(false);
    subject.stop();
  });

  test("a page built before it described its meetings counts from when the app heard, and isn't asked to open it", () => {
    const { subject, microphone } = detection();
    const page = new FakePage(1);
    subject.listen(page, true);
    microphone([], 5_000);
    subject.setRecording(page, true);
    const recording = subject.recording()!;
    expect(recording).toMatchObject({ title: null, canOpen: false });
    expect(recordedMilliseconds(recording, 65_000)).toBe(60_000);
    // Saying it again doesn't restart the time.
    microphone([], 30_000);
    subject.setRecording(page, true);
    expect(subject.recording()!.at).toBe(5_000);
    // Its page would take an unknown request for Stop, so it gets none.
    expect(subject.openRecording(subject.recording()!)).toBe(false);
    expect(page.sent).toEqual([]);
    subject.stop();
  });

  test("describing it again doesn't end the recording the card knows about", () => {
    const { subject, cards, call, microphone } = detection();
    const page = new FakePage(1);
    subject.listen(page, true);
    call();
    cards[0]!.done("chosen");
    subject.setRecording(page, true, { title: null, elapsedMilliseconds: 0, paused: false });
    subject.setRecording(page, true, {
      title: "Renamed",
      elapsedMilliseconds: 9_000,
      paused: false,
    });
    // The call ends: the card offers to stop the recording, as before.
    microphone([], 20_000);
    microphone([], 20_000 + ENDED_AFTER_MS + 1_000);
    expect(cards.at(-1)!.prompt.kind).toBe("stop");
    subject.stop();
  });

  test("the newest recording shows; a closed page's goes", () => {
    const { subject } = detection();
    const first = new FakePage(1);
    const second = new FakePage(2);
    subject.setRecording(first, true, { title: "A", elapsedMilliseconds: 0, paused: false });
    subject.setRecording(second, true, { title: "B", elapsedMilliseconds: 0, paused: false });
    expect(subject.recording()!.title).toBe("B");
    second.destroyed = true;
    expect(subject.recording()!.title).toBe("A");
    subject.pageGone(first);
    expect(subject.recording()).toBeNull();
    subject.stop();
  });

  test("only a well-formed description is taken", () => {
    expect(
      recordingMeeting({ title: "  Standup ", elapsedMilliseconds: 1_000, paused: true }),
    ).toEqual({ title: "Standup", elapsedMilliseconds: 1_000, paused: true });
    expect(recordingMeeting({ title: "", elapsedMilliseconds: -5 })).toEqual({
      title: null,
      elapsedMilliseconds: 0,
      paused: false,
    });
    expect(recordingMeeting(undefined)).toBeNull();
    expect(recordingMeeting({ title: "x" })).toBeNull();
    expect(recordingMeeting({ elapsedMilliseconds: Number.NaN })).toBeNull();
  });
});

describe("the card", () => {
  test("the page's answer names the outcome and the question it answers", () => {
    expect(cardAnswer("act/3")).toEqual({ outcome: "chosen", token: 3 });
    expect(cardAnswer("dismiss/4")).toEqual({ outcome: "dismissed", token: 4 });
    expect(cardAnswer("expire/5")).toEqual({ outcome: "expired", token: 5 });
    expect(cardAnswer("act/zero")).toBe(null);
    expect(cardAnswer("other/1")).toBe(null);
    expect(cardAnswer(null)).toBe(null);
    expect(cardAnswer(7)).toBe(null);
  });

  test("sits in the top right corner of the screen's work area", () => {
    const area = { x: 1440, y: 25, width: 1920, height: 1055 };
    const bounds = cardBounds(area, 120);
    expect(bounds.x + bounds.width).toBe(area.x + area.width);
    expect(bounds.y).toBe(area.y);
    expect(bounds.height).toBe(120);
    // The card inside keeps a margin from the screen's edges.
    expect(MEETING_CARD_MARGIN).toBeGreaterThan(8);
  });

  test("its page needs nothing but itself", () => {
    expect(MEETING_CARD_HTML).toContain("default-src 'none'");
    expect(MEETING_CARD_HTML).toContain(`padding: ${MEETING_CARD_MARGIN}px`);
    expect(MEETING_CARD_HTML).not.toMatch(/https?:\/\//u);
  });
});

describe("the record of what it asked", () => {
  test("appends timed lines and starts a new file past its size", () => {
    const dir = mkdtempSync(join(tmpdir(), "meetings-log-"));
    try {
      const log = meetingDetectionFileLog(dir);
      log("Meeting detection: asked to record a call (zoom).");
      log("Meeting detection: its helper failed.", new Error("gone"));
      const lines = readFileSync(join(dir, "meeting-detection.log"), "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(
        /^\d{4}-\d\d-\d\dT[\d:.]+Z Meeting detection: asked to record a call \(zoom\)\.$/u,
      );
      expect(lines[1]).toEndWith("its helper failed. gone");
      writeFileSync(join(dir, "meeting-detection.log"), "x".repeat(300 * 1024));
      log("after");
      expect(readFileSync(join(dir, "meeting-detection.log"), "utf8")).toEndWith(" after\n");
      expect(readFileSync(join(dir, "meeting-detection.log.old"), "utf8")).toHaveLength(300 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

class FakeContents extends EventEmitter {
  readonly sent: Array<[string, unknown]> = [];
  destroyed = false;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed() {
    return this.destroyed;
  }
  send(channel: string, payload?: unknown) {
    this.sent.push([channel, payload]);
  }
}

describe("handleMeetingDetectionIpc", () => {
  test("answers allowed pages, follows them, and tells them about changes", async () => {
    const { subject, cards, call } = detection();
    const handlers = new Map<string, (event: unknown, arg?: unknown) => unknown>();
    const ipcMain = {
      handle: (channel: string, run: (event: unknown, arg?: unknown) => unknown) =>
        handlers.set(channel, run),
      on: (channel: string, run: (event: unknown, arg?: unknown) => unknown) =>
        handlers.set(channel, run),
    };
    handleMeetingDetectionIpc({
      ipcMain: ipcMain as never,
      detection: subject,
      allow: (event) => {
        if ((event.sender as unknown as FakeContents).id === 99) throw new Error("Not allowed");
      },
    });
    const page = new FakeContents(1);
    const stranger = new FakeContents(99);
    expect(() => handlers.get(DESKTOP_IPC.meetingDetectionStatus)!({ sender: stranger })).toThrow();
    expect(await handlers.get(DESKTOP_IPC.meetingDetectionStatus)!({ sender: page })).toMatchObject(
      {
        enabled: true,
      },
    );
    handlers.get(DESKTOP_IPC.meetingDetectionListen)!({ sender: stranger }, true);
    handlers.get(DESKTOP_IPC.meetingDetectionListen)!({ sender: page }, true);
    call();
    cards[0]!.done("chosen");
    expect(page.sent).toContainEqual([
      DESKTOP_IPC.meetingDetectionRequest,
      { kind: "record", app: "Zoom", title: "Zoom meeting", callApp: "Zoom" },
    ]);
    expect(stranger.sent).toEqual([]);
    handlers.get(DESKTOP_IPC.meetingDetectionUpdate)!({ sender: page }, { enabled: false });
    expect(page.sent.at(-1)).toEqual([DESKTOP_IPC.meetingDetectionChanged, undefined]);
    // A closed page records nothing.
    handlers.get(DESKTOP_IPC.meetingDetectionUpdate)!({ sender: page }, { enabled: true });
    handlers.get(DESKTOP_IPC.meetingDetectionRecording)!({ sender: page }, true);
    expect(subject.recording()).toMatchObject({ title: null, canOpen: false });
    (handlers.get(DESKTOP_IPC.meetingDetectionRecording) as (...args: unknown[]) => void)(
      { sender: page },
      true,
      { title: "Planning", elapsedMilliseconds: 2_000, paused: false },
    );
    expect(subject.recording()).toMatchObject({ title: "Planning", canOpen: true });
    page.emit("destroyed");
    expect(subject.recording()).toBeNull();
    call(chrome, 50_000);
    expect(cards.at(-1)!.prompt).toMatchObject({ kind: "record", app: { id: "chrome" } });
    subject.stop();
  });

  test("a navigation that is cancelled keeps the page; one to another document ends it", () => {
    const { subject } = detection();
    const handlers = new Map<string, (event: unknown, arg?: unknown) => unknown>();
    const ipcMain = {
      handle: (channel: string, run: (event: unknown, arg?: unknown) => unknown) =>
        handlers.set(channel, run),
      on: (channel: string, run: (event: unknown, arg?: unknown) => unknown) =>
        handlers.set(channel, run),
    };
    handleMeetingDetectionIpc({ ipcMain: ipcMain as never, detection: subject, allow: () => {} });
    const page = new FakeContents(1);
    handlers.get(DESKTOP_IPC.meetingDetectionListen)!({ sender: page }, true);
    handlers.get(DESKTOP_IPC.meetingDetectionRecording)!({ sender: page }, true);
    // A link the app opens in the browser starts a navigation, then cancels it.
    page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(subject.isRecording(page as never)).toBe(true);
    page.emit("did-navigate-in-page");
    expect(subject.isRecording(page as never)).toBe(true);
    page.emit("did-navigate");
    expect(subject.isRecording(page as never)).toBe(false);
    subject.stop();
  });

  test("an error page or a lost renderer ends the page's recording; an aborted load or a subframe doesn't", () => {
    const { subject } = detection();
    const handlers = new Map<string, (event: unknown, arg?: unknown) => unknown>();
    const ipcMain = {
      handle: (channel: string, run: (event: unknown, arg?: unknown) => unknown) =>
        handlers.set(channel, run),
      on: (channel: string, run: (event: unknown, arg?: unknown) => unknown) =>
        handlers.set(channel, run),
    };
    handleMeetingDetectionIpc({ ipcMain: ipcMain as never, detection: subject, allow: () => {} });
    const page = new FakeContents(1);
    const record = () =>
      handlers.get(DESKTOP_IPC.meetingDetectionRecording)!({ sender: page }, true);
    handlers.get(DESKTOP_IPC.meetingDetectionListen)!({ sender: page }, true);
    record();
    page.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", "https://example.com/", true);
    page.emit("did-fail-provisional-load", {}, -102, "ERR_CONNECTION_REFUSED", "https://x/", false);
    expect(subject.isRecording(page as never)).toBe(true);
    // Reloading while offline commits Chromium's error page, with no `did-navigate`.
    page.emit("did-fail-provisional-load", {}, -102, "ERR_CONNECTION_REFUSED", "https://x/", true);
    expect(subject.isRecording(page as never)).toBe(false);
    record();
    page.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
    expect(subject.isRecording(page as never)).toBe(false);
    subject.stop();
  });
});

describe("meetingDetectionBridge", () => {
  test("the page's newest listener gets the choices, and the app knows whether one listens", () => {
    const ipc = Object.assign(new EventEmitter(), {
      sent: [] as Array<[string, unknown]>,
      send(channel: string, value: unknown) {
        this.sent.push([channel, value]);
      },
      invoke: async () => undefined,
    });
    const bridge = meetingDetectionBridge(ipc as never);
    const first: DesktopMeetingRequest[] = [];
    const second: DesktopMeetingRequest[] = [];
    const stopFirst = bridge.onRequest((request) => first.push(request));
    const stopSecond = bridge.onRequest((request) => second.push(request));
    // An older listener's unsubscribe doesn't stop the newer one.
    stopFirst();
    ipc.emit(DESKTOP_IPC.meetingDetectionRequest, {}, { kind: "stop", app: "Zoom" });
    expect(first).toEqual([]);
    expect(second).toEqual([{ kind: "stop", app: "Zoom" }]);
    stopSecond();
    expect(ipc.sent).toEqual([
      [DESKTOP_IPC.meetingDetectionListen, true],
      [DESKTOP_IPC.meetingDetectionListen, true],
      [DESKTOP_IPC.meetingDetectionListen, false],
    ]);
    bridge.setRecording(true);
    expect(ipc.sent.at(-1)).toEqual([DESKTOP_IPC.meetingDetectionRecording, true]);
    const meeting = { title: "Planning", elapsedMilliseconds: 1_000, paused: false };
    const described: unknown[][] = [];
    ipc.send = (...args: unknown[]) => void described.push(args);
    bridge.setRecording(true, meeting);
    expect(described).toEqual([[DESKTOP_IPC.meetingDetectionRecording, true, meeting]]);
  });
});

describe("the card outlives its page", () => {
  const call: MeetingPrompt = {
    kind: "record",
    app: { id: "zoom", name: "Zoom", browser: false, title: "Zoom meeting" },
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  function card(answer: (code: string) => Promise<unknown>) {
    FakeBrowserWindow.made = [];
    FakeWebContents.answer = answer;
    const logged: string[] = [];
    const view = new MeetingPromptCard({
      platform: "darwin",
      icon: () => null,
      log: (message) => logged.push(message),
      answerMs: 20,
    });
    const showing = () => FakeBrowserWindow.made.filter((window) => window.visible);
    return { view, logged, showing };
  }
  const unanswered = (code: string) =>
    code === "answer()" ? new Promise<unknown>(() => undefined) : Promise.resolve(120);

  test("a question to stop never times out; the other cards keep their time", async () => {
    const c = card(unanswered);
    const app = call.app;
    for (const prompt of [
      call,
      { kind: "stop", app },
      { kind: "stopped", app },
    ] satisfies MeetingPrompt[]) {
      c.view.show(prompt, () => undefined);
      await settle();
    }
    const rendered = FakeBrowserWindow.made
      .flatMap((window) => window.webContents.scripts)
      .filter((script) => script.startsWith("render("))
      .map((script) => JSON.parse(script.slice("render(".length, -1)) as Record<string, unknown>);
    expect(rendered.map((state) => [state.question, state.timeoutMs])).toEqual([
      ["Record this meeting?", MEETING_CARD_TIMEOUT_MS],
      ["Meeting over?", 0],
      ["Recording stopped", MEETING_CARD_TIMEOUT_MS],
    ]);
    c.view.destroy();
  });

  test("a waiting reminder keeps its line current in place, without showing the card again", async () => {
    FakeBrowserWindow.made = [];
    // The longer line wraps: the page needs a taller window.
    FakeWebContents.answer = (code) =>
      code.startsWith("retell(") ? Promise.resolve(144) : unanswered(code);
    const start = Date.parse("2026-12-14T10:00:00Z");
    let clock = start - 30_000;
    const view = new MeetingPromptCard({
      platform: "darwin",
      icon: () => null,
      answerMs: 20,
      retellMs: 5,
      now: () => clock,
    });
    const reminder = joinPrompt({
      accountId: "a",
      meeting: {
        id: "evt",
        provider: "google",
        title: "Weekly sync",
        private: false,
        startsAt: start,
        endsAt: start + 30 * 60_000,
        joinUrl: "https://meet.google.com/abc-defg-hij",
        service: "Google Meet",
      },
      replace: false,
      shownAt: clock,
      timeoutMs: 15 * 60_000 + 30_000,
    });
    view.show(reminder, () => undefined);
    await settle();
    const window = FakeBrowserWindow.made[0]!;
    // Kept out of screen shares: it names the meeting.
    expect(window.contentProtected).toBe(true);
    const before = window.getBounds();
    expect(before.height).toBe(120);
    const rendered = window.webContents.scripts.find((script) => script.startsWith("render("))!;
    expect(JSON.parse(rendered.slice("render(".length, -1))).toMatchObject({
      reason: "Starting now · Google Meet",
      timeoutMs: 15 * 60_000 + 30_000,
    });
    const retold = () =>
      window.webContents.scripts.filter((script) => script.startsWith("retell("));
    await settle();
    // Nothing changed yet: nothing sent.
    expect(retold()).toEqual([]);
    clock = start + 2 * 60_000;
    await settle();
    await settle();
    expect(retold()).toEqual([`retell(1, ${JSON.stringify("Started 2 min ago · Google Meet")})`]);
    // Shown once: the line changes in place.
    expect(window.shows).toBe(1);
    // The window grows where it is, so the buttons aren't cut off.
    expect(window.getBounds()).toEqual({ ...before, height: 144 });
    view.destroy();
    clock = start + 5 * 60_000;
    await settle();
    expect(retold()).toHaveLength(1);
  });

  test("a page that died while hidden: the next question shows in a fresh window", async () => {
    const c = card(unanswered);
    c.view.show(call, () => undefined).close();
    await settle();
    const first = FakeBrowserWindow.made[0]!;
    first.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 0 });

    c.view.show(call, () => undefined);
    await settle();

    expect(first.destroyed).toBe(true);
    expect(FakeBrowserWindow.made).toHaveLength(2);
    expect(c.showing()).toEqual([FakeBrowserWindow.made[1]!]);
    expect(c.logged.join("\n")).toContain("oom");
    c.view.destroy();
  });

  test("a page that dies while asking asks again in a fresh window, which answers", async () => {
    const c = card(unanswered);
    const outcomes: MeetingPromptOutcome[] = [];
    c.view.show(call, (outcome) => outcomes.push(outcome));
    await settle();
    FakeWebContents.answer = (code) =>
      code === "answer()" ? Promise.resolve("act/1") : unanswered(code);
    FakeBrowserWindow.made[0]!.webContents.emit("unresponsive");
    await settle();

    expect(FakeBrowserWindow.made).toHaveLength(2);
    expect(FakeBrowserWindow.made[0]!.destroyed).toBe(true);
    expect(FakeBrowserWindow.made[1]!.shows).toBe(1);
    // The fresh window's button answered the question, which hid the card.
    expect(outcomes).toEqual(["chosen"]);
    expect(c.showing()).toEqual([]);
    c.view.destroy();
  });

  test("a render that never answers is shown once more in a fresh window", async () => {
    const c = card(unanswered);
    c.view.show(call, () => undefined).close();
    await settle();
    FakeBrowserWindow.made[0]!.webContents.answer = () => new Promise(() => undefined);

    c.view.show(call, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(FakeBrowserWindow.made[0]!.destroyed).toBe(true);
    expect(c.showing()).toEqual([FakeBrowserWindow.made[1]!]);
    expect(c.logged.some((message) => message.includes("failed"))).toBe(true);
    c.view.destroy();
    FakeWebContents.answer = async () => 200;
  });

  test("closed from outside while asking counts as Not now, and the next question still shows", async () => {
    const c = card(unanswered);
    const outcomes: MeetingPromptOutcome[] = [];
    c.view.show(call, (outcome) => outcomes.push(outcome));
    await settle();
    FakeBrowserWindow.made[0]!.destroy();
    expect(outcomes).toEqual(["dismissed"]);
    expect(c.showing()).toEqual([]);

    c.view.show(call, () => undefined);
    await settle();
    expect(c.showing()).toEqual([FakeBrowserWindow.made[1]!]);
    c.view.destroy();
  });

  test("a Not now heard while the card is being shown again still hides it", async () => {
    let answered: (answer: string) => void = () => undefined;
    const c = card((code) =>
      code === "answer()"
        ? new Promise<unknown>((resolve) => (answered = resolve))
        : Promise.resolve(120),
    );
    const outcomes: MeetingPromptOutcome[] = [];
    c.view.show(call, (outcome) => outcomes.push(outcome));
    await settle();
    const first = answered;
    // The page stops responding just as Not now is pressed: a fresh window is on its way.
    FakeBrowserWindow.made[0]!.webContents.emit("unresponsive");
    first("dismiss/1");
    await settle();

    expect(outcomes).toEqual(["dismissed"]);
    expect(c.showing()).toEqual([]);
    expect(FakeBrowserWindow.made.every((window) => window.shows <= 1)).toBe(true);
    c.view.destroy();
  });
});

/** The card's page script, run against just enough of a document to press its buttons. */
function cardPage(options: { afterHoverMs?: number } = {}) {
  let script = /<script>([\s\S]*)<\/script>/u.exec(MEETING_CARD_HTML)![1]!;
  // How long the card stays once the pointer leaves it, shortened for a test.
  if (options.afterHoverMs !== undefined) {
    script = script.replace(
      /const AFTER_HOVER_MS = \d+;/u,
      `const AFTER_HOVER_MS = ${options.afterHoverMs};`,
    );
  }
  class Element extends EventTarget {
    textContent = "";
    hidden = false;
    src = "";
    offsetWidth = 0;
    classList = { add() {}, remove() {} };
    getBoundingClientRect() {
      return { height: 120 };
    }
  }
  const elements = new Map<string, Element>();
  const body = new Element();
  const document = Object.assign(new EventTarget(), {
    body,
    title: "",
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id)!;
    },
  });
  const page = new Function(
    "document",
    `${script}\nreturn { render, answer, retell, hold: typeof hold === "function" ? hold : () => {} };`,
  )(document) as {
    render(state: Record<string, unknown>): number;
    answer(): Promise<string | null>;
    retell(shown: number, reason: string): number | null;
    hold(on: boolean): void;
  };
  const ask = (token: number, timeoutMs = 20) => {
    page.render({
      token,
      title: "Opengeni",
      question: "Record this call?",
      reason: "A call in Zoom started.",
      action: "Record",
      dismiss: "Not now",
      icon: null,
      timeoutMs,
    });
    return page.answer();
  };
  return {
    ask,
    /** Show a card of the test's own. */
    show: (state: Record<string, unknown>) => {
      page.render({ token: 1, title: "Opengeni", icon: null, ...state });
      return page.answer();
    },
    element: (id: string) => document.getElementById(id),
    hold: (on: boolean) => page.hold(on),
    retell: (shown: number, reason: string) => page.retell(shown, reason),
    press: (id: "act" | "dismiss") => document.getElementById(id).dispatchEvent(new Event("click")),
    /** What Chromium replays when the window shows again: the pointer where it last was. */
    replay: () => {
      for (const type of ["mouseover", "mouseenter", "mousemove"]) {
        body.dispatchEvent(new Event(type));
      }
    },
    key: (key: string) => document.dispatchEvent(Object.assign(new Event("keydown"), { key })),
    /** The pointer leaves the page, as the page itself sees it. */
    leave: () => body.dispatchEvent(new Event("mouseleave")),
  };
}

/** What a page's answer is after `ms`: its value, or "pending". */
async function after(answer: Promise<string | null>, ms: number) {
  return Promise.race([answer, new Promise((resolve) => setTimeout(() => resolve("pending"), ms))]);
}

describe("the card's window", () => {
  test("lets its hidden page be throttled on Windows only, where it otherwise takes no press when shown again", async () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      FakeBrowserWindow.made = [];
      const view = new MeetingPromptCard({ platform, icon: () => null });
      view.show(
        {
          kind: "record",
          app: { id: "zoom", name: "Zoom", browser: false, title: "Zoom meeting" },
        },
        () => undefined,
      );
      expect(FakeBrowserWindow.made[0]!.options).toMatchObject({
        focusable: false,
        webPreferences: { backgroundThrottling: platform === "win32" },
      });
      view.destroy();
    }
  });
});

describe("the card's page", () => {
  test("a question to stop stays, however long; a note with nothing to do shows only its OK", async () => {
    const page = cardPage();
    const stop = page.show({
      question: "Meeting over?",
      reason: "Zoom stopped using your microphone. Still recording.",
      action: "Stop recording",
      dismiss: "Keep recording",
      timeoutMs: 0,
    });
    page.leave();
    expect(await after(stop, 80)).toBe("pending");
    expect(page.element("act").hidden).toBe(false);
    page.press("dismiss");
    expect(await stop).toBe("dismiss/1");

    const stopped = page.show({
      question: "Recording stopped",
      reason: "The meeting seemed over, with no answer for 10 minutes.",
      action: "",
      dismiss: "OK",
      timeoutMs: 20,
    });
    expect(page.element("act").hidden).toBe(true);
    expect(await after(stopped, 80)).toBe("expire/1");
  });

  test("Not now under the pointer doesn't hold the next card: it still times out", async () => {
    const page = cardPage();
    const first = page.ask(1);
    // The pointer goes to the card to press Not now; the card hides under it.
    page.replay();
    page.hold(true);
    page.press("dismiss");
    expect(await first).toBe("dismiss/1");

    // The next card shows with the pointer elsewhere, though Chromium replays it on the card.
    const next = page.ask(2);
    page.replay();
    expect(await after(next, 80)).toBe("expire/2");
  });

  test("a waiting reminder's line is told again in place, only while that card is asking", async () => {
    const page = cardPage();
    const reminder = page.show({
      question: "Weekly sync",
      reason: "Starting now · Google Meet",
      action: "Join and start recording",
      dismiss: "Not now",
      timeoutMs: 1_000,
    });
    expect(page.retell(1, "Started 2 min ago · Google Meet")).toBe(120);
    expect(page.element("reason").textContent).toBe("Started 2 min ago · Google Meet");
    // A line meant for another card is ignored.
    expect(page.retell(2, "Started 9 min ago · Zoom")).toBeNull();
    expect(page.element("reason").textContent).toBe("Started 2 min ago · Google Meet");
    page.press("dismiss");
    expect(await reminder).toBe("dismiss/1");
    // Once answered, a late line doesn't change it.
    page.retell(1, "Started 3 min ago · Google Meet");
    expect(page.element("reason").textContent).toBe("Started 2 min ago · Google Meet");
  });

  test("every way out answers the same way: the buttons, Escape and the time running out", async () => {
    const page = cardPage();
    const chosen = page.ask(3, 0);
    page.press("act");
    expect(await chosen).toBe("act/3");
    const escaped = page.ask(4, 0);
    page.key("Escape");
    expect(await escaped).toBe("dismiss/4");
    expect(await after(page.ask(5), 80)).toBe("expire/5");
    // A key that isn't Escape leaves the question.
    const asking = page.ask(6, 0);
    page.key("Enter");
    expect(await after(asking, 30)).toBe("pending");
  });

  test("the pointer on the card, as the app sees it, holds it", async () => {
    const page = cardPage();
    const held = page.ask(7);
    page.hold(true);
    expect(await after(held, 80)).toBe("pending");
    page.press("dismiss");
    expect(await held).toBe("dismiss/7");
  });

  test("the pointer leaving lets the card go, even where the app can't see it leave", async () => {
    // Under Wayland the app knows the cursor only over its own windows, so
    // the main process never sees it leave; the page does.
    const page = cardPage({ afterHoverMs: 20 });
    const held = page.ask(8);
    page.hold(true);
    expect(await after(held, 60)).toBe("pending");
    page.leave();
    expect(await after(held, 80)).toBe("expire/8");
  });
});

describe("the card watches the real pointer", () => {
  test("holds while the cursor is on the card, and stops looking once it hides", async () => {
    FakeBrowserWindow.made = [];
    const sent: string[] = [];
    FakeWebContents.answer = (code) => {
      if (code.startsWith("hold(")) sent.push(code);
      return code === "answer()" ? new Promise(() => undefined) : Promise.resolve(120);
    };
    const cursor = { x: 0, y: 0 };
    const real = electronStub.screen.getCursorScreenPoint;
    electronStub.screen.getCursorScreenPoint = () => ({ ...cursor });
    const view = new MeetingPromptCard({ platform: "darwin", icon: () => null, pointerMs: 2 });
    try {
      const handle = view.show(
        { kind: "record", app: { id: "zoom", name: "Zoom", browser: false, title: "Zoom" } },
        () => undefined,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      const bounds = FakeBrowserWindow.made[0]!.getBounds();
      cursor.x = bounds.x + 20;
      cursor.y = bounds.y + 20;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sent).toEqual(["hold(true)"]);
      // Moving on it again holds it again, in case the page let go meanwhile.
      cursor.x += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      cursor.x = 0;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sent).toEqual(["hold(true)", "hold(true)", "hold(false)"]);
      handle.close();
      cursor.x = bounds.x + 20;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sent).toHaveLength(3);

      // A card that shows where the cursor rests (or where a stale cursor
      // says it is) isn't held until the pointer moves on it.
      view.show(
        { kind: "record", app: { id: "zoom", name: "Zoom", browser: false, title: "Zoom" } },
        () => undefined,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sent).toHaveLength(3);
      cursor.y += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(sent).toEqual(["hold(true)", "hold(true)", "hold(false)", "hold(true)"]);
    } finally {
      view.destroy();
      electronStub.screen.getCursorScreenPoint = real;
      FakeWebContents.answer = async () => 200;
    }
  });
});

describe("Not now", () => {
  /** Off the microphone this long after Not now, an app's next call is another call. */
  const OFF_MIC_GAP_MS = 5 * 60_000;

  test("isn't asked again during that call, however long a mute; a call after a long break is", () => {
    const { subject, cards, call, microphone } = detection();
    call(zoom, 0);
    expect(cards.map((card) => card.prompt.kind)).toEqual(["record"]);
    cards[0]!.done("dismissed");
    // Muted, or the device switched: off the microphone long enough to end a call.
    microphone([], 10_000);
    microphone([], 10_000 + ENDED_AFTER_MS + 1);
    microphone([zoom], 10_000 + OFF_MIC_GAP_MS - 1);
    microphone([zoom], 10_000 + OFF_MIC_GAP_MS - 1 + PROMPT_AFTER_MS);
    expect(cards).toHaveLength(1);

    // Gone for longer: another call, which is asked about.
    const left = 10_000 + OFF_MIC_GAP_MS + 10_000;
    microphone([], left);
    microphone([], left + ENDED_AFTER_MS + 1);
    microphone([zoom], left + OFF_MIC_GAP_MS);
    microphone([zoom], left + OFF_MIC_GAP_MS + PROMPT_AFTER_MS);
    expect(cards.map((card) => card.prompt.kind)).toEqual(["record", "record"]);
    subject.stop();
  });

  test("isn't asked again while Windows names the call's microphone user differently or loses it", () => {
    const { subject, cards, call, microphone } = detection();
    const folder = "C:\\Program Files\\WindowsApps\\MSTeams_24_x64__8wekyb3d8bbwe\\";
    const teams = user({ pid: 400, name: "ms-teams.exe", path: `${folder}ms-teams.exe` });
    const helper = user({
      pid: 401,
      name: "msedgewebview2.exe",
      path: "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\msedgewebview2.exe",
      owners: [`${folder}ms-teams.exe`],
    });
    call(teams, 0);
    expect(cards.map((card) => card.prompt.app.id)).toEqual(["teams"]);
    cards[0]!.done("dismissed");
    let now = 10_000;
    for (let round = 0; round < 20; round += 1) {
      microphone([helper], (now += 2_000));
      microphone([], (now += ENDED_AFTER_MS + 1));
      microphone([teams], (now += 500));
      microphone([teams, helper], (now += PROMPT_AFTER_MS + 1));
    }
    expect(cards).toHaveLength(1);
    subject.stop();
  });

  test("only turns down that app's call, and a question that timed out asks again as before", () => {
    const { subject, cards, call, microphone } = detection();
    call(zoom, 0);
    cards[0]!.done("dismissed");
    call(chrome, 20_000);
    expect(cards.map((card) => card.prompt.app.id)).toEqual(["zoom", "chrome"]);
    cards[1]!.done("expired");
    microphone([], 30_000);
    microphone([], 30_000 + ENDED_AFTER_MS + 1);
    call(chrome, 60_000);
    expect(cards.map((card) => card.prompt.app.id)).toEqual(["zoom", "chrome", "chrome"]);
    subject.stop();
  });
});
