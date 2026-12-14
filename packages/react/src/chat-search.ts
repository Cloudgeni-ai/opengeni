/**
 * Chat search shared by every surface that searches the person's chats (the
 * web command menu, the phone app's chats menu): which server searches run,
 * how their pages come together, and how matches rank and group. No DOM; the
 * one hook needs only React.
 *
 * The server searches top-level chats in this workspace and in the other
 * workspaces the person uses, plus one small search of every chat in this
 * workspace, so sub-agent chats are found without a workspace full of them
 * pushing the person's own chats out of the page.
 */
import type { SessionListPageOptions } from "@opengeni/sdk";
import { useEffect, useRef, useState } from "react";

import { LOOSE_MATCH_BELOW, rankLabel } from "./app/lib/actions/rank";

/** Other workspaces whose titles the server searches in parallel, most used first. */
export const OTHER_WORKSPACES_SEARCHED = 9;
/** The server's matches among every chat in this workspace, sub-agent chats included. */
export const SERVER_SUBAGENT_LIMIT = 10;
/** Sub-agent chats a search lists, below the chats, so they never crowd them out. */
export const SUBAGENT_RESULT_LIMIT = 3;
/** Typing pauses this long before the server is asked. */
export const CHAT_SEARCH_DEBOUNCE_MS = 120;
const CURRENT_WORKSPACE_LIMIT = 20;
const OTHER_WORKSPACE_LIMIT = 6;
/** A chat in another workspace ranks just below an equal match here. */
const ELSEWHERE_PENALTY = 10;
/** Rank for a chat the server matched on its first message rather than its title. */
const SERVER_ONLY_MATCH = 50;
/** Visiting a chat lately lifts it, the most recent most. */
const RECENT_VISIT_BONUS = 20;
const PINNED_BONUS = 5;
const ARCHIVED_PENALTY = 300;

/**
 * Whether a chat lists with the person's own chats: every top-level chat, and
 * a sub-agent chat they pinned. Pinning says "this one is a real agent to me".
 * Other sub-agent chats show only once opened, or in their own search group.
 */
export function listsAsTopLevel(chat: { parentId: string | null; pinned: boolean }): boolean {
  return chat.parentId === null || chat.pinned;
}

/** One server search: a workspace, how many matches, and whether only top-level chats. */
export interface ChatSearchRequest {
  workspaceId: string;
  limit: number;
  topLevel: boolean;
}

/**
 * The server searches for the workspaces to search, the current one first:
 * its top-level chats, fullest; every chat in it, sub-agent ones included;
 * then a few top-level chats from each of the others.
 */
export function chatSearchRequests(workspaceIds: readonly string[]): ChatSearchRequest[] {
  const [current, ...others] = workspaceIds;
  if (!current) return [];
  return [
    { workspaceId: current, limit: CURRENT_WORKSPACE_LIMIT, topLevel: true },
    { workspaceId: current, limit: SERVER_SUBAGENT_LIMIT, topLevel: false },
    ...others.map((workspaceId) => ({
      workspaceId,
      limit: OTHER_WORKSPACE_LIMIT,
      topLevel: true,
    })),
  ];
}

/** The list options for one server search. Archived chats are found too, as on the sidebar's Archived view. */
export function chatSearchPageOptions(
  request: ChatSearchRequest,
  query: string,
  signal: AbortSignal,
): SessionListPageOptions {
  return {
    search: query,
    archiveStatus: "all",
    limit: request.limit,
    ...(request.topLevel ? { parentSessionId: null } : {}),
    signal,
  };
}

/** The list options that read the chats some listed sub-agent chats belong to. */
export function chatParentPageOptions(
  parentIds: readonly string[],
  signal: AbortSignal,
): SessionListPageOptions {
  return {
    sessionIds: [...parentIds],
    archiveStatus: "all",
    siteConversations: "include",
    limit: parentIds.length,
    signal,
  };
}

/** Reads one page of a workspace's chats (the full or the summary list). */
export type ChatSearchPageLoader<Row> = (
  workspaceId: string,
  options: SessionListPageOptions,
) => Promise<{ pinned?: readonly Row[] | undefined; sessions: readonly Row[] }>;

/** A chat the server matched, with the workspace it was searched in. */
export interface ServerChatMatch<Row> {
  row: Row;
  workspaceId: string;
}

export interface ServerChatSearchState<Row> {
  /** The query these matches are for; older matches never pass for a newer query. */
  query: string;
  matches: ServerChatMatch<Row>[];
  loading: boolean;
}

/**
 * The server's chat search, with the current and recently used workspaces
 * first. Each completed request makes room for another workspace. Each request's
 * matches join as they arrive; a failed one just adds nothing. Pins the
 * server returns obey the search too, so every row is a match. Keep
 * `loadPage` stable (for example with `useCallback`); `onPage` may change
 * freely.
 */
export function useServerChatSearch<Row>(
  loadPage: ChatSearchPageLoader<Row>,
  workspaceIds: readonly string[],
  query: string,
  options: {
    enabled?: boolean | undefined;
    /** Every page as it arrives (the web app remembers the chats it reads). */
    onPage?: ((rows: readonly Row[]) => void) | undefined;
  } = {},
): ServerChatSearchState<Row> {
  const enabled = options.enabled ?? true;
  const onPage = useRef(options.onPage);
  onPage.current = options.onPage;
  const [state, setState] = useState<ServerChatSearchState<Row>>({
    query: "",
    matches: [],
    loading: false,
  });
  const searchKey = workspaceIds.join(",");
  useEffect(() => {
    const trimmed = query.trim();
    if (!enabled || !trimmed || !searchKey) {
      setState({ query: "", matches: [], loading: false });
      return;
    }
    setState((current) => ({ ...current, loading: true }));
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const requests = chatSearchRequests(searchKey.split(","));
      let pending = requests.length;
      let first = true;
      const settle = (matches: ServerChatMatch<Row>[]) => {
        if (controller.signal.aborted) return;
        pending -= 1;
        const replace = first;
        first = false;
        // An empty page between the first and last changes neither results nor
        // loading. Don't make the menu rank its whole directory again for it.
        if (!replace && matches.length === 0 && pending > 0) return;
        setState((current) => ({
          query: trimmed,
          matches:
            replace || current.query !== trimmed ? matches : [...current.matches, ...matches],
          loading: pending > 0,
        }));
      };
      let next = 0;
      const search = async () => {
        while (!controller.signal.aborted && next < requests.length) {
          const request = requests[next++]!;
          try {
            const page = await loadPage(
              request.workspaceId,
              chatSearchPageOptions(request, trimmed, controller.signal),
            );
            if (controller.signal.aborted) return;
            const rows = [...(page.pinned ?? []), ...page.sessions];
            onPage.current?.(rows);
            settle(rows.map((row) => ({ row, workspaceId: request.workspaceId })));
          } catch {
            // A failed workspace must not strand the ones behind it.
            settle([]);
          }
        }
      };
      // Two reads here (top-level and all chats), then the other workspaces.
      const parallel = Math.min(requests.length, 2 + OTHER_WORKSPACES_SEARCHED);
      for (let i = 0; i < parallel; i++) void search();
    }, CHAT_SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [loadPage, searchKey, query, enabled]);
  return state;
}

/** What ranking needs to know about one chat. */
export interface ChatSearchCandidate {
  title: string;
  parentId: string | null;
  pinned: boolean;
  archived: boolean;
  /** Milliseconds since the epoch; breaks ties, most recently active first. */
  updatedAt: number;
  /** It lives in another workspace than the one on screen. */
  elsewhere: boolean;
  /** The server matched it (title or first message) for this query. */
  serverMatched: boolean;
  /** Its place among the chats visited lately (0 = the latest), when it is one. */
  recentVisit?: number | undefined;
}

export interface ChatSearchMatch<Item> {
  item: Item;
  rank: number;
  /** A letters-in-order guess rather than a real match. */
  loose: boolean;
  /** Lists with the chats, not with the sub-agent chats. */
  topLevel: boolean;
  updatedAt: number;
}

/** Ranks one chat for what the person typed; `null` when it doesn't match. */
export function scoreChatSearch<Item>(
  item: Item,
  chat: ChatSearchCandidate,
  query: string,
): ChatSearchMatch<Item> | null {
  let rank = rankLabel(chat.title, query);
  const loose = rank !== null && rank < LOOSE_MATCH_BELOW;
  // The server matched every word in the title or first message.
  if (rank === null && chat.serverMatched) rank = SERVER_ONLY_MATCH;
  if (rank === null) return null;
  if (chat.recentVisit !== undefined) rank += Math.max(0, RECENT_VISIT_BONUS - chat.recentVisit);
  if (chat.pinned) rank += PINNED_BONUS;
  if (chat.archived) rank -= ARCHIVED_PENALTY;
  if (chat.elsewhere) rank -= ELSEWHERE_PENALTY;
  return { item, rank, loose, topLevel: listsAsTopLevel(chat), updatedAt: chat.updatedAt };
}

/** Whether a chat really matches; letters-in-order guesses then give way. */
export function hasRealChatMatch(matches: readonly ChatSearchMatch<unknown>[]): boolean {
  return matches.some((match) => match.topLevel && !match.loose);
}

const byRank = <Item>(a: ChatSearchMatch<Item>, b: ChatSearchMatch<Item>) =>
  b.rank - a.rank || b.updatedAt - a.updatedAt;

/**
 * The chats to list, best first, and below them a few sub-agent chats. A
 * letters-in-order guess lists only while nothing on the surface really
 * matches, and never among the sub-agent chats.
 */
export function pickChatSearchResults<Item>(
  matches: readonly ChatSearchMatch<Item>[],
  options: { realMatch: boolean; limit: number },
): { chats: ChatSearchMatch<Item>[]; subagentChats: ChatSearchMatch<Item>[] } {
  return {
    chats: matches
      .filter((match) => match.topLevel && (!options.realMatch || !match.loose))
      .sort(byRank)
      .slice(0, options.limit),
    subagentChats: matches
      .filter((match) => !match.topLevel && !match.loose)
      .sort(byRank)
      .slice(0, SUBAGENT_RESULT_LIMIT),
  };
}
