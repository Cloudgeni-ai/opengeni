import {
  sessionListEntry,
  type Channel,
  type ChatSession as Session,
  type SessionListEntry,
} from "@opengeni/sdk";
import type { PinnedSessionLists, SessionListRow } from "@opengeni/react/session-list-model";
import type { ProjectChatCounts, SavedProjectPage } from "./project-chats";
import type { NativePersistenceAdapter } from "@opengeni/react-native";
import { ChatDirectory } from "./chat-directory";

/**
 * The last session lists a workspace showed, kept for the app's lifetime so
 * returning to home or the sessions list paints immediately while a quiet
 * refresh runs, instead of an empty screen and a spinner.
 *
 * A chat that is open (or was just started) writes its own fresh row here, and
 * the lists below it follow at once, so they are already in their new order
 * when the person comes back, rather than reordering under their finger when
 * the refresh lands.
 */
type Lists = {
  home?: PinnedSessionLists<Session>;
  /** The chats menu's rows, as its summary pages return them. */
  sessions?: PinnedSessionLists<SessionListRow>;
  projects?: Channel[];
  /** Chats per project in the chats menu; null from a server that doesn't count them. */
  chatCounts?: ProjectChatCounts | null;
  /** The chats menu's newest page held every chat. */
  sessionsComplete?: boolean;
};
/** One cache per account. Late reads keep their original cache, even if the
 * next person belongs to the same workspace. */
export function createSessionListCache(storage?: NativePersistenceAdapter) {
  // Consumers first read this after the account's native storage has hydrated.
  let directory: ChatDirectory | undefined;
  const chats = () => (directory ??= new ChatDirectory(storage));
  const lists = new Map<string, Lists>();
  const listeners = new Map<string, Set<(next: Lists) => void>>();
  /**
   * How far the chats menu read each project with Show more (how many chats and
   * the next cursor, null at its end), so opening it again reads those projects
   * as far again.
   */
  const projectPages = new Map<string, ReadonlyMap<string, SavedProjectPage>>();

  function cachedProjectPages(
    workspaceId: string | null | undefined,
  ): ReadonlyMap<string, SavedProjectPage> {
    return (workspaceId && projectPages.get(workspaceId)) || new Map();
  }

  function rememberProjectPages(
    workspaceId: string,
    pages: ReadonlyMap<string, SavedProjectPage>,
  ): void {
    projectPages.set(workspaceId, pages);
  }

  function cachedLists(workspaceId: string | null | undefined): Lists {
    return (workspaceId && lists.get(workspaceId)) || {};
  }

  function rememberLists(workspaceId: string, patch: Lists): void {
    for (const page of [patch.home, patch.sessions]) {
      if (page) chats().remember([...page.pinned, ...page.sessions]);
    }
    const next = { ...lists.get(workspaceId), ...patch };
    lists.set(workspaceId, next);
    for (const listener of [...(listeners.get(workspaceId) ?? [])]) listener(next);
  }

  /**
   * Change the chats menu's rows where they are now, for everyone following
   * them. A menu changes its rows only here or with a whole read, never by
   * copying what it last drew: that could be older than a read that just landed.
   */
  function updateSessions(
    workspaceId: string,
    update: (current: PinnedSessionLists<SessionListRow>) => PinnedSessionLists<SessionListRow>,
  ): void {
    const current = lists.get(workspaceId)?.sessions;
    if (!current) return;
    const sessions = update(current);
    if (sessions !== current) rememberLists(workspaceId, { sessions });
  }

  /** Follow a workspace's cached lists as they change; returns the unsubscribe. */
  function subscribeLists(workspaceId: string, listener: (next: Lists) => void): () => void {
    const set = listeners.get(workspaceId) ?? new Set();
    set.add(listener);
    listeners.set(workspaceId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) listeners.delete(workspaceId);
    };
  }

  /** Update the directory even for a chat outside the loaded pages. */
  function rememberSessionRow(
    session: Session,
    options: { created?: boolean; focused?: boolean } = {},
  ): void {
    if (options.focused) chats().visit(session);
    else chats().remember([session]);
    const cached = lists.get(session.workspaceId);
    if (!cached?.home && !cached?.sessions) return;
    const home = cached.home ? withSessionRow(cached.home, session, options) : undefined;
    const sessions = cached.sessions
      ? withRow<SessionListRow>(
          cached.sessions,
          session,
          summaryChanges(session),
          () => sessionListEntry(session),
          options,
        )
      : undefined;
    if (home === cached.home && sessions === cached.sessions) return;
    rememberLists(session.workspaceId, {
      ...(home ? { home } : {}),
      ...(sessions ? { sessions } : {}),
    });
  }
  return {
    get directory() {
      return chats();
    },
    cachedLists,
    rememberLists,
    updateSessions,
    subscribeLists,
    cachedProjectPages,
    rememberProjectPages,
    rememberSessionRow,
  };
}

/** Row facts a full session doesn't carry; the summary works them out from it. */
const DERIVED: ReadonlySet<string> = new Set<keyof SessionListEntry>([
  "displayTitle",
  "renameSeed",
  "scheduledTaskId",
  "siteOrigin",
  "activity",
]);

/**
 * What a chat's full session changes in its menu row: only what it says. The
 * summary fills in defaults for the rest (not pinned, read), which would undo
 * what the row already knows.
 */
function summaryChanges(session: Session): Partial<SessionListEntry> {
  const said = session as unknown as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(sessionListEntry(session)).filter(
      ([key]) => DERIVED.has(key) || said[key] !== undefined,
    ),
  );
}

/**
 * Put one session's latest row into a pinned list: replaced where it already
 * is, or, for a chat just created, added as the newest top-level chat. An
 * older chat opened from elsewhere is not added: it may sit beyond the loaded
 * page, and the next refresh would take it away again. Order is the screens'
 * to derive from the rows, as for a fresh page.
 */
export function withSessionRow(
  current: PinnedSessionLists<Session>,
  session: Session,
  options: { created?: boolean } = {},
): PinnedSessionLists<Session> {
  return withRow(current, session, session, () => session, options);
}

function withRow<Row extends SessionListRow>(
  current: PinnedSessionLists<Row>,
  session: Session,
  changes: Partial<Row>,
  added: () => Row,
  options: { created?: boolean },
): PinnedSessionLists<Row> {
  const replace = (rows: Row[]) =>
    rows.map((row) => (row.id === session.id ? { ...row, ...changes } : row));
  if (current.pinned.some((row) => row.id === session.id))
    return { ...current, pinned: replace(current.pinned) };
  if (current.sessions.some((row) => row.id === session.id))
    return { ...current, sessions: replace(current.sessions) };
  // Sub-agents live under their parent, not in these lists.
  if (!options.created || session.parentSessionId) return current;
  return { ...current, sessions: [added(), ...current.sessions] };
}
