import { expect, test } from "bun:test";
import {
  OpenGeniClient,
  type ChatSession as Session,
  type SessionListTotals,
  type SessionProjectChatsResponse,
} from "@opengeni/sdk";
import {
  PROJECT_PREVIEW,
  PROJECT_CHATS_STEP,
  applyShowMore,
  expandedProjects,
  newestPageFacts,
  pagesToSave,
  previewPosition,
  withEndRereadFailed,
  withPreviewRead,
  projectChatCounts,
  projectChatSections,
  projectChatsQuery,
  projectKeyOf,
  projectMore,
  projectReadFailed,
  projectsToPreview,
  projectWindow,
  readAfterShowMore,
  readProjectPreviews,
  readProjectWindow,
  readShowMore,
  serialReads,
  withProjectChats,
  withSavedPages,
  workspaceReads,
  type ProjectPage,
} from "./project-chats";
import { createSessionListCache } from "./session-list-cache";

const row = (id: string, patch: Partial<Session> = {}) =>
  ({
    id,
    workspaceId: "work",
    title: id,
    status: "idle",
    parentSessionId: null,
    channelId: null,
    pinned: false,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...patch,
  }) as Session;

const group = (channelId: string | null, chats?: number) => ({
  channelId,
  total: (chats ?? 0) * 3,
  ...(chats === undefined ? {} : { chats }),
  attention: 0,
  attentionSince: null,
  failed: 0,
  active: 0,
  queued: 0,
  unread: 0,
  activeWork: 0,
});
const totals = (...groups: ReturnType<typeof group>[]): SessionListTotals => ({
  needsYouCount: 0,
  groups,
});
const projects = [
  { id: "research", name: "Research" },
  { id: "ui", name: "UI/UX" },
];

test("a project with chats beyond the newest page shows its real count and Show more", () => {
  // The reported case: the newest 100 chats held one Research chat of 94.
  const recent = [
    row("research-newest", { channelId: "research" }),
    ...Array.from({ length: 99 }, (_, index) => row(`default-${index}`)),
  ];
  const counts = projectChatCounts(totals(group("research", 94), group(null, 300)));
  const sections = projectChatSections({ sessions: recent, projects, counts, complete: false });
  const research = sections.find((section) => section.key === "research")!;
  expect(research.sessions.map((session) => session.id)).toEqual(["research-newest"]);
  expect(research.count).toBe(94);
  expect(projectMore(research, undefined, true)).toEqual({ reveal: PROJECT_CHATS_STEP });
  const ui = sections.find((section) => section.key === "ui")!;
  expect(ui.count).toBe(0);
  expect(projectMore(ui, undefined, true)).toBeNull();
  expect(sections.find((section) => section.key === "default")!.count).toBe(300);
});

test("Show more promises only the chats that are left; a known count decides", () => {
  const counts = projectChatCounts(totals(group("research", 3)));
  const [research] = projectChatSections({
    sessions: [row("a", { channelId: "research" })],
    projects: projects.slice(0, 1),
    counts,
    complete: false,
  });
  expect(projectMore(research!, undefined, true)).toEqual({ reveal: 2 });
  // Read to its end while the count says two are missing (a chat moved above
  // Show more's cursor, or the recheck failed, even offline after reopening):
  // it still offers them, read from the newest.
  expect(
    projectMore(research!, { cursor: null, read: 1, loading: false, failed: false }, true),
  ).toEqual({ reveal: 2 });
  // A failed read keeps the control, to try again.
  expect(
    projectMore(research!, { cursor: undefined, read: 0, loading: false, failed: true }, true),
  ).toEqual({ reveal: 2 });
  // Nothing missing: nothing offered, whatever the page says.
  const done = projectChatSections({
    sessions: [
      row("a", { channelId: "research" }),
      row("b", { channelId: "research" }),
      row("c", { channelId: "research" }),
    ],
    projects: projects.slice(0, 1),
    counts,
    complete: false,
  })[0]!;
  expect(
    projectMore(done, { cursor: null, read: 3, loading: false, failed: true }, true),
  ).toBeNull();
  expect(
    projectMore(done, { cursor: "c", read: 3, loading: false, failed: false }, true),
  ).toBeNull();
  // Without counts (an older server): read to its end offers nothing, unless
  // rereading it failed; then Retry, with no number.
  const [unknown] = projectChatSections({
    sessions: [row("a", { channelId: "research" })],
    projects: projects.slice(0, 1),
    counts: null,
    complete: false,
  });
  expect(
    projectMore(unknown!, { cursor: null, read: 1, loading: false, failed: false }, true),
  ).toBeNull();
  expect(
    projectMore(unknown!, { cursor: null, read: 1, loading: false, failed: true }, true),
  ).toEqual({ reveal: undefined });
  expect(
    projectMore(unknown!, { cursor: null, read: 1, loading: false, failed: true }, false),
  ).toBeNull();
});

test("Default shows when its chats are all older than the newest page", () => {
  const sections = projectChatSections({
    sessions: [row("r", { channelId: "research" })],
    projects,
    counts: projectChatCounts(totals(group("research", 1), group(null, 7))),
    complete: false,
  });
  expect(sections.map((section) => [section.key, section.count, section.sessions.length])).toEqual([
    ["research", 1, 1],
    ["ui", 0, 0],
    ["default", 7, 0],
  ]);
});

test("without server counts, a count shows only when the newest page held every chat", () => {
  const legacy = totals(group("research"));
  expect(projectChatCounts(legacy)).toBeNull();
  expect(projectChatCounts(undefined)).toBeNull();
  const sessions = [row("r", { channelId: "research" })];
  const partial = projectChatSections({ sessions, projects, counts: null, complete: false });
  expect(partial[0]!.count).toBeUndefined();
  expect(projectMore(partial[0]!, undefined, true)).toEqual({ reveal: undefined });
  const whole = projectChatSections({ sessions, projects, counts: null, complete: true });
  expect(whole[0]!.count).toBe(1);
  expect(projectMore(whole[0]!, undefined, false)).toBeNull();
});

test("a row just added never shows a count below the rows", () => {
  const sections = projectChatSections({
    sessions: [row("a", { channelId: "research" }), row("b", { channelId: "research" })],
    projects,
    counts: projectChatCounts(totals(group("research", 1))),
    complete: false,
  });
  expect(sections[0]!.count).toBe(2);
});

test("a project's reads stay inside that project's top-level, unpinned chats, runs folded", () => {
  expect(projectChatsQuery("research", 1, undefined)).toEqual({
    channelId: "research",
    parentSessionId: null,
    scheduledRuns: "group",
    includePinned: false,
    limit: 1 + PROJECT_CHATS_STEP,
  });
  expect(projectChatsQuery(null, 40, "next")).toEqual({
    channelId: null,
    parentSessionId: null,
    scheduledRuns: "group",
    includePinned: false,
    cursor: "next",
    limit: PROJECT_CHATS_STEP,
  });
  expect(projectChatsQuery("research", 9000, undefined).limit).toBe(500);
});

test("a refresh rereads every chat a long project shows, past one 500-row page", async () => {
  const chats = Array.from({ length: 600 }, (_, index) =>
    row(`r${index}`, { channelId: "research" }),
  );
  const reads: Array<Record<string, unknown>> = [];
  const list = async (options: Record<string, unknown>) => {
    reads.push(options);
    const from = options.cursor ? Number(options.cursor) : 0;
    const to = from + (options.limit as number);
    return { sessions: chats.slice(from, to), nextCursor: to < chats.length ? String(to) : null };
  };
  const window = await readProjectWindow(list, "research", 525);
  expect(window.sessions).toHaveLength(525);
  // The cursor continues after the last chat shown, not after the first page.
  expect(window.nextCursor).toBe("525");
  expect(reads.map((read) => [read.limit, read.cursor])).toEqual([
    [500, undefined],
    [25, "500"],
  ]);
  for (const read of reads)
    expect(read).toMatchObject({
      channelId: "research",
      parentSessionId: null,
      scheduledRuns: "group",
      includePinned: false,
    });
  // A short project ends with no cursor; nothing shown still reads one.
  const short = await readProjectWindow(list, "research", 0);
  expect(short.sessions).toHaveLength(1);
  const whole = await readProjectWindow(
    async () => ({ sessions: chats.slice(0, 3), nextCursor: null }),
    "research",
    25,
  );
  expect(whole).toEqual({ sessions: chats.slice(0, 3), nextCursor: null });
});

test("an older server's truncated page still offers Default, so unfiled chats stay reachable", () => {
  // The newest page held only project chats, and the server counts nothing.
  const sessions = [row("r", { channelId: "research" }), row("u", { channelId: "ui" })];
  const partial = projectChatSections({ sessions, projects, counts: null, complete: false });
  const fallback = partial.find((section) => section.key === "default")!;
  expect(fallback.count).toBeUndefined();
  expect(projectMore(fallback, undefined, true)).toEqual({ reveal: undefined });
  // A complete page proves there are none.
  const whole = projectChatSections({ sessions, projects, counts: null, complete: true });
  expect(whole.some((section) => section.key === "default")).toBe(false);
});

test("chats read from a project join the lists once, newest row kept, pins left alone", () => {
  const lists = {
    pinned: [row("pinned", { pinned: true, channelId: "research" })],
    sessions: [
      row("a", { channelId: "research", updatedAt: "2026-12-10T00:00:00.000Z", title: "fresh" }),
    ],
  };
  const next = withProjectChats(lists, [
    row("a", { channelId: "research", updatedAt: "2026-12-09T00:00:00.000Z", title: "stale" }),
    row("pinned", { channelId: "research" }),
    row("b", { channelId: "research" }),
  ]);
  expect(next.pinned).toBe(lists.pinned);
  expect(next.sessions.map((session) => [session.id, session.title])).toEqual([
    ["a", "fresh"],
    ["b", "b"],
  ]);
  expect(withProjectChats(lists, [])).toBe(lists);
});

test("an automation stays one row: the newer run read for it replaces the older", () => {
  const run = (id: string, task: string, updatedAt: string, patch: Partial<Session> = {}) =>
    row(id, {
      channelId: "research",
      updatedAt,
      createdBy: { kind: "service", subjectId: "scheduler" },
      createdByContext: { scheduledTaskId: task },
      metadata: { scheduledTaskId: task },
      scheduledRuns: { count: 3 },
      ...patch,
    } as Partial<Session>);
  const lists = {
    pinned: [],
    sessions: [
      run("old-run", "nightly", "2026-12-09T00:00:00.000Z"),
      row("chat", { channelId: "research" }),
      run("other-project", "nightly", "2026-12-08T00:00:00.000Z", { channelId: "ui" }),
    ],
  };
  const next = withProjectChats(lists, [
    // A run started between the reads is the automation's row now.
    run("new-run", "nightly", "2026-12-10T00:00:00.000Z", { scheduledRuns: { count: 4 } }),
    // Naming an automation in metadata alone doesn't make a chat its run.
    row("forged", {
      channelId: "research",
      metadata: { scheduledTaskId: "nightly" },
      scheduledRuns: { count: 2 },
    } as Partial<Session>),
  ]);
  expect(next.sessions.map((session) => session.id)).toEqual([
    "new-run",
    "chat",
    "other-project",
    "forged",
  ]);
});

test("a project's read of an automation keeps the workspace-wide run count", () => {
  // One run in Research, one elsewhere: the newest page counts both, the
  // project's own read of the same row only Research's.
  const run = (count: number, updatedAt = "2026-12-10T00:00:00.000Z") =>
    row("run-a", {
      channelId: "research",
      updatedAt,
      createdBy: { kind: "service", subjectId: "scheduler" },
      createdByContext: { scheduledTaskId: "nightly" },
      metadata: { scheduledTaskId: "nightly" },
      scheduledRuns: { count },
    } as Partial<Session>);
  const lists = { pinned: [], sessions: [run(2)] };
  // Same time, then a newer copy from the project: the newer copy is kept,
  // with the newest page's count, so the label and Show all runs stay.
  for (const updatedAt of ["2026-12-10T00:00:00.000Z", "2026-12-11T00:00:00.000Z"]) {
    const next = withProjectChats(lists, [run(1, updatedAt)]);
    expect(next.sessions.map((session) => [session.updatedAt, session.scheduledRuns])).toEqual([
      [updatedAt, { count: 2 }],
    ]);
  }
  // At the server's cap, the newest page's "100+" isn't lost to a project's
  // exact 100.
  const capped = { ...run(100), scheduledRuns: { count: 100, truncated: true } } as Session;
  const next = withProjectChats({ pinned: [], sessions: [capped] }, [run(100)]);
  expect(next.sessions[0]?.scheduledRuns).toEqual({ count: 100, truncated: true });
});

test("a chat in an unknown project belongs to Default, as the sections group it", () => {
  const known = new Set(["research"]);
  expect(projectKeyOf(row("a", { channelId: "research" }), known)).toBe("research");
  expect(projectKeyOf(row("b", { channelId: "gone" }), known)).toBe("default");
  expect(projectKeyOf(row("c"), known)).toBe("default");
});

test("rows saved by another menu bring its Show more pages, but not over a read still loading", () => {
  const page = (cursor: string | null | undefined, read: number, loading = false) => ({
    cursor,
    read,
    loading,
    failed: false,
  });
  const pages = new Map([
    ["research", page("25", 29)],
    ["ui", page("50", 54, true)],
    ["bugs", page("10", 10)],
    ["failed", page(undefined, 0)],
  ]);
  const saved = new Map([
    ["research", { cursor: "50", read: 54, failed: false }],
    ["ui", { cursor: "75", read: 79, failed: false }],
    ["features", { cursor: null, read: 31, failed: true }],
  ]);
  const next = withSavedPages(pages, saved);
  expect([...next].map(([key, value]) => [key, value.cursor, value.read, value.loading])).toEqual([
    ["research", "50", 54, false],
    ["ui", "50", 54, true],
    ["failed", undefined, 0, false],
    ["features", null, 31, false],
  ]);
  // A failed recheck is kept too, so reopening offline still offers Retry.
  expect(next.get("features")!.failed).toBe(true);
  // In step already: the same map, so nothing re-renders.
  const same = new Map([["research", page("50", 54)]]);
  expect(
    withSavedPages(same, new Map([["research", { cursor: "50", read: 54, failed: false }]])),
  ).toBe(same);
  // The same cursor but a different count is not in step.
  expect(
    withSavedPages(same, new Map([["research", { cursor: "50", read: 60, failed: false }]])),
  ).not.toBe(same);
});

test("a project's page counts what Show more read, so a refresh rereads exactly that many", async () => {
  // A first Show more still loading or failed has read nothing: its project
  // keeps the newest-few preview on refresh, not a one-chat reread.
  const pages = new Map([
    ["research", { cursor: "29", read: 29, loading: false, failed: false }],
    ["ui", { cursor: undefined, read: 0, loading: false, failed: true }],
    ["bugs", { cursor: undefined, read: 0, loading: true, failed: false }],
    ["features", { cursor: null, read: 31, loading: false, failed: false }],
  ]);
  expect(expandedProjects(pages)).toEqual(["research", "features"]);
  // The first Show more reads from the newest (no cursor): its rows are the count.
  let read = readAfterShowMore(0, undefined, 29);
  expect(read).toBe(29);
  // Later ones continue from the cursor and add to it.
  read = readAfterShowMore(read, "29", 25);
  expect(read).toBe(54);
  // The refresh reads that many again, whatever another workspace showed last.
  const limits: number[] = [];
  await readProjectWindow(
    async (options) => {
      limits.push(options.limit ?? 0);
      return {
        sessions: Array.from({ length: options.limit ?? 0 }, (_, index) => row(`r${index}`)),
        nextCursor: "more",
      };
    },
    "research",
    read,
  );
  expect(limits).toEqual([54]);
});

test("a project missing its newest chats from the newest page reads a few of them first", () => {
  const recent = [
    row("research-newest", { channelId: "research" }),
    ...Array.from({ length: 99 }, (_, index) => row(`default-${index}`)),
  ];
  const counts = projectChatCounts(totals(group("research", 94), group("ui", 2), group(null, 300)));
  const sections = projectChatSections({ sessions: recent, projects, counts, complete: false });
  // Research shows 1 of 94 and UI/UX 0 of 2; Default already shows plenty.
  expect(projectsToPreview(sections, new Set()).map((section) => section.key)).toEqual([
    "research",
    "ui",
  ]);
  // A project read with Show more already has its own read.
  expect(projectsToPreview(sections, new Set(["research"])).map((section) => section.key)).toEqual([
    "ui",
  ]);
  // A project showing its newest few, or all it has, needs none.
  const full = projectChatSections({
    sessions: [
      ...Array.from({ length: PROJECT_PREVIEW }, (_, index) =>
        row(`r${index}`, { channelId: "research" }),
      ),
      row("u0", { channelId: "ui" }),
      row("u1", { channelId: "ui" }),
    ],
    projects,
    counts,
    complete: false,
  });
  expect(projectsToPreview(full, new Set()).map((section) => section.key)).toEqual(["default"]);
  // Without server counts nothing is read ahead.
  const unknown = projectChatSections({
    sessions: recent,
    projects,
    counts: null,
    complete: false,
  });
  expect(projectsToPreview(unknown, new Set())).toEqual([]);
});

/** The menu's sections, as it shows them. */
const shownSections = (input: {
  sessions: Session[];
  counts: ReturnType<typeof projectChatCounts>;
  complete?: boolean;
  pages?: Record<
    string,
    { cursor?: string | null; read?: number; loading?: boolean; failed?: boolean }
  >;
  reading?: boolean;
}) =>
  new Map(
    projectChatSections({
      sessions: input.sessions,
      projects,
      counts: input.counts,
      complete: input.complete ?? false,
    }).map((section) => {
      const page = input.pages?.[section.key];
      return [
        section.key,
        projectWindow(
          section,
          page && { cursor: undefined, read: 0, loading: false, failed: false, ...page },
          input.reading ?? false,
        ),
      ] as const;
    }),
  );
/** Newest first, a minute apart. */
const chatsIn = (channelId: string | null, count: number) =>
  Array.from({ length: count }, (_, index) =>
    row(`${channelId}-${index}`, {
      channelId,
      updatedAt: new Date(Date.UTC(2026, 11, 1) - index * 60_000).toISOString(),
    }),
  );

test("a busy project shows its newest few chats, so the projects after it stay in reach", () => {
  // The newest page is a hundred Research chats; UI/UX read its own newest four.
  const input = {
    sessions: [...chatsIn("research", 100), ...chatsIn("ui", 4)],
    counts: projectChatCounts(totals(group("research", 120), group("ui", 12))),
  };
  const shown = shownSections(input);
  const research = shown.get("research")!;
  expect(research.sessions.map((session) => session.id)).toEqual(
    chatsIn("research", PROJECT_PREVIEW).map((session) => session.id),
  );
  expect(research).toMatchObject({ count: 120, listed: 4, hidden: 116, placeholders: 0 });
  expect(projectMore(research, undefined, true)).toEqual({ reveal: PROJECT_CHATS_STEP });
  expect(shown.get("ui")).toMatchObject({ count: 12, listed: 4, hidden: 8 });
  // Show more: those already loaded show at once, and stay if its read fails.
  for (const page of [{ loading: true }, { failed: true }])
    expect(shownSections({ ...input, pages: { research: page } }).get("research")).toMatchObject({
      listed: 29,
      hidden: 91,
    });
  // Read as far as 29, a refresh with a hundred loaded keeps showing 29.
  expect(
    shownSections({ ...input, pages: { research: { cursor: "29", read: 29 } } }).get("research"),
  ).toMatchObject({ listed: 29, hidden: 91 });
  // Read to its end, nothing is held back.
  const whole = shownSections({
    sessions: chatsIn("research", 120),
    counts: input.counts,
    pages: { research: { cursor: null, read: 120 } },
  }).get("research")!;
  expect([whole.sessions.length, whole.hidden]).toEqual([120, 0]);
});

test("loaded chats past the window are offered without server counts, too", () => {
  const sessions = chatsIn("research", 10);
  const partial = shownSections({ sessions, counts: null }).get("research")!;
  expect([partial.sessions.length, partial.count]).toEqual([4, undefined]);
  expect(projectMore(partial, undefined, true)).toEqual({ reveal: undefined });
  const whole = shownSections({ sessions, counts: null, complete: true }).get("research")!;
  expect([whole.sessions.length, whole.count]).toEqual([4, 10]);
  expect(projectMore(whole, undefined, false)).toEqual({ reveal: 6 });
});

test("Default's chats from projects the menu doesn't know stay reachable past its window", () => {
  const input = {
    sessions: [...chatsIn("gone", 9), ...chatsIn(null, 2)],
    counts: projectChatCounts(totals(group("gone", 9), group(null, 2))),
  };
  const fallback = shownSections(input).get("default")!;
  expect(fallback.sessions).toHaveLength(4);
  expect(projectMore(fallback, undefined, true)).toEqual({ reveal: 7 });
  const read = shownSections({ ...input, pages: { default: { cursor: null, read: 2 } } });
  expect(read.get("default")!.sessions).toHaveLength(11);
  expect(projectMore(read.get("default")!, undefined, true)).toBeNull();
});

test("a counted project whose chats are still being read holds their places, never empty", () => {
  const input = {
    sessions: [row("r", { channelId: "research" })],
    counts: projectChatCounts(totals(group("research", 94), group("ui", 2))),
  };
  const reading = shownSections({ ...input, reading: true });
  expect(reading.get("research")).toMatchObject({ count: 94, placeholders: 3, hidden: 90 });
  expect(reading.get("ui")).toMatchObject({ count: 2, placeholders: 2, hidden: 0 });
  // Its read failed: Show more offers them instead.
  const settled = shownSections(input).get("ui")!;
  expect(settled.placeholders).toBe(0);
  expect(projectMore(settled, undefined, true)).toEqual({ reveal: 2 });
  // A project that really is empty, or shows its newest few, waits for nothing.
  const full = shownSections({
    sessions: chatsIn("research", 5),
    counts: projectChatCounts(totals(group("research", 94))),
    reading: true,
  });
  expect([...full.values()].map((section) => section.placeholders)).toEqual([0, 0]);
});

test("chats in a project the menu doesn't know count in Default but hide nothing there", () => {
  // Their project is missing from the project list (it failed or is behind).
  const counts = projectChatCounts(
    totals(group("research", 0), group("ui", 0), group("gone", 5), group(null, 3)),
  );
  const sessions = [
    row("a"),
    row("b"),
    row("c"),
    row("g1", { channelId: "gone" }),
    row("g2", { channelId: "gone" }),
  ];
  const fallback = projectChatSections({ sessions, projects, counts, complete: false }).find(
    (section) => section.key === "default",
  )!;
  expect(fallback.count).toBe(8);
  expect(fallback.listed).toBe(3);
  // Default's own page lists only chats without a project: all three show.
  expect(projectMore(fallback, undefined, true)).toBeNull();
  expect(projectsToPreview([fallback], new Set())).toEqual([]);
});

test("reads run one at a time, calls meanwhile read once more, and a changed read repeats", async () => {
  const started: number[] = [];
  const finish: Array<(fresh: boolean) => void> = [];
  const load = serialReads(
    () =>
      new Promise<boolean>((resolve) => {
        started.push(started.length);
        finish.push(resolve);
      }),
  );
  const first = load();
  // A burst of calls while the first read runs: one more read, not three.
  void load();
  void load();
  expect(load()).toBe(first);
  expect(started).toEqual([0]);
  finish[0]!(true);
  await Promise.resolve();
  await Promise.resolve();
  expect(started).toEqual([0, 1]);
  // Show more or a pin changed the lists during that read: it reads again.
  finish[1]!(false);
  await Promise.resolve();
  await Promise.resolve();
  expect(started).toEqual([0, 1, 2]);
  finish[2]!(true);
  await first;
  expect(started).toEqual([0, 1, 2]);
  // Once settled, the next call reads afresh.
  const next = load();
  expect(next).not.toBe(first);
  expect(started).toEqual([0, 1, 2, 3]);
  finish[3]!(true);
  await next;
});

test("a failed read still runs the read queued behind it, and only the last failure rejects", async () => {
  const outcomes: Array<boolean | Error> = [new Error("offline"), true];
  let reads = 0;
  const load = serialReads(async () => {
    reads += 1;
    const outcome = outcomes.shift()!;
    await Promise.resolve();
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  const first = load();
  void load();
  await first;
  expect(reads).toBe(2);
  // Alone, a failure reaches the caller.
  outcomes.push(new Error("offline"));
  await expect(load()).rejects.toThrow("offline");
  expect(reads).toBe(3);
});

test("Show more never skips a chat when a refresh moves the project's window while it reads", async () => {
  // A 54-chat project, newest first; a cursor is the id of the last chat read.
  let chats = Array.from({ length: 54 }, (_, index) => `c${index + 1}`);
  const list = async (options: { cursor?: string; limit?: number }) => {
    const from = options.cursor ? chats.indexOf(options.cursor) + 1 : 0;
    const sessions = chats.slice(from, from + (options.limit ?? 0));
    const last = from + sessions.length;
    return {
      sessions: sessions.map((id) => row(id, { channelId: "research" })),
      nextCursor: last < chats.length ? chats[last - 1]! : null,
    };
  };
  // The refresh lands first: a new chat moved c29 out of the 29-chat window,
  // which now ends at c28. Show more reads on from there, so c29 still shows.
  let page = { cursor: "c29" as string | null, read: 29 };
  const applied: Array<{ ids: string[]; cursor: string | null; read: number }> = [];
  await readShowMore(
    async (options) => {
      const result = await list(options);
      if (options.cursor === "c29") {
        chats = ["new", ...chats];
        page = { cursor: "c28", read: 29 };
      }
      return result;
    },
    "research",
    29,
    { cursor: "c29", read: 29 },
    () => page,
    (more) =>
      applied.push({
        ids: more.sessions.map((session) => session.id),
        cursor: more.cursor,
        read: more.read,
      }),
  );
  expect(applied).toEqual([{ ids: chats.slice(29, 54), cursor: "c53", read: 54 }]);
  expect(applied[0]!.ids[0]).toBe("c29");

  // Nothing moved meanwhile: it continues from its own cursor.
  chats = Array.from({ length: 54 }, (_, index) => `c${index + 1}`);
  page = { cursor: "c29", read: 29 };
  applied.length = 0;
  await readShowMore(
    list,
    "research",
    29,
    page,
    () => page,
    (more) =>
      applied.push({
        ids: more.sessions.map((session) => session.id),
        cursor: more.cursor,
        read: more.read,
      }),
  );
  expect(applied).toEqual([{ ids: chats.slice(29, 54), cursor: null, read: 54 }]);

  // The refresh read the project to its end meanwhile: nothing more to add.
  applied.length = 0;
  await readShowMore(
    async (options) => {
      const result = await list(options);
      page = { cursor: null, read: 54 };
      return result;
    },
    "research",
    29,
    { cursor: "c29", read: 29 },
    () => page,
    (more) =>
      applied.push({
        ids: more.sessions.map((session) => session.id),
        cursor: more.cursor,
        read: more.read,
      }),
  );
  expect(applied).toEqual([{ ids: [], cursor: null, read: 54 }]);
});

test("a chat that moves above Show more's cursor shows again: the end rereads the project", async () => {
  // 29 of 54 shown; c30 gets a message elsewhere and moves to the top.
  const chats = [
    "c30",
    ...Array.from({ length: 54 }, (_, index) => `c${index + 1}`).filter((id) => id !== "c30"),
  ];
  const list = async (options: { cursor?: string; limit?: number }) => {
    const from = options.cursor ? chats.indexOf(options.cursor) + 1 : 0;
    const sessions = chats.slice(from, from + (options.limit ?? 0));
    const last = from + sessions.length;
    return {
      sessions: sessions.map((id) => row(id, { channelId: "research" })),
      nextCursor: last < chats.length ? chats[last - 1]! : null,
    };
  };
  let more: { ids: string[]; cursor: string | null; read: number; recheck: boolean } | undefined;
  await readShowMore(
    list,
    "research",
    29,
    { cursor: "c29", read: 29 },
    () => ({ cursor: "c29", read: 29 }),
    (result) => {
      more = {
        ids: result.sessions.map((session) => session.id),
        cursor: result.cursor,
        read: result.read,
        recheck: result.recheck,
      };
    },
  );
  // Paging on from c29 reaches the end without c30: it asks for a recheck.
  expect(more!.ids).not.toContain("c30");
  expect(more).toMatchObject({ cursor: null, read: 53, recheck: true });
  // The recheck rereads the 53 newest of the project: c30 is among them and
  // one older chat is left for Show more.
  const reread = await readProjectWindow(list, "research", more!.read);
  expect(reread.sessions.map((session) => session.id)).toContain("c30");
  expect(reread.nextCursor).toBe("c53");
  // Should that reread fail, Retry (from the end) reads from the newest.
  await readShowMore(
    list,
    "research",
    53,
    { cursor: null, read: 53 },
    () => ({ cursor: null, read: 53 }),
    (result) => {
      more = {
        ids: result.sessions.map((session) => session.id),
        cursor: result.cursor,
        read: result.read,
        recheck: result.recheck,
      };
    },
  );
  expect(more!.ids).toContain("c30");
  // Reaching the end rechecks the counts again, so a count behind settles.
  expect(more).toMatchObject({ cursor: null, read: 54, recheck: true });
  // A recheck that fails, alone or with the whole refresh (offline), marks
  // only a finished project failed, so it offers Retry; other pages stay.
  const pages = new Map([
    ["research", { cursor: null, read: 53, loading: false, failed: false }],
    ["ui", { cursor: "c10", read: 10, loading: false, failed: false }],
    ["bugs", { cursor: null, read: 5, loading: true, failed: false }],
  ]);
  expect(withEndRereadFailed(pages, "research").get("research")!.failed).toBe(true);
  expect(withEndRereadFailed(pages, "ui")).toBe(pages);
  expect(withEndRereadFailed(pages, "bugs")).toBe(pages);
  expect(withEndRereadFailed(pages, "gone")).toBe(pages);
  // A recheck still pending when the menu closes is saved as failed, so the
  // next menu (reopened offline, without counts) still offers Retry.
  const saved = pagesToSave(pages, new Set(["research"]));
  expect(saved.get("research")).toEqual({ cursor: null, read: 53, failed: true });
  expect(saved.get("ui")).toEqual({ cursor: "c10", read: 10, failed: false });
  const restored = withSavedPages(new Map(), saved).get("research")!;
  const [unknown] = projectChatSections({
    sessions: [row("c1", { channelId: "research" })],
    projects: projects.slice(0, 1),
    counts: null,
    complete: false,
  });
  expect(projectMore(unknown!, restored, true)).toEqual({ reveal: undefined });
  // Once it succeeds, nothing pending: saved as it is.
  expect(pagesToSave(pages, new Set()).get("research")!.failed).toBe(false);
  // The menu that saved its own pending mark doesn't read it back as failed.
  const rechecking = new Set(["research"]);
  expect(withSavedPages(pages, pagesToSave(pages, rechecking), rechecking)).toBe(pages);
  // Pages not read yet aren't saved.
  expect(
    pagesToSave(
      new Map([["new", { cursor: undefined, read: 0, loading: true, failed: false }]]),
      new Set(),
    ).size,
  ).toBe(0);
  // Short of the end, no recheck.
  await readShowMore(
    list,
    "research",
    4,
    { cursor: undefined, read: 0 },
    () => undefined,
    (result) => {
      more = { ids: [], cursor: result.cursor, read: result.read, recheck: result.recheck };
    },
  );
  expect(more).toMatchObject({ cursor: "c28", read: 29, recheck: false });
});

test("Retry from the end of a project past 500 chats reads all it shows and a step more", async () => {
  const chats = Array.from({ length: 526 }, (_, index) => `c${index + 1}`);
  const limits: Array<number | undefined> = [];
  const list = async (options: { cursor?: string; limit?: number }) => {
    limits.push(options.limit);
    const from = options.cursor ? chats.indexOf(options.cursor) + 1 : 0;
    const sessions = chats.slice(from, from + (options.limit ?? 0));
    const last = from + sessions.length;
    return {
      sessions: sessions.map((id) => row(id, { channelId: "research" })),
      nextCursor: last < chats.length ? chats[last - 1]! : null,
    };
  };
  let read = 0;
  let count = 0;
  await readShowMore(
    list,
    "research",
    525,
    { cursor: null, read: 525 },
    () => ({ cursor: null, read: 525 }),
    (result) => {
      read = result.read;
      count = result.sessions.length;
    },
  );
  // Two pages, so the saved count covers every chat on screen.
  expect(limits).toEqual([500, 50]);
  expect([count, read]).toEqual([526, 526]);
});

test("a folded newest page counts by the folded count, and never says it holds every chat", () => {
  const folded = row("head", {
    channelId: "research",
    createdBy: { kind: "service", subjectId: "scheduler" },
    createdByContext: { scheduledTaskId: "nightly" },
    metadata: { scheduledTaskId: "nightly" },
    scheduledRuns: { count: 3 },
  } as Partial<Session>);
  const counted = totals(group("research", 2));
  // The folded count, as the page folds: used, not chats.
  expect(
    newestPageFacts({
      sessions: [folded],
      nextCursor: null,
      scheduledRuns: "group",
      totals: totals({ ...group("research", 5), foldedChats: 2 }),
    }).counts?.get("research"),
  ).toBe(2);
  // A server without the folded count while the page folds: unknown, and its
  // folded row may stand for runs in another project, so the page isn't whole.
  expect(
    newestPageFacts({
      sessions: [folded],
      nextCursor: null,
      scheduledRuns: "group",
      totals: counted,
    }),
  ).toEqual({ counts: null, complete: false });
  // A page that doesn't fold counts each run, as its rows are.
  expect(
    newestPageFacts({ sessions: [row("a")], nextCursor: null, totals: counted }).counts?.get(
      "research",
    ),
  ).toBe(2);
  // Without folded rows a page with no next cursor is still every chat.
  expect(
    newestPageFacts({ sessions: [row("a")], nextCursor: null, scheduledRuns: "group" }),
  ).toEqual({ counts: null, complete: true });
});

test("coming back to a workspace whose read still runs says it is being read, not failed", async () => {
  let workspace = "a";
  let reading = true;
  const finish: Array<() => void> = [];
  const load = workspaceReads({
    current: () => workspace,
    read: () => new Promise<boolean>((resolve) => finish.push(() => resolve(true))),
    setReading: (next) => {
      reading = next;
    },
  });
  const first = load();
  workspace = "b";
  const other = load();
  finish[1]!();
  await other;
  expect(reading).toBe(false);
  // Its first read hasn't landed, so its empty lists are still on their way.
  workspace = "a";
  const back = load();
  expect(reading).toBe(true);
  finish[0]!();
  await Promise.resolve();
  await Promise.resolve();
  finish[2]!();
  await Promise.all([first, back]);
  expect(reading).toBe(false);
});

test("another menu hears of Show more's rows together with how far they were read", () => {
  for (const recheck of [false, true]) {
    const cache = createSessionListCache();
    cache.rememberLists("work", { sessions: { pinned: [], sessions: [row("one")] } });
    // The other mounted menu takes the saved pages when the rows change.
    let theirs: ReadonlyMap<string, ProjectPage> = new Map();
    cache.subscribeLists("work", () => {
      theirs = withSavedPages(theirs, cache.cachedProjectPages("work"));
    });
    const rechecking = new Set<string>();
    applyShowMore(
      "default",
      { sessions: [row("two")], cursor: recheck ? null : "next", read: 2, recheck },
      {
        rechecking,
        settle: (page) =>
          cache.rememberProjectPages("work", pagesToSave(new Map([["default", page]]), rechecking)),
        changeLists: (update) => cache.updateSessions("work", update),
      },
    );
    expect(cache.cachedLists("work").sessions?.sessions.map((each) => each.id)).toEqual([
      "one",
      "two",
    ]);
    expect(expandedProjects(theirs)).toEqual(["default"]);
    expect(theirs.get("default")).toMatchObject({ read: 2, failed: recheck });
  }
});

const PROJECT_A = "aaaaaaaa-0000-4000-8000-000000000001";
const PROJECT_B = "bbbbbbbb-0000-4000-8000-000000000002";

/** A server's project reads, recorded; `together` answers the call for all projects. */
function previewClient(together: () => Promise<Partial<SessionProjectChatsResponse>>) {
  const calls: string[] = [];
  return {
    calls,
    client: {
      listProjectChats: async (
        _workspaceId: string,
        options: { channelIds: readonly string[]; limit?: number },
      ) => {
        calls.push(`together:${options.channelIds.length}:${options.limit}`);
        return (await together()) as SessionProjectChatsResponse;
      },
      listSessionSummaryPage: async (
        _workspaceId: string,
        options: { channelId?: string | null; limit?: number },
      ) => {
        calls.push(`alone:${options.channelId}:${options.limit}`);
        return {
          sessions: [row(`alone-${options.channelId}`, { channelId: options.channelId ?? null })],
          nextCursor: null,
        };
      },
    },
  };
}

test("projects' newest chats come in one call, Default's in its own", async () => {
  const { client, calls } = previewClient(
    async () =>
      ({
        available: true,
        projects: [
          {
            channelId: PROJECT_A,
            sessions: [row("a1", { channelId: PROJECT_A })],
            nextCursor: "after-a1",
          },
        ],
      }) as unknown as SessionProjectChatsResponse,
  );
  const [a, fallback, b] = await readProjectPreviews(client, "work", [
    // The server answers in lower case, however the id was written.
    PROJECT_A.toUpperCase(),
    null,
    PROJECT_B,
  ]);
  expect(calls.sort()).toEqual(["alone:null:4", "together:2:4"]);
  expect(a?.sessions.map((session) => session.id)).toEqual(["a1"]);
  expect(a?.nextCursor).toBe("after-a1");
  expect(fallback?.sessions.map((session) => session.id)).toEqual(["alone-null"]);
  // A project the answer leaves out counts as not read, never as empty.
  expect(b).toBeNull();
});

test("a server without the one call reads each project alone; a failed call reads none", async () => {
  const older = previewClient(async () => ({ available: false, projects: [] }));
  const read = await readProjectPreviews(older.client, "work", [PROJECT_A, PROJECT_B]);
  expect(older.calls).toEqual(["together:2:4", `alone:${PROJECT_A}:4`, `alone:${PROJECT_B}:4`]);
  expect(read.map((each) => each?.sessions[0]?.id)).toEqual([
    `alone-${PROJECT_A}`,
    `alone-${PROJECT_B}`,
  ]);
  // Offline, one failure doesn't become one more request per project.
  const failing = previewClient(async () => {
    throw new Error("offline");
  });
  expect(await readProjectPreviews(failing.client, "work", [PROJECT_A, PROJECT_B])).toEqual([
    null,
    null,
  ]);
  expect(failing.calls).toEqual(["together:2:4"]);
});

test("one failed request leaves the other projects' chats, and its own offer Retry", async () => {
  const ids = Array.from({ length: 45 }, (_, index) => `project-${index}`);
  const signals: (AbortSignal | undefined)[] = [];
  const { client } = previewClient(async () => ({ available: false, projects: [] }));
  const { signal } = new AbortController();
  const read = await readProjectPreviews(
    {
      ...client,
      listProjectChats: async (_workspaceId, options) => {
        signals.push(options.signal);
        if (options.channelIds.includes("project-44")) throw new Error("offline");
        return {
          available: true,
          projects: options.channelIds.map((channelId) => ({
            channelId,
            sessions: [],
            nextCursor: null,
          })),
        };
      },
    },
    "work",
    ids,
    signal,
  );
  expect(read.map((each) => each !== null)).toEqual(ids.map((_, index) => index < 40));
  // Closing the menu ends every one of them.
  expect(signals).toEqual([signal, signal]);

  const unread = new Set(["project-44"]);
  expect(projectReadFailed("project-44", undefined, unread)).toBe(true);
  expect(projectReadFailed("project-0", undefined, unread)).toBe(false);
  // Its own Show more says more than the preview did.
  const page = { cursor: null, read: 29, loading: false, failed: false };
  expect(projectReadFailed("project-44", page, unread)).toBe(false);
  expect(projectReadFailed("project-0", { ...page, failed: true }, unread)).toBe(true);
});

test("a refresh that reads a project's chats settles a Retry that failed before it", () => {
  const page = { cursor: undefined, read: 0, loading: false, failed: true };
  const pages = new Map<string, ProjectPage>([
    ["retried", page],
    ["loading", { ...page, loading: true, failed: false }],
    ["further", { ...page, cursor: "next", read: 29 }],
  ]);
  expect(projectReadFailed("retried", pages.get("retried"), new Set())).toBe(true);
  const next = withPreviewRead(pages, "retried");
  expect(projectReadFailed("retried", next.get("retried"), new Set())).toBe(false);
  expect([...next.keys()]).toEqual(["loading", "further"]);
  // Reads still loading, projects read further and unknown ones are left alone.
  for (const key of ["loading", "further", "none"]) expect(withPreviewRead(pages, key)).toBe(pages);
});

test("many projects cost one request per forty, not one each", async () => {
  for (const [count, requests] of [
    [30, 1],
    [60, 2],
  ] as const) {
    const urls: string[] = [];
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      apiKey: "og_test_key",
      fetch: (async (input: Request | URL | string, init?: RequestInit) => {
        const request = new Request(input, init);
        urls.push(request.url);
        const asked = (await request.text()) + decodeURIComponent(request.url);
        const ids = [...new Set(asked.match(/cccccccc-0000-4000-8000-\d{12}/g) ?? [])];
        return Response.json({
          available: true,
          projects: ids.map((channelId) => ({ channelId, sessions: [], nextCursor: null })),
        });
      }) as typeof fetch,
    });
    const ids = Array.from(
      { length: count },
      (_, index) => `cccccccc-0000-4000-8000-${String(index).padStart(12, "0")}`,
    );
    const read = await readProjectPreviews(client, "00000000-0000-4000-8000-000000000001", ids);
    expect(read.filter(Boolean)).toHaveLength(count);
    expect(urls).toHaveLength(requests);
  }
});

test("Show more goes on after the preview, and from the newest once its chats left the lists", async () => {
  const chats = Array.from({ length: 40 }, (_, index) => `c${index + 1}`);
  const asked: Array<[string | undefined, number | undefined]> = [];
  const list = async (options: { cursor?: string; limit?: number }) => {
    asked.push([options.cursor, options.limit]);
    const from = options.cursor ? chats.indexOf(options.cursor) + 1 : 0;
    const sessions = chats.slice(from, from + (options.limit ?? 0));
    const last = from + sessions.length;
    return {
      sessions: sessions.map((id) => row(id, { channelId: "research" })),
      nextCursor: last < chats.length ? chats[last - 1]! : null,
    };
  };
  const preview = {
    sessions: chats.slice(0, 4).map((id) => row(id, { channelId: "research" })),
    nextCursor: "c4",
  };
  // One of them was pinned meanwhile: still listed, in Pinned.
  let lists = {
    pinned: [preview.sessions[1]!],
    sessions: preview.sessions.filter((_, i) => i !== 1),
  };
  const position = () => previewPosition(preview, lists) ?? { cursor: undefined, read: 0 };
  expect(position()).toEqual({ cursor: "c4", read: 4 });
  let ids: string[] = [];
  let read = 0;
  const apply = (more: { sessions: { id: string }[]; read: number }) => {
    ids = more.sessions.map((session) => session.id);
    read = more.read;
  };
  await readShowMore(list, "research", 4, position(), position, apply);
  expect(asked).toEqual([["c4", PROJECT_CHATS_STEP]]);
  expect([ids, read]).toEqual([chats.slice(4, 29), 29]);
  // Another menu's newer rows replaced these: going on from c4 would skip c1 to c4.
  asked.length = 0;
  await readShowMore(
    async (options) => {
      lists = { pinned: [], sessions: [] };
      return list(options);
    },
    "research",
    4,
    position(),
    position,
    apply,
  );
  expect(asked).toEqual([
    ["c4", PROJECT_CHATS_STEP],
    [undefined, 4 + PROJECT_CHATS_STEP],
  ]);
  expect([ids, read]).toEqual([chats.slice(0, 29), 29]);
  expect(previewPosition(undefined, lists)).toBeUndefined();
});
