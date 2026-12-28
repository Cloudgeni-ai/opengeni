/** How long the person may speak before a missing end of speech is assumed. */
const PERSON_SPEAKING_MAX_MS = 30_000;
/** How long the provider gets to start its own reply once the person stops speaking. */
const TURN_REPLY_WAIT_MS = 3_000;
/**
 * How long a running response may send nothing, counted from the end of its
 * sound, before a missing end is assumed.
 */
const RESPONSE_QUIET_MAX_MS = 15_000;
/** How long the provider gets to start a response this client requested. */
const REQUEST_START_WAIT_MS = 10_000;
/** Pause before asking again after a requested response failed, per attempt. */
const RETRY_DELAY_MS = 1_000;
/**
 * A request this old when the person stops speaking was dropped without a
 * refusal; the next response is the provider's reply to them.
 */
const DROPPED_REQUEST_AGE_MS = 1_000;
/** Requests in a row without a completed response before waiting for a new event. */
const MAX_ATTEMPTS = 3;

type RunningResponse = {
  /** Started by this client's request. */
  requested: boolean;
  /** Its completion settles what is owed. */
  settles: boolean;
  spoke: boolean;
  /** The person spoke over its audio. */
  cut: boolean;
  /** Silent for too long to wait for, though its end still counts if it comes. */
  overdue: boolean;
};

/**
 * Decides when the client may ask a voice provider for a response.
 *
 * A provider runs one response at a time, starts its own when the person stops
 * speaking, and refuses a request made while one runs. So there is at most one
 * request, however many answers wait, and it goes out when no response runs
 * and the person is not speaking. A refused, failed or interrupted request
 * stays owed; each wait has a limit, so an end that never arrives only delays
 * it.
 *
 * `nothing`: no response is owed.
 * `requested`: only a response this client requested settles it. Eleven
 * Realtime leaves client text unread in the responses it starts itself.
 * `any`: the model has read the context, so any later spoken response that
 * completes settles it, such as its reply to the person who interrupted.
 */
export class RealtimeResponseRequests {
  private owed: "nothing" | "requested" | "any" = "nothing";
  private readonly running = new Map<string, RunningResponse>();
  /** A request was refused for a response this client never saw start. */
  private unseenResponse = false;
  private lastActivityAt = 0;
  private speakingSince: number | null = null;
  private replyExpectedSince: number | null = null;
  private requestedAt: number | null = null;
  private retryAt = 0;
  private attempts = 0;
  /** The last requested response, whose audio can outlast it. */
  private answerId: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly options: {
      /** Whether context waits to be sent with the next request. */
      waiting(): boolean;
      /** Sends the waiting context, if any, and one response request. */
      request(): void;
      /**
       * When the received sound ends or ended, or 0 when none is played. A
       * provider can send a long reply within seconds and end the response only
       * when it has been played.
       */
      soundEndsAt(): number;
    },
  ) {}

  /** Whether an answer is not spoken yet, sent or not. */
  pending(): boolean {
    return this.owed !== "nothing" || this.options.waiting();
  }

  /** New context waits for a response. */
  contextWaiting(): void {
    this.attempts = 0;
    this.advance();
  }

  /** The model already has the context; a response the provider starts will do. */
  owe(): void {
    if (this.owed === "nothing") this.owed = "any";
    this.advance();
  }

  /** `cutResponseIds`: responses whose audio the person's speech stopped. */
  speechStarted(cutResponseIds: readonly (string | null)[]): void {
    this.speakingSince = Date.now();
    this.replyExpectedSince = null;
    this.attempts = 0;
    for (const id of cutResponseIds) {
      if (id === null) continue;
      const response = this.running.get(id);
      if (response) response.cut = true;
      if (id === this.answerId && this.owed === "nothing") this.owed = "any";
    }
    this.advance();
  }

  speechStopped(): void {
    if (this.speakingSince === null) return;
    const now = Date.now();
    this.speakingSince = null;
    this.replyExpectedSince = now;
    if (this.requestedAt !== null && now - this.requestedAt >= DROPPED_REQUEST_AGE_MS) {
      this.requestedAt = null;
    }
    this.advance();
  }

  responseStarted(id: string): void {
    const requested = this.requestedAt !== null;
    this.requestedAt = null;
    this.replyExpectedSince = null;
    this.lastActivityAt = Date.now();
    if (requested) this.answerId = id;
    this.running.set(id, {
      requested,
      settles: requested || this.owed === "any",
      spoke: false,
      cut: false,
      overdue: false,
    });
    this.advance();
  }

  /** Any event of a response; `spoke` when it carries speech. */
  responseActivity(id: string | null, spoke: boolean): void {
    this.lastActivityAt = Date.now();
    const response = id === null ? undefined : this.running.get(id);
    if (!response) return;
    response.overdue = false;
    if (spoke) response.spoke = true;
  }

  responseEnded(endedId: string | null, status: string | null): void {
    const id = endedId ?? (this.running.size === 1 ? [...this.running.keys()][0]! : null);
    const response = id === null ? undefined : this.running.get(id);
    if (id === null) this.running.clear();
    else this.running.delete(id);
    const unseen = this.unseenResponse;
    this.unseenResponse = false;
    const completed = status !== "cancelled" && status !== "canceled" && status !== "failed";
    if (response?.requested && !(completed && !response.cut)) {
      // The model has read the context; what it said was not heard to the end.
      if (this.owed !== "nothing") this.owed = "any";
      if (status === "failed") this.retryAt = Date.now() + RETRY_DELAY_MS * this.attempts;
    } else if (response?.settles && (response.requested || response.spoke) && completed) {
      if (!response.cut) {
        this.owed = "nothing";
        this.attempts = 0;
      }
    } else if (response ? !response.requested : unseen) {
      // An end that matches nothing must not renew the attempts: it could be
      // that of a requested response, and the answer would be asked for again
      // without end.
      this.attempts = 0;
    }
    this.advance();
  }

  /** The provider refused the request because another response is running. */
  requestRefused(): void {
    if (this.requestedAt !== null) {
      this.requestedAt = null;
      if (!this.responseRunning()) this.unseenResponse = true;
    } else {
      // The response taken for the requested one was the provider's own.
      for (const response of this.running.values()) {
        if (response.requested) response.requested = response.settles = false;
      }
      this.answerId = null;
    }
    this.owed = "requested";
    this.lastActivityAt = Date.now();
    this.advance();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Requests a response, or waits for what stands in its way. */
  private advance(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || !this.pending()) return;
    const now = Date.now();
    const until = this.blockedUntil(now);
    if (until !== null) {
      this.timer = setTimeout(() => this.advance(), until - now);
      return;
    }
    if (this.attempts >= MAX_ATTEMPTS) return;
    this.attempts += 1;
    this.owed = "requested";
    this.requestedAt = now;
    this.options.request();
    this.advance();
  }

  private responseRunning(): boolean {
    return [...this.running.values()].some((response) => !response.overdue);
  }

  /** When the current obstacle is given up on, or null when there is none. */
  private blockedUntil(now: number): number | null {
    if (this.speakingSince !== null) {
      const until = this.speakingSince + PERSON_SPEAKING_MAX_MS;
      if (until > now) return until;
      this.speakingSince = null;
    }
    if (this.responseRunning() || this.unseenResponse) {
      const until =
        Math.max(this.lastActivityAt, this.options.soundEndsAt()) + RESPONSE_QUIET_MAX_MS;
      if (until > now) return until;
      for (const response of this.running.values()) response.overdue = true;
      this.unseenResponse = false;
    }
    if (this.replyExpectedSince !== null) {
      const until = this.replyExpectedSince + TURN_REPLY_WAIT_MS;
      if (until > now) return until;
      this.replyExpectedSince = null;
    }
    if (this.requestedAt !== null) {
      const until = this.requestedAt + REQUEST_START_WAIT_MS;
      if (until > now) return until;
      this.requestedAt = null;
    }
    return this.retryAt > now ? this.retryAt : null;
  }
}
