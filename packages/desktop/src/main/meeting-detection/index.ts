// Call detection: when a call app (Zoom, Teams, Slack, Meet in a browser)
// starts using the microphone, offer to record the meeting; when the call the
// app is recording ends, offer to stop. The bundled audio helper reports
// which processes use a microphone (`--watch-microphone`, no permission
// needed); this module decides which of them is a call and when to ask. The
// person chooses on the card in the corner of the screen, and the page
// carries it out. With "record without asking" on, a call app's call starts
// recording by itself (the card says so, with a Stop button) and stops when
// the call ends; a browser using the microphone may be no call, so it still
// asks.

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  DESKTOP_IPC,
  type DesktopMeetingDetectionStatus,
  type DesktopMeetingRequest,
  type DesktopRecordingMeeting,
} from "../../contract";
import { ENGLISH_MEETING_WORDS, fillMeetingWords, type MeetingWords } from "./words";
import {
  CalendarReminders,
  parseUpcomingMeetings,
  type CalendarMeeting,
  type JoinReminder,
  type ReminderOutcome,
} from "./reminders";

/** One process using a microphone, as the helper reports it. */
export interface MicrophoneUser {
  pid: number;
  name: string;
  path: string | null;
  bundleId: string | null;
  /** Executable paths of the apps it belongs to, nearest first. */
  owners: string[];
}

export interface CallApp {
  /** Stable id, e.g. "zoom". */
  id: string;
  /** The name people know, e.g. "Zoom". */
  name: string;
  /** A browser: the microphone may be a call or something else. */
  browser: boolean;
  /** A name for the meeting, e.g. "Zoom meeting". */
  title: string;
}

interface KnownApp {
  id: string;
  name: string;
  browser?: boolean;
  title?: string;
  /** macOS bundle ids. */
  bundleIds: readonly string[];
  /** Executable or stream names, compared without case, ".exe" or punctuation. */
  names: readonly string[];
}

const KNOWN_APPS: readonly KnownApp[] = [
  {
    id: "zoom",
    name: "Zoom",
    bundleIds: ["us.zoom.xos"],
    names: ["zoom.us", "zoom", "zoomwebviewhost"],
  },
  {
    id: "teams",
    name: "Microsoft Teams",
    title: "Teams meeting",
    bundleIds: ["com.microsoft.teams2", "com.microsoft.teams"],
    names: ["ms-teams", "msteams", "teams", "microsoft teams", "teams-for-linux"],
  },
  {
    id: "slack",
    name: "Slack",
    title: "Slack huddle",
    bundleIds: ["com.tinyspeck.slackmacgap"],
    names: ["slack"],
  },
  {
    id: "webex",
    name: "Webex",
    bundleIds: ["com.cisco.webexmeetingsapp", "cisco-systems.spark"],
    names: ["webex", "webexmta", "ciscocollabhost", "atmgr", "ciscowebexstart"],
  },
  {
    id: "facetime",
    name: "FaceTime",
    title: "FaceTime call",
    bundleIds: ["com.apple.facetime"],
    names: ["facetime", "avconferenced"],
  },
  {
    id: "discord",
    name: "Discord",
    title: "Discord call",
    bundleIds: ["com.hnc.discord"],
    names: ["discord"],
  },
  {
    id: "skype",
    name: "Skype",
    title: "Skype call",
    bundleIds: ["com.skype.skype"],
    names: ["skype"],
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    title: "WhatsApp call",
    bundleIds: ["net.whatsapp.whatsapp", "desktop.whatsapp"],
    names: ["whatsapp"],
  },
  {
    id: "chrome",
    name: "Google Chrome",
    browser: true,
    bundleIds: ["com.google.chrome", "com.google.chrome.beta", "com.google.chrome.canary"],
    names: ["chrome", "google chrome", "google-chrome", "google-chrome-stable"],
  },
  {
    id: "edge",
    name: "Microsoft Edge",
    browser: true,
    bundleIds: ["com.microsoft.edgemac"],
    names: ["msedge", "microsoft edge", "microsoft-edge"],
  },
  {
    id: "firefox",
    name: "Firefox",
    browser: true,
    bundleIds: ["org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition"],
    names: ["firefox", "firefox-esr", "firefox-bin"],
  },
  {
    id: "safari",
    name: "Safari",
    browser: true,
    bundleIds: ["com.apple.safari"],
    names: ["safari"],
  },
  {
    id: "arc",
    name: "Arc",
    browser: true,
    bundleIds: ["company.thebrowser.browser"],
    names: ["arc"],
  },
  {
    id: "brave",
    name: "Brave",
    browser: true,
    bundleIds: ["com.brave.browser"],
    names: ["brave", "brave browser", "brave-browser"],
  },
  {
    id: "chromium",
    name: "Chromium",
    browser: true,
    bundleIds: ["org.chromium.chromium"],
    names: ["chromium", "chromium-browser"],
  },
  {
    id: "vivaldi",
    name: "Vivaldi",
    browser: true,
    bundleIds: ["com.vivaldi.vivaldi"],
    names: ["vivaldi", "vivaldi-stable"],
  },
];

function normalized(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.exe$/u, "")
    .replace(/[^a-z0-9]/gu, "");
}

function fileName(path: string): string {
  return path.split(/[/\\]/u).pop() ?? path;
}

const BY_NAME = new Map<string, KnownApp>();
const BY_BUNDLE = new Map<string, KnownApp>();
for (const known of KNOWN_APPS) {
  for (const name of known.names) BY_NAME.set(normalized(name), known);
  for (const bundleId of known.bundleIds) BY_BUNDLE.set(bundleId.toLowerCase(), known);
}

function callApp(known: KnownApp): CallApp {
  return {
    id: known.id,
    name: known.name,
    browser: known.browser === true,
    title: known.title ?? (known.browser ? "Meeting" : `${known.name} meeting`),
  };
}

/** A macOS helper's bundle id often extends its app's: com.google.Chrome.helper. */
function byBundleId(bundleId: string): KnownApp | null {
  let candidate = bundleId.toLowerCase();
  for (;;) {
    const known = BY_BUNDLE.get(candidate);
    if (known) return known;
    const dot = candidate.lastIndexOf(".");
    if (dot <= 0) return null;
    candidate = candidate.slice(0, dot);
  }
}

function byPath(path: string): KnownApp | null {
  const named = BY_NAME.get(normalized(fileName(path)));
  if (named) return named;
  // A macOS helper inside an app bundle: /Applications/Slack.app/Contents/Frameworks/...
  const bundle = /([^/]+)\.app\//u.exec(path);
  return bundle?.[1] ? (BY_NAME.get(normalized(bundle[1])) ?? null) : null;
}

/** The call app a microphone user belongs to, or null for anything else. */
export function identifyCallApp(user: MicrophoneUser): CallApp | null {
  const known =
    (user.bundleId ? byBundleId(user.bundleId) : null) ??
    (user.path ? byPath(user.path) : null) ??
    BY_NAME.get(normalized(user.name)) ??
    user.owners.map(byPath).find((match) => match !== null) ??
    null;
  return known ? callApp(known) : null;
}

/**
 * The folder that holds the app's own executables, so its helpers (and the
 * web app's own microphone) never count as a call: the `.app` bundle on
 * macOS, the install folder elsewhere.
 */
export function ownAppRoot(execPath: string, platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    const end = execPath.indexOf(".app/");
    if (end >= 0) return execPath.slice(0, end + ".app/".length);
  }
  const cut = Math.max(execPath.lastIndexOf("/"), execPath.lastIndexOf("\\"));
  return cut >= 0 ? execPath.slice(0, cut + 1) : execPath;
}

/** How the app recognizes its own processes. */
export interface OwnApp {
  pid: number;
  /** macOS: the app's bundle id, which its helpers' ids start with. */
  bundlePrefix: string;
  /** From {@link ownAppRoot}. */
  root: string;
  platform: NodeJS.Platform;
}

function underRoot(path: string, root: string, platform: NodeJS.Platform): boolean {
  return platform === "win32"
    ? path.toLowerCase().startsWith(root.toLowerCase())
    : path.startsWith(root);
}

export function isOwnApp(user: MicrophoneUser, own: OwnApp): boolean {
  if (user.pid === own.pid) return true;
  if (user.bundleId && own.bundlePrefix && user.bundleId.startsWith(own.bundlePrefix)) return true;
  // The nearest owner only: further up a parent chain is a shell or the desktop.
  return [user.path, user.owners[0] ?? null].some(
    (path) => path !== null && underRoot(path, own.root, own.platform),
  );
}

export type WatchEvent =
  | { kind: "users"; users: MicrophoneUser[] }
  | { kind: "error"; code: string; message: string };

/** Parse one line of the helper's output. */
export function parseWatchLine(line: string): WatchEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const event = value as Record<string, unknown>;
  if (event.event === "error") {
    return {
      kind: "error",
      code: typeof event.code === "string" ? event.code : "unknown",
      message: typeof event.message === "string" ? event.message : "",
    };
  }
  if (event.event !== "microphone" || !Array.isArray(event.users)) return null;
  const users: MicrophoneUser[] = [];
  for (const entry of event.users as unknown[]) {
    if (!entry || typeof entry !== "object") continue;
    const user = entry as Record<string, unknown>;
    if (typeof user.pid !== "number" || typeof user.name !== "string") continue;
    users.push({
      pid: user.pid,
      name: user.name,
      path: typeof user.path === "string" ? user.path : null,
      bundleId: typeof user.bundleId === "string" ? user.bundleId : null,
      owners: Array.isArray(user.owners)
        ? user.owners.filter((owner): owner is string => typeof owner === "string")
        : [],
    });
  }
  return { kind: "users", users };
}

/** A call must hold the microphone this long before the app asks. */
export const PROMPT_AFTER_MS = 3_000;
/** A call app that lets go of the microphone this long has ended its call. */
export const ENDED_AFTER_MS = 8_000;
/**
 * After Not now, an app off the microphone for less than this is still in
 * the call the person turned down (a long mute, a rejoin), so it isn't asked
 * about again. A call during a calendar meeting also stays turned down until
 * that meeting ends.
 */
export const DECLINED_GAP_MS = 5 * 60_000;
/**
 * A question to stop that nobody answers this long, while no call holds the
 * microphone, stops the recording by itself: the meeting is most likely over
 * and the person away from the screen.
 */
export const STOP_UNANSWERED_MS = 10 * 60_000;
/**
 * The calendar meeting being recorded ended at least this long ago: with its
 * call app still on the microphone, the calendar alone never asks whether the
 * meeting is over, since it may be running over. See {@link QUIET_CALL_MS}.
 */
export const CALENDAR_OVERRUN_MS = 5 * 60_000;
/**
 * Nobody else heard this long (the computer audio being recorded, the other
 * participants, silent) after the calendar meeting ended, with its call still
 * on the microphone: a meeting tab left open. Then the card asks whether the
 * meeting is over.
 */
export const QUIET_CALL_MS = 15 * 60_000;

/** Stopping a recording nobody answered about: whether it may now, and how. */
export interface UnansweredStop {
  /** False while the microphone can't be watched, so a call may still be on. */
  allowed(): boolean;
  stop(app: CallApp): void;
}

export type MeetingPrompt =
  | { kind: "record"; app: CallApp }
  /**
   * `where` names the account that records when the app has several, such as
   * "staging.app.opengeni.ai", so the person knows which recording stops. With
   * `calendar`, it asks because the calendar meeting ended and nobody else has
   * been heard for {@link QUIET_CALL_MS} while `app` still holds the
   * microphone, not because the call let go of it.
   */
  | { kind: "stop"; app: CallApp; where?: string; calendar?: boolean }
  /** Not a question: a call started recording without asking. Its button stops it. */
  | { kind: "recording"; app: CallApp }
  /** Not a question: nobody answered whether the meeting was over, so its recording stopped. */
  | { kind: "stopped"; app: CallApp }
  /**
   * A calendar meeting about to start: its button joins it and starts its
   * recording. `app` is the service its link joins.
   */
  | { kind: "join"; app: CallApp; reminder: JoinReminder };

/** The prompt for a reminder before a calendar meeting. */
export function joinPrompt(reminder: JoinReminder): MeetingPrompt {
  const service = reminder.meeting.service;
  return {
    kind: "join",
    app: { id: "calendar", name: service, browser: false, title: service },
    reminder,
  };
}

export interface ShownPrompt {
  close(): void;
}

/** How a question ended for the person: they chose it, closed it, or it timed out. */
export type MeetingPromptOutcome = "chosen" | "dismissed" | "expired";

/** Puts the questions in front of the person: the card in the corner of the screen. */
export interface MeetingPromptView {
  /**
   * Show `prompt` in place of any other. `done` runs once, when the person
   * chooses it, closes it, or it times out; not when the handle closes it.
   */
  show(prompt: MeetingPrompt, done: (outcome: MeetingPromptOutcome) => void): ShownPrompt;
}

interface TrackedCall {
  app: CallApp;
  since: number;
  lastSeen: number;
  active: boolean;
  asked: boolean;
}

/** Recording a call without asking: whether it's on, and how to start and stop. */
export interface AutoRecording {
  enabled(): boolean;
  start(app: CallApp): void;
  stop(app: CallApp): void;
}

/** A start without asking that the page hasn't confirmed by now never happened. */
export const AUTO_START_WAIT_MS = 60_000;

/**
 * When to ask. Pure: fed microphone users and the time, it shows and closes
 * prompts through `show`. A call is asked about once, after it has held the
 * microphone for a few seconds, and never while the page records; a recording
 * made during calls offers to stop once all of them have ended. With `auto`
 * on, a call app's call is recorded instead of asked about, and a recording
 * started that way is stopped instead of asked about.
 */
export class MeetingPrompter {
  private readonly calls = new Map<string, TrackedCall>();
  private recording = false;
  /** The calls going on while the page records. */
  private recorded = new Set<string>();
  private shown: { prompt: MeetingPrompt; handle: ShownPrompt } | null = null;
  /** When the question to stop showing now was asked. */
  private stopAskedAt: number | null = null;
  private enabled = true;
  /** When a start without asking went out, and for which call, until the page records. */
  private autoStarted: { at: number; app: CallApp } | null = null;
  /** The recording going on was started without asking. */
  private automatic = false;
  /**
   * Apps whose call the person turned down with Not now: until when (the end
   * of the calendar meeting it was, or null for none) and when they last held
   * the microphone.
   */
  private readonly declinedCalls = new Map<string, { until: number | null; lastSeen: number }>();

  constructor(
    private readonly own: OwnApp,
    private readonly show: (prompt: MeetingPrompt) => ShownPrompt,
    private readonly auto: AutoRecording | null = null,
    /**
     * Nobody answered the question to stop for {@link STOP_UNANSWERED_MS}
     * while no call held the microphone: stop the recording, if allowed.
     * Without it the question stays until answered.
     */
    private readonly unanswered: UnansweredStop | null = null,
  ) {}

  setEnabled(enabled: boolean, now: number): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      this.calls.clear();
      this.recorded.clear();
      this.close();
    }
    this.evaluate(now);
  }

  /** The microphone users the helper reported. */
  observe(users: readonly MicrophoneUser[], now: number): void {
    if (!this.enabled) return;
    const active = new Map<string, CallApp>();
    for (const user of users) {
      if (isOwnApp(user, this.own)) continue;
      const app = identifyCallApp(user);
      if (app) active.set(app.id, app);
    }
    for (const [id, call] of this.calls) {
      if (call.active && !active.has(id)) {
        call.active = false;
        call.lastSeen = now;
        // Turned down: the gap that ends that runs from when it let go.
        const declined = this.declinedCalls.get(id);
        if (declined) declined.lastSeen = now;
      }
    }
    for (const [id, app] of active) {
      const call = this.calls.get(id);
      if (!call) {
        // A call already going on when recording started isn't asked about,
        // nor is the one the person turned down coming back.
        const asked = this.recording || this.stillDeclined(id, now);
        this.calls.set(id, { app, since: now, lastSeen: now, active: true, asked });
      } else {
        // Back within the grace period (a mute, a device switch): the same call.
        // While asking whether the meeting is over, it counts from its return,
        // so two blips don't make a rejoin.
        const shown = this.shown?.prompt;
        if (!call.active && this.recording && shown?.kind === "stop" && !shown.calendar) {
          call.since = now;
        }
        call.active = true;
        call.lastSeen = now;
      }
      const declined = this.declinedCalls.get(id);
      if (declined) declined.lastSeen = now;
    }
    if (this.recording) for (const id of active.keys()) this.recorded.add(id);
    this.evaluate(now);
  }

  /** Whether the page records a meeting. */
  setRecording(recording: boolean, now: number): void {
    if (recording === this.recording) return;
    this.recording = recording;
    const started = this.autoStarted;
    this.autoStarted = null;
    this.automatic = recording && started !== null && now - started.at < AUTO_START_WAIT_MS;
    this.recorded = new Set(
      recording ? [...this.calls].filter(([, call]) => call.active).map(([id]) => id) : [],
    );
    // Whichever prompt is up no longer applies.
    this.close();
    // Only now that the page records does the card say the call is being recorded.
    if (this.automatic && started) this.present({ kind: "recording", app: started.app }, now);
    // Calls that were going on are this recording's; don't offer them again after it.
    for (const call of this.calls.values()) call.asked = true;
    this.evaluate(now);
  }

  /** Run about once a second: the prompts depend on how long things have lasted. */
  evaluate(now: number): void {
    for (const [id, call] of this.calls) {
      if (call.active || now - call.lastSeen < ENDED_AFTER_MS) continue;
      this.calls.delete(id);
      if (this.shown?.prompt.kind === "record" && this.shown.prompt.app.id === id) this.close();
      if (this.recording && this.recorded.delete(id) && this.recorded.size === 0) {
        if (this.automatic && this.auto) {
          this.close();
          this.auto.stop(call.app);
        } else if (!(this.shown?.prompt.kind === "stop" && !this.shown.prompt.calendar)) {
          // Already asking (a blip while it asked): the question stays as it is.
          this.present({ kind: "stop", app: call.app }, now);
        }
      }
    }
    const shown = this.shown?.prompt;
    // A call back on the microphone for a few seconds while asking whether the
    // meeting is over (a rejoin; not a blip): it isn't over. Once that call
    // ends, it asks again.
    if (
      this.recording &&
      shown?.kind === "stop" &&
      !shown.calendar &&
      [...this.calls.values()].some((call) => call.active && now - call.since >= PROMPT_AFTER_MS)
    ) {
      this.close();
    }
    if (
      shown?.kind === "stop" &&
      // The calendar's question is about a call still on: it never stops by
      // itself. Once the call lets go, the ordinary question takes its place.
      !shown.calendar &&
      this.shown?.prompt === shown &&
      this.unanswered &&
      this.stopAskedAt !== null &&
      now - this.stopAskedAt >= STOP_UNANSWERED_MS &&
      this.activeCalls().length === 0 &&
      this.unanswered.allowed()
    ) {
      this.close();
      this.unanswered.stop(shown.app);
    }
    if (!this.enabled || this.recording) return;
    for (const call of this.calls.values()) {
      if (call.asked || !call.active || now - call.since < PROMPT_AFTER_MS) continue;
      call.asked = true;
      // A start without asking is on its way: calls meanwhile join that recording.
      if (this.autoStarted !== null && now - this.autoStarted.at < AUTO_START_WAIT_MS) continue;
      if (!call.app.browser && this.auto?.enabled()) {
        this.close();
        this.autoStarted = { at: now, app: call.app };
        this.auto.start(call.app);
        continue;
      }
      // A call app's question isn't replaced by a browser's.
      if (this.shown?.prompt.kind === "record" && !this.shown.prompt.app.browser) continue;
      this.present({ kind: "record", app: call.app }, now);
    }
  }

  /**
   * The calendar meeting being recorded ended a while ago, yet its call still
   * holds the microphone (a meeting tab left open): ask whether it's over.
   * False when there is nothing to ask about: no recording, or no recorded
   * call on the microphone, or the question is already up.
   */
  calendarEnded(now: number): boolean {
    if (!this.enabled || !this.recording || this.shown?.prompt.kind === "stop") return false;
    const call = [...this.calls].find(([id, entry]) => entry.active && this.recorded.has(id));
    if (!call) return false;
    this.present({ kind: "stop", app: call[1].app, calendar: true }, now);
    return true;
  }

  /** Take back the calendar's question to stop, if it is up; true when it was. */
  withdrawCalendarQuestion(): boolean {
    const shown = this.shown?.prompt;
    if (shown?.kind !== "stop" || !shown.calendar) return false;
    this.close();
    return true;
  }

  /** The person acted on the prompt; it is gone. */
  dismissed(prompt: MeetingPrompt): void {
    if (this.shown?.prompt !== prompt) return;
    this.shown = null;
    this.stopAskedAt = null;
  }

  /**
   * The person chose Not now on the question about `app`'s call: it isn't
   * asked about again during that call. `until` is the end of the calendar
   * meeting it is, if any; otherwise the call lasts while the app comes back
   * to the microphone within {@link DECLINED_GAP_MS}.
   */
  declined(app: CallApp, now: number, until: number | null = null): void {
    this.declinedCalls.set(app.id, { until, lastSeen: now });
  }

  /**
   * Where `appId`'s call is: "on" the microphone, or off it only briefly (a
   * mute); "away" when a call the person turned down has been off it for
   * less than {@link DECLINED_GAP_MS} (a long mute, or it ended); else "ended".
   */
  callState(appId: string, now: number): "on" | "away" | "ended" {
    if (this.calls.has(appId)) return "on";
    const declined = this.declinedCalls.get(appId);
    return declined && now - declined.lastSeen < DECLINED_GAP_MS ? "away" : "ended";
  }

  /** The call apps holding the microphone now. */
  activeCalls(): string[] {
    return [...this.calls.values()].filter((call) => call.active).map((call) => call.app.id);
  }

  /** Whether a call holds the microphone: `on` for a few seconds (not a blip), `starting` before. */
  inCall(now: number): "on" | "starting" | null {
    const active = [...this.calls.values()].filter((call) => call.active);
    if (active.some((call) => now - call.since >= PROMPT_AFTER_MS)) return "on";
    return active.length > 0 ? "starting" : null;
  }

  private stillDeclined(id: string, now: number): boolean {
    const declined = this.declinedCalls.get(id);
    if (!declined) return false;
    // A meeting running over keeps its call turned down through a mute too.
    const still =
      now - declined.lastSeen < DECLINED_GAP_MS ||
      (declined.until !== null && now < declined.until);
    if (!still) this.declinedCalls.delete(id);
    return still;
  }

  private present(prompt: MeetingPrompt, now: number): void {
    this.close();
    this.stopAskedAt = prompt.kind === "stop" ? now : null;
    this.shown = { prompt, handle: this.show(prompt) };
  }

  private close(): void {
    const shown = this.shown;
    this.shown = null;
    this.stopAskedAt = null;
    shown?.handle.close();
  }
}

/** What the card says for a prompt. */
export interface MeetingPromptText {
  question: string;
  /** Why it asks. */
  reason: string;
  /** The button that does it. */
  action: string;
  /** The button that closes the card. */
  dismiss: string;
}

/** When a reminder's meeting starts, as the card says it when it shows. */
function startsWhen(meeting: CalendarMeeting, at: number, words: MeetingWords): string {
  const english = ENGLISH_MEETING_WORDS;
  const left = meeting.startsAt - at;
  if (left > 30_000) {
    return fillMeetingWords(words.startsIn ?? english.startsIn, {
      minutes: String(Math.max(1, Math.round(left / 60_000))),
    });
  }
  if (left > -60_000) return words.startingNow ?? english.startingNow;
  return fillMeetingWords(words.startedAgo ?? english.startedAgo, {
    minutes: String(Math.floor(-left / 60_000)),
  });
}

/**
 * The card's words for `prompt`. A reminder says when its meeting starts as
 * of `at` (when it showed, by default), so a card that waits can keep saying
 * it as time passes.
 */
export function promptText(
  prompt: MeetingPrompt,
  words: MeetingWords = ENGLISH_MEETING_WORDS,
  at?: number,
): MeetingPromptText {
  if (prompt.kind === "join") {
    const { meeting, replace, shownAt } = prompt.reminder;
    const english = ENGLISH_MEETING_WORDS;
    return {
      question: meeting.private
        ? (words.privateMeeting ?? english.privateMeeting)
        : meeting.title || (words.untitledMeeting ?? english.untitledMeeting),
      reason: `${startsWhen(meeting, at ?? shownAt, words)} · ${meeting.service}`,
      action: replace
        ? (words.joinAndSwitch ?? english.joinAndSwitch)
        : (words.joinAndStart ?? english.joinAndStart),
      dismiss: words.notNow,
    };
  }
  const values = { app: prompt.app.name };
  if (prompt.kind === "record") {
    return {
      question: words.recordQuestion,
      reason: fillMeetingWords(
        prompt.app.browser ? words.browserStarted : words.callStarted,
        values,
      ),
      action: words.record,
      dismiss: words.notNow,
    };
  }
  if (prompt.kind === "recording") {
    return {
      question: words.recordingStarted ?? ENGLISH_MEETING_WORDS.recordingStarted,
      reason: fillMeetingWords(words.callRecording ?? ENGLISH_MEETING_WORDS.callRecording, values),
      action: words.stop,
      dismiss: words.ok ?? ENGLISH_MEETING_WORDS.ok,
    };
  }
  if (prompt.kind === "stopped") {
    return {
      question: words.autoStopped ?? ENGLISH_MEETING_WORDS.autoStopped,
      reason: fillMeetingWords(words.autoStoppedReason ?? ENGLISH_MEETING_WORDS.autoStoppedReason, {
        minutes: String(Math.round(STOP_UNANSWERED_MS / 60_000)),
      }),
      // Nothing to do but read it.
      action: "",
      dismiss: words.ok ?? ENGLISH_MEETING_WORDS.ok,
    };
  }
  if (prompt.calendar) {
    return {
      question: words.stopQuestion,
      reason: fillMeetingWords(words.callQuiet ?? ENGLISH_MEETING_WORDS.callQuiet, {
        minutes: String(Math.round(QUIET_CALL_MS / 60_000)),
      }),
      action: words.stop,
      dismiss: words.keepRecording,
    };
  }
  return {
    question: words.stopQuestion,
    reason:
      prompt.where && words.callEndedIn
        ? fillMeetingWords(words.callEndedIn, { ...values, where: prompt.where })
        : fillMeetingWords(words.callEnded, values),
    action: words.stop,
    dismiss: words.keepRecording,
  };
}

/**
 * The name a recording of `app`'s call gets, in the host's words. The English
 * words keep each app's own name for its calls.
 */
export function recordingTitle(app: CallApp, words: MeetingWords = ENGLISH_MEETING_WORDS): string {
  const english = ENGLISH_MEETING_WORDS;
  const untitled =
    words.untitledMeeting && words.untitledMeeting !== english.untitledMeeting
      ? words.untitledMeeting
      : null;
  if (app.browser) return untitled ?? app.title;
  if (words.callTitle && words.callTitle !== english.callTitle) {
    return fillMeetingWords(words.callTitle, { app: app.name });
  }
  return untitled ?? app.title;
}

/**
 * The request the page gets when the person acts on a prompt: a recording's
 * card stops it; a reminder's records its calendar event, named after it
 * unless it is private on the calendar. A call's recording is named in the
 * host's `words`.
 */
export function promptRequest(
  prompt: MeetingPrompt,
  words: MeetingWords = ENGLISH_MEETING_WORDS,
): DesktopMeetingRequest {
  if (prompt.kind === "join") {
    const { meeting, replace } = prompt.reminder;
    return {
      kind: "record",
      app: meeting.service,
      title: meeting.private || !meeting.title ? meeting.service : meeting.title,
      calendarEvent: { provider: meeting.provider, id: meeting.id },
      ...(replace ? { replace: true } : {}),
    };
  }
  if (prompt.kind !== "record") return { kind: "stop", app: prompt.app.name };
  return {
    kind: "record",
    app: prompt.app.name,
    title: recordingTitle(prompt.app, words),
    // The app the call is in, so a calendar meeting on another service never
    // names it. A browser can join any service, so it names none.
    ...(prompt.app.browser ? {} : { callApp: prompt.app.name }),
  };
}

/**
 * The switches, in the app's data folder (`meetings.json`): detection, on
 * unless turned off, and recording without asking, off unless turned on.
 * Beside them, whether a page here last said it can record, so after a
 * restart the app asks again before any window has loaded.
 */
export class MeetingDetectionStore {
  private readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, "meetings.json");
  }

  enabled(): boolean {
    return this.file().detectCalls !== false;
  }

  setEnabled(enabled: boolean): void {
    this.write({ ...this.file(), detectCalls: enabled });
  }

  autoRecord(): boolean {
    return this.file().recordCallsWithoutAsking === true;
  }

  setAutoRecord(autoRecord: boolean): void {
    this.write({ ...this.file(), recordCallsWithoutAsking: autoRecord });
  }

  /** Reminders before calendar meetings: on unless turned off. */
  calendarReminders(): boolean {
    return this.file().remindBeforeMeetings !== false;
  }

  setCalendarReminders(on: boolean): void {
    this.write({ ...this.file(), remindBeforeMeetings: on });
  }

  canRecord(): boolean {
    return this.file().canRecord === true;
  }

  setCanRecord(canRecord: boolean): void {
    this.write({ ...this.file(), canRecord });
  }

  private write(value: Record<string, unknown>): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.path);
  }

  private file(): Record<string, unknown> {
    try {
      const value: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
}

const PROBLEMS: Record<string, string> = {
  sound_server_unavailable:
    "Calls can't be noticed because no sound server (PulseAudio or PipeWire) is running.",
};

/** A meeting a page records, as the app's menu shows it. */
export interface MeetingRecording {
  page: MeetingPage;
  /** Its name so far; null when it has none or the page didn't say. */
  title: string | null;
  paused: boolean;
  /** Recorded time at `at`; while not paused it grows from there. */
  elapsedMilliseconds: number;
  at: number;
  /** The page described its recording, so it takes an `open` request. */
  canOpen: boolean;
}

/** Recorded time so far, excluding pauses. */
export function recordedMilliseconds(recording: MeetingRecording, now: number): number {
  return recording.elapsedMilliseconds + (recording.paused ? 0 : Math.max(0, now - recording.at));
}

/** The meeting a page described with its recording, or null for anything else. */
export function recordingMeeting(value: unknown): DesktopRecordingMeeting | null {
  if (!value || typeof value !== "object") return null;
  const { title, elapsedMilliseconds, paused } = value as Record<string, unknown>;
  if (typeof elapsedMilliseconds !== "number" || !Number.isFinite(elapsedMilliseconds)) return null;
  return {
    title: typeof title === "string" && title.trim() ? title.trim().slice(0, 200) : null,
    elapsedMilliseconds: Math.max(0, elapsedMilliseconds),
    paused: paused === true,
  };
}

/** A page that records meetings: Electron's WebContents. */
export interface MeetingPage {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

/** A system notification beside the card, kept in the system's list of notifications. */
export interface MeetingNotice {
  title: string;
  body: string;
  /** The person clicked it. */
  click(): void;
}

export interface MeetingDetectionOptions {
  /** The bundled audio helper, or null when the app has none. */
  helperPath: string | null;
  /** Whether the helper works on this OS version. */
  available: boolean;
  own: OwnApp;
  /**
   * The person's switch, and whether a page here last said it can record
   * (see {@link MeetingDetection.listen}). `MeetingDetectionStore` keeps both.
   */
  store: {
    enabled(): boolean;
    setEnabled(enabled: boolean): void;
    /** Recording a call app's calls without asking; off when the store doesn't keep it. */
    autoRecord?(): boolean;
    setAutoRecord?(autoRecord: boolean): void;
    /** Reminders before calendar meetings; on when the store doesn't keep it. */
    calendarReminders?(): boolean;
    setCalendarReminders?(on: boolean): void;
    canRecord(): boolean;
    setCanRecord(canRecord: boolean): void;
  };
  /** Puts the questions in front of the person: the card in the corner of the screen. */
  view: MeetingPromptView;
  /**
   * Post a system notification; its handle withdraws it. When the meeting
   * seems over it says so beside the card, which is easy to miss, and that the
   * recording goes on; when the recording stopped by itself, it says that.
   * None by default.
   */
  notify?: (notice: MeetingNotice) => ShownPrompt | null;
  /** The words of the card and the notifications, in the app's language. English by default. */
  words?: () => MeetingWords;
  /** The person chose a question: bring the app's window up, opening it if it is closed. */
  reveal(): void;
  /**
   * Of the pages that take the person's choices, the one that gets this one.
   * None waits for another page to take it. The newest by default.
   */
  chooseTarget?: (pages: readonly MeetingPage[]) => MeetingPage | undefined;
  /**
   * Reminders before the active account's calendar meetings, with one click
   * to join and start recording. None without it.
   */
  calendar?: MeetingCalendar;
  /**
   * A recording didn't stop when the person chose Stop: show the account
   * whose page records, so its own Stop is in front of them. The window as
   * it is (`reveal`) by default. This also runs when the call ended on its
   * own and the stop wasn't acknowledged, so the window can come forward
   * without the person asking; only then, and it is logged.
   */
  revealPage?: (page: MeetingPage) => void;
  /**
   * The account a recording page belongs to, as the person knows it, for the
   * stop card; null when the app has only one, so there is nothing to tell
   * apart. Nothing by default.
   */
  describePage?: (page: MeetingPage) => string | null;
  /** A page started or stopped recording, so the app can mark the account that records. */
  recordingChanged?: () => void;
  /**
   * Since when the computer audio being recorded (the other participants)
   * has been silent: when sound was last heard, or since it started without
   * any. Null when none is being recorded, so silence can't be told; then a
   * call left on the microphone is never asked about.
   */
  audioQuietSince?: () => number | null;
  /** How long a recording page has to say it stopped. {@link STOP_CONFIRM_MS} by default. */
  stopConfirmMs?: number;
  /** What detection did, a line at a time. Lines name the call app's id, nothing about the call. */
  log(message: string, error?: unknown): void;
  spawnProcess?: typeof spawn;
  now?: () => number;
}

/** Where reminders before calendar meetings come from, and how a meeting is joined. */
export interface MeetingCalendar {
  /** The active, signed-in account; only it reminds, and records. */
  account(): { id: string } | null;
  /**
   * The account's upcoming meetings from its server (`GET …/upcoming-meetings`),
   * as the server sent them; null when they can't be read now.
   */
  upcoming(accountId: string): Promise<unknown>;
  /** Open a meeting's https join link, in its app or the browser. */
  openUrl(url: string): void;
}

const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 60_000;
/** A choice no page takes within this long is dropped: the call may be long over. */
export const REQUEST_WAIT_MS = 60_000;
/**
 * The last page to stop taking choices while it stays open means nobody can
 * record here (signed out, or no meetings); after this long, so a page
 * that stops and starts again at once doesn't stop the helper.
 */
export const CANNOT_RECORD_AFTER_MS = 2_000;
/**
 * A page that records says so as soon as its recording stops. One that still
 * records this long after the person chose Stop didn't get it: its account is
 * shown and asked again.
 */
export const STOP_CONFIRM_MS = 5_000;

/**
 * Runs the helper's microphone watch while detection is on, feeds the
 * prompter, restarts the helper (with back-off) if it exits, and hands the
 * person's choices to the pages that record. It asks only once a page that
 * can record has taken choices, so an app nobody can record in (signed out,
 * or without meetings) never asks.
 */
export class MeetingDetection {
  private readonly prompter: MeetingPrompter;
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private restart: NodeJS.Timeout | null = null;
  private restartDelay = RESTART_MIN_MS;
  private problem: string | null = null;
  /** The helper running now has reported who uses the microphone. */
  private watching = false;
  private running = false;
  /** Pages that take choices, oldest first. */
  private readonly pages: MeetingPage[] = [];
  /** The pages that record, oldest first, with what they said about it. */
  private readonly recordingPages = new Map<MeetingPage, MeetingRecording>();
  private readonly listeners = new Set<() => void>();
  private readonly recordingListeners = new Set<() => void>();
  private pending: { request: DesktopMeetingRequest; timer: NodeJS.Timeout } | null = null;
  private cannotRecord: NodeJS.Timeout | null = null;
  private readonly reminders: CalendarReminders | null;
  /** Since when a page here records, or null. */
  private recordingSince: number | null = null;
  /** The card's current question, and what to do when another takes its place. */
  private onCard: { prompt: MeetingPrompt; replaced: (by: MeetingPrompt) => void } | null = null;
  /** Checks that the pages a Stop went to stopped recording. */
  private stopCheck: NodeJS.Timeout | null = null;
  /** The pages a Stop went to that haven't said they stopped since. */
  private readonly stopping = new Set<MeetingPage>();
  /** The calendar meeting the recording going on is of, once known. */
  private recordedMeeting: CalendarMeeting | null = null;
  /** The person already answered whether this recording's meeting is over, or the calendar asked. */
  private askedToStop = false;
  /** Nobody answered whether the meeting was over: the recording is being stopped for them, since `at`. */
  private stoppingUnanswered: { app: CallApp; at: number } | null = null;
  /** A meeting joined from its reminder, whose recording is on its way. */
  private joined: { meeting: CalendarMeeting; at: number } | null = null;
  /** The notification that the recording stopped by itself, until the next recording. */
  private stoppedNotice: ShownPrompt | null = null;
  /** The card saying the recording stopped by itself, while it shows. */
  private stoppedCard: ShownPrompt | null = null;

  constructor(private readonly options: MeetingDetectionOptions) {
    this.prompter = new MeetingPrompter(
      options.own,
      (prompt) => this.present(prompt),
      {
        enabled: () => this.autoRecord(),
        start: (app) => {
          this.options.log(`Meeting detection: recording a call without asking (${app.id}).`);
          this.deliver(promptRequest({ kind: "record", app }, this.words()), { quiet: true });
        },
        stop: (app) => {
          this.options.log(
            `Meeting detection: the call ended; stopping its recording (${app.id}).`,
          );
          this.deliver(promptRequest({ kind: "stop", app }), { quiet: true });
        },
      },
      {
        // Not while the helper is down or failing: the call may still be on.
        allowed: () => this.watching && this.problem === null,
        stop: (app) => {
          this.options.log(
            `Meeting detection: nobody answered whether the meeting is over; stopping its recording (${app.id}).`,
          );
          this.stoppingUnanswered = { app, at: this.now() };
          this.deliver(promptRequest({ kind: "stop", app }), { quiet: true });
        },
      },
    );
    const calendar = options.calendar;
    this.reminders = calendar
      ? new CalendarReminders({
          account: () => calendar.account(),
          upcoming: async (accountId) => parseUpcomingMeetings(await calendar.upcoming(accountId)),
          enabled: () => this.remindersWanted(),
          // Only a recording in the account the meeting would record in is
          // switched; one in another account goes on.
          recordingSince: () => (this.targetRecords() ? this.recordingSince : null),
          // A meeting whose call the person turned down isn't offered while it goes on.
          callState: (appId) => this.prompter.callState(appId, this.now()),
          inCall: () => this.prompter.inCall(this.now()),
          // A call that just started, or one that ended, is asked about first.
          // The calendar's question gives way: the reminder offers to switch.
          busy: () => {
            const prompt = this.onCard?.prompt;
            return (
              prompt?.kind === "record" ||
              prompt?.kind === "stopped" ||
              (prompt?.kind === "stop" && !prompt.calendar)
            );
          },
          present: (reminder, done) => this.showCard(joinPrompt(reminder), done, setAside),
          join: (reminder) => {
            // Its recording is of this meeting, whichever other is going on.
            this.joined = { meeting: reminder.meeting, at: this.now() };
            // Recording starts in the background, and the meeting opens last,
            // in front, so the window doesn't cover it.
            this.deliver(promptRequest(joinPrompt(reminder)), { quiet: true });
            try {
              calendar.openUrl(reminder.meeting.joinUrl);
            } catch (error) {
              this.options.log("Meeting reminders: couldn't open the meeting's link.", error);
            }
          },
          onCalendar: () => this.changed(),
          log: (message, error) => this.options.log(message, error),
          ...(options.now ? { now: options.now } : {}),
        })
      : null;
  }

  status(): DesktopMeetingDetectionStatus {
    const calendar = this.reminders?.calendar() ?? null;
    return {
      enabled: this.options.store.enabled(),
      autoRecord: this.autoRecord(),
      available: this.usable(),
      ...(this.reminders ? { calendarReminders: this.calendarRemindersOn() } : {}),
      ...(this.reminders && calendar ? { calendar } : {}),
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }

  /**
   * The active account may have changed: a reminder for the one before goes,
   * and the new one's calendar is read. Call it whenever accounts change.
   */
  accountChanged(): void {
    this.reminders?.accountChanged();
  }

  /** Read the calendar again soon, e.g. after the computer wakes. */
  refreshCalendar(): void {
    this.reminders?.refresh();
  }

  /** An app window came to the front: without a calendar, check whether one was just connected. */
  windowFocused(): void {
    this.reminders?.recheckCalendar();
  }

  update(change: unknown): DesktopMeetingDetectionStatus {
    const { enabled, autoRecord, calendarReminders } =
      change && typeof change === "object"
        ? (change as { enabled?: unknown; autoRecord?: unknown; calendarReminders?: unknown })
        : {};
    if (typeof enabled === "boolean" && enabled !== this.options.store.enabled()) {
      this.options.store.setEnabled(enabled);
      this.options.log(`Meeting detection: turned ${enabled ? "on" : "off"}.`);
      this.apply();
      this.changed();
    }
    if (
      typeof autoRecord === "boolean" &&
      autoRecord !== this.autoRecord() &&
      this.options.store.setAutoRecord
    ) {
      this.options.store.setAutoRecord(autoRecord);
      this.options.log(
        `Meeting detection: recording without asking turned ${autoRecord ? "on" : "off"}.`,
      );
      this.changed();
    }
    if (
      typeof calendarReminders === "boolean" &&
      this.reminders &&
      calendarReminders !== this.calendarRemindersOn() &&
      this.options.store.setCalendarReminders
    ) {
      this.options.store.setCalendarReminders(calendarReminders);
      this.options.log(`Meeting reminders: turned ${calendarReminders ? "on" : "off"}.`);
      this.apply();
      this.changed();
    }
    return this.status();
  }

  /** Runs `listener` when the switch or its problem changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * A page starts or stops taking the person's choices. A page takes them
   * while it can record, so this also tells the app whether anyone can
   * record here: yes from the first page that takes them, and no once the
   * last one stops while staying open. A page that closes says nothing: the
   * app opens one again when the person chooses Record.
   */
  listen(page: MeetingPage, listening: boolean): void {
    this.drop(page);
    if (listening) {
      this.pages.push(page);
      this.setCanRecord(true);
    } else if (this.livePages().length === 0) {
      this.setCanRecordLater(false);
    }
    const pending = this.pending;
    if (!listening || !pending) return;
    if (this.send(pending.request)) this.clearPending();
  }

  /**
   * A page started or stopped recording a meeting, and what it said about
   * the meeting. A page built before it described its meetings says nothing:
   * the recording counts from when the app heard of it.
   */
  setRecording(
    page: MeetingPage,
    recording: boolean,
    meeting: DesktopRecordingMeeting | null = null,
  ): void {
    const changed = recording !== this.recordingPages.has(page);
    // Stopped as asked; a recording it starts afterwards is a new one.
    if (!recording) this.stopping.delete(page);
    const now = this.now();
    const before = this.recordingPages.get(page);
    if (!recording) {
      if (!this.recordingPages.delete(page)) return;
    } else if (meeting) {
      this.recordingPages.set(page, { page, ...meeting, at: now, canOpen: true });
    } else if (!before) {
      this.recordingPages.set(page, {
        page,
        title: null,
        paused: false,
        elapsedMilliseconds: 0,
        at: now,
        canOpen: false,
      });
    }
    const any = this.recordingPages.size > 0;
    const started = any && this.recordingSince === null;
    if (!any) this.recordingSince = null;
    else this.recordingSince ??= now;
    if (started || !any) {
      // A new recording: its own meeting, and asked again when that is over.
      // Switching to a meeting joined from its reminder stops the recording
      // going on first, so the joined meeting waits for the start.
      const joined = this.joined;
      if (started) this.joined = null;
      this.recordedMeeting =
        started && joined && now - joined.at < REQUEST_WAIT_MS ? joined.meeting : null;
      this.askedToStop = false;
    }
    if (started) {
      this.stoppedNotice?.close();
      this.stoppedNotice = null;
      this.stoppedCard?.close();
      this.stoppedCard = null;
    }
    const unanswered = this.stoppingUnanswered;
    if (started || !any) this.stoppingUnanswered = null;
    this.prompter.setRecording(any, now);
    // Stopped because nobody answered: say so, on the card and in a
    // notification. A stop that didn't take then is no longer that one.
    if (!any && unanswered && now - unanswered.at < REQUEST_WAIT_MS) {
      this.presentStopped(unanswered.app);
    }
    for (const listener of this.recordingListeners) listener();
    if (changed) this.options.recordingChanged?.();
  }

  /** The meeting being recorded here, the newest when pages record several; null for none. */
  recording(): MeetingRecording | null {
    let newest: MeetingRecording | null = null;
    for (const [page, recording] of this.recordingPages) {
      if (!page.isDestroyed()) newest = recording;
    }
    return newest;
  }

  /** Runs `listener` when a recording starts, stops, or its title or pause changes. */
  onRecording(listener: () => void): () => void {
    this.recordingListeners.add(listener);
    return () => {
      this.recordingListeners.delete(listener);
    };
  }

  /** Stop the recordings going on, from the app's menu; false when none is. */
  stopRecording(): boolean {
    const pages = this.liveRecordingPages();
    if (pages.length === 0) return false;
    this.options.log("Meeting detection: stopping the recording from the menu.");
    const request: DesktopMeetingRequest = { kind: "stop", app: "" };
    for (const page of pages) this.post(page, request);
    this.confirmStopped(pages, request);
    return true;
  }

  /**
   * Ask the page recording `recording` to show it; false when that page
   * can't (it didn't describe its recording) or is gone.
   */
  openRecording(recording: MeetingRecording): boolean {
    const page = recording.page;
    if (!recording.canOpen || page.isDestroyed() || !this.recordingPages.has(page)) return false;
    page.send(DESKTOP_IPC.meetingDetectionRequest, {
      kind: "open",
    } satisfies DesktopMeetingRequest);
    return true;
  }

  /** Whether `page` records a meeting. */
  isRecording(page: MeetingPage): boolean {
    return this.recordingPages.has(page) && !page.isDestroyed();
  }

  /** A page closed or went to another address: it neither records nor listens. */
  pageGone(page: MeetingPage): void {
    this.drop(page);
    this.setRecording(page, false);
  }

  start(): void {
    this.apply();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.restart) clearTimeout(this.restart);
    this.restart = null;
    if (this.stopCheck) clearTimeout(this.stopCheck);
    this.stopCheck = null;
    this.stopping.clear();
    const child = this.child;
    this.child = null;
    this.watching = false;
    if (child) {
      child.stdin?.end();
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }, 3_000).unref?.();
    }
    this.prompter.observe([], this.now());
  }

  /** Stop the helper and the reminders, as the app quits. */
  shutdown(): void {
    this.stop();
    this.reminders?.stop();
  }

  private present(prompt: MeetingPrompt): ShownPrompt {
    const app = prompt.app.id;
    this.options.log(`Meeting detection: ${PRESENTED[prompt.kind]} (${app}).`);
    // Easy to miss in the corner of the screen: a notification says it too,
    // until the question is answered or taken back.
    let notice: ShownPrompt | null = null;
    if (prompt.kind === "stop") {
      // The calendar asks once a recording.
      if (prompt.calendar) this.askedToStop = true;
      notice = this.notify(prompt, () => this.showRecorder());
    }
    const withdraw = () => {
      notice?.close();
      notice = null;
    };
    const shown = this.showCard(prompt, (outcome) => {
      withdraw();
      this.prompter.dismissed(prompt);
      this.options.log(`Meeting detection: ${OUTCOMES[outcome]} (${app}).`);
      // Answered: not asked again for this recording, by the calendar either.
      if (prompt.kind === "stop" && outcome !== "expired") this.askedToStop = true;
      if (prompt.kind === "stopped") {
        this.stoppedCard = null;
        // Read: its notification goes too.
        if (outcome !== "expired") {
          this.stoppedNotice?.close();
          this.stoppedNotice = null;
        }
      }
      if (outcome === "dismissed" && prompt.kind === "record") {
        // Not now: not during this call, and not for the calendar meeting it is.
        const now = this.now();
        const meeting = this.reminders?.declinedCall(now, prompt.app.id) ?? null;
        this.prompter.declined(prompt.app, now, meeting?.endsAt ?? null);
      }
      // Stopping a recording that started without asking stays in the background.
      if (outcome === "chosen" && prompt.kind !== "stopped") {
        this.deliver(promptRequest(prompt, this.words()), {
          quiet: prompt.kind === "recording",
        });
      }
    });
    return {
      close: () => {
        withdraw();
        shown.close();
      },
    };
  }

  /** The recording stopped because nobody answered: the card says so, and a notification. */
  private presentStopped(app: CallApp): void {
    const prompt: MeetingPrompt = { kind: "stopped", app };
    this.stoppedNotice?.close();
    this.stoppedNotice = this.notify(prompt, () => this.reveal());
    this.stoppedCard = this.present(prompt);
  }

  /** Post a system notification saying what the card says; null when there is none. */
  private notify(prompt: MeetingPrompt, click: () => void): ShownPrompt | null {
    if (!this.options.notify) return null;
    const text = promptText(this.describe(prompt), this.words());
    try {
      return this.options.notify({ title: text.question, body: text.reason, click });
    } catch (error) {
      this.options.log("Meeting detection: couldn't post a notification.", error);
      return null;
    }
  }

  /** The host's words for the card, notifications and recording names. */
  private words(): MeetingWords {
    return this.options.words?.() ?? ENGLISH_MEETING_WORDS;
  }

  /** The notification was clicked: show the recording, in the account that records. */
  private showRecorder(): void {
    const recording = this.recording();
    if (!recording) {
      this.reveal();
      return;
    }
    try {
      if (this.options.revealPage) this.options.revealPage(recording.page);
      else this.options.reveal();
    } catch (error) {
      this.options.log("Meeting detection: couldn't show the recording.", error);
    }
    this.openRecording(recording);
  }

  private reveal(): void {
    try {
      this.options.reveal();
    } catch (error) {
      this.options.log("Meeting detection: couldn't bring the window up.", error);
    }
  }

  /**
   * The calendar meeting being recorded ended {@link CALENDAR_OVERRUN_MS}
   * ago and nobody else has been heard for {@link QUIET_CALL_MS}, but its call
   * still holds the microphone, so the call ending never asked: ask once
   * whether the meeting is over. The calendar alone doesn't ask: the meeting
   * may be running over. Someone heard again takes the question back; it may
   * ask again after another quiet stretch. A reminder for the next meeting on
   * the card goes first.
   */
  private checkCalendarEnd(now: number): void {
    const quietSince = this.audioQuietSince();
    const quiet = quietSince !== null && now - quietSince >= QUIET_CALL_MS;
    if (!quiet && this.prompter.withdrawCalendarQuestion()) {
      this.options.log("Meeting detection: someone was heard again; took the question back.");
      this.askedToStop = false;
    }
    const since = this.recordingSince;
    // Only the active account's calendar is read, so only its recording is asked about.
    if (!this.reminders || since === null || this.askedToStop) return;
    if (!this.remindersWanted() || !this.targetRecords()) return;
    this.recordedMeeting ??= this.reminders.meetingRecorded(since);
    const meeting = this.recordedMeeting;
    if (!meeting || now < meeting.endsAt + CALENDAR_OVERRUN_MS) return;
    if (!quiet) return;
    if (this.onCard?.prompt.kind === "join") return;
    if (this.prompter.calendarEnded(now)) {
      this.options.log(
        "Meeting detection: the calendar meeting being recorded ended and nobody else has been heard.",
      );
    }
  }

  /** See {@link MeetingDetectionOptions.audioQuietSince}; null when it can't be told. */
  private audioQuietSince(): number | null {
    try {
      return this.options.audioQuietSince?.() ?? null;
    } catch (error) {
      this.options.log("Meeting detection: couldn't tell whether the call is silent.", error);
      return null;
    }
  }

  /** Run about once a second, and whenever the microphone changes. */
  private tick(now: number): void {
    this.prompter.evaluate(now);
    this.checkCalendarEnd(now);
  }

  /**
   * One card at a time, for calls and reminders alike: a new question takes
   * the place of the one showing, which then counts as timed out, or ends as
   * `replaced` says for the question that took its place.
   */
  private showCard<Outcome extends string = MeetingPromptOutcome>(
    prompt: MeetingPrompt,
    done: (outcome: Outcome | MeetingPromptOutcome) => void,
    replaced: (by: MeetingPrompt) => Outcome | MeetingPromptOutcome = () => "expired",
  ): ShownPrompt {
    this.onCard?.replaced(prompt);
    let open = true;
    const finish = (outcome: Outcome | MeetingPromptOutcome) => {
      if (!open) return;
      open = false;
      if (this.onCard?.prompt === prompt) this.onCard = null;
      done(outcome);
    };
    this.onCard = { prompt, replaced: (by) => finish(replaced(by)) };
    const shown = this.options.view.show(this.describe(prompt), finish);
    return {
      close: () => {
        if (!open) return;
        open = false;
        if (this.onCard?.prompt === prompt) this.onCard = null;
        this.options.log(`Meeting detection: took the question back (${prompt.app.id}).`);
        shown.close();
      },
    };
  }

  /** A stop card names the account that records, when the app can tell several apart. */
  private describe(prompt: MeetingPrompt): MeetingPrompt {
    if (prompt.kind !== "stop" || !this.options.describePage) return prompt;
    const page = this.liveRecordingPages()[0];
    let where: string | null = null;
    try {
      where = page ? this.options.describePage(page) : null;
    } catch (error) {
      this.options.log("Meeting detection: couldn't name the account that records.", error);
    }
    return where ? { ...prompt, where } : prompt;
  }

  /**
   * Bring the window up and give the choice to a page, waiting briefly for
   * one if none listens. Quietly, the window stays where it is unless no page
   * listens, since one has to be open to record.
   */
  private deliver(request: DesktopMeetingRequest, { quiet = false } = {}): void {
    this.clearPending();
    if (quiet && this.send(request)) return;
    try {
      this.options.reveal();
    } catch (error) {
      this.options.log("Meeting detection: couldn't bring the window up.", error);
    }
    if (this.send(request)) return;
    const timer = setTimeout(() => {
      this.pending = null;
      this.options.log("Meeting detection: no page took the choice in time.");
    }, REQUEST_WAIT_MS);
    timer.unref?.();
    this.pending = { request, timer };
  }

  /**
   * Whether a page took it. Stopping goes to the pages that record, whether
   * or not they take choices right now and whichever account the window
   * shows; only when none records does it go to the page that would.
   */
  private send(request: DesktopMeetingRequest): boolean {
    if (request.kind === "stop") {
      const recording = this.liveRecordingPages();
      if (recording.length > 0) {
        for (const page of recording) this.post(page, request);
        this.confirmStopped(recording, request);
        return true;
      }
    }
    const pages = this.livePages();
    const page = this.options.chooseTarget ? this.options.chooseTarget(pages) : pages.at(-1);
    if (!page) return false;
    return this.post(page, request);
  }

  /** Hand `request` to `page`; one page failing doesn't keep it from the others. */
  private post(page: MeetingPage, request: DesktopMeetingRequest): boolean {
    try {
      page.send(DESKTOP_IPC.meetingDetectionRequest, request);
      return true;
    } catch (error) {
      this.options.log("Meeting detection: couldn't reach a page.", error);
      return false;
    }
  }

  /**
   * A page that records says so as soon as it stops. One still recording
   * after a while didn't get the Stop: show its account, so the recording
   * and its own Stop are in front of the person, and ask it again.
   */
  private confirmStopped(pages: readonly MeetingPage[], request: DesktopMeetingRequest): void {
    if (this.stopCheck) clearTimeout(this.stopCheck);
    this.stopping.clear();
    for (const page of pages) this.stopping.add(page);
    this.stopCheck = setTimeout(() => {
      this.stopCheck = null;
      const still = [...this.stopping].filter((page) => this.isRecording(page));
      this.stopping.clear();
      if (still.length === 0) return;
      this.options.log("Meeting detection: the recording didn't stop; showing it.");
      try {
        if (this.options.revealPage) this.options.revealPage(still[0]!);
        else this.options.reveal();
      } catch (error) {
        this.options.log("Meeting detection: couldn't show the recording.", error);
      }
      for (const page of still) this.post(page, request);
    }, this.options.stopConfirmMs ?? STOP_CONFIRM_MS);
    this.stopCheck.unref?.();
  }

  private liveRecordingPages(): MeetingPage[] {
    return [...this.recordingPages.keys()].filter((page) => !page.isDestroyed());
  }

  /** Whether the page a choice would go to (the active account's) records. */
  private targetRecords(): boolean {
    if (this.recordingPages.size === 0) return false;
    const pages = this.livePages();
    const page = this.options.chooseTarget ? this.options.chooseTarget(pages) : pages.at(-1);
    return page !== undefined && this.recordingPages.has(page);
  }

  private livePages(): MeetingPage[] {
    for (let index = this.pages.length - 1; index >= 0; index -= 1) {
      if (this.pages[index]!.isDestroyed()) this.pages.splice(index, 1);
    }
    return [...this.pages];
  }

  private drop(page: MeetingPage): void {
    const index = this.pages.indexOf(page);
    if (index >= 0) this.pages.splice(index, 1);
  }

  private setCanRecord(canRecord: boolean): void {
    if (this.cannotRecord) clearTimeout(this.cannotRecord);
    this.cannotRecord = null;
    if (canRecord === this.options.store.canRecord()) return;
    this.options.store.setCanRecord(canRecord);
    this.options.log(
      canRecord
        ? "Meeting detection: a page can record here."
        : "Meeting detection: no page can record here.",
    );
    this.apply();
  }

  private setCanRecordLater(canRecord: boolean): void {
    if (this.cannotRecord) clearTimeout(this.cannotRecord);
    this.cannotRecord = setTimeout(() => {
      this.cannotRecord = null;
      if (this.livePages().length === 0) this.setCanRecord(canRecord);
    }, CANNOT_RECORD_AFTER_MS);
    this.cannotRecord.unref?.();
  }

  private clearPending(): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private usable(): boolean {
    return Boolean(this.options.helperPath) && this.options.available;
  }

  private autoRecord(): boolean {
    return this.options.store.autoRecord?.() === true;
  }

  private calendarRemindersOn(): boolean {
    return this.options.store.calendarReminders?.() !== false;
  }

  /** Reminders run while they're on and a page here can record, whether or not calls are noticed. */
  private remindersWanted(): boolean {
    return this.calendarRemindersOn() && this.options.store.canRecord();
  }

  private apply(): void {
    if (this.reminders) {
      if (this.remindersWanted()) this.reminders.start();
      else this.reminders.stop();
    }
    const wanted = this.usable() && this.options.store.enabled() && this.options.store.canRecord();
    this.prompter.setEnabled(wanted, this.now());
    if (wanted && !this.running) {
      this.running = true;
      this.spawnHelper();
      this.timer = setInterval(() => this.tick(this.now()), 1_000);
      this.timer.unref?.();
    } else if (!wanted && this.running) {
      this.stop();
    }
  }

  private spawnHelper(): void {
    if (!this.options.helperPath || !this.running) return;
    const spawnProcess = this.options.spawnProcess ?? spawn;
    let child: ChildProcess;
    try {
      child = spawnProcess(this.options.helperPath, ["--watch-microphone"], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch (error) {
      this.options.log("Meeting detection: couldn't start its helper.", error);
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.watching = false;
    let buffered = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (text: string) => {
      buffered += text;
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
        const event = line ? parseWatchLine(line) : null;
        if (event) this.receive(event);
      }
    });
    const ended = () => {
      if (this.child !== child) return false;
      this.child = null;
      this.watching = false;
      this.prompter.observe([], this.now());
      this.scheduleRestart();
      return true;
    };
    child.on("error", (error) => {
      this.options.log("Meeting detection: its helper failed.", error);
      // It never started, so no "exit" follows.
      if (child.pid === undefined) ended();
    });
    child.on("exit", (code, signal) => {
      if (ended()) {
        this.options.log(`Meeting detection: its helper exited (${signal ?? code}).`);
      }
    });
  }

  private receive(event: WatchEvent): void {
    if (event.kind === "users") {
      this.restartDelay = RESTART_MIN_MS;
      this.setProblem(null);
      this.watching = true;
      const now = this.now();
      this.prompter.observe(event.users, now);
      this.checkCalendarEnd(now);
      return;
    }
    this.options.log(`Meeting detection: ${event.code}: ${event.message}`);
    this.setProblem(PROBLEMS[event.code] ?? "Calls can't be noticed on this computer right now.");
  }

  private scheduleRestart(): void {
    if (!this.running || this.restart) return;
    const delay = this.restartDelay;
    this.restartDelay = Math.min(this.restartDelay * 2, RESTART_MAX_MS);
    this.restart = setTimeout(() => {
      this.restart = null;
      this.spawnHelper();
    }, delay);
    this.restart.unref?.();
  }

  private setProblem(problem: string | null): void {
    if (problem === this.problem) return;
    this.problem = problem;
    this.changed();
  }
}

const OUTCOMES: Record<MeetingPromptOutcome, string> = {
  chosen: "the person chose it",
  dismissed: "the person closed the question",
  expired: "the question timed out",
};

const PRESENTED: Record<MeetingPrompt["kind"], string> = {
  record: "asked to record a call",
  stop: "asked to stop recording",
  recording: "said a call is being recorded",
  stopped: "said the recording stopped by itself",
  join: "offered to join a calendar meeting",
};

/**
 * A reminder that gives way to a question about the call before it (it
 * ended, or its recording stopped by itself) is only set aside: it comes back
 * once that is answered. One that gives way to a call starting is over: the
 * person is joining a call.
 */
function setAside(by: MeetingPrompt): ReminderOutcome {
  return by.kind === "stop" || by.kind === "stopped" ? "set-aside" : "expired";
}
