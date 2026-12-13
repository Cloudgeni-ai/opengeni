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
 */
import {
  groupSessionsByProject,
  type PinnedSessionLists,
  type SessionProjectSection,
} from "@opengeni/react/session-list-model";
import type {
  ChatSession as Session,
  SessionListPageOptions,
  SessionListTotals,
} from "@opengeni/sdk";

/** Chats one "Show more" adds to a project. */
export const PROJECT_CHATS_STEP = 25;
/** Chats each project shows before "Show more", as the web rail's project sections. */
export const PROJECT_PREVIEW = 4;
/** The largest page the server reads. */
const MAX_PAGE = 500;

/** Top-level chats in each project (`null` is Default), from the server's complete totals. */
export type ProjectChatCounts = ReadonlyMap<string | null, number>;

/** A project's own pages: `cursor` is undefined before the first read and null once read to its end. */
export type ProjectPage = { cursor: string | null | undefined; loading: boolean; failed: boolean };

export type ProjectChatSection = SessionProjectSection<Session> & {
  /** Every chat in the project, loaded or not; undefined when the server doesn't say. */
  count: number | undefined;
};

/**
 * Chat counts per project, or null from a server that doesn't count them
 * (it sends totals without `chats`). A project without chats has no group.
 */
export function projectChatCounts(totals: SessionListTotals | undefined): ProjectChatCounts | null {
  if (!totals || totals.groups.some((group) => group.chats === undefined)) return null;
  return new Map(totals.groups.map((group) => [group.channelId, group.chats ?? 0]));
}

/**
 * The menu's project sections with their real counts. Default shows when it
 * has chats, even when none of them is among the newest. Without server
 * counts, a section's own rows are its count only when the newest page held
 * every chat (`complete`).
 */
export function projectChatSections(input: {
  sessions: readonly Session[];
  projects: readonly { id: string; name: string }[];
  counts: ProjectChatCounts | null;
  complete: boolean;
}): ProjectChatSection[] {
  const sections = groupSessionsByProject(input.sessions, input.projects, { keepEmpty: true });
  if (!sections.some((section) => section.key === "default") && (input.counts?.get(null) ?? 0) > 0)
    sections.push({ key: "default", channelId: null, name: "Default", sessions: [] });
  return sections.map((section) => ({
    ...section,
    count: input.counts
      ? // A row can outlive its count for a moment (just pinned, moved or started).
        Math.max(input.counts.get(section.channelId) ?? 0, section.sessions.length)
      : input.complete
        ? section.sessions.length
        : undefined,
  }));
}

/**
 * Whether a section offers "Show more", and how many chats it then adds
 * (undefined when the count is unknown). None once the project was read to
 * its end, whatever a stale count says.
 */
export function projectMore(
  section: ProjectChatSection,
  page: ProjectPage | undefined,
  recentTruncated: boolean,
): { reveal: number | undefined } | null {
  if (page?.cursor === null) return null;
  if (section.count !== undefined) {
    const hidden = section.count - section.sessions.length;
    return hidden > 0 ? { reveal: Math.min(PROJECT_CHATS_STEP, hidden) } : null;
  }
  return recentTruncated ? { reveal: undefined } : null;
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
      section.count !== undefined &&
      section.sessions.length < Math.min(PROJECT_PREVIEW, section.count),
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
    parentSessionId: null,
    includePinned: false,
    ...(cursor
      ? { cursor, limit: PROJECT_CHATS_STEP }
      : { limit: Math.min(MAX_PAGE, shown + PROJECT_CHATS_STEP) }),
  };
}

/** A refresh's read of the rows a project already shows. */
export function projectWindowQuery(
  channelId: string | null,
  shown: number,
): SessionListPageOptions {
  return {
    channelId,
    parentSessionId: null,
    includePinned: false,
    limit: Math.min(MAX_PAGE, Math.max(1, shown)),
  };
}

/** The section a listed chat belongs to: its project, or Default for none or an unknown one. */
export function projectKeyOf(session: Session, known: ReadonlySet<string>): string {
  return session.channelId && known.has(session.channelId) ? session.channelId : "default";
}

export function projectChannelOf(key: string): string | null {
  return key === "default" ? null : key;
}

/**
 * Adds chats read from a project to the lists. A chat already listed keeps
 * whichever row is newer; a pinned one stays in Pinned.
 */
export function withProjectChats(
  lists: PinnedSessionLists<Session>,
  rows: readonly Session[],
): PinnedSessionLists<Session> {
  const pinned = new Set(lists.pinned.map((row) => row.id));
  const incoming = new Map<string, Session>();
  for (const row of rows) if (!row.pinned && !pinned.has(row.id)) incoming.set(row.id, row);
  if (incoming.size === 0) return lists;
  const sessions = lists.sessions.map((row) => {
    const read = incoming.get(row.id);
    if (!read) return row;
    incoming.delete(row.id);
    return Date.parse(read.updatedAt) >= Date.parse(row.updatedAt) ? read : row;
  });
  return { ...lists, sessions: [...sessions, ...incoming.values()] };
}
