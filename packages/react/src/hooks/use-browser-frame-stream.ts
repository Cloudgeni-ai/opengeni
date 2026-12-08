import type { ChatClient } from "@opengeni/sdk";
import {
  browserFrameSocketUrl,
  decodeBrowserFrameMessage,
  type BrowserFrame,
  type BrowserFrameStreamOptions,
  type BrowserSessionAttachment,
} from "@opengeni/sdk/interaction";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type EmbeddedBrowserInteractionClientOverride,
  useEmbeddedBrowserInteraction,
} from "../session-context";
import {
  decodeStreamFrame,
  decodeStreamOpenAck,
  encodeStreamClose,
  encodeStreamOpen,
  STREAM_CLOSE_REASON_NORMAL,
  STREAM_KIND_BROWSER,
  STREAM_ROLE_CLIENT,
} from "../lib/relay-wire";
import { usePageLiveActivity } from "./internal";
import { errorMessage } from "@opengeni/contracts/values";

export type BrowserFrameConnectionState =
  | "idle"
  | "attaching"
  | "connecting"
  | "live"
  | "reconnecting"
  | "error";

export type BrowserFrameWebSocket = Pick<
  WebSocket,
  "binaryType" | "readyState" | "close" | "addEventListener" | "removeEventListener"
> & { send(data: ArrayBuffer): void };

export type BrowserFrameWebSocketFactory = (
  url: string,
  protocols: string[],
) => BrowserFrameWebSocket;

const RELAY_TAG_OPEN = 1;
const RELAY_TAG_OPEN_ACK = 2;
const RELAY_TAG_FRAME = 3;
const RELAY_TAG_CLOSE = 4;
/** Waits before each automatic attempt in a row, then the last one repeats. */
const RECONNECT_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000, 15_000] as const;
/** An open stream sends frames continuously (about ten a second, also while
 * the page is still), so one that has sent none for this long has stopped. */
export const BROWSER_FRAME_STALL_MS = 15_000;

export type UseBrowserFrameStreamOptions = EmbeddedBrowserInteractionClientOverride<ChatClient> & {
  browserSessionId: string | null;
  targetId: string | null;
  enabled?: boolean | undefined;
  stream?: BrowserFrameStreamOptions | undefined;
  webSocketFactory?: BrowserFrameWebSocketFactory | undefined;
};

/**
 * Why the picture stopped, in terms a viewer can word for people. Never carries
 * server or transport text; `error` keeps the original for diagnostics.
 *
 * - `unreachable`: the live view could not be opened or its connection dropped
 *   (offline, a gateway or machine timeout, a server failure).
 * - `stalled`: the stream stayed open but stopped sending pictures.
 * - `ended`: the browser closed its side of the stream.
 * - `refused`: the server refused the live view (a 4xx); trying again cannot help.
 * - `lost`: the browser's controller or placement changed; it needs a new attachment.
 * - `invalid`: a picture did not belong to the attached browser.
 */
export type BrowserFrameStreamFailureKind =
  | "unreachable"
  | "stalled"
  | "ended"
  | "refused"
  | "lost"
  | "invalid";

export type BrowserFrameStreamFailure = {
  kind: BrowserFrameStreamFailureKind;
  /** Failed attempts in a row since the last picture. */
  attempts: number;
  /** True while the stream will try again by itself. */
  retrying: boolean;
  /** The failed request's support reference, when it had one. */
  reference: string | null;
};

export type UseBrowserFrameStreamResult = {
  state: BrowserFrameConnectionState;
  frame: BrowserFrame | null;
  attachment: Pick<
    BrowserSessionAttachment,
    | "browserSessionId"
    | "controllerGeneration"
    | "targetId"
    | "expiresAt"
    | "fencedInputBatches"
    | "focusedInputObservations"
  > | null;
  error: Error | null;
  /** Set from the first failure until a picture arrives again. */
  failure: BrowserFrameStreamFailure | null;
  /** Try again now and start the waits between automatic attempts over. */
  reconnect: () => void;
};

/** Wait before automatic attempt `failedAttempts + 1`, with up to 20% jitter. */
export function browserFrameReconnectDelayMs(
  failedAttempts: number,
  random: () => number = Math.random,
): number {
  const base =
    RECONNECT_DELAYS_MS[Math.min(Math.max(0, failedAttempts), RECONNECT_DELAYS_MS.length - 1)]!;
  return Math.round(base * (1 + 0.2 * random()));
}

/**
 * Reconnecting, latest-only BrowserSession media attachment. A live view keeps
 * trying while it is enabled, waiting longer after each failure in a row (up to
 * fifteen seconds), so a short outage of the browser's machine or its control
 * channel recovers by itself. It stops only when trying again cannot help: the
 * server refused the attachment, or the browser's controller changed. Direct placement
 * grants travel as a WebSocket subprotocol; connected-machine grants stay in the
 * relay's first authenticated binary message. Neither transport puts a grant in
 * a URL, event, log, or separately exposed React state.
 */
export function useBrowserFrameStream(
  options: UseBrowserFrameStreamOptions,
): UseBrowserFrameStreamResult {
  const { client, workspaceId } = useEmbeddedBrowserInteraction(options);
  const pageLive = usePageLiveActivity();
  const enabled = (options.enabled ?? true) && pageLive;
  const [nonce, setNonce] = useState(0);
  const [result, setResult] = useState<Omit<UseBrowserFrameStreamResult, "reconnect">>({
    state: "idle",
    frame: null,
    attachment: null,
    error: null,
    failure: null,
  });
  const latestRef = useRef<{ key: string; sequence: number }>({
    key: "",
    sequence: -1,
  });
  const factoryRef = useRef(options.webSocketFactory);
  const streamRef = useRef(options.stream);
  factoryRef.current = options.webSocketFactory;
  streamRef.current = options.stream;

  const reconnect = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    const browserSessionId = options.browserSessionId;
    const targetId = options.targetId;
    if (!enabled || !browserSessionId || !targetId || typeof window === "undefined") {
      setResult({ state: "idle", frame: null, attachment: null, error: null, failure: null });
      return;
    }

    // Never render or target input against a frame from the previously selected
    // resource while its replacement attachment is negotiating.
    latestRef.current = { key: "", sequence: -1 };
    setResult({
      state: "attaching",
      frame: null,
      attachment: null,
      error: null,
      failure: null,
    });

    let disposed = false;
    let socket: BrowserFrameWebSocket | null = null;
    let socketHandlers: {
      open: () => void;
      message: (event: MessageEvent) => void;
      error: () => void;
      close: () => void;
    } | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    let controllerGeneration: string | null = null;
    let activeAttachment: BrowserSessionAttachment | null = null;
    let activeStream: BrowserSessionAttachment["stream"] | null = null;
    let attachmentExpiresAt = 0;
    let lastRelaySequence: string | null = null;
    let relayAccepted = false;
    let pendingFrame: { bytes: Uint8Array; source: BrowserFrameWebSocket } | null = null;
    let decodingFrame = false;
    const attachmentAbort = new AbortController();

    const clearStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = null;
    };

    const clearSocket = (terminateProducer = false) => {
      clearStallTimer();
      if (!socket) return;
      const current = socket;
      const handlers = socketHandlers;
      if (terminateProducer && activeStream?.kind === "relay" && socket.readyState === 1) {
        try {
          socket.send(
            relayDatagram(
              RELAY_TAG_CLOSE,
              encodeStreamClose({
                channelId: activeStream.channel.channelId,
                reason: STREAM_CLOSE_REASON_NORMAL,
                message: "viewer detached",
              }),
            ),
          );
        } catch {
          // OPEN can race a transport close. Local teardown must still finish.
        }
      }
      if (handlers) {
        current.removeEventListener("open", handlers.open);
        current.removeEventListener("message", handlers.message);
        current.removeEventListener("error", handlers.error);
        current.removeEventListener("close", handlers.close);
      }
      if (current.readyState === 0 || current.readyState === 1) {
        current.close(1000, "viewer detached");
      }
      socket = null;
      socketHandlers = null;
      pendingFrame = null;
    };

    const retryNow = () => {
      if (disposed || !reconnectTimer) return;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      connectSocket();
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer) return;
      const delay = browserFrameReconnectDelayMs(failures);
      failures += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectSocket();
      }, delay);
    };

    const fail = (cause: unknown, kind: BrowserFrameStreamFailureKind) => {
      if (disposed) return;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      const retrying = kind !== "refused" && kind !== "lost";
      clearSocket(kind === "stalled");
      const attempts = failures + 1;
      if (retrying) scheduleReconnect();
      else failures += 1;
      setResult((current) => ({
        ...current,
        state: retrying ? "reconnecting" : "error",
        error,
        failure: { kind, attempts, retrying, reference: failureReference(cause) },
      }));
    };

    // A socket that stays open but stops sending frames would otherwise leave
    // the last picture on screen as if it were live. Open a new stream.
    const watchForFrames = (source: BrowserFrameWebSocket) => {
      clearStallTimer();
      stallTimer = setTimeout(() => {
        stallTimer = null;
        if (disposed || source !== socket) return;
        fail(new Error("browser frame stream stopped sending frames"), "stalled");
      }, BROWSER_FRAME_STALL_MS);
    };

    const onOpen = (source: BrowserFrameWebSocket) => {
      if (disposed || source !== socket) return;
      watchForFrames(source);
      if (activeStream?.kind === "relay") {
        const body = encodeStreamOpen({
          channel: {
            ...activeStream.channel,
            kind: STREAM_KIND_BROWSER,
          },
          token: activeStream.token,
          role: STREAM_ROLE_CLIENT,
          resumeFromSeq:
            lastRelaySequence === null ? "0" : (BigInt(lastRelaySequence) + 1n).toString(),
        });
        try {
          source.send(relayDatagram(RELAY_TAG_OPEN, body));
        } catch (error) {
          fail(error, "unreachable");
        }
        return;
      }
      // While retrying, the failure stays until a picture proves the view is back.
      setResult((current) =>
        current.failure ? current : { ...current, state: "live", error: null },
      );
    };

    const drainLatestFrame = async () => {
      if (decodingFrame) return;
      decodingFrame = true;
      try {
        while (pendingFrame) {
          if (disposed) break;
          const pending = pendingFrame;
          pendingFrame = null;
          const { bytes, source } = pending;
          const frame = decodeBrowserFrameMessage(bytes);
          if (disposed || source !== socket) continue;
          if (frame.browserSessionId !== browserSessionId || frame.targetId !== targetId) {
            throw new InvalidBrowserFrameError("browser frame belongs to another resource");
          }
          if (!controllerGeneration || frame.controllerGeneration !== controllerGeneration) {
            throw new InvalidBrowserFrameError("browser frame belongs to a stale controller");
          }
          watchForFrames(source);
          const key = `${browserSessionId}:${targetId}:${frame.controllerGeneration}:${frame.targetGeneration}:${frame.documentGeneration}`;
          if (latestRef.current.key === key && frame.sequence <= latestRef.current.sequence)
            continue;
          latestRef.current = { key, sequence: frame.sequence };
          failures = 0;
          setResult((current) => ({
            ...current,
            state: "live",
            frame,
            error: null,
            failure: null,
          }));
        }
      } catch (cause) {
        // A picture of another resource or controller means this attachment is
        // stale: drop it so the next attempt asks for a fresh one.
        if (cause instanceof InvalidBrowserFrameError) forgetAttachment();
        fail(cause, cause instanceof InvalidBrowserFrameError ? "invalid" : "unreachable");
      } finally {
        decodingFrame = false;
        if (!disposed && pendingFrame) void drainLatestFrame();
      }
    };

    const onMessage = (source: BrowserFrameWebSocket, event: MessageEvent) => {
      void (async () => {
        try {
          const bytes = await messageBytes(event.data);
          if (disposed || source !== socket) return;
          let frameBytes = bytes;
          if (activeStream?.kind === "relay") {
            if (bytes.length < 1) throw new Error("browser relay returned an empty message");
            const tag = bytes[0];
            const body = bytes.subarray(1);
            if (tag === RELAY_TAG_OPEN_ACK) {
              const ack = decodeStreamOpenAck(body);
              if (!ack.accepted) {
                // The grant may have expired or the producer moved; a fresh
                // attachment carries a new one.
                forgetAttachment();
                fail(new Error("browser stream was rejected by the relay"), "unreachable");
                return;
              }
              relayAccepted = true;
              return;
            }
            if (tag === RELAY_TAG_CLOSE) {
              // The producer closed its side (its machine restarted it, or the
              // browser is going away). A new attachment opens a new producer;
              // a browser that really ended stops the stream from its lifecycle.
              forgetAttachment();
              fail(new Error("browser frame source ended"), "ended");
              return;
            }
            if (tag !== RELAY_TAG_FRAME || !relayAccepted) return;
            const relayFrame = decodeStreamFrame(body);
            lastRelaySequence = relayFrame.seq;
            frameBytes = relayFrame.data;
          }
          pendingFrame = { bytes: frameBytes, source };
          void drainLatestFrame();
        } catch (cause) {
          fail(cause, "unreachable");
        }
      })();
    };

    const onError = (source: BrowserFrameWebSocket) => {
      if (source !== socket) return;
      fail(new Error("browser frame socket failed"), "unreachable");
    };

    const onClose = (source: BrowserFrameWebSocket) => {
      if (disposed || source !== socket) return;
      fail(new Error("browser frame socket closed"), "unreachable");
    };

    const forgetAttachment = () => {
      activeAttachment = null;
      activeStream = null;
      attachmentExpiresAt = 0;
      lastRelaySequence = null;
      relayAccepted = false;
    };

    const connectSocket = () => {
      if (disposed) return;
      clearSocket();
      if (!activeAttachment || !activeStream || attachmentExpiresAt <= Date.now() + 1_000) {
        void attach();
        return;
      }
      relayAccepted = false;
      setResult((current) =>
        current.failure ? current : { ...current, state: "connecting", error: null },
      );
      const createSocket =
        factoryRef.current ?? ((url: string, protocols: string[]) => new WebSocket(url, protocols));
      const openedSocket = createSocket(
        activeStream.kind === "relay"
          ? activeStream.url
          : browserFrameSocketUrl(activeAttachment, streamRef.current),
        activeStream.kind === "direct_websocket" ? [...activeStream.protocols] : [],
      );
      // Frame sequence numbers belong to the producer behind this socket, not
      // to the target document. A refreshed attachment can restart at one
      // without changing any target or document generation.
      latestRef.current = { key: "", sequence: -1 };
      socket = openedSocket;
      socketHandlers = {
        open: () => onOpen(openedSocket),
        message: (event) => onMessage(openedSocket, event),
        error: () => onError(openedSocket),
        close: () => onClose(openedSocket),
      };
      openedSocket.binaryType = "arraybuffer";
      openedSocket.addEventListener("open", socketHandlers.open);
      openedSocket.addEventListener("message", socketHandlers.message);
      openedSocket.addEventListener("error", socketHandlers.error);
      openedSocket.addEventListener("close", socketHandlers.close);
    };

    const attach = async () => {
      if (disposed) return;
      clearSocket();
      if (expiryTimer) clearTimeout(expiryTimer);
      // While retrying, keep the failure visible until a picture proves the
      // view is back, so the state does not flicker on every attempt.
      setResult((current) =>
        current.failure
          ? current
          : {
              ...current,
              state: current.attachment ? "reconnecting" : "attaching",
              error: null,
            },
      );
      try {
        const attachment = await client.attachBrowserSession(
          workspaceId,
          browserSessionId,
          {
            targetId,
            expiresInSeconds: 120,
            ...(streamRef.current ? { stream: streamRef.current } : {}),
          },
          { signal: attachmentAbort.signal },
        );
        if (disposed) return;
        if (attachment.browserSessionId !== browserSessionId || attachment.targetId !== targetId) {
          throw new Error("browser attachment does not match the requested resource");
        }
        controllerGeneration = attachment.controllerGeneration;
        activeAttachment = attachment;
        activeStream = attachment.stream;
        attachmentExpiresAt = Date.parse(attachment.expiresAt);
        lastRelaySequence = null;
        relayAccepted = false;
        setResult((current) => ({
          ...current,
          state: current.failure ? current.state : "connecting",
          attachment: {
            browserSessionId: attachment.browserSessionId,
            controllerGeneration: attachment.controllerGeneration,
            targetId: attachment.targetId,
            expiresAt: attachment.expiresAt,
            ...(attachment.fencedInputBatches === true
              ? { fencedInputBatches: true as const }
              : {}),
            ...(attachment.focusedInputObservations === true
              ? { focusedInputObservations: true as const }
              : {}),
          },
        }));
        const refreshIn = Number.isFinite(attachmentExpiresAt)
          ? Math.max(1_000, attachmentExpiresAt - Date.now() - 5_000)
          : 60_000;
        expiryTimer = setTimeout(() => {
          if (disposed) return;
          clearSocket(true);
          forgetAttachment();
          void attach();
        }, refreshIn);
        connectSocket();
      } catch (cause) {
        if (attachmentAbort.signal.aborted || disposed) return;
        fail(cause, attachFailureKind(cause));
      }
    };

    // Coming back online is the moment a waiting attempt can succeed.
    const online = () => retryNow();
    window.addEventListener("online", online);
    void attach();
    return () => {
      disposed = true;
      window.removeEventListener("online", online);
      attachmentAbort.abort();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      clearSocket(true);
    };
  }, [client, enabled, nonce, options.browserSessionId, options.targetId, workspaceId]);

  return { ...result, reconnect };
}

function relayDatagram(tag: number, body: Uint8Array): ArrayBuffer {
  const message = new Uint8Array(body.length + 1);
  message[0] = tag;
  message.set(body, 1);
  return message.buffer as ArrayBuffer;
}

async function messageBytes(value: unknown): Promise<Uint8Array> {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return new Uint8Array(await value.arrayBuffer());
  }
  throw new Error("browser frame stream returned a non-binary message");
}

class InvalidBrowserFrameError extends Error {}

/** A refusal (a 4xx other than a timeout or rate limit) will be refused again. */
function attachFailureKind(cause: unknown): BrowserFrameStreamFailureKind {
  if (isPlacementGenerationLossError(cause)) return "lost";
  const status = (cause as { status?: unknown } | null)?.status;
  if (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  ) {
    return "refused";
  }
  return "unreachable";
}

function failureReference(cause: unknown): string | null {
  const reference = (cause as { correlationId?: unknown } | null)?.correlationId;
  return typeof reference === "string" && reference ? reference : null;
}

function isPlacementGenerationLossError(cause: unknown): boolean {
  const message = errorMessage(cause);
  return /placement instance changed|controller authority changed/i.test(message);
}
