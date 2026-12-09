// App sidebar badges: one read of the person's badges per workspace, shared
// by every app row. It reads again on the live "badges changed" hint, when
// the live stream reconnects, when an app is opened, on focus, and every
// minute as a fallback. A server without app badges answers 404; reads then
// pause for a few minutes (a rolling deploy may still be under way).
import type { AppBadge, AppBadgesResponse } from "@opengeni/sdk";
import { useCallback, useContext, useEffect, useSyncExternalStore } from "react";

import { OpenGeniContext } from "../../session-context";
import { useAppContext, type AppContextValue } from "../app-context";
import { MOUNT_READ_REUSE_MS } from "../../lib/mount-read-reuse";
import { useSiteOpenedListener } from "./site-opened";
import { appViewerKey } from "./viewer-key";
import { hasInbox } from "./inbox";

type AppBadgesClient = {
  listAppBadges?: (workspaceId: string) => Promise<AppBadgesResponse>;
  updateSiteSidebarState?: (
    workspaceId: string,
    siteId: string,
    request: { badgeMuted?: boolean },
  ) => Promise<{ badgeMuted?: boolean | undefined }>;
  recordSiteOpened?: (workspaceId: string, siteId: string) => Promise<unknown>;
};

/** The fallback read while the live hint is unavailable or missed. */
export const APP_BADGES_POLL_MS = 60_000;
/** An open app marks itself seen at most this often while it gets changes. */
const MARK_SEEN_MIN_MS = 10_000;
/** After a 404 (a server without app badges), reads pause this long. */
const UNSUPPORTED_RETRY_MS = 5 * 60_000;

type Snapshot = ReadonlyMap<string, AppBadge>;
const EMPTY: Snapshot = new Map();

export class AppBadgesStore {
  private badges: Snapshot = EMPTY;
  private listeners = new Set<() => void>();
  private inFlight: Promise<void> | null = null;
  private again = false;
  private loadedAt: number | null = null;
  private supported = true;
  private pausedUntil = 0;
  private active = true;
  private holders = 0;
  private stopPolling: (() => void) | null = null;
  private revision: number | undefined;
  private seenAt = new Map<string, number>();
  private seenTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Rows showing each app as the open page; a pending mark needs one. */
  private seenHolders = new Map<string, number>();
  private readsStarted = 0;
  /**
   * Mutes this client set: kept over reads that started before the server
   * had them (`staleThrough`, the last such read; Infinity while unsaved).
   */
  private muteOverrides = new Map<string, { muted: boolean; staleThrough: number }>();

  constructor(
    private readonly client: AppBadgesClient,
    private readonly workspaceId: string,
  ) {
    if (typeof client.listAppBadges !== "function") this.supported = false;
  }

  get snapshot(): Snapshot {
    return this.badges;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(next: Snapshot) {
    this.badges = next;
    for (const listener of this.listeners) listener();
  }

  /** Read now; a read asked for while one runs follows it, as data may have changed since it began. */
  refresh = (): Promise<void> => {
    if (!this.active || !this.supported || Date.now() < this.pausedUntil) return Promise.resolve();
    if (this.inFlight) {
      this.again = true;
      return this.inFlight;
    }
    const readId = ++this.readsStarted;
    const read = this.client.listAppBadges!(this.workspaceId)
      .then((data) => {
        if (!this.active || !Array.isArray(data?.badges)) return;
        this.loadedAt = Date.now();
        const next = new Map(data.badges.map((badge) => [badge.appId, badge]));
        for (const [appId, override] of this.muteOverrides) {
          const badge = next.get(appId);
          if (readId > override.staleThrough) this.muteOverrides.delete(appId);
          else if (badge) next.set(appId, { ...badge, muted: override.muted });
        }
        this.set(next);
      })
      .catch((error: unknown) => {
        // A server without app badges: keep none and ask again later.
        if ((error as { status?: unknown } | null)?.status === 404)
          this.pausedUntil = Date.now() + UNSUPPORTED_RETRY_MS;
        // Otherwise keep the last badges; the next hint or poll reads again.
      })
      .finally(() => {
        this.inFlight = null;
        if (this.again) {
          this.again = false;
          void this.refresh();
        }
      });
    this.inFlight = read;
    return read;
  };

  /** Rows mount together: one read serves them all. */
  refreshUnlessRecent = (maxAgeMs: number): Promise<void> => {
    if (this.inFlight) return this.inFlight;
    if (this.loadedAt !== null && Date.now() - this.loadedAt < maxAgeMs) return Promise.resolve();
    return this.refresh();
  };

  /** Read again once per live hint, however many rows see it. */
  noteRevision(revision: number | undefined) {
    if (revision === undefined || revision === this.revision) return;
    const first = this.revision === undefined;
    this.revision = revision;
    if (!first) void this.refresh();
  }

  /** The first row to show starts the poll; the last to go stops it. */
  hold(): () => void {
    this.holders += 1;
    if (this.holders === 1 && this.supported && typeof window !== "undefined") {
      const poll = () => {
        if (document.visibilityState !== "hidden") void this.refresh();
      };
      const timer = window.setInterval(poll, APP_BADGES_POLL_MS);
      window.addEventListener("focus", poll);
      this.stopPolling = () => {
        window.clearInterval(timer);
        window.removeEventListener("focus", poll);
      };
    }
    void this.refreshUnlessRecent(MOUNT_READ_REUSE_MS);
    return () => {
      this.holders -= 1;
      if (this.holders === 0) {
        this.stopPolling?.();
        this.stopPolling = null;
      }
    };
  }

  /** Mute or unmute one app's badge for this person; shown at once, undone if it fails. */
  setMuted = async (appId: string, muted: boolean): Promise<void> => {
    const update = this.client.updateSiteSidebarState;
    const current = this.badges.get(appId);
    if (typeof update !== "function" || !current) return;
    this.muteOverrides.set(appId, { muted, staleThrough: Number.POSITIVE_INFINITY });
    this.set(new Map(this.badges).set(appId, { ...current, muted }));
    try {
      await update.call(this.client, this.workspaceId, appId, { badgeMuted: muted });
      this.muteOverrides.set(appId, { muted, staleThrough: this.readsStarted });
    } catch (error) {
      this.muteOverrides.delete(appId);
      const latest = this.badges.get(appId);
      if (latest) this.set(new Map(this.badges).set(appId, { ...latest, muted: !muted }));
      throw error;
    }
  };

  /**
   * The open app changed while the person looks at it: record the open
   * again, so its dot is not waiting when they leave. Within the minimum
   * interval, one call follows at its end.
   */
  markSeen(appId: string) {
    const record = this.client.recordSiteOpened;
    if (typeof record !== "function" || document.visibilityState === "hidden") return;
    const wait = (this.seenAt.get(appId) ?? 0) + MARK_SEEN_MIN_MS - Date.now();
    if (wait > 0) {
      if (!this.seenTimers.has(appId))
        this.seenTimers.set(
          appId,
          setTimeout(() => {
            this.seenTimers.delete(appId);
            if (this.active) this.markSeen(appId);
          }, wait),
        );
      return;
    }
    this.seenAt.set(appId, Date.now());
    void record
      .call(this.client, this.workspaceId, appId)
      .then(() => this.refresh())
      .catch(() => undefined);
  }

  /**
   * A row shows the app as the open page with a dot: mark it seen. When the
   * last such row stops, a pending mark is cancelled, so it never records an
   * open the person didn't see.
   */
  seenWhileOpen(appId: string): () => void {
    this.seenHolders.set(appId, (this.seenHolders.get(appId) ?? 0) + 1);
    this.markSeen(appId);
    return () => {
      const left = (this.seenHolders.get(appId) ?? 1) - 1;
      if (left > 0) {
        this.seenHolders.set(appId, left);
        return;
      }
      this.seenHolders.delete(appId);
      const timer = this.seenTimers.get(appId);
      if (timer !== undefined) clearTimeout(timer);
      this.seenTimers.delete(appId);
    };
  }

  retire() {
    this.active = false;
    this.stopPolling?.();
    this.stopPolling = null;
    for (const timer of this.seenTimers.values()) clearTimeout(timer);
    this.seenTimers.clear();
  }
}

const stores = new WeakMap<object, Map<string, { identity: string; store: AppBadgesStore }>>();

export function appBadgesStoreFor(
  context: Pick<AppContextValue, "client" | "accessContext" | "accessKeyVersion" | "authSession">,
  workspaceId: string,
): AppBadgesStore {
  const client = context.client as unknown as AppBadgesClient & object;
  const identity = appViewerKey(context);
  let byWorkspace = stores.get(client);
  if (!byWorkspace) {
    byWorkspace = new Map();
    stores.set(client, byWorkspace);
  }
  let current = byWorkspace.get(workspaceId);
  if (!current || current.identity !== identity) {
    current?.store.retire();
    current = { identity, store: new AppBadgesStore(client, workspaceId) };
    byWorkspace.set(workspaceId, current);
  }
  return current.store;
}

/** What an app row shows: its count and dot, unless muted. */
export type AppBadgeView = {
  count: number;
  dot: boolean;
  muted: boolean;
  /** Mute or unmute this app's badge for this person; rejects when it fails. */
  setMuted: (muted: boolean) => Promise<void>;
};

/**
 * One app's sidebar badge for the signed-in person, or null when the app has
 * no badge rules (or the server has no app badges). While the app is the
 * open page (`active`) its dot is hidden, and a change marks it seen.
 */
export function useAppBadge(
  workspaceId: string,
  appId: string,
  options: { active?: boolean | undefined } = {},
): AppBadgeView | null {
  const context = useAppContext();
  const person = hasInbox(context.accessContext);
  const store = appBadgesStoreFor(context, workspaceId);
  const live = useContext(OpenGeniContext);
  const revision = live?.workspaceId === workspaceId ? live.workspaceAppBadgesRevision : undefined;
  const listEvent = live?.workspaceSessionListEvent;
  const badges = useSyncExternalStore(
    store.subscribe,
    () => store.snapshot,
    () => EMPTY,
  );
  useEffect(() => (person ? store.hold() : undefined), [person, store]);
  useEffect(() => store.noteRevision(revision), [revision, store]);
  // A (re)connected live stream reconciles: hints sent meanwhile were lost.
  const reconnected =
    listEvent?.workspaceId === workspaceId && listEvent.sessionIds === null ? listEvent : null;
  useEffect(() => {
    if (reconnected && person) void store.refreshUnlessRecent(MOUNT_READ_REUSE_MS);
  }, [person, reconnected, store]);
  useSiteOpenedListener(
    workspaceId,
    useCallback(() => void store.refresh(), [store]),
    person,
  );
  const badge = person ? badges.get(appId) : undefined;
  const active = options.active === true;
  const seenNeeded = active && badge?.dot === true;
  useEffect(
    () => (seenNeeded ? store.seenWhileOpen(appId) : undefined),
    [appId, seenNeeded, store],
  );
  const setMuted = useCallback((muted: boolean) => store.setMuted(appId, muted), [appId, store]);
  if (!badge) return null;
  return {
    count: badge.muted ? 0 : badge.count,
    dot: !badge.muted && !active && badge.dot,
    muted: badge.muted,
    setMuted,
  };
}
