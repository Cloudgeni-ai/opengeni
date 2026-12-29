type AppendType = "session.commentary.append" | "session.thinking.append";

/** Sends of one append, the first included, before its refusal is final. */
const MAX_ATTEMPTS = 3;
/** Pause before a refused append is sent again, per attempt. */
const RETRY_DELAY_MS = 1_000;
/**
 * An append neither accepted nor refused for this long counts as accepted, once
 * the session is known to run.
 */
const ACKNOWLEDGMENT_WAIT_MS = 30_000;

/**
 * The person counts as speaking until their words have stopped for this long.
 * The words come in pieces; within continued speech, also between two
 * sentences, up to 1.1 seconds apart.
 */
const SPEECH_PAUSE_MS = 1_500;
/**
 * The longest an answer waits for the person to finish. Then it is sent anyway,
 * so a long monologue or a talking radio cannot hold it for good.
 */
const SPEECH_HOLD_MAX_MS = 15_000;

type Append = {
  /** Of the latest send, so a late reply to an earlier one cannot count for it. */
  eventId: string;
  type: AppendType;
  content: string;
  delegationId: string | null;
  addedAt: number;
  state: "waiting" | "sent" | "accepted" | "refused";
  attempts: number;
  sentAt: number;
  retryAt: number;
  /** When it first waited for the person to finish speaking. */
  heldSince: number | null;
  /** Accepted by an acknowledgment that did not say which append it was for. */
  acceptedByOrder: boolean;
  /** An unattributed error came while this was open; only an acknowledgment settles it. */
  doubted: boolean;
};

/**
 * `pending`: held back, or not answered by the provider yet.
 * `accepted`: the provider took it. `refused`: it will not be sent again here.
 * `kept`: none of it went out, and it stays here for the next connection.
 */
export type RealtimeContextDelivery = "pending" | "accepted" | "refused" | "kept";

/** A provider channel that knows what became of the context sent through it. */
export interface RealtimeContextDeliveryChannel {
  /** How many context messages this channel has taken so far. */
  contextMark(): number;
  /** What became of the messages taken between two marks. */
  contextDelivery(from: number, to: number): RealtimeContextDelivery;
  /**
   * While `true`, what has not gone out yet stays here: a successor is about to
   * take over and is sent it. `false` when there will be no successor.
   */
  keepForSuccessor(keep: boolean): void;
}

/**
 * Hands context to a GPT-Live session, in order.
 *
 * The provider answers each append with `.appended` or with an error. OpenAI
 * names the append in both; Azure names it in errors only, so an
 * acknowledgment without a name goes to the oldest open append of its type. A
 * refused append is sent again a limited number of times. While the session is
 * on standby its timeline stands still, so appends wait until it resumes. A
 * session can also start on standby without saying so; it then takes appends but
 * answers none before the first wake.
 *
 * Commentary is what the voice says aloud. The model starts on it at once, also
 * while the person is talking, so it waits for a pause in their speech. While
 * the voice is muted because they asked it to be quiet, it waits for that too.
 */
export class GptLiveContextOutbox implements RealtimeContextDeliveryChannel {
  private readonly appends: Append[] = [];
  private paused = false;
  /** The provider gave a sign that the session's timeline runs. */
  private started = false;
  private stopped = false;
  private keeping = false;
  private holdingCommentary = false;
  /** When the person's latest words arrived, or null before the first. */
  private heardAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly transmit: (message: Record<string, unknown>) => void) {}

  /** Throws when the append could not be sent; it is then not taken. */
  add(type: AppendType, content: string, delegationId: string | null): void {
    const append: Append = {
      eventId: "",
      type,
      content,
      delegationId,
      addedAt: Date.now(),
      state: "waiting",
      attempts: 0,
      sentAt: 0,
      retryAt: 0,
      heldSince: null,
      acceptedByOrder: false,
      doubted: false,
    };
    const held =
      this.paused ||
      this.keeping ||
      this.heldBack(append) ||
      this.appends.some((earlier) => earlier.state === "waiting");
    const speechWait = this.speechWait(append);
    if (!held && speechWait <= 0) this.sendNow(append);
    this.appends.push(append);
    if (!held && speechWait > 0) this.sendWaiting();
  }

  contextMark(): number {
    return this.appends.length;
  }

  contextDelivery(from: number, to: number): RealtimeContextDelivery {
    const appends = this.appends.slice(from, to);
    if (this.keeping && appends.length > 0 && appends.every((append) => append.attempts === 0)) {
      return "kept";
    }
    let delivery: RealtimeContextDelivery = "accepted";
    for (const append of appends) {
      if (append.state === "accepted" || this.assumedAccepted(append)) continue;
      if (append.state !== "refused") return "pending";
      delivery = "refused";
    }
    return delivery;
  }

  keepForSuccessor(keep: boolean): void {
    this.keeping = keep;
    this.sendWaiting();
  }

  /** While `true`, nothing new is given to the voice to say, nor what follows it. */
  holdCommentary(hold: boolean): void {
    this.holdingCommentary = hold;
    this.sendWaiting();
  }

  /** Since when the oldest commentary that has not gone out has waited, or null. */
  commentaryWaitingSince(): number | null {
    const waiting = this.appends.find(
      (append) => append.type === "session.commentary.append" && append.state === "waiting",
    );
    return waiting?.addedAt ?? null;
  }

  pause(): void {
    this.paused = true;
    this.clearTimer();
  }

  resume(): void {
    this.paused = false;
    // Only the person's voice wakes a session, and their words follow later.
    this.personSpeaks();
    this.started = true;
    this.restartWaits();
    this.sendWaiting();
  }

  /** The person is speaking: their words arrived just now. */
  personSpeaks(): void {
    this.heardAt = Date.now();
  }

  /** Speech, a delegation or an acknowledgment shows that the timeline runs. */
  timelineRuns(): void {
    if (this.started) return;
    this.started = true;
    this.restartWaits();
  }

  acknowledged(type: string, clientEventId: string | null): void {
    this.timelineRuns();
    const append =
      clientEventId === null
        ? this.appends.find((open) => open.state === "sent" && `${open.type}ed` === type)
        : this.find(clientEventId);
    if (append?.state !== "sent") return;
    append.state = "accepted";
    append.acceptedByOrder = clientEventId === null;
  }

  /**
   * An error arrived. Returns whether it only concerns an append that is
   * handled here, so nobody else needs to hear of it.
   */
  failed(clientEventId: string | null): boolean {
    if (clientEventId === null) {
      for (const append of this.appends) if (append.state === "sent") append.doubted = true;
      return false;
    }
    const append = this.find(clientEventId);
    if (!append || (append.state !== "sent" && append.state !== "accepted")) return false;
    if (append.state === "accepted" && append.acceptedByOrder) {
      // That acknowledgment was for a later append.
      const next = this.appends.find((open) => open.state === "sent" && open.type === append.type);
      if (next) {
        next.state = "accepted";
        next.acceptedByOrder = true;
      }
    }
    append.acceptedByOrder = false;
    // Closing refuses whatever is still open. That is no fault of the call,
    // and the next connection is sent it.
    if (this.stopped) {
      append.state = "waiting";
      return true;
    }
    if (append.attempts >= MAX_ATTEMPTS) {
      append.state = "refused";
      return false;
    }
    append.state = "waiting";
    append.retryAt = Date.now() + RETRY_DELAY_MS * append.attempts;
    this.sendWaiting();
    return true;
  }

  /** Nothing more is sent. What is still open stays undelivered. */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  /** The provider can only answer while its timeline runs. */
  private restartWaits(): void {
    const now = Date.now();
    for (const append of this.appends) if (append.state === "sent") append.sentAt = now;
  }

  private find(eventId: string): Append | undefined {
    return this.appends.find((append) => append.eventId === eventId);
  }

  private heldBack(append: Append): boolean {
    return this.holdingCommentary && append.type === "session.commentary.append";
  }

  /** How long this append still waits for the person to finish speaking. */
  private speechWait(append: Append): number {
    if (append.type !== "session.commentary.append" || this.heardAt === null) return 0;
    const now = Date.now();
    const pause = this.heardAt + SPEECH_PAUSE_MS - now;
    if (pause <= 0) return 0;
    append.heldSince ??= now;
    return Math.min(pause, append.heldSince + SPEECH_HOLD_MAX_MS - now);
  }

  private assumedAccepted(append: Append): boolean {
    return (
      append.state === "sent" &&
      !append.doubted &&
      this.started &&
      !this.paused &&
      !this.stopped &&
      Date.now() - append.sentAt >= ACKNOWLEDGMENT_WAIT_MS
    );
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private sendNow(append: Append): void {
    const eventId = `context_${crypto.randomUUID()}`;
    this.transmit({
      type: append.type,
      event_id: eventId,
      content: append.content,
      // A delegation the provider does not know is refused every time, so the
      // last attempt goes out as general context.
      delegation_id: append.attempts === MAX_ATTEMPTS - 1 ? null : append.delegationId,
    });
    append.eventId = eventId;
    append.state = "sent";
    append.attempts += 1;
    append.sentAt = Date.now();
    append.doubted = false;
  }

  /**
   * Sends what waits, oldest first. A pending retry, or an answer waiting for
   * the person to finish, holds back what follows.
   */
  private sendWaiting(): void {
    this.clearTimer();
    if (this.paused || this.stopped) return;
    for (const append of this.appends) {
      if (append.state !== "waiting" || (this.keeping && append.attempts === 0)) continue;
      if (this.heldBack(append)) return;
      let delay = Math.max(append.retryAt - Date.now(), this.speechWait(append));
      if (delay <= 0) {
        try {
          this.sendNow(append);
          continue;
        } catch {
          // The channel did not take it; try again unless it is stopped first.
          delay = RETRY_DELAY_MS;
        }
      }
      this.timer = setTimeout(() => this.sendWaiting(), delay);
      return;
    }
  }
}
