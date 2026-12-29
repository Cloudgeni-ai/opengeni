import { describe, expect, test } from "bun:test";
import type { Session } from "@opengeni/sdk";

import {
  applySessionPinToLists,
  groupSessionsByProject,
  groupSessionsForRail,
  homeSessionSections,
  isEffectivelyRunning,
  recentHomeEntryKey,
  recentSessionModelPresentation,
  recentSessionStatus,
  recentSessionsForHome,
  recentSessionsWithOpened,
  relativeTimeLabel,
  sessionAutomationWait,
  sessionHasPendingWake,
  sessionHasUpcomingSchedule,
  sessionRepoLabel,
  withLineageAutomationFacts,
} from "../src/session-list-model";
import { createOpenGeniText } from "../src/messages/runtime";

const englishText = createOpenGeniText();

const now = new Date("2026-10-03T12:00:00Z");

function session(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    status: "idle",
    updatedAt: "2026-10-03T11:00:00Z",
    createdAt: "2026-10-03T10:00:00Z",
    pinned: false,
    pinnedAt: null,
    effectiveControl: { state: "active" },
    inputWait: null,
    resources: [],
    model: "codex/gpt-6-luna",
    ...overrides,
  } as unknown as Session;
}

describe("session-list-model", () => {
  test("project sections: server order, running first, Default last, sub-agents left out", () => {
    const projects = [
      { id: "p1", name: "Launch" },
      { id: "p2", name: "Empty" },
    ];
    const sections = groupSessionsByProject(
      [
        session("a", { channelId: "p1", updatedAt: "2026-10-03T11:00:00Z" } as Partial<Session>),
        session("b", {
          channelId: "p1",
          status: "running",
          updatedAt: "2026-10-03T08:00:00Z",
        } as Partial<Session>),
        session("c", { channelId: null } as Partial<Session>),
        session("d", { channelId: "gone" } as Partial<Session>),
        session("e", { channelId: "p1", parentSessionId: "a" } as Partial<Session>),
      ],
      projects,
    );
    expect(
      sections.map((section) => [section.name, section.sessions.map((row) => row.id)]),
    ).toEqual([
      ["Launch", ["b", "a"]],
      ["Default", ["d", "c"]],
    ]);
    expect(groupSessionsByProject([], projects, { keepEmpty: true }).map((s) => s.name)).toEqual([
      "Launch",
      "Empty",
    ]);
  });

  test("relative time labels", () => {
    expect(relativeTimeLabel(englishText, "2026-10-03T11:59:30Z", now)).toBe("now");
    expect(relativeTimeLabel(englishText, "2026-10-03T11:59:10Z", now)).toBe("now");
    expect(relativeTimeLabel(englishText, "2026-10-03T11:59:00Z", now)).toBe("1m");
    expect(relativeTimeLabel(englishText, "2026-10-03T11:55:00Z", now)).toBe("5m");
    expect(relativeTimeLabel(englishText, "2026-10-03T09:00:00Z", now)).toBe("3h");
    expect(relativeTimeLabel(englishText, "2026-10-01T12:00:00Z", now)).toBe("2d");
    // Calendar days in local time, as the long form counts them: from 20:00
    // three days back to 12:00 today is 2 days 16 hours, and reads 3d.
    const localNoon = new Date(2026, 9, 3, 12, 0);
    const threeEveningsAgo = new Date(2026, 8, 30, 20, 0).toISOString();
    expect(relativeTimeLabel(englishText, threeEveningsAgo, localNoon)).toBe("3d");
    // Seven calendar days back is the date, never weeks.
    const weekAgo = new Date(2026, 8, 26, 9, 0).toISOString();
    expect(relativeTimeLabel(englishText, weekAgo, localNoon)).toBe("26\u00a0Sep");
    expect(relativeTimeLabel(englishText, "not a date", now)).toBe("");
  });

  test("home order: pins, then running, then recency", () => {
    const pinned = session("p", { pinned: true, pinnedAt: "2026-10-03T08:00:00Z" });
    const running = session("r", { status: "running", updatedAt: "2026-10-01T00:00:00Z" });
    const recent = session("a", { updatedAt: "2026-10-03T11:30:00Z" });
    const older = session("b", { updatedAt: "2026-09-01T00:00:00Z" });
    const rows = recentSessionsForHome(
      englishText,
      [older, pinned, recent, running],
      [pinned],
      6,
      now,
    );
    expect(rows.map((row) => row.id)).toEqual(["p", "r", "a", "b"]);
    expect(
      recentSessionsForHome(englishText, [older, recent, running], [], 2, now).map((row) => row.id),
    ).toEqual(["r", "a"]);
    expect(
      groupSessionsForRail(englishText, [older, recent], now).grouped.map((group) => group.label),
    ).toEqual(["Today", "Older"]);
  });

  test("home leaves sub-agents to their parent, unless pinned, so they never crowd out conversations", () => {
    const mine = session("mine", { updatedAt: "2026-10-03T10:00:00Z" });
    const agents = Array.from({ length: 8 }, (_, index) =>
      session(`agent-${index}`, {
        status: "running",
        parentSessionId: "mine",
        updatedAt: "2026-10-03T11:50:00Z",
      }),
    );
    const pinnedAgent = session("pinned-agent", { pinned: true, parentSessionId: "mine" });
    expect(
      recentSessionsForHome(englishText, [...agents, mine, pinnedAgent], [pinnedAgent], 6, now).map(
        (row) => row.id,
      ),
    ).toEqual(["pinned-agent", "mine"]);
  });

  test("home leads with the chats opened here, so busy running sessions never hide them", () => {
    const runningOthers = Array.from({ length: 8 }, (_, index) =>
      session(`running-${index}`, { status: "running", updatedAt: "2026-10-03T11:50:00Z" }),
    );
    const listedOpened = session("opened-listed", { updatedAt: "2026-10-03T09:00:00Z" });
    const pinned = session("p", { pinned: true });
    const entries = recentSessionsWithOpened(
      englishText,
      [...runningOthers, listedOpened, pinned],
      [pinned],
      [
        {
          id: "opened-unlisted",
          title: "Ledger audit",
          openedAt: Date.parse("2026-10-03T11:00:00Z"),
        },
        { id: "opened-listed", title: "Old title", openedAt: Date.parse("2026-10-03T10:00:00Z") },
        { id: "opened-unlisted", title: "Ledger audit", openedAt: 1 },
      ],
      6,
      now,
    );
    const ids = entries.map((entry) =>
      entry.kind === "session" ? entry.session.id : `~${entry.chat.id}`,
    );
    expect(ids.slice(0, 3)).toEqual(["~opened-unlisted", "opened-listed", "p"]);
    expect(ids.slice(3).every((id) => id.startsWith("running-"))).toBe(true);
    expect(ids).toHaveLength(6);
    // A listed chat shows as its row, with its live status.
    expect(entries[1]).toEqual({ kind: "session", session: listedOpened });
    // Nothing opened here: the list is the plain home order.
    expect(
      recentSessionsWithOpened(englishText, [...runningOthers, pinned], [pinned], [], 3, now).map(
        (entry) => (entry.kind === "session" ? entry.session.id : entry.chat.id),
      ),
    ).toEqual(
      recentSessionsForHome(englishText, [...runningOthers, pinned], [pinned], 3, now).map(
        (row) => row.id,
      ),
    );
  });

  test("phone home sections: every pin (pinned sub-agents too), then recent work that pins never crowd out", () => {
    const pins = Array.from({ length: 7 }, (_, index) =>
      session(`pin-${index}`, { pinned: true, updatedAt: "2026-10-03T11:40:00Z" }),
    );
    const pinnedAgent = session("pinned-agent", { pinned: true, parentSessionId: "mine" });
    const running = session("r", { status: "running", updatedAt: "2026-10-01T00:00:00Z" });
    const recent = session("a", { updatedAt: "2026-10-03T11:30:00Z" });
    const older = session("b", { updatedAt: "2026-09-01T00:00:00Z" });
    const agent = session("agent", { status: "running", parentSessionId: "a" });
    const sections = homeSessionSections(
      englishText,
      [older, ...pins, recent, agent, running],
      [...pins, pinnedAgent],
      15,
      now,
    );
    expect(sections.pinned.map((row) => row.id)).toEqual([
      ...pins.map((pin) => pin.id),
      "pinned-agent",
    ]);
    expect(sections.recent.map((row) => row.id)).toEqual(["r", "a", "b"]);
    expect(
      homeSessionSections(englishText, [older, recent, running], [], 2, now).recent.map(
        (row) => row.id,
      ),
    ).toEqual(["r", "a"]);
  });

  const run = (id: string, overrides: Partial<Session> = {}) =>
    session(id, {
      scheduledTaskId: "task",
      createdBy: { kind: "service", subjectId: "scheduler" },
      ...overrides,
    } as Partial<Session>);
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

  test("home shows one row per automation, so frequent runs never push out the person's chats", () => {
    const runs = Array.from({ length: 20 }, (_, index) =>
      run(`run-${index}`, { updatedAt: minutesAgo(index * 5) }),
    );
    const mine = ["a", "b", "c"].map((id, index) =>
      session(id, { updatedAt: minutesAgo(300 + index) }),
    );
    const home = recentSessionsForHome(englishText, [...runs, ...mine], [], 6, now, {
      groupRuns: true,
    });
    expect(home.map((row) => row.id)).toEqual(["run-0", "a", "b", "c"]);
    // The server sent no count: the loaded runs are a minimum.
    expect(home[0]!.scheduledRuns).toEqual({ count: 20, truncated: true });
    expect(
      homeSessionSections(englishText, [...runs, ...mine], [], 15, now, {
        groupRuns: true,
      }).recent.map((row) => row.id),
    ).toEqual(["run-0", "a", "b", "c"]);
  });

  test("an automation's row keeps the server's count, or says it is a minimum", () => {
    const folded = run("new", {
      updatedAt: minutesAgo(1),
      scheduledRuns: { count: 40 },
    } as Partial<Session>);
    const older = run("old", { updatedAt: minutesAgo(6) });
    const count = (rows: Session[]) =>
      recentSessionsForHome(englishText, rows, [], 6, now, { groupRuns: true })[0]!.scheduledRuns;
    expect(count([folded])).toEqual({ count: 40 });
    expect(count([folded, older])).toEqual({ count: 40 });
    const undercounted = { ...folded, scheduledRuns: { count: 1 } } as Session;
    expect(count([undercounted, older])).toEqual({ count: 2, truncated: true });
    // One run is an ordinary row.
    expect(recentSessionsForHome(englishText, [older], [], 6, now, { groupRuns: true })).toEqual([
      older,
    ]);
  });

  test("a chat started by hand and a pinned run stay rows of their own", () => {
    const pinnedRun = run("pinned", {
      pinned: true,
      scheduledRuns: { count: 9 },
    } as Partial<Session>);
    const rows = [
      run("run-1", { updatedAt: minutesAgo(1) }),
      run("run-2", { updatedAt: minutesAgo(2) }),
      session("mine", { updatedAt: minutesAgo(3) }),
      pinnedRun,
    ];
    const home = homeSessionSections(englishText, rows, [pinnedRun], 15, now, { groupRuns: true });
    // Its automation's count belongs to the automation's row.
    expect(home.pinned.map((row) => [row.id, row.scheduledRuns])).toEqual([["pinned", undefined]]);
    expect(home.recent.map((row) => [row.id, row.scheduledRuns?.count])).toEqual([
      ["run-1", 2],
      ["mine", undefined],
    ]);
  });

  test("opened runs show as their automation's one row, where the person left it", () => {
    const folded = run("new", {
      updatedAt: minutesAgo(1),
      scheduledRuns: { count: 40 },
    } as Partial<Session>);
    const mine = session("mine", { updatedAt: minutesAgo(3) });
    const openedRun = (id: string, scheduledTaskId: string) => ({
      id,
      title: id,
      openedAt: now.getTime(),
      scheduledTaskId,
    });
    const entries = recentSessionsWithOpened(
      englishText,
      [folded, mine],
      [],
      [
        { id: "mine", title: "mine", openedAt: now.getTime() },
        openedRun("old-1", "task"),
        openedRun("old-2", "task"),
        openedRun("elsewhere", "other-task"),
      ],
      6,
      now,
      { groupRuns: true },
    );
    expect(
      entries.map((entry) => (entry.kind === "session" ? entry.session.id : `~${entry.chat.id}`)),
    ).toEqual(["mine", "new", "~elsewhere"]);
    expect(new Set(entries.map(recentHomeEntryKey)).size).toBe(3);
  });

  test("opened runs keep their own rows while the list doesn't hold their automation", () => {
    const opened = ["monday", "tuesday"].map((id) => ({
      id,
      title: id,
      openedAt: now.getTime(),
      scheduledTaskId: "task",
    }));
    const entries = recentSessionsWithOpened(
      englishText,
      [session("mine", { updatedAt: minutesAgo(3) })],
      [],
      opened,
      6,
      now,
      { groupRuns: true },
    );
    expect(entries.map(recentHomeEntryKey)).toEqual(["monday", "tuesday", "mine"]);
  });

  test("runs stay rows of their own unless grouping is asked for", () => {
    const runs = ["run-1", "run-2", "run-3"].map((id, index) =>
      run(id, { updatedAt: minutesAgo(index), scheduledRuns: { count: 3 } } as Partial<Session>),
    );
    expect(recentSessionsForHome(englishText, runs, [], 6, now)).toEqual(runs);
    expect(homeSessionSections(englishText, runs, [], 6, now).recent).toEqual(runs);
    expect(homeSessionSections(englishText, [], runs, 6, now).pinned).toEqual(runs);
    expect(
      recentSessionsWithOpened(
        englishText,
        runs,
        [],
        [{ id: "run-2", title: "run-2", openedAt: now.getTime(), scheduledTaskId: "task" }],
        6,
        now,
      ).map((entry) => (entry.kind === "session" ? entry.session.id : entry.chat.id)),
    ).toEqual(["run-2", "run-1", "run-3"]);
  });

  test("status dot: background commands read as running", () => {
    expect(recentSessionStatus(session("x"))).toEqual({ tone: "idle", pulse: false });
    expect(recentSessionStatus(session("x", { status: "requires_action" }))).toEqual({
      tone: "waiting",
      pulse: false,
    });
    // A connection card the agent waits on reads as waiting on you.
    expect(
      recentSessionStatus(session("x", { awaitingConnectionSince: "2026-11-19T14:00:00.000Z" })),
    ).toEqual({ tone: "waiting", pulse: false });
    expect(
      recentSessionStatus(
        session("x", { backgroundCommandActivity: {} as Session["backgroundCommandActivity"] }),
      ),
    ).toEqual({ tone: "running", pulse: true });
  });

  test("a paused chat holding its turn for Resume is not running", () => {
    const held = session("held", {
      status: "recovering",
      effectiveControl: { state: "paused" } as Session["effectiveControl"],
      activeTurnId: crypto.randomUUID(),
    } as Partial<Session>);
    const working = session("working", { status: "running" });
    expect(isEffectivelyRunning(held)).toBe(false);
    expect(isEffectivelyRunning(working)).toBe(true);
    expect(recentSessionStatus(held)).toEqual({ tone: "idle", pulse: false });
    expect(recentSessionStatus(working)).toEqual({ tone: "running", pulse: true });
    expect(
      recentSessionStatus(
        session("x", {
          status: "running",
          effectiveControl: { state: "paused" } as Session["effectiveControl"],
        }),
      ),
    ).toEqual({ tone: "idle", pulse: false });
    // A paused chat that still needs a person keeps its waiting tone.
    expect(
      recentSessionStatus(
        session("card", {
          status: "idle",
          awaitingConnectionSince: "2026-12-13T12:00:00.000Z",
          effectiveControl: { state: "paused" } as Session["effectiveControl"],
        } as Partial<Session>),
      ).tone,
    ).toBe("waiting");
    // A connection card waits on the person; it is not running work.
    expect(
      isEffectivelyRunning(
        session("card", {
          status: "idle",
          awaitingConnectionSince: "2026-12-13T12:00:00.000Z",
        } as Partial<Session>),
      ),
    ).toBe(false);
  });

  test("row metadata: catalog label, codex fallback and repo", () => {
    expect(recentSessionModelPresentation("codex/gpt-6-luna", [])).toEqual({
      label: expect.any(String),
      billingClass: "codex_subscription",
    });
    expect(
      sessionRepoLabel(
        session("x", {
          resources: [{ kind: "repository", uri: "https://github.com/acme/app.git", ref: "main" }],
        } as Partial<Session>),
      ),
    ).toBe("acme/app");
  });
});

describe("applySessionPinToLists", () => {
  const older = session("older", { updatedAt: "2026-10-03T08:00:00Z", pinVersion: 1 });
  const newer = session("newer", { updatedAt: "2026-10-03T11:30:00Z", pinVersion: 0 });
  const pinnedA = session("pinned-a", {
    pinned: true,
    pinnedAt: "2026-10-02T09:00:00Z",
    pinVersion: 3,
  });
  const lists = { pinned: [pinnedA], sessions: [newer, older] };
  const ids = (value: { pinned: Session[]; sessions: Session[] }) => ({
    pinned: value.pinned.map((row) => row.id),
    sessions: value.sessions.map((row) => row.id),
  });

  test("pinning moves a row to the pinned section, newest pin first", () => {
    const next = applySessionPinToLists(lists, {
      id: "older",
      pinned: true,
      pinnedAt: "2026-10-03T12:00:00Z",
      pinVersion: 2,
    });
    expect(ids(next)).toEqual({ pinned: ["older", "pinned-a"], sessions: ["newer"] });
    expect(next.pinned[0]).toMatchObject({ pinned: true, pinVersion: 2 });
  });

  test("unpinning returns the row to the ordinary rows by activity", () => {
    const next = applySessionPinToLists(lists, { id: "pinned-a", pinned: false, pinVersion: 4 });
    expect(ids(next)).toEqual({ pinned: [], sessions: ["newer", "pinned-a", "older"] });
    expect(next.sessions[1]).toMatchObject({ pinned: false, pinnedAt: null, pinVersion: 4 });
  });

  test("a response older than the row shown changes nothing", () => {
    expect(applySessionPinToLists(lists, { id: "pinned-a", pinned: false, pinVersion: 2 })).toBe(
      lists,
    );
  });

  test("a session in neither list is left out", () => {
    expect(applySessionPinToLists(lists, { id: "elsewhere", pinned: true, pinVersion: 1 })).toBe(
      lists,
    );
  });

  test("an authoritative read replaces an optimistic revision", () => {
    const optimistic = applySessionPinToLists(lists, {
      id: "newer",
      pinned: true,
      pinnedAt: "2026-10-03T12:00:00Z",
      pinVersion: 1,
    });
    const restored = applySessionPinToLists(
      optimistic,
      { id: "newer", pinned: false, pinnedAt: null, pinVersion: 0 },
      { authoritative: true },
    );
    expect(ids(restored)).toEqual(ids(lists));
    expect(restored.sessions[0]).toMatchObject({ pinned: false, pinVersion: 0 });
  });
});

describe("sessionHasUpcomingSchedule", () => {
  test("only a schedule that can still fire shows as upcoming", () => {
    expect(sessionHasUpcomingSchedule({ hasSchedules: true, hasUpcomingSchedules: true })).toBe(
      true,
    );
    // Paused, or a one-time schedule whose time passed: still linked, not upcoming.
    expect(sessionHasUpcomingSchedule({ hasSchedules: true, hasUpcomingSchedules: false })).toBe(
      false,
    );
    expect(sessionHasUpcomingSchedule({ hasSchedules: false, hasUpcomingSchedules: false })).toBe(
      false,
    );
    // Servers that predate the upcoming flag keep the earlier meaning.
    expect(sessionHasUpcomingSchedule({ hasSchedules: true })).toBe(true);
    expect(sessionHasUpcomingSchedule({})).toBe(false);
  });
});

describe("sessionHasPendingWake", () => {
  const wait = { deadlineAt: "2026-10-03T12:30:00Z", reason: "Waiting for CI" };
  test("a timed wait or an automation that can still run wakes the session", () => {
    expect(sessionHasPendingWake(session("a"))).toBe(false);
    expect(sessionHasPendingWake(session("a", { inputWait: wait }))).toBe(true);
    expect(sessionHasPendingWake(session("a", { hasUpcomingSchedules: true }))).toBe(true);
    expect(sessionHasPendingWake(session("a", { waitingForEvents: true }))).toBe(true);
    // A spent schedule wakes nothing, and a wait only counts while idle and active.
    expect(
      sessionHasPendingWake(session("a", { hasSchedules: true, hasUpcomingSchedules: false })),
    ).toBe(false);
    expect(sessionHasPendingWake(session("a", { status: "running", inputWait: wait }))).toBe(false);
  });

  test("the lineage read's automation facts replace the session's own", () => {
    const plain = session("a", { hasSchedules: false, hasUpcomingSchedules: false });
    expect(withLineageAutomationFacts(plain, null)).toBe(plain);
    expect(withLineageAutomationFacts(plain, {})).toBe(plain);
    const merged = withLineageAutomationFacts(plain, {
      sessionHasSchedules: true,
      sessionHasUpcomingSchedules: true,
    });
    expect(merged).toMatchObject({
      hasSchedules: true,
      hasUpcomingSchedules: true,
      waitingForEvents: false,
    });
    expect(sessionHasPendingWake(merged)).toBe(true);
    // An older server sends only the schedules flag, which keeps its meaning.
    expect(withLineageAutomationFacts(plain, { sessionHasSchedules: true })).toMatchObject({
      hasUpcomingSchedules: true,
    });
  });
});

describe("sessionAutomationWait", () => {
  test("an event that can still arrive outranks the next scheduled run", () => {
    expect(sessionAutomationWait({ waitingForEvents: true, hasUpcomingSchedules: true })).toBe(
      "event",
    );
    expect(sessionAutomationWait({ waitingForEvents: true })).toBe("event");
    expect(sessionAutomationWait({ waitingForEvents: false, hasUpcomingSchedules: true })).toBe(
      "schedule",
    );
    // A finished once-automation or a paused schedule waits for nothing.
    expect(sessionAutomationWait({ waitingForEvents: false, hasUpcomingSchedules: false })).toBe(
      null,
    );
    expect(sessionAutomationWait({})).toBe(null);
  });
});
