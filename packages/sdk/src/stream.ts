import { domException } from "./dom-compat";
import { isAbortError, isRetryableStreamError, OpenGeniStreamError } from "./errors";
import { parseSseStream } from "./sse";
import type { SessionEvent } from "./types";
import { errorMessage } from "@opengeni/contracts/values";

const SESSION_EVENT_STREAM_COVERAGE = Symbol.for(
  "@opengeni/sdk/session-event-stream-covered-through",
);

/**
 * Transport boundary for the streaming core. The client implements it with
 * `fetch`; unit tests script it directly.
 */
export type SessionEventStreamTransport = {
  /** Open the SSE stream, replaying durable events after `after` first. */
  openStream: (
    after: number,
    signal: AbortSignal | undefined,
  ) => Promise<ReadableStream<Uint8Array>>;
  /** Replay durable events by sequence (`GET .../events?after=&limit=`). */
  listEvents: (after: number, limit: number) => Promise<SessionEvent[]>;
};

export type StreamConnectionState = "connecting" | "live" | "reconnecting";

export type StreamSessionEventsOptions = {
  /** Resume after this sequence number (exclusive). Defaults to 0 (full replay). */
  after?: number;
  /** Aborting ends the stream gracefully (the generator returns). */
  signal?: AbortSignal;
  /** Reconnect on transient drops. Defaults to true. */
  reconnect?: boolean;
  /** Initial reconnect backoff. Defaults to 500ms. */
  reconnectDelayMs?: number;
  /** Backoff ceiling. Defaults to 10s. */
  maxReconnectDelayMs?: number;
  /** Random backoff spread as a fraction of the delay. Defaults to 0.2. */
  reconnectJitterRatio?: number;
  /**
   * Give up after this many consecutive failed reconnect attempts (i.e. N
   * reconnects = N+1 total open-stream calls). Defaults to unlimited.
   */
  maxReconnectAttempts?: number;
  /**
   * Notify the consumer as soon as the SSE response body is open. This callback
   * is deliberately synchronous and non-blocking: use it to start projection
   * reconciliation without delaying consumption of live event bytes.
   */
  onOpen?: (() => void) | undefined;
  /** Await authoritative client reconciliation before exposing `live`. */
  beforeLive?: (() => void | Promise<void>) | undefined;
  /** Maximum reconciliation time before reconnecting. Defaults to 15s. */
  beforeLiveTimeoutMs?: number;
  /** Maximum time without any SSE bytes before reconnecting. Defaults to 45s. */
  heartbeatTimeoutMs?: number;
  onStateChange?: (state: StreamConnectionState) => void;
  /**
   * Called with each failure the stream retries, before it waits to
   * reconnect. Lets a host name the cause while it reconnects, for example
   * the maintenance marker (`isMaintenanceError`) during an update.
   */
  onReconnectError?: ((error: unknown) => void) | undefined;
  /**
   * Session event streams only (other streams ignore it); opt-in. Runs before
   * every reconnect, including a retry after a failed first attempt, but not
   * before the first attempt, with the sequence the stream would resume
   * after. Resolve a larger sequence to resume after it instead: the events
   * in between are then NOT delivered, so the caller must already hold an
   * equivalent view (for example, it re-read a bounded newest window after a
   * long disconnect). Resolve nothing, or a sequence at or below the cursor,
   * to replay exactly once from the cursor. A rejection counts as a failed
   * reconnect attempt: retryable errors back off and call this again, others
   * end the stream. Aborting `signal` ends the stream without waiting for it;
   * the callback should bound its own work. Without it, reconnects keep
   * exactly-once replay.
   */
  beforeReconnect?: ((cursor: number) => number | void | Promise<number | void>) | undefined;
};

/**
 * Stream a session's events with exactly-once, in-order delivery.
 *
 * Guarantees, anchored on the per-session contiguous `sequence`:
 * - **No duplicates**: events at or below the cursor are dropped, so server
 *   replay overlap and reconnect overlap never re-yield.
 * - **No gaps**: each reconnect resumes from the last seen sequence (unless
 *   an opt-in `beforeReconnect` deliberately moves it forward), and a gap
 *   observed inside one connection is backfilled from the durable replay
 *   endpoint before the newer event is yielded (events are durable before
 *   they are published live, so the backfill always finds them).
 * - **Ordered**: sequences are yielded strictly ascending.
 *
 * The generator ends when `signal` aborts, when the server closes and
 * `reconnect` is false, or with an error for non-retryable failures.
 */
export async function* streamSessionEvents(
  transport: SessionEventStreamTransport,
  options: StreamSessionEventsOptions = {},
): AsyncGenerator<SessionEvent, void, void> {
  const signal = options.signal;
  const reconnect = options.reconnect ?? true;
  const baseDelayMs = options.reconnectDelayMs ?? 500;
  const maxDelayMs = options.maxReconnectDelayMs ?? 10_000;
  const jitterRatio = options.reconnectJitterRatio ?? 0.2;
  const beforeLiveTimeoutMs = options.beforeLiveTimeoutMs ?? 15_000;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000;
  const maxAttempts = options.maxReconnectAttempts ?? Number.POSITIVE_INFINITY;
  let cursor = options.after ?? 0;
  let failedAttempts = 0;
  let delayMs = baseDelayMs;
  let everConnected = false;
  let attempted = false;

  while (true) {
    if (signal?.aborted) break;
    options.onStateChange?.(everConnected || failedAttempts > 0 ? "reconnecting" : "connecting");
    let cursorAtOpen = cursor;
    try {
      if (attempted && options.beforeReconnect) {
        const resumeAfter = await runBeforeReconnect(options.beforeReconnect, cursor, signal);
        if (signal?.aborted) return;
        if (typeof resumeAfter === "number" && Number.isSafeInteger(resumeAfter)) {
          cursor = Math.max(cursor, resumeAfter);
        }
        cursorAtOpen = cursor;
      }
      attempted = true;
      const body = await transport.openStream(cursor, signal);
      everConnected = true;
      await goLive(body, options, beforeLiveTimeoutMs);
      // Only a live connection ends the run of failures: one that opens but
      // cannot reconcile is another failed attempt.
      failedAttempts = 0;
      delayMs = baseDelayMs;
      for await (const message of parseSseStream(
        withStreamInactivityTimeout(body, heartbeatTimeoutMs, signal),
      )) {
        // Re-check after every yield resumption: an abort from the consumer
        // must not let already-buffered events keep flowing.
        if (signal?.aborted) {
          return;
        }
        const event = parseSessionEvent(message.data);
        if (!event) {
          continue;
        }
        const coveredSequence = trustedSseSequence(message.id, event.sequence);
        markSessionEventStreamCoverage(event, coveredSequence);
        if (coveredSequence <= cursor) continue;
        if (event.sequence > cursor + 1) {
          for await (const missed of backfillEvents(transport, cursor, event.sequence - 1)) {
            cursor = missed.sequence;
            yield missed;
            if (signal?.aborted) {
              return;
            }
          }
        }
        cursor = coveredSequence;
        yield event;
      }
      if (!reconnect) {
        return;
      }
      // Clean server close: reconnect immediately when the connection made
      // progress (servers legitimately cycle long SSE connections); pace
      // empty closes so a misbehaving server is not hammered in a hot loop.
      if (cursor === cursorAtOpen) {
        await sleep(jitteredDelay(baseDelayMs, jitterRatio), signal);
      }
      continue;
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        return;
      }
      if (!reconnect || !isRetryableStreamError(error)) {
        throw error;
      }
      failedAttempts += 1;
      if (failedAttempts > maxAttempts) {
        throw new OpenGeniStreamError(
          `event stream gave up after ${maxAttempts} consecutive failed reconnect attempts: ${errorMessage(error)}`,
        );
      }
      notifyReconnectError(options, error);
    }
    await sleep(jitteredDelay(delayMs, jitterRatio), signal);
    delayMs = Math.min(Math.max(delayMs * 2, baseDelayMs), maxDelayMs);
  }
}

/**
 * Reconcile an open stream and report it live. Nothing reads the body yet, so
 * a failure here cancels it; otherwise its connection would stay open while
 * the stream reconnects on a new one.
 */
async function goLive(
  body: ReadableStream<Uint8Array>,
  options: Omit<StreamSessionEventsOptions, "after">,
  beforeLiveTimeoutMs: number,
): Promise<void> {
  try {
    options.onOpen?.();
  } catch {
    // A notification observer cannot own or interrupt the event transport.
  }
  try {
    await runBeforeLive(options.beforeLive, beforeLiveTimeoutMs, options.signal);
    options.onStateChange?.("live");
  } catch (error) {
    void body.cancel(error).catch(() => {});
    throw error;
  }
}

export async function runBeforeLive(
  beforeLive: (() => void | Promise<void>) | undefined,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!beforeLive) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new TypeError(`stream reconciliation timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    if (signal) {
      abortListener = () => reject(domException("Aborted", "AbortError"));
      signal.addEventListener("abort", abortListener, { once: true });
    }
  });
  try {
    await Promise.race([Promise.resolve().then(beforeLive), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }
}

// Races the caller's reconnect hook against abort so a hung callback can never
// hold an aborted stream open. The hook bounds its own work (no timeout here:
// a slow but progressing catch-up must not be cut short into a full replay).
async function runBeforeReconnect(
  beforeReconnect: (cursor: number) => number | void | Promise<number | void>,
  cursor: number,
  signal: AbortSignal | undefined,
): Promise<number | void> {
  if (!signal) return await beforeReconnect(cursor);
  if (signal.aborted) throw domException("Aborted", "AbortError");
  let abortListener: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    abortListener = () => reject(domException("Aborted", "AbortError"));
    signal.addEventListener("abort", abortListener, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => beforeReconnect(cursor)), aborted]);
  } finally {
    if (abortListener) signal.removeEventListener("abort", abortListener);
  }
}

export function jitteredDelay(delayMs: number, ratio: number): number {
  if (delayMs <= 0 || ratio <= 0) return delayMs;
  const boundedRatio = Math.min(ratio, 1);
  const spread = delayMs * boundedRatio;
  return Math.max(0, delayMs - spread + Math.random() * spread * 2);
}

export function withStreamInactivityTimeout(
  stream: ReadableStream<Uint8Array>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("stream heartbeat timeout must be a positive safe integer");
  }
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abortListener: (() => void) | undefined;
      try {
        const result = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new TypeError(`event stream heartbeat timed out after ${timeoutMs}ms`)),
              timeoutMs,
            );
            if (signal) {
              abortListener = () => reject(domException("Aborted", "AbortError"));
              signal.addEventListener("abort", abortListener, { once: true });
            }
          }),
        ]);
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      } catch (error) {
        void reader.cancel(error).catch(() => {});
        controller.error(error);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (signal && abortListener) signal.removeEventListener("abort", abortListener);
      }
    },
    cancel: (reason) => {
      // Do not wait for the underlying body: it may settle cancel() only after
      // its request aborts (see parseSseStream).
      void reader.cancel(reason).catch(() => {});
    },
  });
}

/**
 * Yield the durable events with `fromExclusive < sequence <= toInclusive`,
 * in order. Sequences are contiguous, so every one of them must exist in the
 * replay endpoint; if any is missing the function throws instead of skipping
 * it — continuing would silently break the gap-free delivery guarantee.
 */
async function* backfillEvents(
  transport: SessionEventStreamTransport,
  fromExclusive: number,
  toInclusive: number,
): AsyncGenerator<SessionEvent, void, void> {
  let cursor = fromExclusive;
  while (cursor < toInclusive) {
    const page = await transport.listEvents(cursor, Math.min(500, toInclusive - cursor));
    const advancing = page
      .filter((event) => event.sequence > cursor && event.sequence <= toInclusive)
      .sort((a, b) => a.sequence - b.sequence);
    if (advancing.length === 0) {
      throw new OpenGeniStreamError(
        `event replay backfill stalled: expected sequences ${cursor + 1}..${toInclusive} but the replay endpoint returned none of them`,
      );
    }
    for (const event of advancing) {
      if (event.sequence !== cursor + 1) {
        throw new OpenGeniStreamError(
          `event replay backfill is missing sequence ${cursor + 1} (replay endpoint skipped to ${event.sequence}); refusing to deliver with a gap`,
        );
      }
      cursor = event.sequence;
      yield event;
    }
  }
}

function parseSessionEvent(data: string): SessionEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { sequence?: unknown }).sequence !== "number" ||
    typeof (parsed as { type?: unknown }).type !== "string" ||
    typeof (parsed as { id?: unknown }).id !== "string"
  ) {
    return null;
  }
  return parsed as SessionEvent;
}

/** Trusted SSE coverage attached non-enumerably to a streamed event. */
export function sessionEventStreamCoveredThrough(event: SessionEvent): number | null {
  const covered = (event as SessionEvent & { [SESSION_EVENT_STREAM_COVERAGE]?: unknown })[
    SESSION_EVENT_STREAM_COVERAGE
  ];
  return typeof covered === "number" && Number.isSafeInteger(covered) && covered >= event.sequence
    ? covered
    : null;
}

function trustedSseSequence(id: string | undefined, sequence: number): number {
  if (id === undefined || !/^\d+$/.test(id)) return sequence;
  const covered = Number(id);
  return Number.isSafeInteger(covered) && covered >= sequence ? covered : sequence;
}

function markSessionEventStreamCoverage(event: SessionEvent, covered: number): void {
  Object.defineProperty(event, SESSION_EVENT_STREAM_COVERAGE, {
    value: covered,
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

/**
 * The reconnecting reader shared by the workspace streams. Each SSE message
 * goes through `read`, which returns the advanced cursor and any event to
 * deliver, or null to skip the message. A dropped stream reopens from the
 * latest cursor with jittered exponential backoff; a clean end that delivered
 * nothing new waits one base delay before reopening.
 */
export async function* reconnectingCursorStream<Cursor, Event>(input: {
  /** Names the stream in the give-up error, for example "workspace control stream". */
  label: string;
  options: Omit<StreamSessionEventsOptions, "after">;
  cursor: Cursor;
  open: (cursor: Cursor, signal: AbortSignal | undefined) => Promise<ReadableStream<Uint8Array>>;
  read: (data: string, cursor: Cursor) => { cursor: Cursor; event?: Event } | null;
  sameCursor?: (a: Cursor, b: Cursor) => boolean;
}): AsyncGenerator<Event, void, void> {
  const { options } = input;
  const sameCursor = input.sameCursor ?? Object.is;
  const signal = options.signal;
  const reconnect = options.reconnect ?? true;
  const baseDelayMs = options.reconnectDelayMs ?? 500;
  const maxDelayMs = options.maxReconnectDelayMs ?? 10_000;
  const jitterRatio = options.reconnectJitterRatio ?? 0.2;
  const beforeLiveTimeoutMs = options.beforeLiveTimeoutMs ?? 15_000;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000;
  const maxAttempts = options.maxReconnectAttempts ?? Number.POSITIVE_INFINITY;
  let cursor = input.cursor;
  let failures = 0;
  let delayMs = baseDelayMs;
  let everConnected = false;

  for (;;) {
    if (signal?.aborted) return;
    options.onStateChange?.(everConnected || failures > 0 ? "reconnecting" : "connecting");
    const cursorAtOpen = cursor;
    try {
      const body = await input.open(cursor, signal);
      everConnected = true;
      await goLive(body, options, beforeLiveTimeoutMs);
      // Only a live connection ends the run of failures: one that opens but
      // cannot reconcile is another failed attempt.
      failures = 0;
      delayMs = baseDelayMs;
      for await (const message of parseSseStream(
        withStreamInactivityTimeout(body, heartbeatTimeoutMs, signal),
      )) {
        if (signal?.aborted) return;
        const read = input.read(message.data, cursor);
        if (!read) continue;
        cursor = read.cursor;
        if (read.event !== undefined) yield read.event;
      }
      if (!reconnect) return;
      if (sameCursor(cursor, cursorAtOpen)) {
        await sleep(jitteredDelay(baseDelayMs, jitterRatio), signal);
      }
      continue;
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) return;
      if (!reconnect || !isRetryableStreamError(error)) throw error;
      failures += 1;
      if (failures > maxAttempts) {
        throw new OpenGeniStreamError(
          `${input.label} gave up after ${maxAttempts} reconnect attempts: ${errorMessage(error)}`,
        );
      }
      notifyReconnectError(options, error);
    }
    await sleep(jitteredDelay(delayMs, jitterRatio), signal);
    delayMs = Math.min(Math.max(delayMs * 2, baseDelayMs), maxDelayMs);
  }
}

// An observer of why the stream reconnects can never interrupt the transport.
function notifyReconnectError(
  options: Pick<StreamSessionEventsOptions, "onReconnectError">,
  error: unknown,
): void {
  try {
    options.onReconnectError?.(error);
  } catch {
    // Ignored: reconnecting goes on.
  }
}

async function sleep(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted || delayMs <= 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, delayMs);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
