// The customizable sidebar's data (docs/sidebar-layout.md): one shared copy
// per person and workspace, so the rail and the Customize page agree, and a
// remount (switching pages) draws the last known layout at once.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { SidebarLayoutResponse, UpdateSidebarLayoutRequest } from "@opengeni/sdk";
import {
  DEFAULT_SIDEBAR_LAYOUT_OPTIONS,
  readResolvedSidebarItems,
  readResolvedSidebarOptions,
  sidebarLayoutIsOlder,
  type ResolvedSidebarLayoutOptions,
} from "@opengeni/contracts/sidebar-layout";
import { useAppContext } from "@opengeni/react/app/app-context";
import { useAppPinChanges, type AppPinChange } from "@opengeni/react/app/lib/app-pins";

type Entry = { layout: SidebarLayoutResponse | null; failed: boolean; loading: boolean };

const EMPTY: Entry = { layout: null, failed: false, loading: true };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const inFlight = new Map<string, Promise<void>>();
/** Bumped by each update, so a read that started before it can't overwrite its answer. */
const generations = new Map<string, number>();
/**
 * The changes composed from the latest options and layout (`updateFrom`),
 * one at a time per person and workspace: the rail's moves, Remove from
 * sidebar, Customize's menu entries and the Apps page's Meetings switch each
 * build on what the others saved, never on a stale copy.
 */
const composed = new Map<string, Promise<unknown>>();
/** The latest pin of each app saved from this browser, and which pin it was. */
const savedPins = new Map<string, Map<string, { pinned: boolean; order: number }>>();
let pinOrder = 0;
/** The latest pin's read, shared by every user of the layout. */
const pinReads = new Map<string, { change: AppPinChange; read: Promise<void> }>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Lenient: item types this version doesn't know are left out, never an error. */
function normalize(layout: SidebarLayoutResponse): SidebarLayoutResponse {
  return {
    ...layout,
    items: readResolvedSidebarItems(layout.items) as SidebarLayoutResponse["items"],
    hidden: (Array.isArray(layout.hidden) ? layout.hidden : []).flatMap((entry) => {
      const [item] = readResolvedSidebarItems([entry?.item]);
      return item ? [{ parentId: entry.parentId ?? null, item }] : [];
    }) as SidebarLayoutResponse["hidden"],
    // An answer without it (an older server, a stub) means no sidebar of one's own.
    personal: (layout.personal as SidebarLayoutResponse["personal"] | undefined) ?? {
      available: false,
      revision: 0,
      customized: false,
    },
    workspace: {
      ...layout.workspace,
      ...(layout.workspace?.items
        ? {
            items: readResolvedSidebarItems(
              layout.workspace.items,
            ) as SidebarLayoutResponse["items"],
          }
        : {}),
    },
  };
}

function set(key: string, entry: Entry) {
  entries.set(key, entry);
  emit();
}

// The last options this browser saw for a person and workspace, so a reload
// draws the rail (the Sessions list's app rows, hidden entries, the settings
// rail's More) as the person set it, before the layout arrives.
const OPTIONS_STORAGE_PREFIX = "opengeni.sidebar.options:";
const cachedOptions = new Map<string, ResolvedSidebarLayoutOptions | null>();

/** Only a known person's options are remembered: a key without one could be anyone's. */
function personalKey(key: string): boolean {
  return !key.startsWith(":");
}

function readCachedOptions(key: string): ResolvedSidebarLayoutOptions | null {
  if (!personalKey(key)) return null;
  if (cachedOptions.has(key)) return cachedOptions.get(key)!;
  let options: ResolvedSidebarLayoutOptions | null = null;
  try {
    const raw = window.localStorage.getItem(OPTIONS_STORAGE_PREFIX + key);
    if (raw !== null) options = readResolvedSidebarOptions(JSON.parse(raw));
  } catch {
    options = null;
  }
  cachedOptions.set(key, options);
  return options;
}

function cacheOptions(key: string, options: ResolvedSidebarLayoutOptions) {
  if (!personalKey(key)) return;
  cachedOptions.set(key, options);
  try {
    window.localStorage.setItem(OPTIONS_STORAGE_PREFIX + key, JSON.stringify(options));
  } catch {
    // Storage full or blocked: the next reload waits for the layout instead.
  }
}

/**
 * Show `layout` unless a newer one is already shown (answers can arrive out
 * of order). Returns whether it was shown.
 */
function show(key: string, layout: SidebarLayoutResponse): boolean {
  const shown = entries.get(key)?.layout;
  if (sidebarLayoutIsOlder(layout, shown)) return false;
  cacheOptions(key, readResolvedSidebarOptions(layout.options));
  set(key, { layout, failed: false, loading: false });
  return true;
}

/** The layout with the pins saved after `since`, which an answer from before them lacks. */
function withPinsSince(key: string, layout: SidebarLayoutResponse, since: number) {
  const pins = savedPins.get(key);
  if (!pins || !Array.isArray(layout.apps)) return layout;
  return {
    ...layout,
    apps: layout.apps.map((app) => {
      const saved = pins.get(app.appId.toLowerCase());
      return saved && saved.order > since ? { ...app, pinned: saved.pinned } : app;
    }),
  };
}

type Client = ReturnType<typeof useAppContext>["client"];

/** Show a pin that was just saved, then read again: once per change, whoever hears of it. */
function appPinSaved(client: Client, key: string, workspaceId: string, change: AppPinChange) {
  const latest = pinReads.get(key);
  if (latest?.change === change) return latest.read;
  const before = pinOrder;
  const pins = savedPins.get(key) ?? new Map<string, { pinned: boolean; order: number }>();
  pins.set(change.appId.toLowerCase(), { pinned: change.pinned, order: ++pinOrder });
  savedPins.set(key, pins);
  const entry = entries.get(key);
  if (entry?.layout) set(key, { ...entry, layout: withPinsSince(key, entry.layout, before) });
  // Never the answer of a read that began before the pin was saved.
  generations.set(key, (generations.get(key) ?? 0) + 1);
  inFlight.delete(key);
  const read = load(client, key, workspaceId);
  pinReads.set(key, { change, read });
  return read;
}

function load(client: Client, key: string, workspaceId: string): Promise<void> {
  const running = inFlight.get(key);
  if (running) return running;
  const generation = generations.get(key) ?? 0;
  const current = () => (generations.get(key) ?? 0) === generation;
  // A host's own client may not have the sidebar (or may throw at once): the
  // sidebar is then just empty, never an error for the page around it.
  if (typeof (client as Partial<Client>).getSidebarLayout !== "function") {
    if (!entries.has(key)) set(key, { layout: null, failed: false, loading: false });
    return Promise.resolve();
  }
  const request = Promise.resolve()
    .then(() => client.getSidebarLayout(workspaceId))
    .then((layout) => {
      if (current()) show(key, normalize(layout));
    })
    .catch(() => {
      if (!current()) return;
      const previous = entries.get(key);
      // Keep a known layout on a transient failure; retry on focus.
      set(key, { layout: previous?.layout ?? null, failed: true, loading: false });
    })
    .finally(() => {
      if (inFlight.get(key) === request) inFlight.delete(key);
    });
  inFlight.set(key, request);
  return request;
}

/** How long the rail waits for options it has never seen before drawing the defaults. */
export const SIDEBAR_OPTIONS_WAIT_MS = 2_000;

/**
 * The layout, and `options`: the navigation options in effect for this
 * person. They are the layout's, else the last ones this browser saw, else
 * null while a first read is under way (for up to SIDEBAR_OPTIONS_WAIT_MS),
 * so the rail draws the right state first instead of the defaults and then a
 * redraw. When the layout can't be read: the last ones seen, else the
 * defaults.
 */
export function useSidebarLayout(workspaceId: string, enabled = true) {
  const { client, accessContext } = useAppContext();
  const key = `${accessContext?.subjectId ?? ""}:${workspaceId}`;
  const entry = useSyncExternalStore(
    subscribe,
    () => entries.get(key) ?? EMPTY,
    () => EMPTY,
  );
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      void load(client, key, workspaceId);
    };
    refresh();
    // Changes made elsewhere (an agent's tool call, another tab or device)
    // show on focus, on return to the tab, or within two minutes.
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, 120_000);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.clearInterval(timer);
    };
  }, [client, enabled, key, workspaceId]);
  const update = useCallback(
    async (request: UpdateSidebarLayoutRequest) => {
      const pinsBefore = pinOrder;
      const answer = normalize(await client.updateSidebarLayout(workspaceId, request));
      const layout = withPinsSince(key, answer, pinsBefore);
      const pinned = [...(savedPins.get(key)?.values() ?? [])].some(
        (pin) => pin.order > pinsBefore,
      );
      // Any read still running started before this answer: drop it.
      generations.set(key, (generations.get(key) ?? 0) + 1);
      inFlight.delete(key);
      // Two overlapping updates can finish in either order; the newer stays.
      // An update's answer carries the other scope as it was before the
      // write, so when it's kept out (it may still be newer in its own
      // scope), a fresh read shows both scopes as they are now. So does one
      // after a pin saved meanwhile, whose own read was just dropped.
      if (!show(key, layout) || pinned) void load(client, key, workspaceId);
      return layout;
    },
    [client, key, workspaceId],
  );
  /**
   * Send the change `compose` makes from the options in effect when its turn
   * comes, after every change queued before it here has saved (or failed).
   */
  const updateFrom = useCallback(
    (
      compose: (
        options: ResolvedSidebarLayoutOptions | null,
        layout: SidebarLayoutResponse | null,
      ) => UpdateSidebarLayoutRequest | null,
    ) => {
      const run = (composed.get(key) ?? Promise.resolve())
        .catch(() => undefined)
        .then(() => {
          const layout = entries.get(key)?.layout;
          // Null: nothing left to change once the ones before it saved.
          const request = compose(
            layout ? readResolvedSidebarOptions(layout.options) : readCachedOptions(key),
            layout ?? null,
          );
          return request ? update(request) : undefined;
        });
      composed.set(key, run);
      void run
        .catch(() => undefined)
        .finally(() => {
          if (composed.get(key) === run) composed.delete(key);
        });
      return run;
    },
    [key, update],
  );
  const reload = useCallback(() => load(client, key, workspaceId), [client, key, workspaceId]);
  useAppPinChanges(workspaceId, (change) =>
    enabled ? appPinSaved(client, key, workspaceId, change) : undefined,
  );
  const options = useSidebarOptions(key, enabled, entry);
  return { ...entry, options, update, updateFrom, reload };
}

function useSidebarOptions(
  key: string,
  enabled: boolean,
  { layout, loading }: Entry,
): ResolvedSidebarLayoutOptions | null {
  const waiting = enabled && !layout && loading;
  const [waitedKey, setWaitedKey] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setWaitedKey(key), SIDEBAR_OPTIONS_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [key, waiting]);
  const fromLayout = useMemo(
    () => (layout ? readResolvedSidebarOptions(layout.options) : null),
    [layout],
  );
  if (fromLayout) return fromLayout;
  const cached = readCachedOptions(key);
  if (cached) return cached;
  return waiting && waitedKey !== key ? null : DEFAULT_SIDEBAR_LAYOUT_OPTIONS;
}

/** For tests: forget every cached layout. */
export function resetSidebarLayoutCache() {
  entries.clear();
  inFlight.clear();
  generations.clear();
  savedPins.clear();
  pinReads.clear();
  cachedOptions.clear();
  emit();
}
