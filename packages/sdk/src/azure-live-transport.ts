import { startCodexRealtimeWebrtc, type StartCodexRealtimeWebrtcOptions } from "./codex-realtime";
import type { RealtimeControllerTransportStarter } from "./codex-realtime-controller";
import { ChannelEventTarget } from "./dom-compat";
import {
  GptLiveContextOutbox,
  type RealtimeContextDelivery,
  type RealtimeContextDeliveryChannel,
} from "./gpt-live-context-outbox";
import type { SpokenStopVoice } from "./realtime-spoken-stop";
import type { CodexRealtimeWebrtcResponse } from "./types";

type Envelope = Record<string, unknown>;
const MAX_FRAGMENT_BYTES = 64_000;

/**
 * How long a delegation the caller has said nothing for waits for their
 * words. GPT-Live delegations carry no task text, and the caller's input
 * transcript can trail the delegation that acts on it. Each new fragment of
 * the caller's speech extends the wait to `settleMs` after it, up to `maxMs`
 * after the delegation arrived.
 */
export type AzureLiveDelegationHold = {
  initialMs: number;
  settleMs: number;
  maxMs: number;
};
const DEFAULT_DELEGATION_HOLD: AzureLiveDelegationHold = {
  initialMs: 1_000,
  settleMs: 700,
  maxMs: 3_000,
};

/**
 * What the voice model is told when the caller starts or stops sharing video,
 * so it tells the live view apart from earlier frames. Sent as a new
 * instruction; nothing sent before changes.
 */
const VIDEO_SHARE_INSTRUCTIONS = {
  camera:
    "The caller is now sharing their camera. Use the newest frames for what is visible now. Don't announce this change.",
  screen:
    "The caller is now sharing their screen. Use the newest frames for what is visible now. Don't announce this change.",
  none: "The caller stopped sharing video. Treat earlier images as history; if asked what is visible now, say you have no live view. Don't announce this change.",
} as const;

/** The most recent speech wins when the user talks for a long time between delegations. */
function takeUtf8Tail(text: string, maxBytes = MAX_FRAGMENT_BYTES): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxBytes) return text;
  let tail = text.slice(-maxBytes);
  while (encoder.encode(tail).byteLength > maxBytes) tail = tail.slice(1);
  return tail;
}

/**
 * The GPT-Live (`/v1/live/sessions`) data channel, on the OpenAI API or Azure:
 * timed transcript fragments, not provider-finalized turns.
 */
export class AzureLiveDataChannel
  extends ChannelEventTarget
  implements RealtimeContextDeliveryChannel
{
  private pending: {
    role: "user" | "assistant";
    text: string;
    startMs: number;
    endMs: number;
  } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ordinal = 0;
  private readonly prefix = crypto.randomUUID();
  private closed = false;
  private closeSent = false;
  private providerClosed = false;
  private closeReported = false;
  private readonly delegations = new Set<string>();
  // Azure delegations carry no content, so the user's words since the previous
  // delegation become the delegation input.
  private userSinceDelegation = "";
  // A delegation that arrived before any of the caller's words, waiting for
  // their transcript to catch up.
  private heldDelegation: {
    id: string;
    offsetMs: unknown;
    deadline: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private draining: Promise<void> | null = null;
  private finishDrain: ((error?: Error) => void) | null = null;
  // Standby: the provider paused inference until the caller speaks again.
  private paused = false;
  private readonly context = new GptLiveContextOutbox((message) =>
    this.raw.send(JSON.stringify(message)),
  );
  private readonly wordListeners = new Set<Parameters<SpokenStopVoice["onWords"]>[0]>();
  // The share state the model was last told, and the one it should know.
  private announcedVideo: "camera" | "screen" | "none" = "none";
  private videoState: "camera" | "screen" | "none" = "none";
  private readonly onOpen = () => this.emit("open");
  private readonly onClose = () => {
    this.providerClosed = true;
    this.context.stop();
    this.releaseDelegation();
    this.flush();
    this.finishDrain?.();
    this.reportClose();
  };
  private readonly onError = () => this.emit("error");
  private readonly onMessage = (event: MessageEvent) => {
    if (typeof event.data !== "string" || event.data.length > 1_048_576) return;
    let value: unknown;
    try {
      value = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!value || typeof value !== "object") return;
    this.receive(value as Envelope);
  };
  constructor(
    private readonly raw: RTCDataChannel,
    private readonly drainTimeoutMs = 5_000,
    private readonly delegationHold: AzureLiveDelegationHold = DEFAULT_DELEGATION_HOLD,
  ) {
    super();
    raw.addEventListener("open", this.onOpen);
    raw.addEventListener("close", this.onClose);
    raw.addEventListener("error", this.onError);
    raw.addEventListener("message", this.onMessage);
  }
  get readyState(): RTCDataChannelState {
    return this.closed || this.providerClosed
      ? "closed"
      : this.closeSent
        ? "closing"
        : this.raw.readyState;
  }
  asRtcDataChannel(): RTCDataChannel {
    return this as unknown as RTCDataChannel;
  }
  private message(value: Envelope): void {
    if (!this.closed) this.emit("message", JSON.stringify(value));
  }
  private reportClose(): void {
    if (this.closeReported) return;
    this.closeReported = true;
    this.emit("close");
  }
  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const pending = this.pending;
    this.pending = null;
    if (!pending?.text) return;
    this.message({
      type: "transcript.segment",
      turn: {
        id: `${this.prefix}:${++this.ordinal}`,
        role: pending.role,
        transcript: pending.text,
      },
      start_ms: pending.startMs,
      end_ms: pending.endMs,
    });
  }
  private receive(value: Envelope): void {
    if (this.closed) return;
    if (
      value.type === "session.input_transcript.delta" ||
      value.type === "session.output_transcript.delta"
    ) {
      if (
        typeof value.delta !== "string" ||
        typeof value.start_ms !== "number" ||
        typeof value.end_ms !== "number"
      )
        return;
      this.context.timelineRuns();
      const role = value.type === "session.input_transcript.delta" ? "user" : "assistant";
      for (const listener of this.wordListeners) listener(role, value.delta);
      if (role === "user") {
        this.userSinceDelegation = takeUtf8Tail(this.userSinceDelegation + value.delta);
        if (value.delta.trim()) this.context.personSpeaks();
      }
      if (
        this.pending &&
        (this.pending.role !== role ||
          new TextEncoder().encode(this.pending.text + value.delta).byteLength > MAX_FRAGMENT_BYTES)
      )
        this.flush();
      if (new TextEncoder().encode(value.delta).byteLength > MAX_FRAGMENT_BYTES) {
        this.message({
          type: "error",
          error: { message: "Voice transcript fragment exceeded the supported size" },
        });
        return;
      }
      this.pending = {
        role,
        text: (this.pending?.text ?? "") + value.delta,
        startMs: this.pending?.startMs ?? value.start_ms,
        endMs: value.end_ms,
      };
      // Application grouping only: never present silence as a provider turn boundary.
      if (!this.timer) this.timer = setTimeout(() => this.flush(), 1_000);
      if (role === "user") this.extendDelegationHold();
      return;
    }
    if (value.type === "session.delegation.created") {
      this.context.timelineRuns();
      const delegation = value.delegation as Envelope | undefined;
      if (delegation?.target !== "client" || typeof delegation.id !== "string") return;
      if (this.heldDelegation?.id === delegation.id) return;
      this.delegations.add(delegation.id);
      // Words already heard belong to the delegation before this one.
      this.releaseDelegation();
      if (this.userSinceDelegation.trim()) {
        this.emitDelegation(delegation.id, value.offset_ms);
        return;
      }
      const now = Date.now();
      this.heldDelegation = {
        id: delegation.id,
        offsetMs: value.offset_ms,
        deadline: now + this.delegationHold.maxMs,
        timer: setTimeout(() => this.releaseDelegation(), this.delegationHold.initialMs),
      };
      return;
    }
    if (value.type === "session.closed") {
      this.providerClosed = true;
      this.context.stop();
      this.releaseDelegation();
      this.flush();
      this.finishDrain?.();
      // Ended by the provider itself: nobody is on this channel any more, even
      // if the channel stays open for a while.
      if (!this.closeSent) this.reportClose();
      return;
    }
    if (value.type === "session.paused") {
      this.paused = true;
      this.context.pause();
      return;
    }
    if (value.type === "session.resumed") {
      this.paused = false;
      // A change made during standby reaches the model once it listens again.
      this.sendVideoState();
      this.context.resume();
      return;
    }
    if (
      value.type === "session.commentary.appended" ||
      value.type === "session.thinking.appended"
    ) {
      this.context.acknowledged(
        value.type,
        typeof value.client_event_id === "string" ? value.client_event_id : null,
      );
      return;
    }
    if (value.type === "error") {
      const refused = (value.error as Envelope | null | undefined)?.client_event_id;
      if (this.context.failed(typeof refused === "string" ? refused : null)) return;
    }
    if (
      value.type === "session.started" ||
      value.type === "session.updated" ||
      value.type === "error"
    )
      this.message(value);
  }
  private emitDelegation(id: string, offsetMs: unknown): void {
    this.flush();
    const spoken = this.userSinceDelegation.trim();
    this.userSinceDelegation = "";
    this.message({
      type: "delegation.created",
      item: {
        id,
        type: "delegation",
        target: "client",
        content: spoken ? [{ type: "input_text", text: spoken }] : [],
      },
      offset_ms: offsetMs,
    });
  }
  private extendDelegationHold(): void {
    const held = this.heldDelegation;
    if (!held) return;
    clearTimeout(held.timer);
    const wait = Math.min(this.delegationHold.settleMs, held.deadline - Date.now());
    held.timer = setTimeout(() => this.releaseDelegation(), Math.max(0, wait));
  }
  private releaseDelegation(): void {
    const held = this.heldDelegation;
    if (!held) return;
    clearTimeout(held.timer);
    this.heldDelegation = null;
    this.emitDelegation(held.id, held.offsetMs);
  }
  send(payload: string): void {
    if (this.readyState !== "open") throw Error("Hosted voice channel is not open");
    const value = JSON.parse(payload) as Envelope;
    if (value.type !== "session.context.append" && value.type !== "delegation.context.append")
      throw Error("Unsupported hosted voice context event");
    const content = Array.isArray(value.content)
      ? value.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
      : "";
    // Existing bridge chunks are <=500 UTF-8 bytes, below Live's 500-token bound.
    this.context.add(
      value.channel === "speakable" ? "session.commentary.append" : "session.thinking.append",
      content,
      // Replayed tasks from an earlier provider session are general context.
      value.type === "delegation.context.append" &&
        typeof value.delegation_item_id === "string" &&
        this.delegations.has(value.delegation_item_id)
        ? value.delegation_item_id
        : null,
    );
  }
  /** Words have been heard or said that are not passed on as a message yet. */
  transcriptPending(): boolean {
    return this.pending !== null;
  }
  /** Words the moment they arrive, before they are grouped into transcripts. */
  onWords(listener: Parameters<SpokenStopVoice["onWords"]>[0]): () => void {
    this.wordListeners.add(listener);
    return () => void this.wordListeners.delete(listener);
  }
  /** Hold back what the voice would say next, for as long as it is muted. */
  holdCommentary(hold: boolean): void {
    this.context.holdCommentary(hold);
  }
  commentaryWaitingSince(): number | null {
    return this.context.commentaryWaitingSince();
  }
  keepForSuccessor(keep: boolean): void {
    this.context.keepForSuccessor(keep);
  }
  contextMark(): number {
    return this.context.contextMark();
  }
  contextDelivery(from: number, to: number): RealtimeContextDelivery {
    return this.context.contextDelivery(from, to);
  }
  /** Record what the caller shares now and tell the model when it listens. */
  announceVideo(source: "camera" | "screen" | null): void {
    this.videoState = source ?? "none";
    this.sendVideoState();
  }
  private sendVideoState(): void {
    if (this.paused || this.closed || this.closeSent || this.raw.readyState !== "open") return;
    if (this.videoState === this.announcedVideo) return;
    try {
      this.raw.send(
        JSON.stringify({
          type: "session.instructions.append",
          event_id: `video_${crypto.randomUUID()}`,
          delegation_id: null,
          content: VIDEO_SHARE_INSTRUCTIONS[this.videoState],
        }),
      );
      this.announcedVideo = this.videoState;
    } catch {
      // Retried on the next change or resume.
    }
  }
  /**
   * A running session sends sound all the time, silence included. Whether it
   * also does on standby is not known, so nothing is concluded then.
   */
  get sendsContinuously(): boolean {
    return !this.paused && !this.closeSent && !this.providerClosed;
  }
  drain(): Promise<void> {
    if (this.draining) return this.draining;
    if (this.providerClosed || this.raw.readyState === "closed") {
      this.flush();
      return Promise.resolve();
    }
    if (this.closed || this.raw.readyState !== "open") {
      return Promise.reject(new Error("Hosted voice close is not confirmed"));
    }
    const pending = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.flush();
        this.finishDrain?.(
          new Error("Hosted voice is still closing; retry to preserve final speech"),
        );
      }, this.drainTimeoutMs);
      this.finishDrain = (error) => {
        clearTimeout(timeout);
        this.finishDrain = null;
        if (error) reject(error);
        else resolve();
      };
      if (!this.closeSent) {
        this.closeSent = true;
        this.context.stop();
        try {
          this.raw.send(JSON.stringify({ type: "session.close" }));
        } catch {
          this.finishDrain(new Error("Hosted voice close could not be sent"));
        }
      }
    });
    this.draining = pending;
    // An uncertain close remains retryable; never resend the provider mutation.
    void pending.then(
      () => {
        if (this.draining === pending) this.draining = null;
      },
      () => {
        if (this.draining === pending) this.draining = null;
      },
    );
    return pending;
  }
  close(): void {
    if (this.closed) return;
    this.context.stop();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
    if (this.heldDelegation) clearTimeout(this.heldDelegation.timer);
    this.heldDelegation = null;
    this.finishDrain?.(new Error("Hosted voice channel was disposed before close confirmation"));
    this.closed = true;
    this.raw.removeEventListener("open", this.onOpen);
    this.raw.removeEventListener("close", this.onClose);
    this.raw.removeEventListener("error", this.onError);
    this.raw.removeEventListener("message", this.onMessage);
    this.emit("close");
  }
}

/** The GPT-Live data channel under its provider-neutral name. */
export { AzureLiveDataChannel as GptLiveDataChannel };

/**
 * Start a GPT-Live (`/v1/live/sessions`) WebRTC connection for one of the
 * models the server brokers on that wire: on Azure or the OpenAI API.
 */
export function createGptLiveTransportStarter(
  options: Pick<StartCodexRealtimeWebrtcOptions, "remoteAudio" | "createPeerConnection"> & {
    /** The exact model the server must answer for. */
    model: CodexRealtimeWebrtcResponse["model"];
    /** Negotiate a send-only video section (the model takes live video). */
    video?: boolean | undefined;
  },
): RealtimeControllerTransportStarter {
  return async (input) => {
    let channel: AzureLiveDataChannel | undefined;
    let stopped = false;
    const { model, video, ...transportOptions } = options;
    try {
      const transport = await startCodexRealtimeWebrtc({
        ...input,
        ...transportOptions,
        activateRemoteAudio: false,
        expectedModel: model,
        ...(video ? { video: true } : {}),
        onEventsCreated(raw) {
          channel = new AzureLiveDataChannel(raw);
          channel.addEventListener("close", () => {
            // The channel of a session that has ended may stay open.
            if (!stopped && raw.readyState === "open") input.onConnectionHealth?.("failed");
          });
          input.onEventsCreated(channel.asRtcDataChannel());
        },
        negotiate: (request, requestOptions) =>
          input.client.negotiateCodexRealtimeWebrtc(
            input.workspaceId,
            input.sessionId,
            request,
            requestOptions,
          ),
      });
      const events = channel!;
      const quietOutput = transport.quietOutput;
      return {
        ...transport,
        events: events.asRtcDataChannel(),
        drain: () => events.drain(),
        sendsContinuously: () => events.sendsContinuously,
        ...(quietOutput
          ? {
              spokenStop: {
                onWords: (listener) => events.onWords(listener),
                setQuiet: (quiet) => {
                  quietOutput.set(quiet);
                  events.holdCommentary(quiet);
                },
                answerWaitingSince: () => events.commentaryWaitingSince(),
                outputLevel: () => quietOutput.level(),
              } satisfies SpokenStopVoice,
            }
          : {}),
        ...(transport.setVideoTrack
          ? { announceVideo: (source: "camera" | "screen" | null) => events.announceVideo(source) }
          : {}),
        stop() {
          stopped = true;
          events.close();
          transport.stop();
        },
      };
    } catch (error) {
      stopped = true;
      channel?.close();
      throw error;
    }
  };
}

export function createAzureLiveTransportStarter(
  options: Pick<StartCodexRealtimeWebrtcOptions, "remoteAudio" | "createPeerConnection"> = {},
): RealtimeControllerTransportStarter {
  return createGptLiveTransportStarter({ ...options, model: "opengeni-azure/gpt-live-1" });
}
