import type {
  PrepareSessionRealtimeConnectionRequest,
  PrepareSessionRealtimeConnectionResponse,
} from "./types";

/** A connection prepared in advance for one offer: start the call with exactly this SDP. */
export type RealtimeConnectionTicket = { ticket: string; sdp: string };

export type RealtimeConnectionTicketHolder = {
  /**
   * The ticket to start with, waiting up to `waitMs` for a request still in
   * flight. Null when none is ready or it is about to expire: the call then
   * negotiates as usual.
   */
  take(waitMs: number): Promise<RealtimeConnectionTicket | null>;
  /**
   * Refresh now, because what the call would start with changed (the
   * conversation, instructions or voice settings): the server prepares the
   * connection again with the current session. A refresh already in flight
   * is followed by one more.
   */
  refresh(): void;
  /** Stop refreshing and drop the ticket. The unused connection expires on its own. */
  stop(): void;
};

/** Refresh this long before expiry; a ticket closer to expiry is not used. */
const REFRESH_BEFORE_EXPIRY_MS = 60_000;
const MIN_REMAINING_MS = 30_000;
const MIN_REFRESH_DELAY_MS = 5_000;
/** Longest wait for the offer's ICE candidates before preparing anyway. */
const ICE_GATHERING_WAIT_MS = 2_000;

/**
 * Prepare a provider connection for a prepared offer (OpenAI Instant
 * Connect) and keep it fresh until the call starts or preparation ends.
 * Best effort: any failure leaves no ticket, and the call negotiates when it
 * starts, as without Instant Connect.
 */
export function holdRealtimeConnectionTicket(options: {
  peerConnection: RTCPeerConnection;
  offer: { sdp: string; dataChannelId?: number | undefined };
  model: PrepareSessionRealtimeConnectionRequest["model"];
  prepare(
    request: PrepareSessionRealtimeConnectionRequest,
    requestOptions: { signal: AbortSignal },
  ): Promise<PrepareSessionRealtimeConnectionResponse>;
  now?: (() => number) | undefined;
  setTimeout?: ((callback: () => void, delayMs: number) => unknown) | undefined;
  clearTimeout?: ((handle: unknown) => void) | undefined;
}): RealtimeConnectionTicketHolder {
  const now = options.now ?? (() => Date.now());
  const schedule = options.setTimeout ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancel =
    options.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const abort = new AbortController();
  let stopped = false;
  let current: { ticket: string; sdp: string; expiresAt: number } | null = null;
  let inFlight: Promise<void> | null = null;
  let timer: unknown = null;
  let sdp: string | null = null;
  // A refresh was asked for while another was in flight.
  let again = false;

  const request = async (): Promise<void> => {
    if (stopped) return;
    try {
      sdp ??= await gatheredOffer(options.peerConnection, options.offer.sdp, schedule, cancel);
      if (stopped) return;
      const response = await options.prepare(
        {
          model: options.model,
          sdp,
          ...(options.offer.dataChannelId === undefined
            ? {}
            : { dataChannelId: options.offer.dataChannelId }),
          ...(current ? { ticket: current.ticket } : {}),
        },
        { signal: abort.signal },
      );
      const expiresAt = Date.parse(response.expiresAt);
      if (stopped || !response.ticket || !Number.isFinite(expiresAt)) return;
      current = { ticket: response.ticket, sdp, expiresAt };
      const delay = Math.max(MIN_REFRESH_DELAY_MS, expiresAt - REFRESH_BEFORE_EXPIRY_MS - now());
      timer = schedule(() => {
        timer = null;
        void run();
      }, delay);
    } catch {
      // A route or server without Instant Connect, or a provider refusal:
      // keep what we have (it expires on its own) and negotiate at start.
    }
  };
  const run = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    const task = request().finally(() => {
      if (inFlight === task) inFlight = null;
      if (again && !stopped) {
        again = false;
        if (timer !== null) cancel(timer);
        timer = null;
        void run();
      }
    });
    inFlight = task;
    return task;
  };
  void run();

  return {
    async take(waitMs) {
      const pending = inFlight;
      if (pending && !stopped) {
        let handle: unknown = null;
        await Promise.race([
          pending,
          new Promise<void>((resolve) => {
            handle = schedule(resolve, waitMs);
          }),
        ]);
        if (handle !== null) cancel(handle);
      }
      if (stopped || !current || current.expiresAt - now() <= MIN_REMAINING_MS) return null;
      return { ticket: current.ticket, sdp: current.sdp };
    },
    refresh() {
      if (stopped) return;
      if (inFlight) {
        again = true;
        return;
      }
      if (timer !== null) cancel(timer);
      timer = null;
      void run();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) cancel(timer);
      timer = null;
      current = null;
      abort.abort();
    },
  };
}

/**
 * The offer once its ICE candidates are gathered (bounded), as OpenAI's
 * Instant Connect guide asks: preparing happens before the caller starts, so
 * the wait costs nothing at start. The call must then start with this same SDP.
 */
async function gatheredOffer(
  peerConnection: RTCPeerConnection,
  fallback: string,
  schedule: (callback: () => void, delayMs: number) => unknown,
  cancel: (handle: unknown) => void,
): Promise<string> {
  if (peerConnection.iceGatheringState !== "complete") {
    await new Promise<void>((resolve) => {
      let handle: unknown = null;
      const done = (): void => {
        if (peerConnection.iceGatheringState !== "complete" && handle !== null) return;
        peerConnection.removeEventListener?.("icegatheringstatechange", done);
        if (handle !== null) cancel(handle);
        resolve();
      };
      peerConnection.addEventListener?.("icegatheringstatechange", done);
      handle = schedule(() => {
        handle = null;
        done();
      }, ICE_GATHERING_WAIT_MS);
    });
  }
  return peerConnection.localDescription?.sdp || fallback;
}
