import type { SessionListChangeSource } from "@opengeni/db";

export type SessionListHint = {
  type: "workspace.sessions.changed";
  workspaceId: string;
  available: boolean;
  /** null means reconcile all loaded scopes, including formerly visible rows. */
  sessionIds: string[] | null;
  /**
   * The viewer's changed Site conversations, which ordinary lists omit. Only
   * a surface that shows them (the rail's Site rows) needs to act on these.
   */
  siteSessionIds?: string[];
};

/**
 * The viewer's own drafts changed on another device: their composer drafts in
 * `sessionIds`, and their new-chat draft when `newSession` is true. Drafts are
 * private to their author, so only that author's streams receive this, and it
 * carries no content: the device reads its own draft again.
 */
export type DraftsChangedHint = {
  type: "workspace.drafts.changed";
  workspaceId: string;
  sessionIds: string[];
  newSession: boolean;
};

/**
 * An app the viewer sees may show a different sidebar badge: re-read the
 * viewer's badges. It names no app and carries no count.
 */
export type AppBadgesChangedHint = {
  type: "workspace.apps.badges.changed";
  workspaceId: string;
};

/**
 * The viewer's own inbox changed, in this or any other of their workspaces:
 * read it again. It names no item and carries no count; only the inbox's
 * owner receives it. Also sent when the stream (re)connects, as changes
 * made while it was away were not hinted.
 */
export type InboxChangedHint = {
  type: "workspace.inbox.changed";
  workspaceId: string;
};

/** Authorized hint IDs; a plain array has no Site conversations. */
export type SessionListHintIds = string[] | { sessionIds: string[]; siteSessionIds: string[] };

/** Transient commit hints; only the subsequent authorized list read is truth. */
export function subscribeSessionListHints(options: {
  source: SessionListChangeSource;
  workspaceId: string;
  subjectId: string;
  authorizeIds: (ids: string[]) => Promise<SessionListHintIds>;
  /**
   * Whether the viewer sees any of these apps (Sites), or (null, past
   * {@link BADGE_HINT_MAX_APPS}) may read app badges at all. Without it, app
   * badge changes send no hint.
   */
  authorizeBadgeApps?: (appIds: string[] | null) => Promise<boolean>;
  write: (
    hint: SessionListHint | DraftsChangedHint | AppBadgesChangedHint | InboxChangedHint,
  ) => Promise<unknown>;
  fail: (error: unknown) => void;
  intervalMs: number;
  /**
   * How soon a draft change reaches the author's other devices. Shorter than
   * the list cadence: until it arrives, another visible composer still shows
   * the older draft.
   */
  draftFlushDelayMs?: number;
  /** How long app badge changes coalesce before one hint. */
  badgeFlushDelayMs?: number;
  /** The least time between two badge hints to one viewer. */
  badgeMinIntervalMs?: number;
  /** Up to this much random delay, so viewers don't all re-read at once. */
  badgeJitterMs?: number;
  /** How long the viewer's inbox changes coalesce before one hint. */
  inboxFlushDelayMs?: number;
  /** The least time between two inbox hints to one stream. */
  inboxMinIntervalMs?: number;
  /** Up to this much random delay on the hint after a (re)connect. */
  inboxConnectJitterMs?: number;
}): () => void {
  let stopped = false;
  let connected = false;
  let connectedBefore = false;
  let generation = 0;
  let all = false;
  let flushing = false;
  let flushPending = false;
  const ids = new Set<string>();
  const draftIds = new Set<string>();
  let newSessionDraft = false;
  let draftTimer: ReturnType<typeof setTimeout> | null = null;
  const badgeAppIds = new Set<string>();
  let badgeAppsOverflow = false;
  let badgeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastBadgeFlushAt = Number.NEGATIVE_INFINITY;
  let inboxTimer: ReturnType<typeof setTimeout> | null = null;
  let lastInboxFlushAt = Number.NEGATIVE_INFINITY;
  let tail = Promise.resolve();
  const emit = (available: boolean, sessionIds: string[] | null, siteSessionIds: string[] = []) =>
    options.write({
      type: "workspace.sessions.changed",
      workspaceId: options.workspaceId,
      available,
      sessionIds,
      ...(siteSessionIds.length ? { siteSessionIds } : {}),
    });
  const enqueue = (action: () => Promise<unknown>) => {
    tail = tail
      .then(async () => {
        if (!stopped) await action();
      })
      .catch((error) => {
        if (!stopped) options.fail(error);
      });
  };
  const unsubscribe = options.source.subscribe((event) => {
    if (stopped) return;
    if (event.type !== "change") {
      connected = event.type === "connected";
      const available = connected;
      generation++;
      all = false;
      flushPending = false;
      ids.clear();
      draftIds.clear();
      newSessionDraft = false;
      badgeAppIds.clear();
      badgeAppsOverflow = false;
      // LISTEN has committed: reconciliation now covers any missed history.
      // A disconnected source immediately restores the legacy polling path.
      enqueue(() => emit(available, null));
      // After a lost connection the viewer's inbox may have changed while
      // nothing was listening; spread out, as every stream of every process
      // reconnects at once. A new stream's app has just read its inbox, unless
      // nothing was listening when it opened.
      if (available && connectedBefore)
        scheduleInbox(
          Math.random() * (options.inboxConnectJitterMs ?? INBOX_HINT_CONNECT_JITTER_MS),
        );
      connectedBefore = true;
      return;
    }
    const change = event.change;
    // The viewer's own inbox spans their workspaces: hinted on every stream
    // of theirs, whichever workspace the item is in, and never to anyone else.
    if (change.inbox === true) {
      if (connected && change.subjectId === options.subjectId) scheduleInbox();
      return;
    }
    if (
      !connected ||
      change.workspaceId !== options.workspaceId ||
      (change.subjectId !== null && change.subjectId !== options.subjectId)
    )
      return;
    if (change.appBadges !== undefined) {
      if (!options.authorizeBadgeApps) return;
      if (badgeAppIds.size < BADGE_HINT_MAX_APPS) badgeAppIds.add(change.appBadges);
      else if (!badgeAppIds.has(change.appBadges)) badgeAppsOverflow = true;
      if (!badgeTimer) {
        const delay =
          Math.max(
            options.badgeFlushDelayMs ?? BADGE_HINT_FLUSH_DELAY_MS,
            lastBadgeFlushAt +
              (options.badgeMinIntervalMs ?? BADGE_HINT_MIN_INTERVAL_MS) -
              Date.now(),
          ) +
          Math.random() * (options.badgeJitterMs ?? BADGE_HINT_JITTER_MS);
        badgeTimer = setTimeout(() => {
          badgeTimer = null;
          if (stopped) return;
          lastBadgeFlushAt = Date.now();
          flushBadges();
        }, delay);
      }
      return;
    }
    if (change.draft) {
      // Only the author's own draft, never a colleague's.
      if (change.subjectId !== options.subjectId) return;
      if (change.sessionId === null) newSessionDraft = true;
      else if (draftIds.size < 512) draftIds.add(change.sessionId);
      draftTimer ??= setTimeout(() => {
        draftTimer = null;
        if (!stopped) flushDrafts();
      }, options.draftFlushDelayMs ?? DRAFT_HINT_FLUSH_DELAY_MS);
      return;
    }
    // The existing reconcile-all hint replaces an oversized transient ID set;
    // it never exposes IDs whose authorization has not been checked.
    all ||= change.all || (ids.size >= 512 && !!change.sessionId && !ids.has(change.sessionId));
    if (all) ids.clear();
    else if (change.sessionId) ids.add(change.sessionId);
  });
  function scheduleInbox(jitterMs = 0) {
    if (inboxTimer) return;
    const delay =
      jitterMs +
      Math.max(
        options.inboxFlushDelayMs ?? INBOX_HINT_FLUSH_DELAY_MS,
        lastInboxFlushAt + (options.inboxMinIntervalMs ?? INBOX_HINT_MIN_INTERVAL_MS) - Date.now(),
      );
    inboxTimer = setTimeout(() => {
      inboxTimer = null;
      if (stopped || !connected) return;
      lastInboxFlushAt = Date.now();
      enqueue(() =>
        options.write({ type: "workspace.inbox.changed", workspaceId: options.workspaceId }),
      );
    }, delay);
  }
  const flushDrafts = () => {
    if (!draftIds.size && !newSessionDraft) return;
    const observedGeneration = generation;
    const pendingIds = [...draftIds];
    const newSession = newSessionDraft;
    draftIds.clear();
    newSessionDraft = false;
    enqueue(async () => {
      if (observedGeneration !== generation || !connected) return;
      // A chat the author can no longer open is not named, even to them.
      const authorized = pendingIds.length ? await options.authorizeIds(pendingIds) : [];
      if (stopped || observedGeneration !== generation || !connected) return;
      const sessionIds = Array.isArray(authorized)
        ? authorized
        : [...authorized.sessionIds, ...authorized.siteSessionIds];
      if (!sessionIds.length && !newSession) return;
      await options.write({
        type: "workspace.drafts.changed",
        workspaceId: options.workspaceId,
        sessionIds,
        newSession,
      });
    });
  };
  const flushBadges = () => {
    const authorize = options.authorizeBadgeApps;
    if (!authorize || (!badgeAppIds.size && !badgeAppsOverflow)) return;
    const observedGeneration = generation;
    const pendingIds = [...badgeAppIds];
    // Past the cap, re-reading is cheaper than checking every app.
    const unchecked = badgeAppsOverflow;
    badgeAppIds.clear();
    badgeAppsOverflow = false;
    enqueue(async () => {
      if (observedGeneration !== generation || !connected) return;
      if (!(await authorize(unchecked ? null : pendingIds))) return;
      if (stopped || observedGeneration !== generation || !connected) return;
      await options.write({
        type: "workspace.apps.badges.changed",
        workspaceId: options.workspaceId,
      });
    });
  };
  const flush = () => {
    flushDrafts();
    if (stopped || !connected || (!all && !ids.size)) return;
    if (flushing) {
      flushPending = true;
      return;
    }
    flushPending = false;
    flushing = true;
    const observedGeneration = generation;
    const reconcileAll = all;
    const pendingIds = [...ids];
    all = false;
    ids.clear();
    enqueue(async () => {
      try {
        if (observedGeneration !== generation || !connected) return;
        const authorized = reconcileAll ? null : await options.authorizeIds(pendingIds);
        if (stopped || observedGeneration !== generation || !connected) return;
        if (authorized === null) return await emit(true, null);
        const visible = Array.isArray(authorized)
          ? { sessionIds: authorized, siteSessionIds: [] }
          : authorized;
        if (!visible.sessionIds.length && !visible.siteSessionIds.length) return;
        await emit(true, visible.sessionIds, visible.siteSessionIds);
      } finally {
        flushing = false;
        // Keep the normal cadence for fast reads. Only a timer tick that was
        // blocked by I/O requests an immediate coalesced follow-up.
        if (flushPending) flush();
      }
    });
  };
  const timer = setInterval(flush, options.intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = null;
    if (badgeTimer) clearTimeout(badgeTimer);
    badgeTimer = null;
    if (inboxTimer) clearTimeout(inboxTimer);
    inboxTimer = null;
    badgeAppIds.clear();
    unsubscribe();
    ids.clear();
    draftIds.clear();
  };
}

/** Coalesces a burst of autosaves into one hint without the list's cadence. */
export const DRAFT_HINT_FLUSH_DELAY_MS = 200;

/**
 * Coalesces a burst of app badge changes into one hint per viewer, at most one
 * per {@link BADGE_HINT_MIN_INTERVAL_MS}, so a busy agent costs each open
 * sidebar one visibility check and one badge read every few seconds at most.
 */
export const BADGE_HINT_FLUSH_DELAY_MS = 250;
export const BADGE_HINT_MIN_INTERVAL_MS = 5_000;
export const BADGE_HINT_JITTER_MS = 1_000;
/** App ids checked per badge hint; past it the viewer's read access is checked instead. */
export const BADGE_HINT_MAX_APPS = 256;

/**
 * Coalesces a burst of the viewer's inbox changes (an agent's note and its
 * replaced notes, a page marking several items read) into one hint, at most
 * one per {@link INBOX_HINT_MIN_INTERVAL_MS}, so counts follow within about a
 * second at the cost of one inbox read.
 */
export const INBOX_HINT_FLUSH_DELAY_MS = 250;
export const INBOX_HINT_MIN_INTERVAL_MS = 1_000;
/**
 * Spreads the hint every stream sends when its listener (re)connects, so a
 * database failover does not make every open app re-read its inbox at once.
 */
export const INBOX_HINT_CONNECT_JITTER_MS = 5_000;
