import type { ChatClient } from "@opengeni/sdk";
import type { EmbeddedSessionClientLike } from "../../client";
import { SESSION_OPEN_PREFETCH_TTL_MS, releaseAfter } from "../../lib/session-detail-read";
import type { OpenGeniText } from "../../messages/runtime";
import { LATEST_WINDOW_OPTIONS, type LoadedEventWindow, loadEventWindow } from "./window-loading";

// Newest conversation windows read ahead of an open, per client object, taken
// once by the open within SESSION_OPEN_PREFETCH_TTL_MS. A failed read is not kept.
const SESSION_OPEN_PREFETCH_LIMIT = 8;

const prefetchedWindows = new WeakMap<
  object,
  Map<string, { at: number; promise: Promise<LoadedEventWindow> }>
>();

// When each conversation's open last read its first window, per client
// object: a read ahead that arrives after the open has nothing left to do.
const openedWindows = new WeakMap<object, Map<string, number>>();

/**
 * Read the conversation's newest window now, for an open that may follow (a
 * pointer resting on the chat's link). The open's first window load takes it
 * instead of reading the same rows again. Held in memory for a few seconds.
 * `signal` cancels a read nobody needs any more; the open then reads its own.
 */
export function prefetchLatestSessionWindow(
  t: OpenGeniText,
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  options: { signal?: AbortSignal | undefined } = {},
): void {
  if (options.signal?.aborted) return;
  const now = Date.now();
  let scoped = prefetchedWindows.get(client);
  if (!scoped) {
    scoped = new Map();
    prefetchedWindows.set(client, scoped);
  }
  for (const [key, entry] of scoped) {
    if (now - entry.at > SESSION_OPEN_PREFETCH_TTL_MS) scoped.delete(key);
  }
  const key = `${workspaceId}\u0000${sessionId}`;
  const opened = openedWindows.get(client)?.get(key);
  if (scoped.has(key) || (opened !== undefined && now - opened <= SESSION_OPEN_PREFETCH_TTL_MS)) {
    return;
  }
  const promise = loadEventWindow(t, client, workspaceId, sessionId, {
    ...LATEST_WINDOW_OPTIONS,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const entry = { at: now, promise };
  scoped.set(key, entry);
  const forget = () => {
    if (scoped.get(key) === entry) scoped.delete(key);
  };
  promise.catch(forget);
  // Released when it expires, not only when the next read ahead sweeps.
  releaseAfter(SESSION_OPEN_PREFETCH_TTL_MS, forget);
  while (scoped.size > SESSION_OPEN_PREFETCH_LIMIT) {
    const oldest = scoped.keys().next().value;
    if (oldest === undefined) break;
    scoped.delete(oldest);
  }
}

export function takePrefetchedLatestWindow(
  client: object,
  workspaceId: string,
  sessionId: string,
): Promise<LoadedEventWindow> | null {
  const now = Date.now();
  const key = `${workspaceId}\u0000${sessionId}`;
  let opened = openedWindows.get(client);
  if (!opened) {
    opened = new Map();
    openedWindows.set(client, opened);
  }
  for (const [openedKey, at] of opened) {
    if (now - at > SESSION_OPEN_PREFETCH_TTL_MS) opened.delete(openedKey);
  }
  opened.set(key, now);
  const scoped = prefetchedWindows.get(client);
  const entry = scoped?.get(key);
  if (!scoped || !entry) return null;
  scoped.delete(key);
  return now - entry.at <= SESSION_OPEN_PREFETCH_TTL_MS ? entry.promise : null;
}
