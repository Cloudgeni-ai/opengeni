import type {
  SessionListCountsRequest,
  SessionListEntry,
  SessionListEntryResponse,
  SessionListPageOptions,
} from "@opengeni/sdk";
import { SessionListCountState, siteGroupsWithCounts } from "@opengeni/sdk/session-list-counts";

export type SessionListQuery = SessionListPageOptions & { signal?: AbortSignal | undefined };
export type ReadSessionListPage = (query: SessionListQuery) => Promise<SessionListEntryResponse>;

/** Beyond this many changed chats or trees, reading everything is the cheaper answer. */
const MAX_NAMED = 100;
/** A complete read at least this often, plus up to as much again by chance. */
const COMPLETE_READ_MS = 240_000;
const COMPLETE_READ_SPREAD_MS = 120_000;
/** How long a page waits for the root page to bring its sub-chat counts. */
const COUNTS_WAIT_MS = 10_000;
/** A tree may ask for one more read; anything longer is not converging. */
const MAX_NAMED_READS = 3;

type Held = {
  /** The query whose chats are counted. */
  view: string;
  counts: SessionListCountState;
  completeReadDueAt: number;
};

/**
 * Reads the pages of a chat list so that the server counts only the chats that
 * changed. The root page reads every chat's count once and after that the ones
 * hints name; project totals, Site rows and each row's sub-chat summary are
 * then summed here. The other pages leave those summaries out and take them
 * from the same counts.
 *
 * Anything uncertain (a hint without ids, many ids, another view, a hidden
 * Site) ends in a complete read.
 */
export class SessionListCountsReader {
  private held: Held | null = null;
  /** Whether the root page now is one whose counts are kept, and the server gives them. */
  private active = false;
  /** Whether every change now comes with a hint. */
  private hinted = false;
  /** Orders hints and reads: a read covers the hints that came before it. */
  private clock = 0;
  private appliedAt = 0;
  /** Changed chats no applied answer covers yet, by when their hint came. */
  private readonly pending = new Map<string, number>();
  /** Trees whose counts no longer add up until they are read again, by since when. */
  private readonly pendingTrees = new Map<string, number>();
  /** When something changed that no id names; null when a complete read covered it. */
  private unnamedAt: number | null = null;
  private readonly waiting = new Set<(failed: boolean) => void>();

  constructor(
    private readonly read: ReadSessionListPage,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  /**
   * Says whether hints arrive. Without them nobody names what changed, so every
   * page is read as an older server gives it, with its own totals.
   */
  setHinted(hinted: boolean): void {
    // What changed meanwhile was named to nobody.
    if (hinted && !this.hinted) this.changed(null);
    this.hinted = hinted;
  }

  /** Takes a hint; call it before the refresh it causes. */
  changed(sessionIds: readonly string[] | null): void {
    const at = ++this.clock;
    if (sessionIds === null) this.unnamedAt = at;
    else for (const id of sessionIds) this.pending.set(id, at);
  }

  readonly readRootPage: ReadSessionListPage = async (query) => {
    this.active = this.hinted && countsApply(query);
    if (!this.active) {
      this.wake(true);
      return await this.read(query);
    }
    try {
      const page = await this.readCountedPage(query);
      this.wake(!this.active);
      return page;
    } catch (error) {
      this.wake(true);
      throw error;
    }
  };

  /** Pins, project windows and the chats of a Site or an automation. */
  readonly readPage: ReadSessionListPage = async (query) => {
    // Until the first counts arrive nothing waits for them.
    if (!this.active || !this.held || !isActiveList(query)) return await this.read(query);
    const startedAt = ++this.clock;
    const page = await this.read({ ...query, treeStats: "children" });
    const rows = [...page.pinned, ...page.sessions];
    if (!rows.some(lacksTreeStats)) return page;
    if (await this.covers(startedAt)) {
      const counted = this.withTreeStats(page);
      if (![...counted.pinned, ...counted.sessions].some(lacksTreeStats)) return counted;
    }
    return await this.read(query);
  };

  private async readCountedPage(query: SessionListQuery): Promise<SessionListEntryResponse> {
    const view = JSON.stringify([query.siteConversations ?? null, query.scheduledRuns ?? null]);
    for (let reads = 1; ; reads += 1) {
      if (reads > MAX_NAMED_READS) this.changed(null);
      const readAt = ++this.clock;
      const request = this.request(view);
      const page = await this.read({ ...query, counts: request, treeStats: "children" });
      const { counts } = page;
      if (!counts) {
        // An older server answers with its own totals.
        this.held = null;
        this.active = false;
        return page;
      }
      // The answer to a newer request already arrived and knows more.
      if (readAt < this.appliedAt) return this.withCounts(page, query, view);
      if (request === "all") {
        const held = new SessionListCountState();
        held.apply(counts, request);
        this.held = {
          view,
          counts: held,
          completeReadDueAt:
            this.now() + COMPLETE_READ_MS + this.random() * COMPLETE_READ_SPREAD_MS,
        };
        this.applied(readAt);
        return this.withCounts(page, query, view);
      }
      const held = this.held;
      // Another complete read took the place of the one this answer builds on.
      if (!held || held.view !== view || held.counts.after !== request.after) continue;
      const reread = held.counts.apply(counts, request);
      this.applied(readAt);
      if (reread === "all") {
        this.changed(null);
        continue;
      }
      for (const id of reread) this.pendingTrees.set(id, ++this.clock);
      if (reread.size === 0) return this.withCounts(page, query, view);
    }
  }

  private request(view: string): SessionListCountsRequest {
    const held = this.held;
    const after = held?.counts.after;
    if (
      !held ||
      !after ||
      held.view !== view ||
      this.unnamedAt !== null ||
      this.pending.size > MAX_NAMED ||
      this.pendingTrees.size > MAX_NAMED ||
      this.now() >= held.completeReadDueAt
    )
      return "all";
    return { after, changed: [...this.pending.keys()], trees: [...this.pendingTrees.keys()] };
  }

  private applied(readAt: number): void {
    this.appliedAt = readAt;
    for (const ids of [this.pending, this.pendingTrees])
      for (const [id, at] of ids) if (at < readAt) ids.delete(id);
    if (this.unnamedAt !== null && this.unnamedAt < readAt) this.unnamedAt = null;
  }

  private withCounts(
    page: SessionListEntryResponse,
    query: SessionListQuery,
    view: string,
  ): SessionListEntryResponse {
    const { counts: _counts, ...rest } = page;
    if (this.held?.view !== view) return rest;
    const { counts } = this.held;
    return this.withTreeStats({
      ...rest,
      totals: counts.totals({ foldedChats: query.scheduledRuns === "group" }),
      ...(page.siteGroups ? { siteGroups: siteGroupsWithCounts(page.siteGroups, counts) } : {}),
    });
  }

  private withTreeStats(page: SessionListEntryResponse): SessionListEntryResponse {
    const counted = (row: SessionListEntry): SessionListEntry => {
      const treeStats = lacksTreeStats(row) ? this.held?.counts.treeStats(row.id) : null;
      return treeStats ? { ...row, treeStats } : row;
    };
    return { ...page, pinned: page.pinned.map(counted), sessions: page.sessions.map(counted) };
  }

  /** Resolves when the counts include every hint from before `at`; false when they won't. */
  private async covers(at: number): Promise<boolean> {
    const upToDate = () =>
      this.held !== null &&
      this.unnamedAt === null &&
      this.pendingTrees.size === 0 &&
      ![...this.pending.values()].some((hintedAt) => hintedAt < at);
    if (upToDate()) return true;
    return await new Promise<boolean>((resolve) => {
      const settle = (covered: boolean) => {
        clearTimeout(timer);
        this.waiting.delete(woken);
        resolve(covered);
      };
      const woken = (failed: boolean) => {
        if (upToDate()) settle(true);
        else if (failed) settle(false);
      };
      const timer = setTimeout(() => settle(false), COUNTS_WAIT_MS);
      this.waiting.add(woken);
    });
  }

  private wake(failed: boolean): void {
    for (const woken of [...this.waiting]) woken(failed);
  }
}

/** The plain list of a workspace's active top-level chats, whose counts the server can give. */
function countsApply(query: SessionListQuery): boolean {
  return (
    query.includeTotals === true &&
    query.parentSessionId === null &&
    isActiveList(query) &&
    !query.pinsOnly &&
    !query.cursor &&
    !query.search?.trim() &&
    !query.needsYouOnly &&
    !query.mineOnly
  );
}

function isActiveList(query: SessionListQuery): boolean {
  return !query.archivedOnly && (query.archiveStatus ?? "active") === "active";
}

function lacksTreeStats(row: SessionListEntry): boolean {
  return !row.parentSessionId && !row.treeStats;
}
