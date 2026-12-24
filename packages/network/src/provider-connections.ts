import { AsyncResource } from "node:async_hooks";

/**
 * Warm, multiplexed HTTP/2 connections to model provider origins.
 *
 * Bun's global fetch speaks HTTP/1.1 and opens one socket per concurrent
 * request. Providers drop idle connections after a few minutes (one large
 * provider after 131 s), so the first call after a quiet spell pays a fresh
 * TCP and TLS handshake, which costs hundreds of milliseconds on a distant
 * region. This transport keeps one HTTP/2 connection per provider origin in a
 * `Bun.FetchSession`, multiplexes parallel calls over it, and keeps it warm
 * with a tiny unauthenticated `HEAD /` while the origin has been used
 * recently.
 *
 * Request bodies, headers, signals and responses pass through unchanged: the
 * transport only adds the session and the protocol to the fetch init of the
 * underlying fetch, so process-level wrappers (tracing) still apply. An origin
 * that does not negotiate HTTP/2 is detected before any request byte is sent
 * and falls back to HTTP/1.1 over the same session. Bun refuses HTTP/2 through
 * an egress proxy (`HTTPS_PROXY` or a `proxy` option) the same way, before it
 * opens the tunnel, so proxied origins fall back to HTTP/1.1 through the proxy.
 * An origin unused for the keep-warm window with no request waiting for its
 * response is forgotten and its session closed; closing a session lets
 * responses that are still streaming finish.
 * Outside Bun, or for non-HTTPS URLs, every call is a plain pass-through.
 */

/**
 * The codes Bun's fetch reports when the other side ended an HTTP/2 request
 * that was already open: it reset this request's stream (`HTTP2StreamReset`,
 * or `HTTP2RefusedStream` once a response had started), or it closed the whole
 * connection with an error (`HTTP2GoAway`, which every call on that connection
 * gets). They say what `ECONNRESET` says over HTTP/1.1: the response was lost,
 * and the provider may have processed the request. Bun itself already resends
 * a request the provider declared unprocessed, so none of these codes means
 * "safe to send again without asking".
 *
 * Bun can only resend a body it still holds, so callers send a large body as
 * text, not as a stream, although the text then stays until the response ends.
 * Streamed, every refused HTTP/2 request failed, and HTTP/1.1 requests met a
 * just closed idle connection about 3.5 times as often (Bun 1.5.0).
 *
 * Protocol violations (`HTTP2FrameSizeError`, `HTTP2ProtocolError` and the
 * like) are not here: they are faults to look at, not a lost connection.
 */
export const HTTP2_CONNECTION_LOST_CODES = [
  "HTTP2StreamReset",
  "HTTP2RefusedStream",
  "HTTP2GoAway",
] as const;

export type ModelProviderConnectionOptions = {
  /** Negotiate HTTP/2. When false every origin uses pooled HTTP/1.1. Default true. */
  http2?: boolean;
  /**
   * Idle time after which a warm-up request is sent on an HTTP/2 origin.
   * Must stay below the shortest provider idle cutoff (131 s measured).
   * Zero disables warm-ups. Default 100 s.
   */
  keepWarmIntervalMs?: number;
  /**
   * How long after the last real request warm-ups continue. After it, an
   * origin with no request waiting for a response is forgotten and its
   * session closed. Default 15 minutes.
   */
  keepWarmWindowMs?: number;
  /** How long an origin stays on HTTP/1.1 before HTTP/2 is tried again. Default 30 minutes. */
  http1RetryAfterMs?: number;
  /** Test seam: the clock. */
  now?: () => number;
  /** Test seam: extra session options (for example a test CA). */
  sessionOptions?: Record<string, unknown>;
};

export type ModelProviderOriginState = {
  origin: string;
  protocol: "unknown" | "h2" | "h1";
  keepWarmRequests: number;
  http1Fallbacks: number;
};

type BaseFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ModelProviderConnectionPool = {
  /** Sends through the current `globalThis.fetch`, looked up per call. */
  fetch: typeof globalThis.fetch;
  /** Sends through `base`, the underlying fetch captured by the caller. */
  fetchVia(base: BaseFetch): typeof globalThis.fetch;
  /** Snapshot of per-origin state, for diagnostics and tests. */
  origins(): ModelProviderOriginState[];
  /** Close every session and stop warm-ups. Later calls reopen lazily. */
  close(): void;
};

type FetchSessionLike = { close(): void };
type FetchSessionConstructor = new (options?: Record<string, unknown>) => FetchSessionLike;

type OriginEntry = {
  origin: string;
  session: FetchSessionLike;
  protocol: "unknown" | "h2" | "h1";
  http1Since: number;
  lastRealRequest: number;
  lastActivity: number;
  timer: ReturnType<typeof setTimeout> | null;
  warming: boolean;
  /** Requests sent on this origin that are still waiting for response headers. */
  inFlight: number;
  /** The underlying fetch of the latest real request, reused for warm-ups. */
  warmBase: BaseFetch | undefined;
  keepWarmRequests: number;
  http1Fallbacks: number;
};

const REPLAYABLE_REQUEST_BODY_FACTORY = Symbol.for("opengeni.replayable-request-body-factory");

type ProviderRequestInit = RequestInit & {
  [REPLAYABLE_REQUEST_BODY_FACTORY]?: () => BodyInit;
  session?: unknown;
  protocol?: unknown;
};

const DEFAULT_KEEP_WARM_INTERVAL_MS = 100_000;
const DEFAULT_KEEP_WARM_WINDOW_MS = 15 * 60_000;
const DEFAULT_HTTP1_RETRY_AFTER_MS = 30 * 60_000;
const KEEP_WARM_TIMEOUT_MS = 10_000;
const MAX_SWEEP_INTERVAL_MS = 60_000;

// Timers and warm-up requests run from the module's bootstrap context, not the
// caller's, so a warm connection never keeps a finished caller's async
// context (and everything it references) alive.
const outsideCallerContext = AsyncResource.bind(<T>(operation: () => T): T => operation());

function fetchSessionConstructor(): FetchSessionConstructor | null {
  const bun = (globalThis as { Bun?: { FetchSession?: unknown } }).Bun;
  return typeof bun?.FetchSession === "function"
    ? (bun.FetchSession as FetchSessionConstructor)
    : null;
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object"
    ? (error as { code?: unknown }).code
    : undefined;
}

/**
 * Bun refuses an HTTP/2-only request before sending it in two ways: the server
 * completed TLS without selecting h2 (`HTTP2Unsupported`), or it rejected the
 * h2-only ALPN offer during the handshake (`EPROTO`). The handshake failure is
 * only treated as an h2 refusal while the origin's protocol is still unknown.
 */
function refusedHttp2BeforeSending(error: unknown, protocol: OriginEntry["protocol"]): boolean {
  const code = errorCode(error);
  return code === "HTTP2Unsupported" || (protocol === "unknown" && code === "EPROTO");
}

/** A body that can be sent again unchanged after a refused attempt, or null. */
function replayBody(init: ProviderRequestInit | undefined): { body: BodyInit | null } | null {
  const factory = init?.[REPLAYABLE_REQUEST_BODY_FACTORY];
  if (typeof factory === "function") return { body: factory() };
  const body = init?.body;
  if (body === undefined || body === null) return { body: body ?? null };
  if (
    typeof body === "string" ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob ||
    body instanceof URLSearchParams ||
    body instanceof FormData
  ) {
    return { body };
  }
  return null;
}

function httpsOrigin(input: string | URL | Request): string | null {
  if (input instanceof Request) return null;
  let url: URL;
  try {
    url = input instanceof URL ? input : new URL(input);
  } catch {
    return null;
  }
  return url.protocol === "https:" ? url.origin : null;
}

export function createModelProviderConnectionPool(
  options: ModelProviderConnectionOptions = {},
): ModelProviderConnectionPool {
  const http2 = options.http2 ?? true;
  const keepWarmIntervalMs = options.keepWarmIntervalMs ?? DEFAULT_KEEP_WARM_INTERVAL_MS;
  const keepWarmWindowMs = options.keepWarmWindowMs ?? DEFAULT_KEEP_WARM_WINDOW_MS;
  const http1RetryAfterMs = options.http1RetryAfterMs ?? DEFAULT_HTTP1_RETRY_AFTER_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<string, OriginEntry>();
  const sweepIntervalMs = Math.min(keepWarmWindowMs, MAX_SWEEP_INTERVAL_MS);
  let lastSweep = now();

  const closeEntry = (entry: OriginEntry): void => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.session.close();
  };

  /** Forgets an origin past its keep-warm window with nothing in flight. */
  const evictIfIdle = (entry: OriginEntry, current: number): boolean => {
    if (entry.inFlight > 0 || entry.warming) return false;
    if (current - entry.lastRealRequest < keepWarmWindowMs) return false;
    if (entries.get(entry.origin) === entry) entries.delete(entry.origin);
    closeEntry(entry);
    return true;
  };

  const sweep = (): void => {
    const current = now();
    if (current - lastSweep < sweepIntervalMs) return;
    lastSweep = current;
    for (const entry of [...entries.values()]) evictIfIdle(entry, current);
  };

  const entryFor = (origin: string, FetchSession: FetchSessionConstructor): OriginEntry => {
    let entry = entries.get(origin);
    if (!entry) {
      const session = outsideCallerContext(
        () => new FetchSession({ keepAlive: true, ...options.sessionOptions }),
      );
      entry = {
        origin,
        session,
        protocol: http2 ? "unknown" : "h1",
        http1Since: 0,
        lastRealRequest: 0,
        lastActivity: 0,
        timer: null,
        warming: false,
        inFlight: 0,
        warmBase: undefined,
        keepWarmRequests: 0,
        http1Fallbacks: 0,
      };
      entries.set(origin, entry);
    }
    if (http2 && entry.protocol === "h1" && now() - entry.http1Since >= http1RetryAfterMs) {
      entry.protocol = "unknown";
    }
    return entry;
  };

  const scheduleKeepWarm = (entry: OriginEntry): void => {
    if (keepWarmIntervalMs <= 0 || entry.protocol !== "h2" || entry.timer) return;
    if (entries.get(entry.origin) !== entry) return;
    const current = now();
    const delay =
      current - entry.lastRealRequest >= keepWarmWindowMs
        ? keepWarmIntervalMs
        : Math.max(0, entry.lastActivity + keepWarmIntervalMs - current);
    entry.timer = outsideCallerContext(() =>
      setTimeout(() => {
        entry.timer = null;
        void keepWarm(entry);
      }, delay),
    );
    (entry.timer as { unref?: () => void }).unref?.();
  };

  const keepWarm = async (entry: OriginEntry): Promise<void> => {
    if (entries.get(entry.origin) !== entry || entry.protocol !== "h2") return;
    const current = now();
    if (current - entry.lastRealRequest >= keepWarmWindowMs) {
      // Past the window: forget the origin, or look again once its last
      // request has its response.
      if (!evictIfIdle(entry, current)) scheduleKeepWarm(entry);
      return;
    }
    if (current - entry.lastActivity < keepWarmIntervalMs || entry.warming) {
      scheduleKeepWarm(entry);
      return;
    }
    entry.warming = true;
    entry.lastActivity = current;
    try {
      await outsideCallerContext(async () => {
        const response = await (entry.warmBase ?? globalThis.fetch)(`${entry.origin}/`, {
          method: "HEAD",
          redirect: "manual",
          signal: AbortSignal.timeout(KEEP_WARM_TIMEOUT_MS),
          session: entry.session,
          protocol: "h2",
        } as RequestInit);
        await response.body?.cancel().catch(() => undefined);
      });
      entry.keepWarmRequests += 1;
    } catch {
      // A failed warm-up only means the next real request opens a connection.
    } finally {
      entry.warming = false;
      scheduleKeepWarm(entry);
    }
  };

  const send = async (
    base: BaseFetch | undefined,
    input: string | URL | Request,
    init: ProviderRequestInit | undefined,
    entry: OriginEntry,
    protocol: "h2" | "h1",
  ): Promise<Response> => {
    entry.inFlight += 1;
    try {
      return await (base ?? globalThis.fetch)(input, {
        ...init,
        session: entry.session,
        ...(protocol === "h2" ? { protocol: "h2" } : {}),
      } as RequestInit);
    } finally {
      entry.inFlight -= 1;
    }
  };

  const providerFetch = async (
    base: BaseFetch | undefined,
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const requestInit = init as ProviderRequestInit | undefined;
    const FetchSession = fetchSessionConstructor();
    const origin = httpsOrigin(input);
    if (
      !FetchSession ||
      !origin ||
      requestInit?.session !== undefined ||
      requestInit?.protocol !== undefined
    ) {
      return await (base ?? globalThis.fetch)(input, init);
    }
    sweep();
    const entry = entryFor(origin, FetchSession);
    entry.warmBase = base;
    const startedAt = now();
    entry.lastRealRequest = startedAt;
    entry.lastActivity = startedAt;
    if (entry.protocol === "h1") return await send(base, input, requestInit, entry, "h1");
    const replay = replayBody(requestInit);
    // A one-shot stream cannot be resent if HTTP/2 is refused, so it goes over
    // HTTP/1.1 until another request has learned the origin's protocol.
    if (entry.protocol === "unknown" && !replay) {
      return await send(base, input, requestInit, entry, "h1");
    }
    try {
      const response = await send(base, input, requestInit, entry, "h2");
      entry.protocol = "h2";
      entry.lastActivity = now();
      scheduleKeepWarm(entry);
      return response;
    } catch (error) {
      if (!refusedHttp2BeforeSending(error, entry.protocol) || !replay) throw error;
      entry.protocol = "h1";
      entry.http1Since = now();
      entry.http1Fallbacks += 1;
      return await send(base, input, { ...requestInit, body: replay.body }, entry, "h1");
    }
  };

  return {
    fetch: ((input, init) => providerFetch(undefined, input, init)) as typeof globalThis.fetch,
    fetchVia: (base) =>
      ((input, init) => providerFetch(base, input, init)) as typeof globalThis.fetch,
    origins: () =>
      [...entries.values()].map(({ origin, protocol, keepWarmRequests, http1Fallbacks }) => ({
        origin,
        protocol,
        keepWarmRequests,
        http1Fallbacks,
      })),
    close: () => {
      for (const entry of entries.values()) closeEntry(entry);
      entries.clear();
    },
  };
}

let defaultPool: ModelProviderConnectionPool | null = null;
let defaultOptions: ModelProviderConnectionOptions = {};

/**
 * Process-wide settings for {@link modelProviderFetch}. Calling it again with
 * the same settings keeps the warm connections; changed settings close them
 * and the next call opens new ones.
 */
export function configureModelProviderConnections(options: ModelProviderConnectionOptions): void {
  const keys = new Set([...Object.keys(defaultOptions), ...Object.keys(options)]) as Set<
    keyof ModelProviderConnectionOptions
  >;
  if ([...keys].every((key) => defaultOptions[key] === options[key])) return;
  defaultOptions = { ...options };
  defaultPool?.close();
  defaultPool = null;
}

function processPool(): ModelProviderConnectionPool {
  defaultPool ??= createModelProviderConnectionPool(defaultOptions);
  return defaultPool;
}

/**
 * The transport for model provider calls: one warm, multiplexed HTTP/2
 * connection per provider origin, falling back to pooled HTTP/1.1. Sends
 * through the current `globalThis.fetch`, looked up per call.
 */
export const modelProviderFetch = ((input: string | URL | Request, init?: RequestInit) =>
  processPool().fetch(input, init)) as typeof globalThis.fetch;

/**
 * {@link modelProviderFetch} over a fetch the caller captures now (normally
 * `globalThis.fetch` when a provider client is built), so a client keeps the
 * transport it was built with.
 */
export function withModelProviderConnections(base: BaseFetch): typeof globalThis.fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    processPool().fetchVia(base)(input, init)) as typeof globalThis.fetch;
}
