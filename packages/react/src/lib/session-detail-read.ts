import type { GetSessionOptions, ChatSession as Session } from "@opengeni/sdk";

/**
 * `useSession` reads a conversation's detail fresh (`getSession` with
 * `fresh: true`), and `useSessionEvents` reads the same detail for the durable
 * head once its first window lands, to join the live stream there. When both
 * open one conversation through one client object, the head read joins the
 * detail read started since the stream began loading (in flight or settled)
 * instead of reading the session a second time.
 *
 * A joined head can only be older than a new read would be; the stream then
 * replays the difference from its cursor, which is always correct. A failed
 * read is never kept.
 */
type SessionDetailSource = {
  getSession: (
    workspaceId: string,
    sessionId: string,
    options?: GetSessionOptions,
  ) => Promise<Session>;
};
type DetailRead = { promise: Promise<Session>; ordinal: number };

// Orders reads across clients: a read is joinable when it started after a mark.
let lastOrdinal = 0;
// Per client object, the newest fresh detail read of each conversation.
const reads = new WeakMap<object, Map<string, DetailRead>>();

/**
 * A detail read started ahead of an open, when a pointer rests on the chat's
 * link (see session-open-prefetch). The open's own fresh read takes it once,
 * within SESSION_OPEN_PREFETCH_TTL_MS, instead of starting the same read, and
 * reports the read's real start: `onRequestStart` receives the stamp the
 * client's shared-read clock gave it when the request began, so evidence
 * ordering (for example against a project move made in between) stays exact.
 * A failed read is never kept, and the open then reads as usual.
 */
export const SESSION_OPEN_PREFETCH_TTL_MS = 10_000;
const SESSION_OPEN_PREFETCH_LIMIT = 8;
type PrefetchedDetail = {
  promise: Promise<Session>;
  at: number;
  started: Promise<number | undefined>;
};
const prefetched = new WeakMap<object, Map<string, PrefetchedDetail>>();

function readKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\u0000${sessionId}`;
}

/**
 * Start this conversation's detail read now, for an open that may follow.
 * `signal` cancels a read nobody needs any more (the pointer moved on); an
 * open that finds it cancelled reads again as usual.
 */
export function prefetchSessionDetail(
  client: SessionDetailSource,
  workspaceId: string,
  sessionId: string,
  options: { signal?: AbortSignal | undefined } = {},
): void {
  if (options.signal?.aborted) return;
  const now = Date.now();
  let scoped = prefetched.get(client);
  if (!scoped) {
    scoped = new Map();
    prefetched.set(client, scoped);
  }
  for (const [key, entry] of scoped) {
    if (now - entry.at > SESSION_OPEN_PREFETCH_TTL_MS) scoped.delete(key);
  }
  const key = readKey(workspaceId, sessionId);
  if (scoped.has(key)) return;
  let markStarted: (stamp: number | undefined) => void = () => {};
  const started = new Promise<number | undefined>((resolve) => {
    markStarted = resolve;
  });
  let promise: Promise<Session>;
  try {
    promise = client.getSession(workspaceId, sessionId, {
      fresh: true,
      ...(options.signal ? { signal: options.signal } : {}),
      onRequestStart: (stamp) => markStarted(stamp),
    });
  } catch {
    return;
  }
  const entry: PrefetchedDetail = { promise, at: now, started };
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

/** Runs `release` after `ms`, without keeping a server or test process alive. */
export function releaseAfter(ms: number, release: () => void): void {
  const timer: unknown = setTimeout(release, ms);
  (timer as { unref?: () => void }).unref?.();
}

function takePrefetchedSessionDetail(
  client: object,
  workspaceId: string,
  sessionId: string,
): PrefetchedDetail | null {
  const scoped = prefetched.get(client);
  const key = readKey(workspaceId, sessionId);
  const entry = scoped?.get(key);
  if (!scoped || !entry) return null;
  scoped.delete(key);
  return Date.now() - entry.at <= SESSION_OPEN_PREFETCH_TTL_MS ? entry : null;
}

function abortedError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

/**
 * The prefetched read as this caller's own: its start, its result, its abort.
 * `onAdopted` runs only when the prefetched read succeeds; if it failed, the
 * fallback is this caller's own fresh read.
 */
function adoptPrefetchedDetail(
  entry: PrefetchedDetail,
  options: Omit<GetSessionOptions, "fresh">,
  readNow: () => Promise<Session>,
  onAdopted: (() => void) | undefined,
): Promise<Session> {
  let reported = false;
  const report = (stamp?: number) => {
    if (reported) return;
    reported = true;
    options.onRequestStart?.(stamp);
  };
  void entry.started.then(report);
  const value = entry.promise.then(
    (session) => {
      // A client that never reports a start still read it: report it now.
      report();
      onAdopted?.();
      return session;
    },
    () => readNow(),
  );
  const signal = options.signal;
  if (!signal) return value;
  if (signal.aborted) {
    // Nobody waits on the read any more; its failure must not go unhandled.
    value.catch(() => undefined);
    return Promise.reject(abortedError(signal));
  }
  return new Promise<Session>((resolve, reject) => {
    const abort = () => reject(abortedError(signal));
    signal.addEventListener("abort", abort, { once: true });
    value.then(
      (session) => {
        signal.removeEventListener("abort", abort);
        resolve(session);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** A mark: `joinSessionDetailRead` accepts only reads started after it. */
export function sessionDetailReadMark(): number {
  return lastOrdinal;
}

/**
 * Read the detail fresh, so a head read started later can join it. `opening`
 * marks the first read of an open: only it may take a read started ahead of
 * the open. A later read (a refresh after an event) must start now.
 */
export function readFreshSessionDetail(
  client: SessionDetailSource,
  workspaceId: string,
  sessionId: string,
  options: Omit<GetSessionOptions, "fresh"> & {
    opening?: boolean;
    /** Called when the read takes one started ahead of the open (on hover). */
    onAdoptedPrefetch?: () => void;
  } = {},
): Promise<Session> {
  const { opening, onAdoptedPrefetch, ...readOptions } = options;
  const readNow = () => client.getSession(workspaceId, sessionId, { ...readOptions, fresh: true });
  const ahead = opening ? takePrefetchedSessionDetail(client, workspaceId, sessionId) : null;
  const promise = ahead
    ? adoptPrefetchedDetail(ahead, readOptions, readNow, onAdoptedPrefetch)
    : readNow();
  const read: DetailRead = { promise, ordinal: ++lastOrdinal };
  let scoped = reads.get(client);
  if (!scoped) {
    scoped = new Map();
    reads.set(client, scoped);
  }
  const key = readKey(workspaceId, sessionId);
  scoped.set(key, read);
  promise.catch(() => {
    if (scoped.get(key) === read) scoped.delete(key);
  });
  return promise;
}

/** The newest fresh detail read started after `mark`, or null. */
export function joinSessionDetailRead(
  client: object,
  workspaceId: string,
  sessionId: string,
  mark: number,
): Promise<Session> | null {
  const read = reads.get(client)?.get(readKey(workspaceId, sessionId));
  return read && read.ordinal > mark ? read.promise : null;
}
