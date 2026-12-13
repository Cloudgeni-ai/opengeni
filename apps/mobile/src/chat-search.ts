/**
 * Chat search across the person's workspaces, as the web command menu does it,
 * with the same shared searches and ranking (`@opengeni/react/chat-search`):
 * chat titles in this workspace and in the other workspaces they can open,
 * this workspace's matching sub-agent chats below them, plus the workspaces
 * whose names match.
 */
import {
  hasRealChatMatch,
  pickChatSearchResults,
  scoreChatSearch,
  type ChatSearchMatch,
  type ServerChatMatch,
} from "@opengeni/react/chat-search";
import { LOOSE_MATCH_BELOW, rankLabel } from "@opengeni/react/session-list-model";
import type { Workspace } from "@opengeni/sdk";
import { searchTitle, type ChatDirectory, type SearchRow } from "./chat-directory";

const CHAT_RESULT_LIMIT = 15;
const WORKSPACE_RESULT_LIMIT = 4;

export interface ChatSearchHit {
  session: SearchRow;
  workspaceId: string;
}

/**
 * Current, recently visited, then the rest in the old organization order.
 * The shared search bounds concurrent reads, not which workspaces can match.
 */
export function workspacesToSearch(
  currentWorkspaceId: string | null,
  workspaces: readonly Workspace[],
  recent: readonly string[] = [],
): string[] {
  if (!currentWorkspaceId) return [];
  const current = workspaces.find((workspace) => workspace.id === currentWorkspaceId);
  const sameOrganization = workspaces.filter(
    (workspace) =>
      workspace.id !== currentWorkspaceId && workspace.accountId === current?.accountId,
  );
  const elsewhere = workspaces.filter(
    (workspace) =>
      workspace.id !== currentWorkspaceId && workspace.accountId !== current?.accountId,
  );
  const others = new Set([...sameOrganization, ...elsewhere].map((workspace) => workspace.id));
  return [currentWorkspaceId, ...recent.filter((id) => others.delete(id)), ...others];
}

function updatedAtMs(session: SearchRow): number {
  const at = Date.parse(session.updatedAt);
  return Number.isFinite(at) ? at : 0;
}

/**
 * Ranks chats and workspaces for what the person typed. Chats come from this
 * account's directory, the current list and the server's searches; a chat appears once.
 * Sub-agent chats list on their own, below the chats, as on the web; a pinned
 * one lists with the chats. Letters-in-order guesses only show when nothing
 * really matches.
 */
export function rankChatSearch(input: {
  query: string;
  currentWorkspaceId: string | null;
  /** This workspace's loaded chats (pins and recents). */
  local: readonly SearchRow[];
  directory?: ChatDirectory | undefined;
  /** The server's matches for this query. */
  remote: readonly ServerChatMatch<SearchRow>[];
  workspaces: readonly Workspace[];
}): { chats: ChatSearchHit[]; subagentChats: ChatSearchHit[]; workspaces: Workspace[] } {
  const query = input.query.trim();
  if (!query) return { chats: [], subagentChats: [], workspaces: [] };
  const hits = new Map<string, ChatSearchHit & { serverMatched: boolean }>();
  const accessible = new Set(input.workspaces.map((workspace) => workspace.id));
  const visited = new Map(input.directory?.recent.map((id, index) => [id, index]));
  for (const session of input.directory?.rows.values() ?? []) {
    if (accessible.has(session.workspaceId))
      hits.set(session.id, { session, workspaceId: session.workspaceId, serverMatched: false });
  }
  if (input.currentWorkspaceId && accessible.has(input.currentWorkspaceId)) {
    for (const session of input.local) {
      if (session.workspaceId && session.workspaceId !== input.currentWorkspaceId) continue;
      const known = hits.get(session.id);
      if (known && known.session.updatedAt > session.updatedAt) continue;
      hits.set(session.id, {
        session,
        workspaceId: input.currentWorkspaceId,
        serverMatched: false,
      });
    }
  }
  for (const match of input.remote) {
    if (!accessible.has(match.workspaceId)) continue;
    const known = hits.get(match.row.id);
    // A response can be older than a rename the open chat already received.
    if (known && known.session.updatedAt > match.row.updatedAt) continue;
    hits.set(match.row.id, {
      session: match.row,
      workspaceId: match.workspaceId,
      serverMatched: true,
    });
  }
  const matches: ChatSearchMatch<ChatSearchHit>[] = [];
  for (const hit of hits.values()) {
    const match = scoreChatSearch(
      { session: hit.session, workspaceId: hit.workspaceId },
      {
        title: searchTitle(hit.session),
        recentVisit: visited.get(hit.session.id),
        parentId: hit.session.parentSessionId ?? null,
        pinned: Boolean(hit.session.pinned),
        archived: Boolean(hit.session.archived),
        updatedAt: updatedAtMs(hit.session),
        elsewhere: hit.workspaceId !== input.currentWorkspaceId,
        serverMatched: hit.serverMatched,
      },
      query,
    );
    if (match) matches.push(match);
  }
  const workspaces: Array<{ workspace: Workspace; rank: number; loose: boolean }> = [];
  for (const workspace of input.workspaces) {
    if (workspace.id === input.currentWorkspaceId) continue;
    const rank = rankLabel(workspace.name, query);
    if (rank !== null) workspaces.push({ workspace, rank, loose: rank < LOOSE_MATCH_BELOW });
  }
  // Letters-in-order guesses only help when nothing really matches.
  const realMatch = hasRealChatMatch(matches) || workspaces.some((entry) => !entry.loose);
  const { chats, subagentChats } = pickChatSearchResults(matches, {
    realMatch,
    limit: CHAT_RESULT_LIMIT,
  });
  return {
    chats: chats.map((match) => match.item),
    subagentChats: subagentChats.map((match) => match.item),
    workspaces: workspaces
      .filter((entry) => !realMatch || !entry.loose)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, WORKSPACE_RESULT_LIMIT)
      .map((entry) => entry.workspace),
  };
}

/**
 * The title of the chat each listed sub-agent chat belongs to, from the chats
 * the menu already has (its lists, the search, the parents it read).
 */
export function chatParentTitle(
  session: Pick<SearchRow, "parentSessionId">,
  known: ReadonlyMap<string, string>,
): string | undefined {
  return session.parentSessionId ? known.get(session.parentSessionId) : undefined;
}

/** Parents of listed chats the menu doesn't know yet, per workspace, each asked once. */
export function parentsToRead(
  hits: readonly ChatSearchHit[],
  known: ReadonlyMap<string, string>,
  asked: ReadonlySet<string>,
): Map<string, string[]> {
  const byWorkspace = new Map<string, string[]>();
  for (const hit of hits) {
    const parentId = hit.session.parentSessionId;
    if (!parentId || known.has(parentId) || asked.has(parentId)) continue;
    const list = byWorkspace.get(hit.workspaceId) ?? [];
    if (!list.includes(parentId)) list.push(parentId);
    byWorkspace.set(hit.workspaceId, list);
  }
  return byWorkspace;
}
