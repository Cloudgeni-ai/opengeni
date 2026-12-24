import type { OpenGeniClient } from "./client";
import { ChatTurnFold, type ChatTurnTerminal } from "./chat/fold";
import { sessionEventStreamCoveredThrough } from "./stream";
import type { CreateSessionRequest, Session, SessionEvent } from "./types";
import { recordOrEmpty } from "@opengeni/contracts/values";

/** App-authored input, unchanged: no built-in tasks, prompt templates or UI. */
export type OpenGeniSiteAiRequest = Pick<
  CreateSessionRequest,
  "initialMessage" | "idempotencyKey" | "model" | "reasoningEffort" | "latencyMode"
> & { initialMessage: string };

export type OpenGeniSiteAiResult = {
  sessionId: string;
  turnId: string | null;
  text: string;
  status: "completed" | "pending" | "cancelled";
  /** Cursor for subsequent output. Resuming after it returns a suffix, not earlier text. */
  after: number;
};

/** The turn waits for the person: an approval or an answer, given in Opengeni. */
export type OpenGeniSiteAiWait = {
  kind: "approval" | "input";
};

export type OpenGeniSiteAiOptions = {
  /** Stops observing, not the underlying work. Use the ordinary session control API to cancel. */
  signal?: AbortSignal;
  /**
   * Wait through approvals and input requests: once the person answers in
   * Opengeni, the same turn goes on and the call resolves with its final
   * result. Without it, a wait resolves at once with status `pending`.
   * A person may answer much later, so pass a `signal` (for example
   * `AbortSignal.timeout(...)`) to stop observing; the work goes on.
   */
  waitForApproval?: boolean;
  /** Called when the turn starts waiting for the person, so the app can say so. */
  onWait?: (wait: OpenGeniSiteAiWait) => void;
  /** Retain the handle before waiting for output, including when observation is interrupted. */
  onSession?: (sessionId: string) => void;
  /** Append-only answer text, folded by the same SDK implementation as embedded chat. */
  onText?: (text: string) => void;
};

export type OpenGeniSiteAi = {
  /**
   * Starts an ordinary viewer-owned Site session and returns its first turn's
   * output. With `waitForApproval`, a turn that waits for an approval or an
   * answer resolves once the person gives it and the turn finishes.
   */
  run(
    request: OpenGeniSiteAiRequest,
    options?: OpenGeniSiteAiOptions,
  ): Promise<OpenGeniSiteAiResult>;
  /** Observe without sending work. Omit `after` to replay the complete answer;
   * with `after`, text/onText contain only subsequent output. Pass the retained
   * turnId when resuming a pending turn, so another turn cannot settle it. */
  result(
    sessionId: string,
    options?: OpenGeniSiteAiOptions & { after?: number; turnId?: string },
  ): Promise<OpenGeniSiteAiResult>;
};

/** Native create, session state and replayable events; the host remains the authority. */
export function createOpenGeniSiteAi(
  client: Pick<OpenGeniClient, "createSession" | "getSession" | "listEventPage" | "streamEvents">,
  workspaceId: string,
): OpenGeniSiteAi {
  const result: OpenGeniSiteAi["result"] = async (sessionId, options = {}) => {
    options.signal?.throwIfAborted();
    const upstream = new AbortController();
    const onAbort = () => upstream.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const cutoff = options.after ?? 0;
    let after = 0;
    let text = "";
    let fold =
      options.turnId || cutoff === 0
        ? new ChatTurnFold(workspaceId, sessionId, options.turnId ?? null)
        : null;
    // Without a retained turn id, select the first turn after the cursor, as
    // live observation does. Keep the prefix only until that turn is known.
    let prefix: SessionEvent[] = [];
    let terminal: ChatTurnTerminal | null = null;
    const pending: { event: SessionEvent | null } = { event: null };
    let stream: ReturnType<OpenGeniClient["streamEvents"]> | undefined;
    let streamAbort: AbortController | undefined;
    const closeStream = () => {
      streamAbort?.abort();
      // Some fetch implementations await request abort in iterator.return().
      // Abort first, and never make result delivery depend on its unwinding.
      if (stream) void Promise.resolve(stream.return(undefined)).catch(() => undefined);
      stream = undefined;
      streamAbort = undefined;
    };
    const onUpstreamAbort = () => streamAbort?.abort(upstream.signal.reason);
    upstream.signal.addEventListener("abort", onUpstreamAbort);
    const emit = (chunks: ReturnType<ChatTurnFold["push"]>["chunks"]) => {
      for (const chunk of chunks)
        if (chunk.type === "text") {
          upstream.signal.throwIfAborted();
          text += chunk.text;
          options.onText?.(chunk.text);
        }
    };
    const selectTurn = (turnId: string | null) => {
      fold = new ChatTurnFold(workspaceId, sessionId, turnId);
      for (const event of prefix) {
        const step = fold.push(event);
        if (step.terminal && step.terminal !== "pending") terminal = step.terminal;
      }
      prefix = [];
    };
    const consume = (event: SessionEvent) => {
      const covered = eventCursor(event);
      if (covered <= after) return;
      after = covered;
      if (!fold) {
        if (covered <= cutoff) {
          prefix.push(event);
          return;
        }
        if (!isTurnOutput(event) && !isWait(event)) return;
        selectTurn(event.turnId ?? lastTurnId(prefix));
      }
      const current = fold!;
      const sameTurn = !event.turnId || !current.turnId || event.turnId === current.turnId;
      if (sameTurn && isWait(event)) {
        if (!current.turnId && event.turnId) current.turnId = event.turnId;
        if (event.type !== "session.status.changed") pending.event = event;
        // A historical wait is not a settlement. Only fold it here when
        // rebuilding text the caller already observed before their cursor.
        if (covered > cutoff) return;
      }
      const step = current.push(event);
      if (covered > cutoff) emit(step.chunks);
      if (step.terminal && step.terminal !== "pending") terminal = step.terminal;
    };
    const reply = (status: ChatTurnTerminal): OpenGeniSiteAiResult => {
      upstream.signal.throwIfAborted();
      if (status === "failed") throw fold!.failureError();
      return {
        sessionId,
        turnId: fold?.turnId ?? null,
        text,
        status:
          status === "pending" ? "pending" : status === "cancelled" ? "cancelled" : "completed",
        after: Math.max(cutoff, after),
      };
    };
    const readSession = () =>
      observe(
        () => client.getSession(workspaceId, sessionId, { fresh: true, signal: upstream.signal }),
        upstream.signal,
      );
    const replayThrough = async (through: number) => {
      while (after < through) {
        const previous = after;
        const page = await observe(
          () =>
            client.listEventPage(workspaceId, sessionId, {
              after,
              before: through + 1,
              direction: "after",
              limit: 200,
              mode: "forensic",
              payloadMode: "full",
            }),
          upstream.signal,
        );
        for (const event of page.events) {
          consume(event);
          if (terminal && after > cutoff) return;
        }
        // Byte-limited short pages are not EOF; follow durable coverage.
        after = Math.max(after, page.nextAfter ?? page.coveredSequence?.last ?? 0);
        if (after <= previous)
          throw new Error("The app AI event replay did not reach the session cursor.");
      }
    };
    const waiting = (session: Session) =>
      session.status === "requires_action" &&
      (!session.activeTurnId || !fold?.turnId || session.activeTurnId === fold.turnId);
    // Each wait is reported once, by the event that started it.
    let reportedWait = -1;
    const reportWait = () => {
      const event = pending.event;
      const at = event ? eventCursor(event) : 0;
      if (at <= reportedWait) return;
      reportedWait = at;
      options.onWait?.({
        kind: event?.type === "session.humanInput.requested" ? "input" : "approval",
      });
    };
    // Set while the turn waits for the person and observation waits with it.
    let waitingThrough = false;
    // Reopens of a stream that closed without progress back off up to a ceiling.
    let quietReopens = 0;
    try {
      let session = await readSession();
      // Reconstruct the exact prefix separately: unlike SSE coalescing, this
      // bounded native page read cannot merge output from both sides of cutoff.
      await replayThrough(Math.min(cutoff, session.lastSequence));
      if (terminal) return reply(terminal);
      for (;;) {
        await replayThrough(session.lastSequence);
        if (terminal) return reply(terminal);
        if (waiting(session)) {
          const fresh = await readSession();
          if (fresh.lastSequence > after) {
            session = fresh;
            continue;
          }
          if (waiting(fresh)) {
            if (!fold) selectTurn(fresh.activeTurnId ?? lastTurnId(prefix));
            else if (!fold.turnId) fold.turnId = fresh.activeTurnId ?? null;
            reportWait();
            if (!options.waitForApproval) {
              if (pending.event && eventCursor(pending.event) > cutoff)
                emit(fold!.push(pending.event).chunks);
              return reply("pending");
            }
            // The person answers in Opengeni; the same turn then goes on.
            // Keep observing it until it settles.
            waitingThrough = true;
          }
          session = fresh;
        }
        streamAbort = new AbortController();
        stream = client.streamEvents(workspaceId, sessionId, {
          after: Math.max(cutoff, after),
          signal: streamAbort.signal,
        });
        const opened = after;
        for (;;) {
          const next = await observe(() => stream!.next(), upstream.signal);
          if (next.done) {
            if (!waitingThrough)
              throw new Error("The app AI event stream ended before the turn settled.");
            // A wait can outlast one stream: reopen while the turn still waits.
            closeStream();
            session = await readSession();
            if (!waiting(session) && session.lastSequence <= after)
              throw new Error("The app AI event stream ended before the turn settled.");
            if (after === opened) {
              await pause(reopenDelay(quietReopens), upstream.signal);
              quietReopens += 1;
            } else quietReopens = 0;
            break;
          }
          consume(next.value);
          if (terminal) return reply(terminal);
          if (isWait(next.value) && (!next.value.turnId || next.value.turnId === fold?.turnId)) {
            // Reconcile the finite durable tail before declaring a live wait.
            // Reopen from its cursor so buffered SSE overlap cannot repeat text.
            closeStream();
            session = await readSession();
            break;
          }
        }
      }
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      upstream.abort();
      closeStream();
      upstream.signal.removeEventListener("abort", onUpstreamAbort);
    }
  };
  return {
    async run(request, options = {}) {
      options.signal?.throwIfAborted();
      // Pick the message fields rather than forwarding a caller's extra runtime
      // properties. Tools, ownership, credentials and limits belong to the host.
      const session = await client.createSession(workspaceId, {
        initialMessage: request.initialMessage,
        idempotencyKey: request.idempotencyKey ?? crypto.randomUUID(),
        ...(request.model === undefined ? {} : { model: request.model }),
        ...(request.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: request.reasoningEffort }),
        ...(request.latencyMode === undefined ? {} : { latencyMode: request.latencyMode }),
      });
      options.onSession?.(session.id);
      return await result(session.id, options);
    },
    result,
  };
}

function isWait(event: SessionEvent): boolean {
  return (
    event.type === "session.requiresAction" ||
    event.type === "session.humanInput.requested" ||
    (event.type === "session.status.changed" &&
      recordOrEmpty(event.payload).status === "requires_action")
  );
}

function isTurnOutput(event: SessionEvent): boolean {
  return (
    event.type.startsWith("turn.") ||
    event.type.startsWith("agent.") ||
    event.type === "user.message"
  );
}

function lastTurnId(events: SessionEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.turnId && (isTurnOutput(event) || isWait(event))) return event.turnId;
  }
  return null;
}

function eventCursor(event: SessionEvent): number {
  return Math.max(
    event.sequence,
    event.coveredThrough ?? 0,
    sessionEventStreamCoveredThrough(event) ?? 0,
  );
}

/** How long to wait before reopening a stream that ended while the turn waits. */
const STREAM_REOPEN_DELAY_MS = 1000;
/** The longest wait between quiet reopens. */
const STREAM_REOPEN_MAX_DELAY_MS = 30_000;

/** Doubles with each quiet reopen in a row, up to the ceiling. */
export function reopenDelay(quietReopens: number): number {
  return Math.min(
    STREAM_REOPEN_MAX_DELAY_MS,
    STREAM_REOPEN_DELAY_MS * 2 ** Math.min(quietReopens, 16),
  );
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return observe(() => new Promise<void>((resolve) => setTimeout(resolve, ms)), signal);
}

/** Event-page reads have no signal option; observation can still stop immediately. */
async function observe<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const value = await Promise.race([read(), aborted]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
