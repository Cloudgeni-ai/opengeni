import type {
  SessionListChatCount,
  SessionListChatPause,
  SessionListCounts,
  SessionListCountsRequest,
  SessionListTreeCount,
} from "./sessions/list-counts";
import type { Session } from "./sessions/sessions";

export type {
  SessionListChatCount,
  SessionListCounts,
  SessionListCountsRequest,
  SessionListTreeCount,
} from "./sessions/list-counts";

/** At most this many chats and trees together in one request; read `all` beyond it. */
export const SESSION_LIST_COUNTS_MAX_IDS = 200;

type SessionTreeStats = NonNullable<Session["treeStats"]>;

/** The status counts a project total and a Site row share. */
export type SessionListStatusCounts = {
  total: number;
  attention: number;
  attentionSince: string | null;
  failed: number;
  active: number;
  queued: number;
  waiting: number;
  unread: number;
  activeWork: number;
};

/** What one sub-chat adds, with its pause in place of "as its top-level chat". */
type HeldChat = Omit<SessionListChatCount, "id" | "pauseRevision"> & {
  pauseRevision: number | null;
};

type HeldTree = Omit<SessionListTreeCount, "root" | "chats" | "recent"> & {
  root: HeldChat;
  /** Only the sub-chats that differ from a read, idle one with the root's pause. */
  chats: Map<string, HeldChat>;
  recent: Set<string>;
};

/**
 * What a client keeps to know every total of a chat list without reading every
 * chat again. A complete read brings the listed trees, with only the sub-chats
 * that add something besides being there. After that the server says what the
 * chats that changed add now, and the totals are summed here.
 */
export class SessionListCountState {
  private readonly trees = new Map<string, HeldTree>();
  private afterToken: string | null = null;
  private hiddenSites = "";

  /** Null until a complete read arrived. */
  get after(): string | null {
    return this.afterToken;
  }

  /**
   * Takes an answer to `request`. Returns what the next request must read
   * besides newly changed chats: top-level chats whose whole tree has to be
   * read again, or `all`.
   */
  apply(counts: SessionListCounts, request: SessionListCountsRequest): Set<string> | "all" {
    if (request === "all") {
      this.trees.clear();
      this.afterToken = counts.after;
      this.hiddenSites = counts.hiddenSites;
      for (const tree of counts.trees) this.trees.set(tree.root.id, heldTree(tree));
      return new Set();
    }
    // Hiding a Site changes none of its conversations.
    if (counts.hiddenSites !== this.hiddenSites) return "all";
    const reread = new Set<string>();
    for (const { id, rootId } of counts.gone) {
      if (this.trees.delete(id)) continue;
      // A sub-chat that left takes its own sub-chats along: read what remains.
      const root = rootId ?? this.rootOf(id);
      if (root === null) return "all";
      if (this.trees.has(root)) reread.add(root);
    }
    for (const { rootId, chat, top, direct, parent, recent } of counts.changed) {
      const tree = this.trees.get(rootId);
      const held = heldChat(chat, chat.pauseRevision ?? null);
      if (top) {
        const { needsYou, ...facts } = top;
        // A tree that comes into the list brings sub-chats nobody named.
        if (!tree && parent) reread.add(rootId);
        else if (tree && parent && tree.root.pauseRevision !== held.pauseRevision)
          reread.add(rootId);
        this.trees.set(rootId, {
          descendants: tree?.descendants ?? 0,
          children: tree?.children ?? 0,
          chats: tree?.chats ?? new Map(),
          recent: tree?.recent ?? new Set(),
          ...facts,
          ...(needsYou ? { needsYou } : {}),
          root: held,
        });
        continue;
      }
      if (!tree) {
        reread.add(rootId);
        continue;
      }
      const before = tree.chats.get(chat.id);
      // Its own sub-chats take over its pause and its pin.
      if (
        parent &&
        ((before ?? tree.root).pauseRevision !== held.pauseRevision ||
          (before?.pinned ?? false) !== (held.pinned ?? false))
      )
        reread.add(rootId);
      // Everything created before the limit was counted by the complete read.
      if (recent && !tree.recent.has(chat.id)) {
        tree.recent.add(chat.id);
        tree.descendants += 1;
        if (direct) tree.children += 1;
      }
      if (differs(held, tree.root.pauseRevision)) tree.chats.set(chat.id, held);
      else tree.chats.delete(chat.id);
    }
    const answered = new Set<string>();
    for (const tree of counts.trees) {
      answered.add(tree.root.id);
      this.trees.set(tree.root.id, heldTree(tree));
    }
    for (const id of request.trees) {
      if (!answered.has(id)) this.trees.delete(id);
      reread.delete(id);
    }
    return reread;
  }

  private rootOf(id: string): string | null {
    for (const [rootId, tree] of this.trees)
      if (tree.chats.has(id) || tree.recent.has(id)) return rootId;
    return null;
  }

  /** The totals of the listed, unpinned chats of each project. */
  totals(options: { foldedChats?: boolean } = {}): {
    needsYouCount: number;
    groups: (SessionListStatusCounts & {
      channelId: string | null;
      chats: number;
      foldedChats?: number;
    })[];
  } {
    const groups = new Map<
      string | null,
      SessionListStatusCounts & { chats: number; folded: Set<string> }
    >();
    let needsYouCount = 0;
    for (const [rootId, tree] of this.trees) {
      if (tree.needsYou || [...tree.chats.values()].some((chat) => chat.needsPerson))
        needsYouCount += 1;
      if (tree.root.pinned) continue;
      let group = groups.get(tree.channelId);
      if (!group) {
        group = { ...emptyStatusCounts(), chats: 0, folded: new Set() };
        groups.set(tree.channelId, group);
      }
      addTree(group, tree);
      group.chats += 1;
      group.folded.add(tree.scheduledTaskId ? `runs:${tree.scheduledTaskId}` : rootId);
    }
    return {
      needsYouCount,
      groups: [...groups].map(([channelId, { folded, ...group }]) => ({
        channelId,
        ...group,
        ...(options.foldedChats ? { foldedChats: folded.size } : {}),
      })),
    };
  }

  /** The status counts of one Site row: its unpinned conversations in one project. */
  siteStatusCounts(siteId: string, channelId: string | null): SessionListStatusCounts {
    const counts = emptyStatusCounts();
    for (const tree of this.trees.values())
      if (tree.siteId === siteId && tree.channelId === channelId && !tree.root.pinned)
        addTree(counts, tree);
    return counts;
  }

  /** What a top-level chat's row says about its sub-chats; null when it isn't listed. */
  treeStats(rootId: string): SessionTreeStats | null {
    const tree = this.trees.get(rootId);
    if (!tree) return null;
    const stats = {
      directChildren: tree.children,
      totalDescendants: tree.descendants,
      runningDescendants: 0,
      queuedDescendants: 0,
      waitingDescendants: 0,
      attentionDescendants: 0,
      pausedDescendants: tree.root.pauseRevision === null ? 0 : tree.descendants - tree.chats.size,
      pausedWorkDescendants: 0,
      failedDescendants: 0,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
      activelyWorkingDescendants: 0,
      attentionSince: null as string | null,
      truncated: false,
    } satisfies SessionTreeStats;
    for (const chat of tree.chats.values()) {
      if (chat.pauseRevision === null) {
        if (chat.running) stats.runningDescendants += 1;
        if (chat.queued) stats.queuedDescendants += 1;
        if (chat.waiting) stats.waitingDescendants += 1;
      } else {
        stats.pausedDescendants += 1;
        if (chat.pausedWork) stats.pausedWorkDescendants += 1;
      }
      if (chat.failed) stats.failedDescendants += 1;
      if (chat.unread) {
        stats.unreadDescendants += 1;
        if (chat.failed) stats.unreadFailedDescendants += 1;
      }
      if (chat.activeWork) stats.activelyWorkingDescendants += 1;
      if (chat.needsPerson) {
        stats.attentionDescendants += 1;
        stats.attentionSince = earlier(stats.attentionSince, chat.attentionSince);
      }
    }
    return stats;
  }
}

/** `siteGroups` with the status counts a server leaves to the client. */
export function siteGroupsWithCounts<Group extends { siteId: string; channelId: string | null }>(
  groups: readonly Group[],
  state: SessionListCountState,
): (Group & SessionListStatusCounts)[] {
  return groups.map((group) => ({
    ...group,
    ...state.siteStatusCounts(group.siteId, group.channelId),
  }));
}

function heldTree({ root, chats, recent, ...tree }: SessionListTreeCount): HeldTree {
  const pause = root.pauseRevision ?? null;
  return {
    ...tree,
    root: heldChat(root, pause),
    chats: new Map(chats.map((chat) => [chat.id, heldChat(chat, chatPause(chat, pause))])),
    recent: new Set(recent),
  };
}

function chatPause(chat: SessionListChatPause, rootPause: number | null): number | null {
  return chat.pauseRevision === undefined ? rootPause : chat.pauseRevision;
}

function heldChat(chat: SessionListChatCount, pauseRevision: number | null): HeldChat {
  const { id: _id, ...count } = chat;
  return { ...count, pauseRevision };
}

function differs({ pauseRevision, ...chat }: HeldChat, rootPause: number | null): boolean {
  return pauseRevision !== rootPause || Object.values(chat).some((value) => value !== undefined);
}

function emptyStatusCounts(): SessionListStatusCounts {
  return {
    total: 0,
    attention: 0,
    attentionSince: null,
    failed: 0,
    active: 0,
    queued: 0,
    waiting: 0,
    unread: 0,
    activeWork: 0,
  };
}

function addTree(counts: SessionListStatusCounts, tree: HeldTree): void {
  counts.total += 1 + tree.descendants;
  addChat(counts, tree.root);
  for (const chat of tree.chats.values()) {
    // A pinned sub-chat and everything below it is shown with the pins.
    if (chat.pinned) counts.total -= 1;
    else addChat(counts, chat);
  }
}

function addChat(counts: SessionListStatusCounts, chat: HeldChat): void {
  if (chat.needsPerson) {
    counts.attention += 1;
    counts.attentionSince = earlier(counts.attentionSince, chat.attentionSince);
  }
  if (chat.unread) {
    counts.unread += 1;
    if (chat.failed) counts.failed += 1;
  }
  if (chat.activeWork) counts.activeWork += 1;
  if (chat.pauseRevision !== null) return;
  if (chat.running || chat.waiting) counts.active += 1;
  if (chat.queued) counts.queued += 1;
  if (chat.waiting) counts.waiting += 1;
}

function earlier(a: string | null, b: string | undefined): string | null {
  if (b === undefined) return a;
  return a === null || b < a ? b : a;
}
