/*
 * Every chat in each project of the chats menu. The menu reads the newest
 * top-level chats in one page; a busy project (or many automation runs) can
 * fill that page, so a quieter project shows only its newest chats there. The
 * server's complete totals say how many each project really holds, and "Show
 * more" reads the rest of one project through its own page, as the web rail's
 * project sections do. What a project already shows stays when the menu
 * refreshes: its rows are read again, not dropped.
 * A project whose newest chats aren't among the newest overall reads a few
 * of them first, so it never sits empty above its "Show more".
 * As on the web rail, an automation's runs are one row (its newest run),
 * and the server counts them as one.
 */
import {
  groupSessionsByProject,
  scheduledRunsOf,
  scheduledTaskIdOf,
  type PinnedSessionLists,
  type SessionListRow,
  type SessionProjectSection,
} from "@opengeni/react/session-list-model";
import type {
  SessionListPageOptions,
  SessionListTotals,
  SessionProjectChatsResponse,
} from "@opengeni/sdk";

/** Chats one "Show more" adds to a project. */
export const PROJECT_CHATS_STEP = 25;
/** Chats each project shows before "Show more", as the web rail's project sections. */
export const PROJECT_PREVIEW = 4;
/** The largest page the server reads. */
const MAX_PAGE = 500;

/**
 * The rows every read of the menu lists: top-level chats, sub-agents opening
 * from their parent, with each automation's runs folded into one row.
 */
export const MENU_ROWS = { parentSessionId: null, scheduledRuns: "group" } as const;
/** A project's own rows: the menu's, less pins, which have their own section. */
const PROJECT_ROWS = { ...MENU_ROWS, includePinned: false } as const;

/** Top-level chats in each project (`null` is Default), from the server's complete totals. */
export type ProjectChatCounts = ReadonlyMap<string | null, number>;

/**
 * A project's own pages: `cursor` is undefined before the first read and null
 * once read to its end; `read` counts its chats from the newest up to it, so
 * a refresh reads that many again, whatever the screen shows at the moment.
 */
export type ProjectPage = {
  cursor: string | null | undefined;
  read: number;
  loading: boolean;
  failed: boolean;
};

/** How far a project was read, as kept between menus. */
export type SavedProjectPage = { cursor: string | null; read: number; failed: boolean };

export type ProjectChatSection = SessionProjectSection<SessionListRow> & {
  /** Every chat in the project, loaded or not; undefined when the server doesn't say. */
  count: number | undefined;
  /** Shown rows that the section's own page lists (Default's page lists chats without a project). */
  listed: number;
  /** Chats its own page lists that aren't shown yet; undefined when unknown. */
  hidden: number | undefined;
};

/**
 * Chat counts per project, or null from a server that doesn't count them
 * (it sends totals without `chats`). A project without chats has no group.
 * A page that folds runs is counted by `foldedChats`, its own rows.
 */
export function projectChatCounts(
  totals: SessionListTotals | undefined,
  folded = false,
): ProjectChatCounts | null {
  const countOf = (group: SessionListTotals["groups"][number]) =>
    folded ? group.foldedChats : group.chats;
  if (!totals || totals.groups.some((group) => countOf(group) === undefined)) return null;
  return new Map(totals.groups.map((group) => [group.channelId, countOf(group) ?? 0]));
}

/**
 * What the menu's newest page says about each project: its counts, and
 * whether its rows are every chat (`complete`, which matters only without
 * counts). A page that folds runs is counted by the totals' folded count; a
 * server without it leaves the counts unknown. A folded row can stand for
 * runs in other projects, so without counts a page holding one is never every
 * chat.
 */
export function newestPageFacts(page: {
  sessions: readonly SessionListRow[];
  nextCursor: string | null;
  totals?: SessionListTotals | undefined;
  scheduledRuns?: "group" | undefined;
}): { counts: ProjectChatCounts | null; complete: boolean } {
  const counts = projectChatCounts(page.totals, page.scheduledRuns === "group");
  const folded = page.sessions.some((row) => (scheduledRunsOf(row)?.count ?? 1) > 1);
  return { counts, complete: page.nextCursor === null && (counts !== null || !folded) };
}

/**
 * The menu's project sections with their real counts. Default shows when it
 * has chats, even when none of them is among the newest. Without server
 * counts, a section's own rows are its count only when the newest page held
 * every chat (`complete`). Chats in a project the menu doesn't know (its
 * project list failed or is behind) show and count in Default, but Default's
 * own page reads only chats without a project, so they hide nothing there.
 */
export function projectChatSections(input: {
  sessions: readonly SessionListRow[];
  projects: readonly { id: string; name: string }[];
  counts: ProjectChatCounts | null;
  complete: boolean;
}): ProjectChatSection[] {
  const { counts, complete } = input;
  const known = new Set(input.projects.map((project) => project.id));
  let unknown = 0;
  for (const [channelId, chats] of counts ?? [])
    if (channelId !== null && !known.has(channelId)) unknown += chats;
  const sections = groupSessionsByProject(input.sessions, input.projects, { keepEmpty: true });
  // Default shows when it has chats, or may have (an older server counts
  // nothing and the newest page didn't hold every chat), so Show more reaches them.
  const defaultMayHaveChats = counts ? (counts.get(null) ?? 0) > 0 : !complete;
  if (!sections.some((section) => section.key === "default") && defaultMayHaveChats)
    sections.push({ key: "default", channelId: null, name: "Default", sessions: [] });
  return sections.map((section) => {
    const listed =
      section.channelId === null
        ? section.sessions.filter((session) => !session.channelId).length
        : section.sessions.length;
    if (!counts) {
      const count = complete ? section.sessions.length : undefined;
      return { ...section, count, listed, hidden: complete ? 0 : undefined };
    }
    const own = counts.get(section.channelId) ?? 0;
    const extra = section.channelId === null ? unknown : 0;
    // A row can outlive its count for a moment (just pinned, moved or started).
    const count = Math.max(own + extra, section.sessions.length);
    return { ...section, count, listed, hidden: Math.max(0, own - listed) };
  });
}

/**
 * Whether a section offers "Show more", and how many chats it then adds
 * (undefined when the count is unknown). A known count decides: it comes
 * with the rows it's compared to, and reading a project to its end reads
 * the counts again, so one off for a moment (a chat that moved past a
 * cursor, or left) settles. Without counts, a project read to its end
 * offers nothing, unless rereading it failed: Retry.
 */
export function projectMore(
  section: ProjectChatSection,
  page: ProjectPage | undefined,
  recentTruncated: boolean,
): { reveal: number | undefined } | null {
  if (section.hidden !== undefined)
    return section.hidden > 0 ? { reveal: Math.min(PROJECT_CHATS_STEP, section.hidden) } : null;
  if (page?.cursor === null && !page.failed) return null;
  return recentTruncated ? { reveal: undefined } : null;
}

/** Whether a project offers Retry: its Show more failed, or, before any, its newest chats did. */
export function projectReadFailed(
  key: string,
  page: ProjectPage | undefined,
  unread: ReadonlySet<string>,
): boolean {
  return page ? page.failed : unread.has(key);
}

/** A section as the menu shows it: its newest chats up to its window. */
type ProjectChatWindow = ProjectChatSection & {
  /** Rows still being read, held open so nothing below them moves when they land. */
  placeholders: number;
};

/**
 * The chats a section shows: its newest few, then as many as Show more read,
 * as the web rail's project sections do. The newest page can hold a hundred
 * chats of one busy project; listing them all would push every other project
 * out of reach. Those already loaded show at once while Show more reads, and
 * once a project is read to its end everything loaded shows, Default's chats
 * from projects the menu doesn't know included. While the lists are being read
 * (`reading`), newest chats that are counted but not here yet are placeholders.
 */
export function projectWindow(
  section: ProjectChatSection,
  page: ProjectPage | undefined,
  reading: boolean,
): ProjectChatWindow {
  const loaded = section.sessions.length;
  const pending = page && page.cursor !== null && (page.loading || page.failed);
  const limit =
    page?.cursor === null
      ? loaded
      : Math.max(PROJECT_PREVIEW, page?.read ?? 0) + (pending ? PROJECT_CHATS_STEP : 0);
  const sessions = loaded > limit ? section.sessions.slice(0, limit) : section.sessions;
  const listed =
    section.channelId === null
      ? sessions.filter((session) => !session.channelId).length
      : sessions.length;
  // `listed + hidden` is what the project's own page lists; Default can hold
  // loaded rows beyond that, from unknown projects.
  const hidden =
    section.hidden === undefined
      ? undefined
      : Math.max(section.listed + section.hidden - listed, loaded - sessions.length);
  const placeholders =
    reading && projectsToPreview([section], new Set()).length > 0
      ? Math.max(0, Math.min(PROJECT_PREVIEW, section.listed + (section.hidden ?? 0)) - listed)
      : 0;
  return {
    ...section,
    sessions,
    listed,
    hidden: hidden === undefined ? undefined : hidden - placeholders,
    placeholders,
  };
}

/**
 * Sections that show fewer than their newest few chats although the server
 * counts more, so the menu reads those first. Projects read further with
 * Show more (`expanded`) already have their own read.
 */
export function projectsToPreview(
  sections: readonly ProjectChatSection[],
  expanded: ReadonlySet<string>,
): ProjectChatSection[] {
  return sections.filter(
    (section) =>
      !expanded.has(section.key) &&
      section.hidden !== undefined &&
      section.hidden > 0 &&
      section.listed < PROJECT_PREVIEW,
  );
}

/**
 * The next read of one project. The first one starts at its newest chat and
 * covers the rows it already shows (they are its newest) plus one step; later
 * ones continue from the last.
 */
export function projectChatsQuery(
  channelId: string | null,
  shown: number,
  cursor: string | null | undefined,
): SessionListPageOptions {
  return {
    channelId,
    ...PROJECT_ROWS,
    ...(cursor
      ? { cursor, limit: PROJECT_CHATS_STEP }
      : { limit: Math.min(MAX_PAGE, shown + PROJECT_CHATS_STEP) }),
  };
}

/** One project's chats as a read returned them; the cursor continues after the last. */
export type ProjectRead = { sessions: SessionListRow[]; nextCursor: string | null };

/**
 * A refresh's read of a project's newest `shown` chats, the rows it already
 * shows, in as many pages as the server needs (it reads at most 500 at once).
 * The cursor continues after the last of them.
 */
export async function readProjectWindow(
  list: (options: SessionListPageOptions) => Promise<ProjectRead>,
  channelId: string | null,
  shown: number,
): Promise<ProjectRead> {
  const wanted = Math.max(1, shown);
  const sessions: SessionListRow[] = [];
  let cursor: string | null = null;
  do {
    const page: ProjectRead = await list({
      channelId,
      ...PROJECT_ROWS,
      limit: Math.min(MAX_PAGE, wanted - sessions.length),
      ...(cursor ? { cursor } : {}),
    });
    sessions.push(...page.sessions);
    cursor = page.nextCursor;
    if (page.sessions.length === 0) break;
  } while (cursor && sessions.length < wanted);
  return { sessions, nextCursor: cursor };
}

/** Projects one `listProjectChats` request answers for. */
const PROJECTS_PER_REQUEST = 40;

/** The client calls the menu reads projects with. */
export type ProjectChatsClient = {
  listSessionSummaryPage: (
    workspaceId: string,
    options: SessionListPageOptions,
  ) => Promise<ProjectRead>;
  listProjectChats: (
    workspaceId: string,
    options: { channelIds: readonly string[]; limit?: number; signal?: AbortSignal },
  ) => Promise<SessionProjectChatsResponse>;
};

/**
 * The newest few chats of several projects, in the order asked for; null for
 * one that couldn't be read. Forty projects come in one request, so a failed
 * one leaves the others' chats; a server that has none for it
 * (`available: false`) is read project by project.
 * Default (`null`) isn't a project there and has its own read.
 */
export async function readProjectPreviews(
  client: ProjectChatsClient,
  workspaceId: string,
  channelIds: readonly (string | null)[],
  signal?: AbortSignal,
): Promise<(ProjectRead | null)[]> {
  const readAlone = (channelId: string | null) =>
    readProjectWindow(
      (options) => client.listSessionSummaryPage(workspaceId, options),
      channelId,
      PROJECT_PREVIEW,
    ).catch(() => null);
  const projectIds = channelIds.filter((id) => id !== null);
  // One failure isn't asked again project by project: Retry or the next refresh asks.
  const requests: Promise<SessionProjectChatsResponse | null>[] = [];
  for (let start = 0; start < projectIds.length; start += PROJECTS_PER_REQUEST)
    requests.push(
      client
        .listProjectChats(workspaceId, {
          channelIds: projectIds.slice(start, start + PROJECTS_PER_REQUEST),
          limit: PROJECT_PREVIEW,
          ...(signal ? { signal } : {}),
        })
        .catch(() => null),
    );
  return Promise.all(
    channelIds.map(async (channelId) => {
      if (channelId === null) return readAlone(null);
      const read = await requests[Math.floor(projectIds.indexOf(channelId) / PROJECTS_PER_REQUEST)];
      if (!read) return null;
      if (!read.available) return readAlone(channelId);
      return read.projects.find((project) => project.channelId === channelId.toLowerCase()) ?? null;
    }),
  );
}

/** The section a listed chat belongs to: its project, or Default for none or an unknown one. */
export function projectKeyOf(session: SessionListRow, known: ReadonlySet<string>): string {
  return session.channelId && known.has(session.channelId) ? session.channelId : "default";
}

export function projectChannelOf(key: string): string | null {
  return key === "default" ? null : key;
}

/**
 * The menu's project pages after another menu (the drawer or the chats page)
 * saved rows with its own Show more pages: those pages follow the rows.
 * A read still loading here keeps its page. The same map when nothing changed.
 * Projects this menu is rechecking (`rechecking`) were saved as failed by it,
 * not by another menu: in step when only that differs.
 */
export function withSavedPages(
  pages: ReadonlyMap<string, ProjectPage>,
  saved: ReadonlyMap<string, SavedProjectPage>,
  rechecking: ReadonlySet<string> = new Set(),
): ReadonlyMap<string, ProjectPage> {
  const next = new Map(pages);
  let changed = false;
  for (const [key, { cursor, read, failed }] of saved) {
    const page = pages.get(key);
    if (
      page?.loading ||
      (page?.cursor === cursor &&
        page.read === read &&
        (page.failed || rechecking.has(key)) === failed)
    )
      continue;
    next.set(key, { cursor, read, loading: false, failed });
    changed = true;
  }
  for (const [key, page] of pages)
    if (!saved.has(key) && !page.loading && page.cursor !== undefined) {
      next.delete(key);
      changed = true;
    }
  return changed ? next : pages;
}

/**
 * How many of a project's chats are read after Show more fetched `fetched`
 * of them: a read from its newest (no cursor) counts afresh, a read from a
 * cursor adds to what was read before it.
 */
export function readAfterShowMore(
  read: number,
  cursor: string | null | undefined,
  fetched: number,
): number {
  return cursor ? read + fetched : fetched;
}

/** How far a project is read: the cursor after its `read` newest chats. */
export type ReadPosition = { cursor: string | null | undefined; read: number };

/**
 * Where Show more goes on from after a refresh's preview of a project. Only
 * while every chat it read is still listed: another menu's newer rows can have
 * left one out, and reading on from here would then skip it.
 */
export function previewPosition(
  preview: ProjectRead | undefined,
  lists: PinnedSessionLists<SessionListRow>,
): ReadPosition | undefined {
  if (!preview) return undefined;
  const listed = new Set([...lists.pinned, ...lists.sessions].map((row) => row.id));
  return preview.sessions.every((row) => listed.has(row.id))
    ? { cursor: preview.nextCursor, read: preview.sessions.length }
    : undefined;
}

/**
 * Show more's next chats of a project, from `start`, handed to `apply` as
 * soon as they're read: from a cursor, the next step; otherwise (a first
 * Show more without a preview, or Retry once read to the end) the newest
 * `listed` and a step more, over as many pages as that takes. A refresh that reread the project
 * meanwhile may end its window at another chat (a new one moved the rest
 * down): then this reads on from where the refresh ended (`latest`), or from
 * the newest when it no longer says, so no chat between the two is skipped.
 * The check and `apply` run together.
 *
 * Reaching the end asks for a `recheck`, a refresh with fresh counts: a
 * chat with new activity may have moved above the cursor, out of this read,
 * or the count may be behind; the refresh shows the one and settles the other.
 */
export async function readShowMore(
  list: (options: SessionListPageOptions) => Promise<ProjectRead>,
  channelId: string | null,
  listed: number,
  start: ReadPosition,
  latest: () => ReadPosition | undefined,
  apply: (more: {
    sessions: SessionListRow[];
    cursor: string | null;
    read: number;
    recheck: boolean;
  }) => void,
): Promise<void> {
  let { cursor, read } = start;
  for (;;) {
    const page = cursor
      ? await list(projectChatsQuery(channelId, listed, cursor))
      : await readProjectWindow(list, channelId, listed + PROJECT_CHATS_STEP);
    const now = latest();
    if (cursor !== undefined && now !== undefined && now.cursor !== cursor) {
      ({ cursor, read } = now);
      // The refresh read it to its end just now: nothing to add or recheck.
      if (cursor === null) return apply({ sessions: [], cursor, read, recheck: false });
      continue;
    }
    return apply({
      sessions: page.sessions,
      cursor: page.nextCursor,
      read: readAfterShowMore(read, cursor, page.sessions.length),
      recheck: page.nextCursor === null,
    });
  }
}

/**
 * Projects Show more has read further, so a refresh rereads them as far. A
 * first Show more still loading or failed has read nothing yet: its project
 * keeps the newest few, as any other.
 */
export function expandedProjects(pages: ReadonlyMap<string, ProjectPage>): string[] {
  return [...pages].filter(([, page]) => page.cursor !== undefined).map(([key]) => key);
}

/**
 * The pages after rereading a project read to its end failed, alone or with
 * the whole refresh: it may be missing a chat that moved (Show more's
 * recheck), so it offers Retry. Other pages, and reads still loading, stay.
 */
export function withEndRereadFailed(
  pages: ReadonlyMap<string, ProjectPage>,
  key: string,
): ReadonlyMap<string, ProjectPage> {
  const page = pages.get(key);
  if (page?.cursor !== null || page.loading || page.failed) return pages;
  return new Map(pages).set(key, { ...page, failed: true });
}

/**
 * The pages a menu saves for the next one. A project whose end recheck
 * hasn't succeeded yet (`rechecking`) is saved as failed, so a menu closed
 * before it settles still offers Retry when reopened, even offline.
 */
export function pagesToSave(
  pages: ReadonlyMap<string, ProjectPage>,
  rechecking: ReadonlySet<string>,
): Map<string, SavedProjectPage> {
  const saved = new Map<string, SavedProjectPage>();
  for (const [key, page] of pages)
    if (page.cursor !== undefined)
      saved.set(key, {
        cursor: page.cursor,
        read: page.read,
        failed: page.failed || rechecking.has(key),
      });
  return saved;
}

/**
 * The pages after a refresh read a project's newest chats: a first Show more
 * that failed before it is settled, so the project offers Show more again,
 * not Retry. Projects read further, and reads still loading, stay.
 */
export function withPreviewRead(
  pages: ReadonlyMap<string, ProjectPage>,
  key: string,
): ReadonlyMap<string, ProjectPage> {
  const page = pages.get(key);
  if (!page || page.cursor !== undefined || page.loading) return pages;
  const next = new Map(pages);
  next.delete(key);
  return next;
}

/**
 * Runs `read` one at a time. A call while it runs reads once more after it,
 * however many calls came, and a read that returns false (what it read was
 * changed meanwhile) reads again. A failed read doesn't drop the one queued
 * after it; the calls reject only when the last read failed.
 */
export function serialReads(read: () => Promise<boolean>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let again = false;
  return () => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      let failure: { error: unknown } | null = null;
      try {
        do {
          again = false;
          try {
            if (!(await read())) again = true;
            failure = null;
          } catch (error) {
            failure = { error };
          }
        } while (again);
      } finally {
        running = null;
      }
      if (failure) throw failure.error;
    })();
    return running;
  };
}

/**
 * Reads the menu's lists, one read at a time per workspace, so a burst of pins
 * or refreshes costs one extra read, not one each. Another workspace reads at
 * once, without waiting for this one. `setReading` says whether the workspace
 * on screen is being read, coming back to one whose read still runs included.
 */
export function workspaceReads(menu: {
  current: () => string | null | undefined;
  read: () => Promise<boolean>;
  setReading: (reading: boolean) => void;
}): () => Promise<void> {
  const loaders = new Map<string, () => Promise<void>>();
  return () => {
    const workspace = menu.current();
    if (!workspace) return Promise.resolve();
    let loader = loaders.get(workspace);
    if (!loader) {
      loader = serialReads(async () => {
        if (menu.current() !== workspace) return true;
        menu.setReading(true);
        let done = true;
        try {
          done = await menu.read();
          return done;
        } finally {
          if (done && menu.current() === workspace) menu.setReading(false);
        }
      });
      loaders.set(workspace, loader);
    }
    menu.setReading(true);
    return loader();
  };
}

/**
 * Keeps what Show more read. Its position is saved before its rows: another
 * menu that hears of the rows takes the position with them, or its next
 * refresh would fold the project again. A project read to its end is saved as
 * needing a recheck from now until one succeeds.
 */
export function applyShowMore(
  key: string,
  more: { sessions: SessionListRow[]; cursor: string | null; read: number; recheck: boolean },
  menu: {
    rechecking: Set<string>;
    settle: (page: ProjectPage) => void;
    changeLists: (
      update: (current: PinnedSessionLists<SessionListRow>) => PinnedSessionLists<SessionListRow>,
    ) => void;
  },
): void {
  if (more.recheck) menu.rechecking.add(key);
  menu.settle({ cursor: more.cursor, read: more.read, loading: false, failed: false });
  menu.changeLists((current) => withProjectChats(current, more.sessions));
}

/**
 * Adds chats read from a project to the lists. A chat already listed keeps
 * whichever row is newer; a pinned one stays in Pinned. An automation's row
 * keeps the most runs any read counted for it: a project's own read counts
 * only that project's, the newest page every project's.
 */
export function withProjectChats(
  lists: PinnedSessionLists<SessionListRow>,
  rows: readonly SessionListRow[],
): PinnedSessionLists<SessionListRow> {
  const pinned = new Set(lists.pinned.map((row) => row.id));
  const incoming = new Map<string, SessionListRow>();
  for (const row of rows) if (!row.pinned && !pinned.has(row.id)) incoming.set(row.id, row);
  if (incoming.size === 0) return lists;
  const sessions = lists.sessions.map((row) => {
    const read = incoming.get(row.id);
    if (!read) return row;
    incoming.delete(row.id);
    return withMostRuns(Date.parse(read.updatedAt) >= Date.parse(row.updatedAt) ? read : row, [
      row,
      read,
    ]);
  });
  return { ...lists, sessions: oneRowPerAutomation([...sessions, ...incoming.values()]) };
}

/** The row, counting the most runs any of its copies counts. */
function withMostRuns(kept: SessionListRow, copies: readonly SessionListRow[]): SessionListRow {
  const runs = scheduledRunsOf(kept);
  if (!runs) return kept;
  let most = runs;
  for (const copy of copies) {
    const other = scheduledRunsOf(copy);
    if (
      other &&
      (other.count > most.count ||
        (other.count === most.count && other.truncated && !most.truncated))
    ) {
      most = other;
    }
  }
  return most === runs ? kept : ({ ...kept, scheduledRuns: most } as SessionListRow);
}

/**
 * An automation is one row in each project. Reads made a moment apart can
 * each return a different newest run as its row (a run started in between);
 * the newer one stays, where the older one was listed, counting the most runs
 * any of them counted.
 */
function oneRowPerAutomation(rows: readonly SessionListRow[]): SessionListRow[] {
  const keyOf = (row: SessionListRow) => {
    const task = scheduledRunsOf(row) ? scheduledTaskIdOf(row) : null;
    return task ? `${row.channelId ?? ""}:${task}` : null;
  };
  const copies = new Map<string, SessionListRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key) copies.set(key, [...(copies.get(key) ?? []), row]);
  }
  const newest = new Map<string, SessionListRow>();
  for (const [key, all] of copies) {
    const kept = all.reduce((best, row) =>
      Date.parse(row.updatedAt) > Date.parse(best.updatedAt) ? row : best,
    );
    newest.set(key, withMostRuns(kept, all));
  }
  const placed = new Set<string>();
  const result: SessionListRow[] = [];
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) result.push(row);
    else if (!placed.has(key)) {
      placed.add(key);
      result.push(newest.get(key)!);
    }
  }
  return result;
}
