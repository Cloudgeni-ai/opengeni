import { describe, expect, jest, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { electronStub } from "./electron-stub";

mock.module("electron", () => electronStub);

import { DESKTOP_IPC, type DesktopMeetingRequest } from "../src/contract";
import {
  CALENDAR_OVERRUN_MS,
  ENDED_AFTER_MS,
  joinPrompt,
  MeetingDetection,
  MeetingDetectionStore,
  PROMPT_AFTER_MS,
  promptRequest,
  promptText,
  QUIET_CALL_MS,
  STOP_UNANSWERED_MS,
  type MeetingPage,
  type MeetingPrompt,
  type MeetingPromptOutcome,
  type MicrophoneUser,
} from "../src/main/meeting-detection";
import {
  CalendarReminders,
  JOIN_LATE_MS,
  JOINED_NEXT_MS,
  parseUpcomingMeetings,
  POLL_MS,
  POLL_SOON_MS,
  RECHECK_CALENDAR_MS,
  REMIND_BEFORE_MS,
  REMINDER_TICK_MS,
  reminderDue,
  type CalendarMeeting,
  type JoinReminder,
  type UpcomingMeetings,
} from "../src/main/meeting-detection/reminders";
import { ENGLISH_MEETING_WORDS } from "../src/main/meeting-detection/words";

const START = Date.parse("2026-11-03T10:00:00Z");
const MINUTE = 60_000;

function wire(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt-sync",
    provider: "google",
    title: "Weekly sync",
    private: false,
    startsAt: new Date(START).toISOString(),
    endsAt: new Date(START + 30 * MINUTE).toISOString(),
    joinUrl: "https://meet.google.com/abc-defg-hij",
    service: "Google Meet",
    unanswered: false,
    ...overrides,
  };
}

function meeting(overrides: Partial<CalendarMeeting> = {}): CalendarMeeting {
  return parseUpcomingMeetings({ calendar: "connected", meetings: [wire()] })!.meetings.map(
    (parsed) => ({ ...parsed, ...overrides }),
  )[0]!;
}

function reminder(overrides: Partial<JoinReminder> = {}): JoinReminder {
  return {
    accountId: "account-a",
    meeting: meeting(),
    replace: false,
    shownAt: START - REMIND_BEFORE_MS,
    timeoutMs: REMIND_BEFORE_MS + JOIN_LATE_MS,
    ...overrides,
  };
}

describe("reading upcoming meetings", () => {
  test("keeps meetings with an https join link, soonest first; drops the rest", () => {
    const parsed = parseUpcomingMeetings({
      calendar: "connected",
      meetings: [
        wire({ id: "later", startsAt: new Date(START + 10 * MINUTE).toISOString() }),
        wire({ id: "first" }),
        wire({ id: "plain-http", joinUrl: "http://meet.google.com/abc-defg-hij" }),
        wire({ id: "scheme", joinUrl: "zoommtg://zoom.us/join" }),
        wire({ id: "other-calendar", provider: "yahoo" }),
        wire({ id: "no-time", startsAt: "soon" }),
        wire({ id: "", title: "no id" }),
        wire({ id: "no-service", service: " " }),
        null,
      ],
    });
    expect(parsed?.calendar).toBe("connected");
    expect(parsed?.meetings.map((item) => item.id)).toEqual(["first", "no-service", "later"]);
    expect(parsed?.meetings[1]!.service).toBe("Meeting");
    expect(parseUpcomingMeetings({ calendar: "none", meetings: [] })).toEqual({
      calendar: "none",
      complete: true,
      meetings: [],
    });
    expect(
      parseUpcomingMeetings({ calendar: "connected", complete: false, meetings: [] })?.complete,
    ).toBe(false);
    expect(parseUpcomingMeetings({ meetings: [] })).toBeNull();
    expect(parseUpcomingMeetings(null)).toBeNull();
  });
});

describe("the reminder's card", () => {
  test("names the meeting, when it starts and its service, with one action", () => {
    expect(promptText(joinPrompt(reminder()))).toEqual({
      question: "Weekly sync",
      reason: "Starting now · Google Meet",
      action: "Join and start recording",
      dismiss: "Not now",
    });
    // Only a card shown over 30 s before the start, which reminders no longer do, counts minutes.
    expect(promptText(joinPrompt(reminder({ shownAt: START - MINUTE }))).reason).toBe(
      "Starts in 1 min · Google Meet",
    );
    expect(promptText(joinPrompt(reminder({ shownAt: START + 3 * MINUTE + 5_000 }))).reason).toBe(
      "Started 3 min ago · Google Meet",
    );
    expect(promptText(joinPrompt(reminder({ replace: true }))).action).toBe(
      "Join and record this one",
    );
    expect(promptText(joinPrompt(reminder({ meeting: meeting({ title: "" }) }))).question).toBe(
      "Meeting",
    );
    // The card floats over a screen being shared: a private event isn't named.
    expect(
      promptText(joinPrompt(reminder({ meeting: meeting({ private: true, title: "Doctor" }) })))
        .question,
    ).toBe("Private meeting");
  });

  test("joining records that calendar event; a private one isn't named after it", () => {
    expect(promptRequest(joinPrompt(reminder()))).toEqual({
      kind: "record",
      app: "Google Meet",
      title: "Weekly sync",
      calendarEvent: { provider: "google", id: "evt-sync" },
    });
    expect(
      promptRequest(
        joinPrompt(
          reminder({ meeting: meeting({ private: true, title: "Doctor" }), replace: true }),
        ),
      ),
    ).toEqual({
      kind: "record",
      app: "Google Meet",
      title: "Google Meet",
      calendarEvent: { provider: "google", id: "evt-sync" },
      replace: true,
    });
  });
});

describe("the reminders switch", () => {
  test("on unless turned off, kept beside the others", () => {
    const dir = mkdtempSync(join(tmpdir(), "meetings-"));
    try {
      expect(new MeetingDetectionStore(dir).calendarReminders()).toBe(true);
      new MeetingDetectionStore(dir).setCalendarReminders(false);
      new MeetingDetectionStore(dir).setEnabled(false);
      expect(new MeetingDetectionStore(dir).calendarReminders()).toBe(false);
      expect(new MeetingDetectionStore(dir).enabled()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

class FakePage implements MeetingPage {
  readonly sent: DesktopMeetingRequest[] = [];
  constructor(readonly id: number) {}
  isDestroyed() {
    return false;
  }
  send(channel: string, request: unknown) {
    if (channel === DESKTOP_IPC.meetingDetectionRequest)
      this.sent.push(request as DesktopMeetingRequest);
  }
}

const zoom: MicrophoneUser = {
  pid: 200,
  name: "zoom.us",
  path: null,
  bundleId: "us.zoom.xos",
  owners: [],
};

/** Detection with reminders from a calendar the test sets, a fake card and a clock it sets. */
function reminders(
  options: {
    calendar?: "connected" | "none";
    meetings?: unknown[];
    on?: boolean;
    chooseTarget?: (pages: readonly MeetingPage[]) => MeetingPage | undefined;
  } = {},
) {
  let now = START - 10 * MINUTE;
  let on = options.on ?? true;
  let active: string | null = "account-a";
  /** Since when the other participants' audio has been silent; null for none recorded. */
  let quietSince: number | null = null;
  let body: unknown = {
    calendar: options.calendar ?? "connected",
    meetings: options.meetings ?? [wire()],
  };
  const reads: string[] = [];
  const opened: string[] = [];
  const cards: Array<{
    prompt: MeetingPrompt;
    done: (outcome: MeetingPromptOutcome) => void;
    closed: boolean;
  }> = [];
  const log: string[] = [];
  let revealed = 0;
  const helper = Object.assign(new EventEmitter(), {
    stdout: Object.assign(new EventEmitter(), { setEncoding() {} }),
    stdin: { end() {} },
    exitCode: null,
    signalCode: null,
    kill() {},
  });
  const subject = new MeetingDetection({
    helperPath: "/fake/helper",
    available: true,
    own: {
      pid: 1,
      bundlePrefix: "com.example.desktop",
      root: "/Applications/E.app/",
      platform: "darwin",
    },
    store: {
      enabled: () => true,
      setEnabled: () => {},
      calendarReminders: () => on,
      setCalendarReminders: (value) => {
        on = value;
      },
      canRecord: () => true,
      setCanRecord: () => {},
    },
    view: {
      show: (prompt, done) => {
        // Answering it puts it away, as the real card does.
        const card = {
          prompt,
          done: (outcome: MeetingPromptOutcome) => {
            card.closed = true;
            done(outcome);
          },
          closed: false,
        };
        cards.push(card);
        return { close: () => (card.closed = true) };
      },
    },
    reveal: () => {
      revealed += 1;
    },
    ...(options.chooseTarget ? { chooseTarget: options.chooseTarget } : {}),
    audioQuietSince: () => quietSince,
    calendar: {
      account: () => (active ? { id: active } : null),
      upcoming: async (accountId) => {
        reads.push(accountId);
        return body;
      },
      openUrl: (url) => opened.push(url),
    },
    log: (message) => log.push(message),
    spawnProcess: (() => helper) as never,
    now: () => now,
  });
  subject.start();
  /** Let the read the reminders started settle. */
  const settle = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  };
  /** The clock moves to `at`, and the reminders look again. */
  const at = async (time: number) => {
    now = time;
    subject.refreshCalendar();
    await settle();
  };
  const shown = () => cards.filter((card) => !card.closed && card.prompt.kind === "join");
  return {
    subject,
    cards,
    shown,
    reads,
    opened,
    log,
    at,
    settle,
    revealed: () => revealed,
    setBody: (next: unknown) => {
      body = next;
    },
    setActive: (id: string | null) => {
      active = id;
    },
    /** The other participants were last heard at `time` (null: no computer audio recorded). */
    setQuietSince: (time: number | null) => {
      quietSince = time;
    },
    /** The clock moves, and nothing else happens. */
    setNow: (time: number) => {
      now = time;
    },
    microphone: (users: MicrophoneUser[], time: number) => {
      now = time;
      helper.stdout.emit("data", `${JSON.stringify({ event: "microphone", users })}\n`);
    },
  };
}

describe("reminders before calendar meetings", () => {
  test("30 seconds before, the card offers to join; choosing it opens the link and starts its recording", async () => {
    const run = reminders();
    const page = new FakePage(1);
    run.subject.listen(page, true);
    await run.settle();
    expect(run.reads).toEqual(["account-a"]);
    await run.at(START - REMIND_BEFORE_MS - 1_000);
    expect(run.shown()).toHaveLength(0);
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.shown()).toHaveLength(1);
    const card = run.shown()[0]!;
    expect(promptText(card.prompt).reason).toBe("Starting now · Google Meet");
    // It stays until a few minutes after the start, unless dismissed.
    expect(card.prompt.kind === "join" && card.prompt.reminder.timeoutMs).toBe(
      REMIND_BEFORE_MS + JOIN_LATE_MS,
    );
    card.done("chosen");
    expect(run.opened).toEqual(["https://meet.google.com/abc-defg-hij"]);
    // A page records in the background: the window doesn't jump in front of the meeting.
    expect(run.revealed()).toBe(0);
    expect(page.sent).toEqual([
      {
        kind: "record",
        app: "Google Meet",
        title: "Weekly sync",
        calendarEvent: { provider: "google", id: "evt-sync" },
      },
    ]);
    // Offered once.
    await run.at(START);
    expect(run.shown()).toHaveLength(0);
    run.subject.shutdown();
  });

  test("with the app's window closed, the choice waits for the page that opens", async () => {
    const run = reminders();
    await run.at(START - REMIND_BEFORE_MS);
    run.shown()[0]!.done("chosen");
    expect(run.opened).toHaveLength(1);
    expect(run.revealed()).toBe(1);
    const page = new FakePage(1);
    run.subject.listen(page, true);
    expect(page.sent.map((request) => request.kind)).toEqual(["record"]);
    run.subject.shutdown();
  });

  test("Not now ends the offer for every meeting due then; a later one is still offered", async () => {
    const run = reminders({
      meetings: [
        wire({ id: "a", title: "Design review" }),
        wire({ id: "b", title: "Also now" }),
        wire({
          id: "c",
          title: "Next",
          startsAt: new Date(START + 30 * MINUTE).toISOString(),
          endsAt: new Date(START + 60 * MINUTE).toISOString(),
        }),
      ],
    });
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.shown().map((card) => promptText(card.prompt).question)).toEqual(["Design review"]);
    run.shown()[0]!.done("dismissed");
    await run.at(START + MINUTE);
    expect(run.shown()).toHaveLength(0);
    await run.at(START + 30 * MINUTE - REMIND_BEFORE_MS);
    expect(run.shown().map((card) => promptText(card.prompt).question)).toEqual(["Next"]);
    expect(run.opened).toEqual([]);
    run.subject.shutdown();
  });

  test("a meeting long started, or cancelled while its card shows, isn't offered", async () => {
    const run = reminders();
    await run.at(START + JOIN_LATE_MS);
    expect(run.shown()).toHaveLength(0);
    const fresh = reminders();
    await fresh.at(START - 30_000);
    expect(fresh.shown()).toHaveLength(1);
    fresh.setBody({ calendar: "connected", meetings: [] });
    await fresh.at(START - 20_000);
    expect(fresh.cards.filter((card) => card.prompt.kind === "join")[0]!.closed).toBe(true);
    run.subject.shutdown();
    fresh.subject.shutdown();
  });

  test("a calendar that couldn't be read doesn't take a showing card for cancelled", async () => {
    const run = reminders();
    await run.at(START - 30_000);
    const card = run.shown()[0]!;
    run.setBody({ calendar: "connected", complete: false, meetings: [] });
    await run.at(START - 20_000);
    expect(card.closed).toBe(false);
    // A complete answer without it: cancelled.
    run.setBody({ calendar: "connected", complete: true, meetings: [] });
    await run.at(START - 10_000);
    expect(card.closed).toBe(true);
    run.subject.shutdown();
  });

  test("a calendar read that finishes after shutdown shows nothing", async () => {
    const run = reminders();
    // The first read is still on its way.
    run.subject.shutdown();
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.cards).toHaveLength(0);
  });

  test("a recording's question to stop isn't covered by a reminder", async () => {
    const run = reminders();
    const page = new FakePage(1);
    run.subject.listen(page, true);
    await run.at(START - 20 * MINUTE);
    run.microphone([zoom], START - 20 * MINUTE);
    run.microphone([zoom], START - 20 * MINUTE + PROMPT_AFTER_MS);
    run.cards[0]!.done("chosen");
    run.subject.setRecording(page, true);
    run.microphone([], START - 2 * MINUTE);
    run.microphone([], START - 2 * MINUTE + ENDED_AFTER_MS);
    const stop = run.cards.find((card) => card.prompt.kind === "stop")!;
    expect(stop.closed).toBe(false);
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.shown()).toHaveLength(0);
    expect(stop.closed).toBe(false);
    // Once it's answered, the reminder shows.
    stop.done("chosen");
    run.subject.setRecording(page, false);
    await run.at(START - 30_000);
    expect(run.shown().map((card) => promptText(card.prompt).action)).toEqual([
      "Join and start recording",
    ]);
    run.subject.shutdown();
  });

  test("without a calendar, a window coming to the front checks again, not too often", async () => {
    const run = reminders({ calendar: "none", meetings: [] });
    await run.settle();
    const reads = run.reads.length;
    run.subject.windowFocused();
    await run.settle();
    expect(run.reads).toHaveLength(reads);
    await run.at(START - 9 * MINUTE);
    const after = run.reads.length;
    run.subject.windowFocused();
    await run.settle();
    expect(run.reads).toHaveLength(after);
    // A while later, a focus reads again; once a calendar is connected, focus doesn't.
    run.setNow(START - 9 * MINUTE + RECHECK_CALENDAR_MS);
    run.setBody({ calendar: "connected", meetings: [] });
    run.subject.windowFocused();
    await run.settle();
    expect(run.reads).toHaveLength(after + 1);
    expect(run.subject.status()).toMatchObject({ calendar: "connected" });
    run.setNow(START - 8 * MINUTE);
    run.subject.windowFocused();
    await run.settle();
    expect(run.reads).toHaveLength(after + 1);
    run.subject.shutdown();
  });

  test("no calendar: no card, and the status says so", async () => {
    const run = reminders({ calendar: "none", meetings: [] });
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.cards).toHaveLength(0);
    expect(run.subject.status()).toMatchObject({ calendarReminders: true, calendar: "none" });
    run.subject.shutdown();
  });

  test("turned off, the calendar isn't read and nothing shows", async () => {
    const run = reminders({ on: false });
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.reads).toEqual([]);
    expect(run.cards).toHaveLength(0);
    expect(run.subject.update({ calendarReminders: true })).toMatchObject({
      calendarReminders: true,
    });
    await run.settle();
    expect(run.reads).toEqual(["account-a"]);
    expect(run.shown()).toHaveLength(1);
    run.subject.update({ calendarReminders: false });
    expect(run.cards.every((card) => card.closed)).toBe(true);
    run.subject.shutdown();
  });

  test("while an earlier meeting is recorded, joining switches recordings; one joined early isn't offered", async () => {
    const run = reminders();
    const page = new FakePage(1);
    run.subject.listen(page, true);
    await run.at(START - 40 * MINUTE);
    run.subject.setRecording(page, true);
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    expect(promptText(card.prompt).action).toBe("Join and record this one");
    card.done("chosen");
    expect(page.sent.at(-1)).toMatchObject({ kind: "record", replace: true });

    const early = reminders();
    const earlyPage = new FakePage(2);
    early.subject.listen(earlyPage, true);
    await early.at(START - 3 * MINUTE);
    early.subject.setRecording(earlyPage, true);
    await early.at(START - REMIND_BEFORE_MS);
    expect(early.shown()).toHaveLength(0);
    run.subject.shutdown();
    early.subject.shutdown();
  });

  test("a recording in another account isn't switched: the active account starts its own", async () => {
    const active = new FakePage(1);
    const other = new FakePage(2);
    const run = reminders({ chooseTarget: (pages) => pages.find((page) => page === active) });
    run.subject.listen(active, true);
    run.subject.listen(other, true);
    await run.at(START - 40 * MINUTE);
    run.subject.setRecording(other, true);
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    expect(promptText(card.prompt).action).toBe("Join and start recording");
    card.done("chosen");
    expect(active.sent.at(-1)).toMatchObject({ kind: "record" });
    expect(active.sent.at(-1)).not.toHaveProperty("replace");
    expect(other.sent).toEqual([]);
    run.subject.shutdown();
  });

  test("only the active account reminds: switching takes its card back and reads the new one", async () => {
    const run = reminders();
    const page = new FakePage(1);
    run.subject.listen(page, true);
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    run.setActive("account-b");
    run.subject.accountChanged();
    expect(card.closed).toBe(true);
    await run.settle();
    expect(run.reads.at(-1)).toBe("account-b");
    // A choice that arrives for the account before is not carried out.
    card.done("chosen");
    expect(run.opened).toEqual([]);
    expect(page.sent).toEqual([]);
    // Signed out: nothing is read.
    run.setActive(null);
    run.subject.accountChanged();
    const reads = run.reads.length;
    await run.at(START);
    expect(run.reads).toHaveLength(reads);
    run.subject.shutdown();
  });

  test("a call that starts is asked about first; the reminder doesn't cover its question", async () => {
    const run = reminders();
    await run.at(START - 2 * MINUTE);
    run.microphone([zoom], START - 2 * MINUTE);
    run.microphone([zoom], START - 2 * MINUTE + PROMPT_AFTER_MS);
    expect(run.cards.map((card) => card.prompt.kind)).toEqual(["record"]);
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.shown()).toHaveLength(0);
    // And a call's question takes a reminder's place, which then counts as offered.
    const other = reminders();
    await other.at(START - REMIND_BEFORE_MS);
    expect(other.shown()).toHaveLength(1);
    other.microphone([zoom], START - 50_000);
    other.microphone([zoom], START - 50_000 + PROMPT_AFTER_MS);
    expect(other.cards.map((card) => card.prompt.kind)).toEqual(["join", "record"]);
    expect(other.log).toContain("Meeting reminders: the reminder timed out.");
    other.cards[1]!.done("dismissed");
    await other.at(START);
    expect(other.cards.filter((card) => card.prompt.kind === "join")).toHaveLength(1);
    run.subject.shutdown();
    other.subject.shutdown();
  });

  test("Not now on a call just before a meeting: no reminder for the meeting the person is in", async () => {
    const run = reminders();
    await run.at(START - 2 * MINUTE);
    run.microphone([zoom], START - 2 * MINUTE);
    run.microphone([zoom], START - 2 * MINUTE + PROMPT_AFTER_MS);
    run.cards[0]!.done("dismissed");
    await run.at(START - REMIND_BEFORE_MS);
    await run.at(START + MINUTE);
    expect(run.cards.map((card) => card.prompt.kind)).toEqual(["record"]);
    run.subject.shutdown();
  });

  test("a call's question still up when the reminder is due: Not now doesn't bring the reminder", async () => {
    const run = reminders();
    await run.at(START - 2 * MINUTE);
    run.microphone([zoom], START - 2 * MINUTE);
    run.microphone([zoom], START - 2 * MINUTE + PROMPT_AFTER_MS);
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.shown()).toHaveLength(0);
    run.cards[0]!.done("dismissed");
    await run.at(START - REMIND_BEFORE_MS + 15_000);
    await run.at(START);
    expect(run.cards.map((card) => card.prompt.kind)).toEqual(["record"]);
    run.subject.shutdown();
  });

  test("Not now during a calendar meeting lasts until it ends, through any mute", async () => {
    const run = reminders();
    await run.at(START + MINUTE);
    // The reminder showed; joining from the calendar instead asks about the call.
    run.microphone([zoom], START + MINUTE);
    run.microphone([zoom], START + MINUTE + PROMPT_AFTER_MS);
    const record = run.cards.find((card) => card.prompt.kind === "record")!;
    record.done("dismissed");
    // Muted for a quarter of an hour, then back in the same meeting.
    run.microphone([], START + 2 * MINUTE);
    run.microphone([], START + 2 * MINUTE + ENDED_AFTER_MS + 1);
    run.microphone([zoom], START + 17 * MINUTE);
    run.microphone([zoom], START + 17 * MINUTE + PROMPT_AFTER_MS);
    expect(run.cards.filter((card) => card.prompt.kind === "record")).toHaveLength(1);
    // The meeting is over: the next call is asked about.
    run.microphone([], START + 25 * MINUTE);
    run.microphone([], START + 25 * MINUTE + ENDED_AFTER_MS + 1);
    run.microphone([zoom], START + 31 * MINUTE);
    run.microphone([zoom], START + 31 * MINUTE + PROMPT_AFTER_MS);
    expect(run.cards.filter((card) => card.prompt.kind === "record")).toHaveLength(2);
    run.subject.shutdown();
  });

  test("a mute just before the next meeting doesn't lose that meeting's reminder", async () => {
    const run = reminders();
    await run.at(START - 40 * MINUTE);
    run.microphone([zoom], START - 40 * MINUTE);
    run.microphone([zoom], START - 40 * MINUTE + PROMPT_AFTER_MS);
    run.cards[0]!.done("dismissed");
    // Muted long enough to end a call, 8 minutes before the next meeting.
    run.microphone([], START - 8 * MINUTE);
    run.microphone([], START - 8 * MINUTE + ENDED_AFTER_MS + 1);
    run.microphone([zoom], START - 8 * MINUTE + 20_000);
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.shown()).toHaveLength(1);
    expect(run.cards.filter((card) => card.prompt.kind === "record")).toHaveLength(1);
    run.subject.shutdown();
  });

  test("Not now on a short call before a meeting: once it has clearly ended, the meeting's reminder shows", async () => {
    const run = reminders();
    await run.at(START - 6 * MINUTE);
    run.microphone([zoom], START - 6 * MINUTE);
    run.microphone([zoom], START - 6 * MINUTE + PROMPT_AFTER_MS);
    run.cards[0]!.done("dismissed");
    run.microphone([], START - 4 * MINUTE);
    run.microphone([], START - 4 * MINUTE + ENDED_AFTER_MS + 1);
    // Off the microphone 3 minutes: a long mute or the end; it waits to tell.
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.shown()).toHaveLength(0);
    // Off 5 minutes: that call ended, and the meeting is still to join.
    await run.at(START + MINUTE + 15_000);
    expect(run.shown()).toHaveLength(1);
    run.subject.shutdown();
  });

  test("Not now, then muted just as the reminder comes due: no reminder once the call is back", async () => {
    const run = reminders();
    await run.at(START - 5 * MINUTE);
    run.microphone([zoom], START - 5 * MINUTE);
    run.microphone([zoom], START - 5 * MINUTE + PROMPT_AFTER_MS);
    run.cards[0]!.done("dismissed");
    run.microphone([], START - 2 * MINUTE);
    run.microphone([], START - 2 * MINUTE + ENDED_AFTER_MS + 1);
    await run.at(START - REMIND_BEFORE_MS);
    await run.at(START);
    run.microphone([zoom], START + 30_000);
    await run.at(START + 2 * MINUTE);
    await run.at(START + 4 * MINUTE);
    expect(run.cards.map((card) => card.prompt.kind)).toEqual(["record"]);
    run.subject.shutdown();
  });

  test("Not now on a meeting that runs over: a mute after its scheduled end doesn't ask again", async () => {
    const run = reminders();
    await run.at(START + MINUTE);
    run.microphone([zoom], START + MINUTE);
    run.microphone([zoom], START + MINUTE + PROMPT_AFTER_MS);
    run.cards.find((card) => card.prompt.kind === "record")!.done("dismissed");
    // The meeting was booked until START + 30 minutes; at 35 the person mutes.
    run.microphone([], START + 35 * MINUTE);
    run.microphone([], START + 35 * MINUTE + ENDED_AFTER_MS + 1);
    run.microphone([zoom], START + 35 * MINUTE + 20_000);
    run.microphone([zoom], START + 35 * MINUTE + 20_000 + PROMPT_AFTER_MS);
    expect(run.cards.filter((card) => card.prompt.kind === "record")).toHaveLength(1);
    run.subject.shutdown();
  });

  test("a call from long before still gets the next meeting's reminder", async () => {
    const run = reminders();
    await run.at(START - 40 * MINUTE);
    run.microphone([zoom], START - 40 * MINUTE);
    run.microphone([zoom], START - 40 * MINUTE + PROMPT_AFTER_MS);
    run.cards[0]!.done("dismissed");
    await run.at(START - REMIND_BEFORE_MS);
    expect(run.shown()).toHaveLength(1);
    run.subject.shutdown();
  });
});

describe("the reminder waits for the person", () => {
  const joinCards = (run: ReturnType<typeof reminders>) =>
    run.cards.filter((card) => card.prompt.kind === "join");

  test("it stays while the meeting starts, its line keeping time, until 15 minutes in", async () => {
    const run = reminders();
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    const prompt = card.prompt as Extract<MeetingPrompt, { kind: "join" }>;
    // Up until the meeting is well under way, not five minutes after its start.
    expect(JOIN_LATE_MS).toBe(15 * MINUTE);
    expect(prompt.reminder.timeoutMs).toBe(REMIND_BEFORE_MS + 15 * MINUTE);
    // Its line says how long ago the meeting started, as time passes.
    const line = (at: number) => promptText(prompt, ENGLISH_MEETING_WORDS, at).reason;
    expect(line(START - REMIND_BEFORE_MS)).toBe("Starting now · Google Meet");
    expect(line(START + 59_000)).toBe("Starting now · Google Meet");
    expect(line(START + 5 * MINUTE)).toBe("Started 5 min ago · Google Meet");
    // Read again every minute while it waits; still listed, so it stays.
    for (let time = START; time < START + 15 * MINUTE; time += MINUTE) await run.at(time);
    expect(card.closed).toBe(false);
    expect(run.reads.length).toBeGreaterThanOrEqual(15);
    // Its own timer ends it then: not offered again.
    card.done("expired");
    await run.at(START + 16 * MINUTE);
    expect(joinCards(run)).toHaveLength(1);
    // A meeting that started 15 minutes ago is not offered at all.
    const late = reminders();
    await late.at(START + 15 * MINUTE);
    expect(late.cards).toHaveLength(0);
    run.subject.shutdown();
    late.subject.shutdown();
  });

  test("a short meeting's card goes when it ends", async () => {
    const run = reminders({
      meetings: [wire({ endsAt: new Date(START + 10 * MINUTE).toISOString() })],
    });
    await run.at(START - REMIND_BEFORE_MS);
    const prompt = run.shown()[0]!.prompt as Extract<MeetingPrompt, { kind: "join" }>;
    expect(prompt.reminder.timeoutMs).toBe(REMIND_BEFORE_MS + 10 * MINUTE);
    run.subject.shutdown();
  });

  test("a card left up past its time (the computer slept) goes", async () => {
    const run = reminders();
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    await run.at(START + 15 * MINUTE);
    // Its own timer may still be held by the pointer for a moment.
    expect(card.closed).toBe(false);
    await run.at(START + 17 * MINUTE);
    expect(card.closed).toBe(true);
    run.subject.shutdown();
  });

  test("a meeting taken off the calendar after its start takes its card down", async () => {
    const run = reminders();
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    await run.at(START + 5 * MINUTE);
    expect(card.closed).toBe(false);
    run.setBody({ calendar: "connected", complete: true, meetings: [] });
    await run.at(START + 10 * MINUTE);
    expect(card.closed).toBe(true);
    run.subject.shutdown();
  });

  test("switching to another account and back brings the card back", async () => {
    const run = reminders();
    await run.at(START - REMIND_BEFORE_MS);
    const first = run.shown()[0]!;
    // The other account has no calendar: no card while it is in front.
    run.setBody({ calendar: "none", meetings: [] });
    run.setActive("account-b");
    run.subject.accountChanged();
    expect(first.closed).toBe(true);
    await run.at(START + MINUTE);
    expect(run.shown()).toHaveLength(0);
    // Back: the meeting hasn't been answered, so it is offered again.
    run.setBody({ calendar: "connected", meetings: [wire()] });
    run.setActive("account-a");
    run.subject.accountChanged();
    await run.at(START + 2 * MINUTE);
    expect(run.shown()).toHaveLength(1);
    expect(promptText(run.shown()[0]!.prompt).reason).toBe("Started 2 min ago · Google Meet");
    // Not now, then switching away and back: it stays answered.
    run.shown()[0]!.done("dismissed");
    run.setActive("account-b");
    run.subject.accountChanged();
    run.setActive("account-a");
    run.subject.accountChanged();
    await run.at(START + 3 * MINUTE);
    expect(joinCards(run)).toHaveLength(2);
    run.subject.shutdown();
  });

  test("the question about the call before takes its place; once answered, the card comes back", async () => {
    const run = reminders();
    const page = new FakePage(1);
    run.subject.listen(page, true);
    // An earlier call, recorded, runs into the meeting's start.
    await run.at(START - 40 * MINUTE);
    run.microphone([zoom], START - 40 * MINUTE);
    run.microphone([zoom], START - 40 * MINUTE + PROMPT_AFTER_MS);
    run.cards[0]!.done("chosen");
    run.subject.setRecording(page, true);
    run.microphone([zoom], START - MINUTE);
    await run.at(START - REMIND_BEFORE_MS);
    expect(promptText(joinCards(run)[0]!.prompt).action).toBe("Join and record this one");
    // That call ends: Meeting over? takes the card.
    run.microphone([], START + MINUTE);
    run.microphone([], START + MINUTE + ENDED_AFTER_MS);
    const stop = run.cards.at(-1)!;
    expect(stop.prompt.kind).toBe("stop");
    expect(run.log).toContain("Meeting reminders: the reminder gave way to another question.");
    // While it asks, the reminder waits.
    await run.at(START + 2 * MINUTE);
    expect(joinCards(run)).toHaveLength(1);
    // Answered: the reminder is back, to start recording the meeting.
    stop.done("chosen");
    run.subject.setRecording(page, false);
    await run.at(START + 2 * MINUTE + REMINDER_TICK_MS);
    expect(joinCards(run)).toHaveLength(2);
    const back = joinCards(run)[1]!;
    expect(back.closed).toBe(false);
    expect(promptText(back.prompt)).toMatchObject({
      question: "Weekly sync",
      action: "Join and start recording",
    });
    back.done("chosen");
    expect(run.opened).toEqual(["https://meet.google.com/abc-defg-hij"]);
    run.subject.shutdown();
  });

  /** An earlier call, recorded, runs into the meeting; it ends after the reminder shows. */
  async function backToBack() {
    const run = reminders();
    const page = new FakePage(1);
    run.subject.listen(page, true);
    await run.at(START - 40 * MINUTE);
    run.microphone([zoom], START - 40 * MINUTE);
    run.microphone([zoom], START - 40 * MINUTE + PROMPT_AFTER_MS);
    run.cards[0]!.done("chosen");
    run.subject.setRecording(page, true);
    run.microphone([zoom], START - MINUTE);
    await run.at(START - REMIND_BEFORE_MS);
    run.microphone([], START + MINUTE);
    run.microphone([], START + MINUTE + ENDED_AFTER_MS);
    const stop = run.cards.at(-1)!;
    expect(stop.prompt.kind).toBe("stop");
    return { ...run, page, stop };
  }

  test("back in a call while asked whether the one before is over: the reminder doesn't come back", async () => {
    const run = await backToBack();
    // The person joined the meeting by hand: a call holds the microphone again.
    run.microphone([zoom], START + 2 * MINUTE);
    run.microphone([zoom], START + 2 * MINUTE + PROMPT_AFTER_MS);
    expect(run.stop.closed).toBe(true);
    // Offering to join, and switch the recording, would open the meeting twice.
    for (let time = START + 3 * MINUTE; time <= START + 15 * MINUTE; time += MINUTE) {
      await run.at(time);
    }
    expect(joinCards(run)).toHaveLength(1);
    expect(run.log).toContain(
      "Meeting reminders: back in a call; the reminder that gave way is over.",
    );
    expect(run.opened).toEqual([]);
    run.subject.shutdown();
  });

  test("the recording stopping by itself says so before the reminder comes back", async () => {
    const run = await backToBack();
    // Nobody answers, and no call is on: the recording stops by itself.
    const stoppedAt = START + MINUTE + ENDED_AFTER_MS + STOP_UNANSWERED_MS;
    run.microphone([], stoppedAt);
    expect(run.page.sent.at(-1)).toEqual({ kind: "stop", app: "Zoom" });
    run.subject.setRecording(run.page, false);
    const note = run.cards.at(-1)!;
    expect(note.prompt.kind).toBe("stopped");
    // The note stays its time; the reminder waits for it.
    await run.at(stoppedAt + REMINDER_TICK_MS);
    expect(note.closed).toBe(false);
    expect(joinCards(run)).toHaveLength(1);
    note.done("expired");
    await run.at(stoppedAt + 2 * REMINDER_TICK_MS);
    expect(joinCards(run)).toHaveLength(2);
    expect(promptText(joinCards(run)[1]!.prompt).action).toBe("Join and start recording");
    run.subject.shutdown();
  });

  test("Keep recording, then the meeting joined by hand before the reminder is back: it stays gone", async () => {
    const run = await backToBack();
    run.stop.done("dismissed");
    run.microphone([zoom], START + 2 * MINUTE);
    run.microphone([zoom], START + 2 * MINUTE + PROMPT_AFTER_MS);
    for (
      let time = START + 2 * MINUTE + REMINDER_TICK_MS;
      time <= START + 15 * MINUTE;
      time += MINUTE
    ) {
      await run.at(time);
    }
    expect(joinCards(run)).toHaveLength(1);
    expect(run.log).toContain(
      "Meeting reminders: back in a call; the reminder that gave way is over.",
    );
    expect(run.opened).toEqual([]);
    run.subject.shutdown();
  });

  test("a new link while the card waits: Join opens the new one", async () => {
    const run = reminders();
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    run.setBody({
      calendar: "connected",
      meetings: [wire({ joinUrl: "https://meet.google.com/new-link-abc" })],
    });
    for (let time = START; time <= START + 7 * MINUTE; time += MINUTE) await run.at(time);
    // The same card: nothing it says changed.
    expect(card.closed).toBe(false);
    expect(joinCards(run)).toHaveLength(1);
    card.done("chosen");
    expect(run.opened).toEqual(["https://meet.google.com/new-link-abc"]);
    run.subject.shutdown();
  });

  test("a call just starting when the reminder would come back: it waits to tell, then stays gone", async () => {
    const run = await backToBack();
    run.stop.done("dismissed");
    // The meeting joined by hand: its call takes the microphone just as the reminder ticks.
    const joinedAt = START + 2 * MINUTE;
    run.microphone([zoom], joinedAt);
    await run.at(joinedAt + 1_000);
    expect(joinCards(run)).toHaveLength(1);
    run.microphone([zoom], joinedAt + PROMPT_AFTER_MS);
    for (let time = joinedAt + REMINDER_TICK_MS; time <= START + 15 * MINUTE; time += MINUTE) {
      await run.at(time);
    }
    expect(joinCards(run)).toHaveLength(1);
    expect(run.log).toContain(
      "Meeting reminders: back in a call; the reminder that gave way is over.",
    );
    run.subject.shutdown();
  });

  test("moved while the card waits, read with another calendar failing: the card goes", async () => {
    const run = reminders();
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    // One calendar answers with the event an hour later; another couldn't be read.
    run.setBody({
      calendar: "connected",
      complete: false,
      meetings: [
        wire({
          startsAt: new Date(START + 60 * MINUTE).toISOString(),
          endsAt: new Date(START + 90 * MINUTE).toISOString(),
          joinUrl: "https://meet.google.com/new-link-abc",
        }),
      ],
    });
    for (let time = START; time <= START + 7 * MINUTE; time += MINUTE) await run.at(time);
    expect(card.closed).toBe(true);
    expect(joinCards(run)).toHaveLength(1);
    expect(run.opened).toEqual([]);
    run.subject.shutdown();
  });

  test("moved out of the list, one calendar read and another not: the read one's card goes, the other's stay", async () => {
    const outlook = wire({
      id: "evt-outlook",
      provider: "microsoft",
      title: "Outlook sync",
      source: "cal-outlook",
      startsAt: new Date(START + 10 * MINUTE).toISOString(),
      endsAt: new Date(START + 40 * MINUTE).toISOString(),
    });
    // A second Google account: the same service as the card's, but not read.
    const personal = wire({
      id: "evt-personal",
      title: "Personal sync",
      source: "cal-personal",
      startsAt: new Date(START + 12 * MINUTE).toISOString(),
      endsAt: new Date(START + 40 * MINUTE).toISOString(),
    });
    const run = reminders({ meetings: [wire({ source: "cal-work" }), outlook, personal] });
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    expect(promptText(card.prompt).question).toBe("Weekly sync");
    // The work calendar moved the event beyond the listed window; Outlook and
    // the personal Google calendar couldn't be read.
    run.setBody({
      calendar: "connected",
      complete: false,
      unread: ["cal-outlook", "cal-personal"],
      meetings: [],
    });
    for (let time = START; time <= START + 7 * MINUTE; time += MINUTE) await run.at(time);
    expect(card.closed).toBe(true);
    expect(run.opened).toEqual([]);
    // The unread calendars' meetings, known before, are still offered when due.
    await run.at(START + 10 * MINUTE);
    expect(promptText(joinCards(run).at(-1)!.prompt).question).toBe("Outlook sync");
    joinCards(run).at(-1)!.done("dismissed");
    await run.at(START + 12 * MINUTE);
    expect(promptText(joinCards(run).at(-1)!.prompt).question).toBe("Personal sync");
    // A server that doesn't say which calendar failed keeps every known meeting, as before.
    const older = reminders();
    await older.at(START - REMIND_BEFORE_MS);
    older.setBody({ calendar: "connected", complete: false, meetings: [] });
    for (let time = START; time <= START + 7 * MINUTE; time += MINUTE) await older.at(time);
    expect(older.shown()[0]!.closed).toBe(false);
    run.subject.shutdown();
    older.subject.shutdown();
  });

  test("Join pressed as the card runs out after a short meeting's end: not joined", async () => {
    const run = reminders({
      meetings: [wire({ endsAt: new Date(START + 10 * MINUTE).toISOString() })],
    });
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    // The pointer held the card past its time; Join is pressed just after the end.
    await run.at(START + 10 * MINUTE + 30_000);
    card.done("chosen");
    expect(run.opened).toEqual([]);
    expect(run.log).toContain("Meeting reminders: the meeting is over; not joining.");
    run.subject.shutdown();
  });

  test("renamed while the card waits: the card says the new name", async () => {
    const run = reminders();
    await run.at(START - REMIND_BEFORE_MS);
    const card = run.shown()[0]!;
    run.setBody({ calendar: "connected", meetings: [wire({ title: "Design review" })] });
    for (let time = START; time <= START + 3 * MINUTE; time += MINUTE) await run.at(time);
    expect(card.closed).toBe(true);
    expect(joinCards(run)).toHaveLength(2);
    const renamed = joinCards(run)[1]!;
    expect(renamed.closed).toBe(false);
    expect(promptText(renamed.prompt).question).toBe("Design review");
    // Its time is still until 15 minutes in.
    const { shownAt, timeoutMs } = (renamed.prompt as Extract<MeetingPrompt, { kind: "join" }>)
      .reminder;
    expect(shownAt + timeoutMs).toBe(START + JOIN_LATE_MS);
    run.subject.shutdown();
  });
});

const meet: MicrophoneUser = {
  pid: 300,
  name: "Google Chrome Helper",
  path: null,
  bundleId: "com.google.Chrome.helper",
  owners: [],
};

describe("a meeting tab left on the microphone", () => {
  /**
   * The reminder's meeting joined and recorded, its call in Chrome until
   * `until`. `quiet` says when the other participants were last heard at each
   * minute (null: no computer audio recorded); by default, they went quiet
   * at the start, so only the calendar's end holds the question back.
   */
  async function joined(until: number, quiet: (time: number) => number | null = () => START) {
    const run = reminders();
    const page = new FakePage(1);
    run.subject.listen(page, true);
    await run.at(START - REMIND_BEFORE_MS);
    run.shown()[0]!.done("chosen");
    run.subject.setRecording(page, true);
    for (let time = START; time <= until; time += MINUTE) {
      run.setQuietSince(quiet(time));
      run.microphone([meet], time);
    }
    const stops = () => run.cards.filter((card) => card.prompt.kind === "stop");
    return { ...run, page, stops };
  }
  const end = START + 30 * MINUTE;

  test("still in the call after the calendar meeting ends, people heard: never asked", async () => {
    // The meeting runs over by an hour; the others keep talking.
    const run = await joined(end + 60 * MINUTE, (time) => time);
    expect(run.stops()).toHaveLength(0);
    expect(run.cards.filter((card) => !card.closed)).toHaveLength(0);
    run.subject.shutdown();
    // Without the computer's audio being recorded, nothing tells it's over: not asked either.
    const unheard = await joined(end + 60 * MINUTE, () => null);
    expect(unheard.stops()).toHaveLength(0);
    unheard.subject.shutdown();
    // A long silence during the meeting itself doesn't ask before the calendar's end.
    const silent = await joined(end + CALENDAR_OVERRUN_MS - MINUTE, () => START);
    expect(silent.stops()).toHaveLength(0);
    silent.subject.shutdown();
  });

  test("after the calendar meeting ends, nobody else heard for 15 minutes: the card asks; it doesn't stop by itself", async () => {
    // The others left two minutes before the end; the tab stays open.
    const left = end - 2 * MINUTE;
    const quiet = (time: number) => (time < left ? time : left);
    const run = await joined(left + QUIET_CALL_MS - MINUTE, quiet);
    expect(run.stops()).toHaveLength(0);
    run.microphone([meet], left + QUIET_CALL_MS);
    expect(run.stops()).toHaveLength(1);
    const card = run.stops()[0]!;
    expect(promptText(card.prompt)).toEqual({
      question: "Meeting over?",
      reason: "Nobody else has been heard for 15 minutes. Still recording.",
      action: "Stop recording",
      dismiss: "Keep recording",
    });
    expect(run.log).toContain(
      "Meeting detection: the calendar meeting being recorded ended and nobody else has been heard.",
    );
    const asked = left + QUIET_CALL_MS;
    // The call still holds the microphone: the meeting may be running over.
    run.microphone([meet], asked + 2 * STOP_UNANSWERED_MS);
    expect(card.closed).toBe(false);
    expect(run.page.sent.filter((request) => request.kind === "stop")).toEqual([]);
    // Ignored that long, a short release of the microphone (a mute) still stops nothing.
    run.microphone([], asked + 2 * STOP_UNANSWERED_MS + 1_000);
    run.microphone([meet], asked + 2 * STOP_UNANSWERED_MS + 2_000);
    expect(run.page.sent.filter((request) => request.kind === "stop")).toEqual([]);
    expect(card.closed).toBe(false);
    // Keep recording: not asked again while the tab stays.
    card.done("dismissed");
    run.microphone([meet], end + 2 * 60 * MINUTE);
    expect(run.stops()).toHaveLength(1);
    run.subject.shutdown();
  });

  test("heard again before the 15 minutes are up: not asked until it has been quiet that long", async () => {
    const quiet = (time: number) => (time < end + 10 * MINUTE ? end - MINUTE : end + 10 * MINUTE);
    const run = await joined(end + 24 * MINUTE, quiet);
    expect(run.stops()).toHaveLength(0);
    run.microphone([meet], end + 25 * MINUTE);
    expect(run.stops()).toHaveLength(1);
    run.subject.shutdown();
  });

  test("someone heard again while it asks takes the question back; it may ask after another quiet stretch", async () => {
    const left = end - 2 * MINUTE;
    const run = await joined(left + QUIET_CALL_MS, (time) => (time < left ? time : left));
    expect(run.stops()).toHaveLength(1);
    const card = run.stops()[0]!;
    // The meeting goes on after all: someone speaks.
    const heard = left + QUIET_CALL_MS + 3 * MINUTE;
    run.setQuietSince(heard);
    run.microphone([meet], heard);
    expect(card.closed).toBe(true);
    expect(run.log).toContain(
      "Meeting detection: someone was heard again; took the question back.",
    );
    run.microphone([meet], heard + QUIET_CALL_MS - MINUTE);
    expect(run.stops()).toHaveLength(1);
    run.microphone([meet], heard + QUIET_CALL_MS);
    expect(run.stops()).toHaveLength(2);
    run.subject.shutdown();
  });

  test("the call letting go asks as it always did, and that question stops by itself", async () => {
    const run = await joined(end - MINUTE);
    run.microphone([], end);
    run.microphone([], end + ENDED_AFTER_MS);
    expect(run.stops()).toHaveLength(1);
    expect(promptText(run.stops()[0]!.prompt).reason).toBe(
      "Google Chrome stopped using your microphone. Still recording.",
    );
    // Already asked: the calendar's end asks nothing more.
    run.microphone([], end + CALENDAR_OVERRUN_MS);
    expect(run.stops()).toHaveLength(1);
    run.microphone([], end + ENDED_AFTER_MS + STOP_UNANSWERED_MS);
    expect(run.page.sent.at(-1)).toEqual({ kind: "stop", app: "Google Chrome" });
    run.subject.shutdown();
  });

  test("the call dropped and rejoined, then the tab left open with nobody heard: still asked", async () => {
    const run = await joined(end - 10 * MINUTE);
    run.microphone([], end - 9 * MINUTE);
    run.microphone([], end - 9 * MINUTE + ENDED_AFTER_MS);
    const dropped = run.stops()[0]!;
    expect(promptText(dropped.prompt).reason).toContain("stopped using your microphone");
    // Rejoined: the question goes.
    run.microphone([meet], end - 8 * MINUTE);
    run.microphone([meet], end - 8 * MINUTE + PROMPT_AFTER_MS);
    expect(dropped.closed).toBe(true);
    for (let time = end - 7 * MINUTE; time <= end + CALENDAR_OVERRUN_MS; time += MINUTE) {
      run.microphone([meet], time);
    }
    expect(run.stops()).toHaveLength(2);
    expect(run.stops()[1]!.prompt).toMatchObject({ kind: "stop", calendar: true });
    run.subject.shutdown();
  });

  test("joined from the next meeting's reminder while the one before runs: asked after the joined one ends", async () => {
    const next = {
      id: "evt-next",
      title: "Next",
      startsAt: new Date(end).toISOString(),
      endsAt: new Date(end + 30 * MINUTE).toISOString(),
    };
    const run = reminders({ meetings: [wire(), wire(next)] });
    // Nobody heard since the first meeting started.
    run.setQuietSince(START);
    const page = new FakePage(1);
    run.subject.listen(page, true);
    // The first meeting's reminder goes by.
    await run.at(START - REMIND_BEFORE_MS);
    run.shown()[0]!.done("dismissed");
    // The next one's: joined a minute early, while the first still runs.
    await run.at(end - REMIND_BEFORE_MS);
    expect(promptText(run.shown()[0]!.prompt).question).toBe("Next");
    run.shown()[0]!.done("chosen");
    run.subject.setRecording(page, true);
    const stops = () => run.cards.filter((card) => card.prompt.kind === "stop");
    for (let time = end; time < end + 30 * MINUTE + CALENDAR_OVERRUN_MS; time += MINUTE) {
      run.microphone([meet], time);
    }
    expect(stops()).toHaveLength(0);
    run.microphone([meet], end + 30 * MINUTE + CALENDAR_OVERRUN_MS);
    expect(stops()).toHaveLength(1);
    run.subject.shutdown();
  });

  test("switching from one meeting's recording to the next one's: asked after the next one ends", async () => {
    const next = {
      id: "evt-next",
      title: "Next",
      startsAt: new Date(end).toISOString(),
      endsAt: new Date(end + 30 * MINUTE).toISOString(),
    };
    const run = reminders({ meetings: [wire(), wire(next)] });
    run.setQuietSince(START);
    const page = new FakePage(1);
    run.subject.listen(page, true);
    await run.at(START - REMIND_BEFORE_MS);
    run.shown()[0]!.done("chosen");
    run.subject.setRecording(page, true);
    await run.at(end - REMIND_BEFORE_MS);
    expect(run.shown()[0]!.prompt).toMatchObject({ kind: "join", reminder: { replace: true } });
    run.shown()[0]!.done("chosen");
    // The page stops the first recording, then starts the next one's.
    run.subject.setRecording(page, false);
    run.subject.setRecording(page, true);
    const stops = () => run.cards.filter((card) => card.prompt.kind === "stop");
    for (let time = end; time < end + 30 * MINUTE + CALENDAR_OVERRUN_MS; time += MINUTE) {
      run.microphone([meet], time);
    }
    expect(stops()).toHaveLength(0);
    run.microphone([meet], end + 30 * MINUTE + CALENDAR_OVERRUN_MS);
    expect(stops()).toHaveLength(1);
    run.subject.shutdown();
  });

  test("the calendar's question gives way to the next meeting's reminder", async () => {
    const next = {
      id: "evt-next",
      title: "Next",
      startsAt: new Date(end + CALENDAR_OVERRUN_MS + 2 * MINUTE).toISOString(),
      endsAt: new Date(end + 60 * MINUTE).toISOString(),
    };
    const run = reminders({ meetings: [wire(), wire(next)] });
    run.setQuietSince(START);
    const page = new FakePage(1);
    run.subject.listen(page, true);
    await run.at(START - REMIND_BEFORE_MS);
    run.shown()[0]!.done("chosen");
    run.subject.setRecording(page, true);
    for (let time = START; time <= end + CALENDAR_OVERRUN_MS; time += MINUTE) {
      run.microphone([meet], time);
    }
    const asked = run.cards.at(-1)!;
    expect(asked.prompt).toMatchObject({ kind: "stop", calendar: true });
    await run.at(end + CALENDAR_OVERRUN_MS + 2 * MINUTE - REMIND_BEFORE_MS);
    // The reminder takes the card's place.
    expect(run.log.at(-1)).toBe("Meeting detection: the question timed out (chrome).");
    expect(run.cards.at(-1)!.prompt.kind).toBe("join");
    expect(run.shown().map((card) => promptText(card.prompt).question)).toEqual(["Next"]);
    run.subject.shutdown();
  });
});

describe("when the reminder shows", () => {
  /** The reminders on fake timers and clock from `from`, with `meetings` on the calendar. */
  function timed(from: number, meetings: CalendarMeeting[] = [meeting()]) {
    jest.useFakeTimers({ now: from });
    const reads: number[] = [];
    const shown: JoinReminder[] = [];
    const answers: Array<(outcome: MeetingPromptOutcome) => void> = [];
    let account = "account-a";
    let enabled = true;
    const subject = new CalendarReminders({
      account: () => ({ id: account }),
      upcoming: async (): Promise<UpcomingMeetings> => {
        reads.push(Date.now());
        return { calendar: "connected", complete: true, meetings };
      },
      enabled: () => enabled,
      recordingSince: () => null,
      busy: () => false,
      present: (offer, done) => {
        shown.push(offer);
        answers.push(done);
        return { close() {} };
      },
      join: () => {},
      log: () => {},
    });
    subject.start();
    return {
      subject,
      reads,
      shown,
      /** The person answers the latest card. */
      answer: (outcome: MeetingPromptOutcome) => answers.at(-1)!(outcome),
      setAccount: (id: string) => {
        account = id;
      },
      setEnabled: (on: boolean) => {
        enabled = on;
      },
      /** Move the clock forward by `ms`, running the timers due on the way. */
      advance: async (ms: number) => {
        for (let index = 0; index < 5; index += 1) await Promise.resolve();
        jest.advanceTimersByTime(ms);
        for (let index = 0; index < 5; index += 1) await Promise.resolve();
      },
      done: () => {
        subject.stop();
        jest.useRealTimers();
      },
    };
  }

  test("due 30 seconds before the start, not a moment earlier", () => {
    expect(REMIND_BEFORE_MS).toBe(30_000);
    expect(reminderDue(meeting(), START - 31_000)).toBe(false);
    expect(reminderDue(meeting(), START - 30_001)).toBe(false);
    expect(reminderDue(meeting(), START - 30_000)).toBe(true);
    expect(reminderDue(meeting(), START + JOIN_LATE_MS - 1)).toBe(true);
    expect(reminderDue(meeting(), START + JOIN_LATE_MS)).toBe(false);
  });

  test("the card shows at 30 seconds, on time between ticks: not a tick early or late", async () => {
    // Ticks run 7 s off the due moment: at 37 s before the start, then 22 s.
    const run = timed(START - 2 * MINUTE - 7_000);
    try {
      await run.advance(90_000);
      expect(Date.now()).toBe(START - 37_000);
      expect(run.shown).toHaveLength(0);
      await run.advance(6_000);
      // 31 s before: not yet.
      expect(run.shown).toHaveLength(0);
      await run.advance(999);
      expect(run.shown).toHaveLength(0);
      await run.advance(1);
      expect(run.shown.map((offer) => offer.shownAt)).toEqual([START - REMIND_BEFORE_MS]);
      expect(run.shown[0]!.timeoutMs).toBe(REMIND_BEFORE_MS + JOIN_LATE_MS);
      await run.advance(REMINDER_TICK_MS);
      expect(run.shown).toHaveLength(1);
    } finally {
      run.done();
    }
  });

  test("stopped, turned off or another account before the due moment: no card", async () => {
    const from = START - 2 * MINUTE - 7_000;
    const stopped = timed(from);
    try {
      await stopped.advance(90_000);
      // The run and the card's own timer.
      expect(jest.getTimerCount()).toBe(2);
      stopped.subject.stop();
      expect(jest.getTimerCount()).toBe(0);
      await stopped.advance(MINUTE);
      expect(stopped.shown).toHaveLength(0);
    } finally {
      stopped.done();
    }
    const off = timed(from);
    try {
      await off.advance(90_000);
      expect(jest.getTimerCount()).toBe(2);
      off.setEnabled(false);
      off.subject.tick();
      // Only the run is left.
      expect(jest.getTimerCount()).toBe(1);
      await off.advance(MINUTE);
      expect(off.shown).toHaveLength(0);
    } finally {
      off.done();
    }
    const switched = timed(from);
    try {
      await switched.advance(90_000);
      switched.setAccount("account-b");
      switched.subject.accountChanged();
      await switched.advance(6_999);
      // The new account's calendar has the meeting too: offered for it, on time.
      expect(switched.shown).toHaveLength(0);
      await switched.advance(1);
      expect(switched.shown.map((offer) => offer.accountId)).toEqual(["account-b"]);
    } finally {
      switched.done();
    }
  });

  test("two meetings a few seconds apart: one card, and the next on time once it's answered", async () => {
    const later = meeting({ id: "evt-later", title: "Later", startsAt: START + 5_000 });
    const run = timed(START - 2 * MINUTE - 7_000, [meeting(), later]);
    try {
      await run.advance(97_000);
      expect(run.shown.map((offer) => offer.meeting.id)).toEqual(["evt-sync"]);
      await run.advance(5_000);
      // Its card is up: the later one waits.
      expect(run.shown).toHaveLength(1);
      run.answer("dismissed");
      // Due by then, it was offered with the first: Not now means not now.
      await run.advance(REMINDER_TICK_MS);
      expect(run.shown).toHaveLength(1);
    } finally {
      run.done();
    }
    // Answered at once, before the next is due: it shows on time, not at the next tick (22 s before).
    const apart = meeting({ id: "evt-apart", title: "Apart", startsAt: START + 5_000 });
    const next = timed(START - 2 * MINUTE - 7_000, [meeting(), apart]);
    try {
      await next.advance(97_000);
      next.answer("dismissed");
      await next.advance(4_999);
      expect(next.shown).toHaveLength(1);
      await next.advance(1);
      expect(next.shown.map((offer) => offer.shownAt)).toEqual([
        START - REMIND_BEFORE_MS,
        START + 5_000 - REMIND_BEFORE_MS,
      ]);
    } finally {
      next.done();
    }
  });

  test("reads the calendar every minute from four minutes before a meeting, as before", async () => {
    const run = timed(START - 10 * MINUTE);
    try {
      await run.advance(5 * MINUTE + 1);
      expect(run.reads).toEqual([START - 10 * MINUTE, START - 5 * MINUTE]);
      expect(POLL_MS).toBe(5 * MINUTE);
      await run.advance(MINUTE - REMINDER_TICK_MS);
      expect(run.reads).toHaveLength(2);
      await run.advance(REMINDER_TICK_MS);
      expect(run.reads.at(-1)).toBe(START - 4 * MINUTE);
      await run.advance(POLL_SOON_MS);
      expect(run.reads.at(-1)).toBe(START - 4 * MINUTE + POLL_SOON_MS);
    } finally {
      run.done();
    }
  });

  test("a recording started up to two minutes before the next meeting, during one before it, is of the next", async () => {
    const earlier = meeting({ id: "evt-before", startsAt: START - 30 * MINUTE, endsAt: START });
    const run = timed(START - 5 * MINUTE, [earlier, meeting()]);
    try {
      await run.advance(0);
      expect(JOINED_NEXT_MS).toBe(2 * MINUTE);
      expect(run.subject.meetingRecorded(START - 30_000)?.id).toBe("evt-sync");
      expect(run.subject.meetingRecorded(START - 90_000)?.id).toBe("evt-sync");
      expect(run.subject.meetingRecorded(START - JOINED_NEXT_MS)?.id).toBe("evt-sync");
      expect(run.subject.meetingRecorded(START - JOINED_NEXT_MS - 1)?.id).toBe("evt-before");
    } finally {
      run.done();
    }
  });
});
