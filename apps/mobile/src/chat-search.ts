/**
 * Chat search across the person's workspaces, as the web command menu does it,
 * with the same shared searches and ranking (`@opengeni/react/chat-search`):
 * chat titles in this workspace and in the other workspaces they can open,
 * this workspace's matching sub-agent chats below them, plus the workspaces
 * whose names match.
 */
import {
  hasRealChatMatch,
  OTHER_WORKSPACES_SEARCHED,
  pickChatSearchResults,
  scoreChatSearch,
  type ChatSearchMatch,
  type ServerChatMatch,
} from "@opengeni/react/chat-search";
import {
  LOOSE_MATCH_BELOW,
  rankLabel,
  sessionDisplayTitle,
} from "@opengeni/react/session-list-model";
import type { ChatSession as Session, Workspace } from "@opengeni/sdk";

const CHAT_RESULT_LIMIT = 15;
const WORKSPACE_RESULT_LIMIT = 4;

export interface ChatSearchHit {
  session: Session;
  workspaceId: string;
}

/**
 * The workspaces to search: this one first, then the rest of its organization,
 * then the person's other organizations, as many as the search covers.
 */
export function workspacesToSearch(
  currentWorkspaceId: string | null,
  workspaces: readonly Workspace[],
): string[] {
  const current = workspaces.find((workspace) => workspace.id === currentWorkspaceId);
  const sameOrganization = workspaces.filter(
    (workspace) =>
      workspace.id !== currentWorkspaceId && workspace.accountId === current?.accountId,
  );
  const elsewhere = workspaces.filter(
    (workspace) =>
      workspace.id !== currentWorkspaceId && workspace.accountId !== current?.accountId,
  );
  const others = [...sameOrganization, ...elsewhere]
    .slice(0, OTHER_WORKSPACES_SEARCHED)
    .map((workspace) => workspace.id);
  return currentWorkspaceId ? [currentWorkspaceId, ...others] : others;
}

function updatedAtMs(session: Session): number {
  const at = Date.parse(session.updatedAt);
  return Number.isFinite(at) ? at : 0;
}

/**
 * Ranks chats and workspaces for what the person typed. Chats come from this
 * workspace's loaded list and from the server's searches; a chat appears once.
 * Sub-agent chats list on their own, below the chats, as on the web; a pinned
 * one lists with the chats. Letters-in-order guesses only show when nothing
 * really matches.
 */
export function rankChatSearch(input: {
  query: string;
  currentWorkspaceId: string | null;
  /** This workspace's loaded chats (pins and recents). */
  local: readonly Session[];
  /** The server's matches for this query. */
  remote: readonly ServerChatMatch<Session>[];
  workspaces: readonly Workspace[];
}): { chats: ChatSearchHit[]; subagentChats: ChatSearchHit[]; workspaces: Workspace[] } {
  const query = input.query.trim();
  if (!query) return { chats: [], subagentChats: [], workspaces: [] };
  const hits = new Map<string, ChatSearchHit & { serverMatched: boolean }>();
  if (input.currentWorkspaceId) {
    for (const session of input.local) {
      hits.set(session.id, {
        session,
        workspaceId: input.currentWorkspaceId,
        serverMatched: false,
      });
    }
  }
  for (const match of input.remote) {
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
        title: sessionDisplayTitle(hit.session),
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
  session: Pick<Session, "parentSessionId">,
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
