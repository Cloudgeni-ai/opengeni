// Reminders before calendar meetings: 30 seconds before a meeting on the
// signed-in person's own calendar starts, the card in the corner of the
// screen offers to join it and start its recording in one click, the way a
// meeting notes app does. Only the active account's calendar is read (from
// its server, `GET …/upcoming-meetings`), so only that account reminds, and
// the meeting is recorded there. The card waits for the person, who may join
// a few minutes in: it stays until they choose it or close it, a call starts,
// or the meeting is well under way or over. Each meeting is offered once,
// though a card that gave way to a question about the call before, or to
// another account, comes back while it can still be used (not once the person
// is back in a call). A meeting already
// well under way is not offered at all, nor is one whose call the person
// already turned down recording (Not now) and is still on.

import type { MeetingPromptOutcome, ShownPrompt } from "./index";

/** A meeting about to start on the person's calendar, with the link that joins it. */
export interface CalendarMeeting {
  id: string;
  provider: "google" | "microsoft";
  title: string;
  /** Private on the calendar: its title is shown on the person's own card only. */
  private: boolean;
  startsAt: number;
  endsAt: number;
  joinUrl: string;
  /** The service the link joins, e.g. "Google Meet". */
  service: string;
  /** The calendar it was read from, if the server says; matches `unread`. */
  source?: string;
}

/** Whether the account has a calendar its server can read, and its meetings about to start. */
export interface UpcomingMeetings {
  calendar: "connected" | "none";
  /** False when a calendar couldn't be read: meetings may be missing, not cancelled. */
  complete: boolean;
  /** When not complete, the calendars (meetings' `source`) that couldn't be read, if the server says. */
  unread?: string[];
  meetings: CalendarMeeting[];
}

/** The card shows this long before a meeting starts, on time: its own timer puts it up. */
export const REMIND_BEFORE_MS = 30_000;
/**
 * A meeting that started this long ago is well under way: it is no longer
 * offered, and its card goes then (or when the meeting ends, if sooner).
 * Until then the card waits for a person who joins a few minutes in.
 */
export const JOIN_LATE_MS = 15 * 60_000;
/**
 * A card still up this long past its time (its timer was held, or the
 * computer slept) is taken back.
 */
const OVERDUE_MS = 60_000;
/** How often the calendar is read. */
export const POLL_MS = 5 * 60_000;
/** How often once a meeting is about to start, so a moved or cancelled one isn't offered. */
export const POLL_SOON_MS = 60_000;
/** A meeting is "about to start", for reading the calendar, when it starts within this long. */
const SOON_MS = 4 * 60_000;
/** A recording started this long before a meeting's start is of that meeting, joined early. */
export const EARLY_JOIN_MS = 10 * 60_000;
/**
 * A recording started this long before the next meeting's start, while the
 * one before it is still on, is of the next meeting: joined from its
 * reminder, or a little early.
 */
export const JOINED_NEXT_MS = 2 * 60_000;
/** A calendar entry longer than this is a block of time, not the call going on. */
export const LONGEST_CALL_MS = 4 * 60 * 60_000;
/**
 * Run about this often: the cards depend on the time. A card due before the
 * next run gets a timer of its own, so it shows on time, not at the next run.
 */
export const REMINDER_TICK_MS = 15_000;
/** The shortest a card stays up, however late it shows. */
const MIN_CARD_MS = 30_000;
/** Without a calendar, read again at most this often when a window comes to the front. */
export const RECHECK_CALENDAR_MS = 30_000;

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function time(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** The server's answer as upcoming meetings, leniently; null when it isn't one. */
export function parseUpcomingMeetings(body: unknown): UpcomingMeetings | null {
  if (!body || typeof body !== "object") return null;
  const value = body as {
    calendar?: unknown;
    complete?: unknown;
    unread?: unknown;
    meetings?: unknown;
  };
  if (value.calendar !== "connected" && value.calendar !== "none") return null;
  const meetings: CalendarMeeting[] = [];
  for (const entry of Array.isArray(value.meetings) ? value.meetings : []) {
    if (!entry || typeof entry !== "object") continue;
    const meeting = entry as Record<string, unknown>;
    const startsAt = time(meeting.startsAt);
    const endsAt = time(meeting.endsAt);
    if (
      typeof meeting.id !== "string" ||
      !meeting.id ||
      (meeting.provider !== "google" && meeting.provider !== "microsoft") ||
      startsAt === null ||
      endsAt === null ||
      !isHttpsUrl(meeting.joinUrl)
    ) {
      continue;
    }
    const source =
      typeof meeting.source === "string" && meeting.source && meeting.source.length <= 200
        ? meeting.source
        : undefined;
    meetings.push({
      id: meeting.id,
      provider: meeting.provider,
      title: typeof meeting.title === "string" ? meeting.title.trim().slice(0, 300) : "",
      private: meeting.private === true,
      startsAt,
      endsAt,
      joinUrl: meeting.joinUrl,
      service:
        typeof meeting.service === "string" && meeting.service.trim()
          ? meeting.service.trim().slice(0, 60)
          : "Meeting",
      ...(source ? { source } : {}),
    });
  }
  meetings.sort((a, b) => a.startsAt - b.startsAt);
  const complete = value.complete !== false;
  const unread = Array.isArray(value.unread)
    ? value.unread.filter(
        (source): source is string =>
          typeof source === "string" && source.length > 0 && source.length <= 200,
      )
    : null;
  return {
    calendar: value.calendar,
    complete,
    ...(!complete && unread ? { unread } : {}),
    meetings,
  };
}

function key(accountId: string, meeting: CalendarMeeting): string {
  // A meeting moved to another time is a new offer.
  return `${accountId}|${meeting.provider}|${meeting.id}|${meeting.startsAt}`;
}

/** Whether the card for `shown` still says, and lasts, what `listed` would. */
function sameShown(listed: CalendarMeeting, shown: CalendarMeeting): boolean {
  return (
    listed.title === shown.title &&
    listed.private === shown.private &&
    listed.service === shown.service &&
    listed.endsAt === shown.endsAt
  );
}

/** Until when `meeting` is offered: {@link JOIN_LATE_MS} after its start, or its end if sooner. */
export function joinableUntil(meeting: CalendarMeeting): number {
  return Math.min(meeting.startsAt + JOIN_LATE_MS, meeting.endsAt);
}

/** Whether `meeting`'s card is due at `now`: within {@link REMIND_BEFORE_MS} of its start, and not well under way. */
export function reminderDue(meeting: CalendarMeeting, now: number): boolean {
  return meeting.startsAt - now <= REMIND_BEFORE_MS && now < joinableUntil(meeting);
}

/** A reminder on the card: the meeting, whose account it is, and whether it switches recordings. */
export interface JoinReminder {
  accountId: string;
  meeting: CalendarMeeting;
  /** A recording of an earlier meeting is going on: joining stops it and starts this one's. */
  replace: boolean;
  /** When the card showed, for "Starting now". */
  shownAt: number;
  /** How long the card stays up: until the meeting is well under way, or ends. */
  timeoutMs: number;
}

/**
 * How a reminder's card ended: as any card's, or `set-aside` when a question
 * about the call before it (it ended) took its place, so it comes back once
 * the card is free.
 */
export type ReminderOutcome = MeetingPromptOutcome | "set-aside";

export interface CalendarReminderOptions {
  /** The active, signed-in account, or null. Only it is read and reminds. */
  account(): { id: string } | null;
  /** Its upcoming meetings from its server; null (or a throw) when they can't be read now. */
  upcoming(accountId: string): Promise<UpcomingMeetings | null>;
  /** Whether reminders are on and a page here can record. */
  enabled(): boolean;
  /** Since when the page has been recording a meeting, or null when it isn't. */
  recordingSince(): number | null;
  /**
   * Where `appId`'s call is: "on" the microphone (allowing for a short
   * mute), "away" from it for a while (a long mute, or the call ended; can't
   * tell yet), or "ended". A meeting whose call the person turned down
   * recording is offered only once that call has ended.
   */
  callState?(appId: string): "on" | "away" | "ended";
  /**
   * Whether a call holds the microphone now: `on` for a few seconds (not a
   * blip), `starting` before that, or null. A reminder that gave way to the
   * question about the call before isn't offered again once the person is
   * back in a call, nor while that is still being told.
   */
  inCall?(): "on" | "starting" | null;
  /** Another question is on the card that a reminder must not replace (a call just started). */
  busy(): boolean;
  /** Put a reminder on the card; `done` runs once when the person acts or it times out. */
  present(reminder: JoinReminder, done: (outcome: ReminderOutcome) => void): ShownPrompt;
  /** The person chose to join: open the meeting and start its recording. */
  join(reminder: JoinReminder): void;
  /** Whether the active account has a calendar changed. */
  onCalendar?(calendar: "connected" | "none" | null): void;
  log(message: string, error?: unknown): void;
  now?: () => number;
}

/**
 * Reads the active account's calendar now and then, and shows one reminder
 * at a time for the meeting about to start. With several meetings at once,
 * the soonest (the server lists the one the person answered first at the
 * same start) is offered; once the person chooses, closes or lets it time
 * out, every meeting due then counts as offered. A reminder set aside (see
 * {@link ReminderOutcome}) or taken back for another account isn't.
 */
export class CalendarReminders {
  private timer: NodeJS.Timeout | null = null;
  /** Wakes the reminders the moment the next card is due, between runs. */
  private dueTimer: NodeJS.Timeout | null = null;
  private accountId: string | null = null;
  private upcoming: UpcomingMeetings | null = null;
  private fetchedAt = 0;
  private fetching: Promise<void> | null = null;
  /** Bumped when the account changes, so a read for the one before is ignored. */
  private generation = 0;
  private readonly offered = new Set<string>();
  /** Reminders that gave way to a question about the call before, to come back. */
  private readonly aside = new Set<string>();
  /** Meetings whose call the person turned down recording: the call's app, by meeting. */
  private readonly declined = new Map<string, string>();
  private shown: {
    key: string;
    reminder: JoinReminder;
    /** Takes the card back; `offered` false when it may come back (another account). */
    handle: { close(offered: boolean): void };
  } | null = null;

  constructor(private readonly options: CalendarReminderOptions) {}

  get running(): boolean {
    return this.timer !== null;
  }

  /** The active account's calendar, as last read: null before the first read. */
  calendar(): "connected" | "none" | null {
    return this.upcoming?.calendar ?? null;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), REMINDER_TICK_MS);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.clearDueTimer();
    // A read still on its way is for reminders that are off now.
    this.generation += 1;
    this.close();
  }

  /** Read the calendar at the next tick, e.g. after the computer wakes. */
  refresh(): void {
    this.fetchedAt = 0;
    if (this.timer) this.tick();
  }

  /**
   * The person may have just connected a calendar (an app window came to the
   * front): read again soon, while there is none, so settings stop offering it.
   */
  recheckCalendar(): void {
    if (this.upcoming?.calendar !== "none") return;
    if (this.now() - this.fetchedAt < RECHECK_CALENDAR_MS) return;
    this.refresh();
  }

  /** The active account may have changed: its card goes, and the new one's calendar is read. */
  accountChanged(): void {
    const id = this.options.account()?.id ?? null;
    if (id === this.accountId) return;
    this.generation += 1;
    this.accountId = id;
    this.upcoming = null;
    this.fetchedAt = 0;
    // Not used, only out of sight: switching back offers it again while it can be.
    this.close({ offered: false });
    this.options.onCalendar?.(null);
    if (this.timer) this.tick();
  }

  /** Run about every {@link REMINDER_TICK_MS}: read the calendar when it's time, then decide. */
  tick(): void {
    const now = this.now();
    if (!this.options.enabled()) {
      this.clearDueTimer();
      this.close();
      return;
    }
    this.accountChanged();
    if (this.accountId && !this.fetching && now - this.fetchedAt >= this.pollInterval(now)) {
      void this.read(this.accountId);
    }
    this.evaluate(now);
  }

  /** Show, keep or take back the card for what the calendar says at `now`. */
  evaluate(now: number): void {
    this.decide(now);
    this.scheduleDue(now);
  }

  private decide(now: number): void {
    const accountId = this.accountId;
    if (!this.timer || !this.options.enabled() || !accountId || !this.upcoming) {
      this.close();
      return;
    }
    const meetings = this.upcoming.meetings;
    if (this.shown) {
      const { shownAt, timeoutMs } = this.shown.reminder;
      // Left up past its time: the card's own timer was held, or the computer slept.
      if (now >= shownAt + timeoutMs + OVERDUE_MS) {
        this.close();
        return;
      }
      const listed = meetings.find((meeting) => key(accountId, meeting) === this.shown?.key);
      // Cancelled: its card goes.
      if (!listed) {
        this.close();
        return;
      }
      const shown = this.shown.reminder.meeting;
      if (listed.joinUrl !== shown.joinUrl) {
        // A new link: Join opens that one.
        this.shown.reminder = { ...this.shown.reminder, meeting: listed };
      }
      // Renamed or moved: offered again as it is now, or not, if no longer due.
      if (!sameShown(listed, shown)) this.close({ offered: false });
      else return;
    }
    if (this.options.busy()) return;
    // Back in a call since a reminder gave way to the question about the one
    // before (maybe this meeting's, joined by hand): it isn't offered again.
    // A call just starting may be that: wait until it can be told.
    const call = this.aside.size > 0 ? (this.options.inCall?.() ?? null) : null;
    if (call === "starting") return;
    if (call === "on") {
      for (const asideKey of this.aside) this.remember(asideKey);
      this.aside.clear();
      this.options.log("Meeting reminders: back in a call; the reminder that gave way is over.");
    }
    const since = this.options.recordingSince();
    const waiting = new Set<string>();
    for (const meeting of meetings) {
      const meetingKey = key(accountId, meeting);
      const app = this.declined.get(meetingKey);
      if (app === undefined || !reminderDue(meeting, now)) continue;
      const state = this.options.callState?.(app) ?? "ended";
      // Turned down and still on that call: the person is in it and said no.
      // Away from it: wait to see whether it comes back (a mute) or not.
      // Ended (a short call before the meeting): the reminder is offered.
      if (state === "away") {
        waiting.add(meetingKey);
        continue;
      }
      this.declined.delete(meetingKey);
      if (state === "on") this.remember(meetingKey);
    }
    const due = meetings.filter(
      (meeting) =>
        reminderDue(meeting, now) &&
        !this.offered.has(key(accountId, meeting)) &&
        !waiting.has(key(accountId, meeting)) &&
        // Recording since just before it started: the person joined it early.
        !(since !== null && since >= meeting.startsAt - EARLY_JOIN_MS),
    );
    const meeting = due[0];
    if (!meeting) return;
    const reminder: JoinReminder = {
      accountId,
      meeting,
      replace: since !== null,
      shownAt: now,
      timeoutMs: Math.max(MIN_CARD_MS, joinableUntil(meeting) - now),
    };
    const shownKey = key(accountId, meeting);
    this.aside.delete(shownKey);
    this.options.log(`Meeting reminders: offered a meeting (${meeting.provider}).`);
    let open = true;
    const handle = this.options.present(reminder, (outcome) => {
      if (!open) return;
      open = false;
      // The meeting as last read: its link may have changed since it showed.
      const latest = this.shown?.key === shownKey ? this.shown.reminder : reminder;
      if (this.shown?.key === shownKey) this.shown = null;
      if (outcome === "set-aside") {
        // Not answered: it comes back once the card is free, while it can be used.
        this.aside.add(shownKey);
        this.options.log("Meeting reminders: the reminder gave way to another question.");
        this.scheduleDue(this.now());
        return;
      }
      // Every meeting due now was offered with it: "Not now" means not now.
      for (const other of this.upcoming?.meetings ?? []) {
        if (reminderDue(other, this.now())) this.remember(key(accountId, other));
      }
      this.remember(shownKey);
      this.options.log(`Meeting reminders: ${OUTCOMES[outcome]}.`);
      // A meeting due a moment later still shows on time.
      this.scheduleDue(this.now());
      if (outcome === "chosen") {
        if (this.options.account()?.id !== accountId) {
          this.options.log("Meeting reminders: the account changed; not joining.");
          return;
        }
        // Clicked as it ran out (the pointer held it): not once the meeting is over.
        if (this.now() >= latest.meeting.endsAt) {
          this.options.log("Meeting reminders: the meeting is over; not joining.");
          return;
        }
        this.options.join(latest);
      }
    });
    this.shown = {
      key: shownKey,
      reminder,
      handle: {
        close: (offered) => {
          if (!open) return;
          open = false;
          // Taken back (cancelled, turned off) is not offered again either.
          if (offered) this.remember(shownKey);
          handle.close();
        },
      },
    };
  }

  /** The reminder on the card, if any. */
  showing(): JoinReminder | null {
    return this.shown?.reminder ?? null;
  }

  /**
   * The person turned down recording `appId`'s call at `now`. Returns the
   * calendar meeting that call is (started, or starting within
   * {@link EARLY_JOIN_MS}; not a long block), or null. While that call goes
   * on, the meeting's reminder doesn't ask again.
   */
  declinedCall(now: number, appId: string): CalendarMeeting | null {
    const accountId = this.accountId;
    const meeting = this.meetingDuring(now);
    if (!accountId || !meeting) return null;
    this.declined.set(key(accountId, meeting), appId);
    // Only today's matter; keep the map small.
    if (this.declined.size > 50) {
      const oldest = this.declined.keys().next().value;
      if (oldest !== undefined) this.declined.delete(oldest);
    }
    return meeting;
  }

  /**
   * The calendar meeting a call at `at` is: started, or starting within
   * {@link EARLY_JOIN_MS}, and not a long block; the one that started last,
   * or else the next to start. Null when there is none, or no calendar.
   */
  meetingDuring(at: number): CalendarMeeting | null {
    const current = this.meetingsAround(at);
    const started = current.filter((meeting) => meeting.startsAt <= at);
    return started.at(-1) ?? current[0] ?? null;
  }

  /**
   * The calendar meeting a recording started at `since` is of: one starting
   * within {@link JOINED_NEXT_MS} (joined from its reminder, though the one
   * before hasn't ended), else as {@link meetingDuring}.
   */
  meetingRecorded(since: number): CalendarMeeting | null {
    const next = this.meetingsAround(since).filter(
      (meeting) => meeting.startsAt > since && meeting.startsAt - since <= JOINED_NEXT_MS,
    );
    return next[0] ?? this.meetingDuring(since);
  }

  /** Meetings going on at `at`, or starting within {@link EARLY_JOIN_MS}; not long blocks. */
  private meetingsAround(at: number): CalendarMeeting[] {
    if (!this.accountId || !this.upcoming) return [];
    return this.upcoming.meetings.filter(
      (meeting) =>
        meeting.startsAt - EARLY_JOIN_MS <= at &&
        at < meeting.endsAt &&
        meeting.endsAt - meeting.startsAt <= LONGEST_CALL_MS,
    );
  }

  private pollInterval(now: number): number {
    const accountId = this.accountId;
    const soon = (this.upcoming?.meetings ?? []).some(
      (meeting) =>
        accountId !== null &&
        !this.offered.has(key(accountId, meeting)) &&
        meeting.startsAt - now <= SOON_MS &&
        now - meeting.startsAt < JOIN_LATE_MS,
    );
    return soon ? POLL_SOON_MS : POLL_MS;
  }

  /**
   * A card due before the next run: look again at that moment, so it shows
   * then rather than up to a tick later. Further off, a later run sets it.
   */
  private scheduleDue(now: number): void {
    this.clearDueTimer();
    const accountId = this.accountId;
    if (!this.timer || !accountId || !this.upcoming || this.shown || !this.options.enabled()) {
      return;
    }
    let dueAt = Number.POSITIVE_INFINITY;
    for (const meeting of this.upcoming.meetings) {
      const at = meeting.startsAt - REMIND_BEFORE_MS;
      if (at > now && at < dueAt && !this.offered.has(key(accountId, meeting))) dueAt = at;
    }
    // A little past one tick, since a run can come a moment late.
    if (dueAt - now > REMINDER_TICK_MS + 1_000) return;
    this.dueTimer = setTimeout(
      () => {
        this.dueTimer = null;
        this.tick();
      },
      Math.max(0, dueAt - this.now()),
    );
    this.dueTimer.unref?.();
  }

  private clearDueTimer(): void {
    if (this.dueTimer) clearTimeout(this.dueTimer);
    this.dueTimer = null;
  }

  private read(accountId: string): Promise<void> {
    const generation = this.generation;
    this.fetchedAt = this.now();
    this.fetching = (async () => {
      let upcoming: UpcomingMeetings | null = null;
      try {
        upcoming = await this.options.upcoming(accountId);
      } catch (error) {
        this.options.log("Meeting reminders: couldn't read the calendar.", error);
      }
      if (generation !== this.generation || upcoming === null) return;
      const before = this.upcoming?.calendar ?? null;
      // A calendar that couldn't be read now: its meetings known before stay,
      // so a card already showing isn't taken for cancelled. Those of a
      // calendar that was read are as it says (a moved one goes).
      const known = this.upcoming;
      if (!upcoming.complete && known) {
        const event = (meeting: CalendarMeeting) => `${meeting.provider}|${meeting.id}`;
        const listed = new Set(upcoming.meetings.map(event));
        const unread = upcoming.unread;
        const kept = known.meetings.filter(
          (meeting) =>
            // An event read again replaces what was known of it, moved or not.
            // One not read again stays only if its calendar wasn't read (or
            // which calendar it came from isn't known).
            !listed.has(event(meeting)) &&
            (!unread || meeting.source === undefined || unread.includes(meeting.source)),
        );
        upcoming = {
          ...upcoming,
          meetings: [...upcoming.meetings, ...kept].sort((a, b) => a.startsAt - b.startsAt),
        };
      }
      this.upcoming = upcoming;
      if (before !== upcoming.calendar) this.options.onCalendar?.(upcoming.calendar);
      this.evaluate(this.now());
    })().finally(() => {
      this.fetching = null;
    });
    return this.fetching;
  }

  private remember(offeredKey: string): void {
    this.offered.add(offeredKey);
    // Only today's matter; keep the set small.
    if (this.offered.size > 500) {
      const oldest = this.offered.values().next().value;
      if (oldest !== undefined) this.offered.delete(oldest);
    }
  }

  private close({ offered = true }: { offered?: boolean } = {}): void {
    const shown = this.shown;
    this.shown = null;
    shown?.handle.close(offered);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

const OUTCOMES: Record<MeetingPromptOutcome, string> = {
  chosen: "the person chose to join",
  dismissed: "the person closed the reminder",
  expired: "the reminder timed out",
};
