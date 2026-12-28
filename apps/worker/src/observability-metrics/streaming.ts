import type { SessionEventType } from "@opengeni/contracts";
import type { ModelCallTiming } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";

// ── Streaming SLIs ────────────────────────────────────────────────────────────
// Instruments the token-streaming pipeline so "streaming is sluggish" is a number,
// not a vibe. Split across the three attributable stages so an operator can tell
// WHERE the latency lives: the model (TTFT + inter-delta gaps), our durable write
// path (append latency), or delivery (publish latency + batcher flush shape). All
// labels are bounded (provider from the model registry, a two-value delta class) —
// never a session id or a raw user-supplied model string.

export type StreamDeltaClass = "message" | "reasoning";

/** Content-delta classes only. A `null` return means "not a content delta" — the
 *  event that re-arms the TTFT anchor and closes an inter-delta run. */
function contentDeltaClass(type: SessionEventType): StreamDeltaClass | null {
  if (type === "agent.message.delta") {
    return "message";
  }
  if (type === "agent.reasoning.delta") {
    return "reasoning";
  }
  return null;
}

// TTFT lives on a human-perceptible scale, but reasoning models legitimately
// think for tens of seconds before their first streamed token. The finite
// buckets therefore run well past 10s: a top bucket at 10s made every slower
// first token land in +Inf, so p50/p99 saturated at exactly "10" and hid how
// slow the tail really was.
const STREAM_TTFT_BUCKETS = [
  0.02, 0.05, 0.1, 0.2, 0.35, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300,
];

const STREAM_INTER_DELTA_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.35, 0.5, 1, 2, 5];

// Opengeni's own per-request work before the provider sees bytes: admission,
// durable history/audit checkpoints, request build. Normally milliseconds to a
// second; tens of seconds means our database or consumer is the bottleneck.
const MODEL_REQUEST_PRE_DISPATCH_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120,
];

/**
 * Exclusive, consecutive stages of one model request's pre-dispatch time. Each
 * runs from the moment it is entered until the next stage is entered or the
 * request is dispatched, so the stages of one request add up to its
 * `opengeni_model_request_pre_dispatch_seconds` sample.
 *
 *   - `settlement_wait`: the previous response's durable settlement.
 *   - `admission`: the per-call admission (durable history reconcile, run and
 *     credit revalidation, Steer check).
 *   - `request_build`: SDK request serialization and provider body policy,
 *     up to the provider transport.
 *   - `credential`: the provider credential for this request.
 *   - `dispatch_checkpoint`: the durable history and route checkpoint.
 *   - `request_audit`: the durable request audit event.
 *   - `provider_admission`: provider-side admission, such as the durable
 *     one-shot subscription reservation.
 *   - `transport`: the remaining transport work: residency, wire capture and
 *     the connection, up to the bytes leaving this process.
 */
export const MODEL_REQUEST_PRE_DISPATCH_STAGES = [
  "settlement_wait",
  "admission",
  "request_build",
  "credential",
  "dispatch_checkpoint",
  "request_audit",
  "provider_admission",
  "transport",
] as const;

export type ModelRequestPreDispatchStage = (typeof MODEL_REQUEST_PRE_DISPATCH_STAGES)[number];

/** First streamed content of a provider response. `any` is the first reasoning
 *  or answer delta; `text` is the first answer-text delta. They overlap — never
 *  sum across `content`. */
export type ProviderFirstContent = "any" | "text";

/**
 * Per-stream timing tracker fed every normalized runtime event in push order,
 * plus two producer-side hooks. It separates OUR latency from the PROVIDER's:
 *
 *   - `opengeni_stream_ttft_seconds{provider}` — user-perceived (re)start latency:
 *     time from a stream start / structural boundary (tool call, tool result,
 *     completed message, usage frame) to the first streamed content delta. It
 *     mixes our between-call work with provider time; keep it for the absolute
 *     dashboard view, not for provider alerting.
 *   - `opengeni_model_request_pre_dispatch_seconds{provider}` — OUR per-request
 *     latency: SDK model entry (the first admission check) to the literal
 *     provider dispatch. Covers admission, the durable history checkpoint,
 *     credit revalidation, the durable request audit and request build.
 *   - `opengeni_model_request_pre_dispatch_stage_seconds{provider,stage}` —
 *     the same per-request latency split into exclusive consecutive stages
 *     (`MODEL_REQUEST_PRE_DISPATCH_STAGES`) that add up to it.
 *   - `opengeni_model_provider_ttft_seconds{provider,content}` — the PROVIDER's
 *     latency: literal dispatch to the first streamed `any` (reasoning or text)
 *     delta and to the first answer `text` delta. Includes network, provider
 *     queueing, prompt prefill and reasoning before the first streamed token.
 *   - `opengeni_stream_inter_delta_gap_seconds{provider,class}` — gap between
 *     consecutive content deltas of the SAME class, reset at every structural
 *     event so a gap never spans a tool call or a model boundary.
 *
 * Dispatch timing deliberately survives structural events: the consumer may
 * still be persisting the previous response's tool results when the producer
 * dispatches the next request, but the next request's first delta always
 * follows its own dispatch. Purely observational and clock-injectable.
 *
 * `completeResponse` also returns the same measurements for one model call,
 * which the worker stores on its usage event and Insights fact. The next model
 * entry waits until the consumer has settled the previous response, so a
 * response's terminal event is always read before the next dispatch.
 * A call that needs several requests before its one terminal response (a
 * transport retry, or a provider continuation such as Claude's `pause_turn`)
 * is measured from its first dispatch and keeps that request's pre-dispatch
 * work, so its duration and first token cover the whole response.
 */
export class StreamTimingMetrics {
  private readonly now: () => number;
  private ttftAnchor: number;
  private ttftArmed = true;
  private readonly lastDeltaAt = new Map<StreamDeltaClass, number>();
  private modelEntryAt: number | null = null;
  /** The pre-dispatch stage now running, and since when. */
  private stage: { name: ModelRequestPreDispatchStage; since: number } | null = null;
  private readonly stageMs = new Map<ModelRequestPreDispatchStage, number>();
  private dispatchedAt: number | null = null;
  private readonly providerFirstRecorded = new Set<ProviderFirstContent>();
  /** When the previous call's terminal response was read, until the next model entry. */
  private responseEndedAt: number | null = null;
  /** Response end to model entry of the request now in preparation. */
  private beforeModelEntryMs: number | null = null;
  /**
   * Set when the previous response's end was read after the request now in
   * preparation had already entered (the SDK starts the next request before
   * the terminal event is read): the gap starts at that read, and each stage
   * counts only its time after it.
   */
  private lateResponseEnd: { at: number; stageMsBefore: Map<string, number> } | null = null;
  /** The model call awaiting its terminal response, if one was dispatched. */
  private openCall: {
    dispatchedAt: number;
    preDispatchMs: number | null;
    firstContentAt: number | null;
    firstTextAt: number | null;
  } | null = null;

  constructor(
    private readonly observability: Observability,
    private readonly options: { provider: string; now?: () => number },
  ) {
    this.now = options.now ?? (() => performance.now());
    this.ttftAnchor = this.now();
  }

  /** Producer side: the SDK entered a model request (first admission check).
   *  Keep the earliest model entry, but ignore transport rechecks: native
   *  providers can run those after dispatch, while the response is in flight. */
  onModelRequestEntry(point: "model_entry" | "transport" = "model_entry"): void {
    if (point !== "model_entry") return;
    if (this.modelEntryAt !== null) return;
    this.modelEntryAt = this.now();
    this.beforeModelEntryMs =
      this.responseEndedAt === null ? null : Math.max(0, this.modelEntryAt - this.responseEndedAt);
    this.responseEndedAt = null;
    this.stageMs.clear();
    this.stage = { name: "settlement_wait", since: this.modelEntryAt };
  }

  /**
   * Producer side: the model request now in preparation entered `stage`. The
   * stage before it ends here. Ignored between a dispatch and the next model
   * entry, so post-dispatch work (a continuation's re-admission, a transport
   * recheck) never lands in a later request's stages.
   */
  enterPreDispatchStage(stage: ModelRequestPreDispatchStage): void {
    if (this.modelEntryAt === null || this.stage === null) return;
    if (this.stage.name === stage) return;
    const at = this.now();
    this.closeStage(at);
    this.stage = { name: stage, since: at };
  }

  private closeStage(at: number): void {
    if (!this.stage) return;
    const elapsed = Math.max(0, at - this.stage.since);
    this.stageMs.set(this.stage.name, (this.stageMs.get(this.stage.name) ?? 0) + elapsed);
  }

  /** Producer side: request bytes are about to leave this process. */
  onProviderDispatch(): void {
    const at = this.now();
    let preDispatchMs: number | null = null;
    if (this.modelEntryAt !== null) {
      preDispatchMs = Math.max(0, at - this.modelEntryAt);
      this.observability.observeHistogram({
        name: "opengeni_model_request_pre_dispatch_seconds",
        help: "Seconds of Opengeni work from SDK model-request entry to literal provider dispatch.",
        buckets: MODEL_REQUEST_PRE_DISPATCH_BUCKETS,
        labels: { provider: this.options.provider },
        value: preDispatchMs / 1000,
      });
      this.closeStage(at);
      for (const [stage, ms] of this.stageMs) {
        this.observability.observeHistogram({
          name: "opengeni_model_request_pre_dispatch_stage_seconds",
          help: "Seconds of one model request's pre-dispatch time spent in each exclusive stage; a request's stages add up to its pre-dispatch time.",
          buckets: MODEL_REQUEST_PRE_DISPATCH_BUCKETS,
          labels: { provider: this.options.provider, stage },
          value: ms / 1000,
        });
      }
      if (this.beforeModelEntryMs !== null) {
        // The whole gap from the previous response to this dispatch, split
        // into the time before the SDK asked for this request (tools and the
        // run loop) and this request's own pre-dispatch stages.
        const gap = (phase: string, ms: number) =>
          this.observability.observeHistogram({
            name: "opengeni_model_response_to_next_dispatch_seconds",
            help: "Seconds from a model response's end to the next request's literal provider dispatch in the same stream, by phase; total is the whole gap.",
            buckets: MODEL_REQUEST_PRE_DISPATCH_BUCKETS,
            labels: { provider: this.options.provider, phase },
            value: ms / 1000,
          });
        const late = this.lateResponseEnd;
        gap("total", late ? Math.max(0, at - late.at) : this.beforeModelEntryMs + preDispatchMs);
        gap("before_model_entry", this.beforeModelEntryMs);
        for (const [stage, ms] of this.stageMs) {
          gap(stage, Math.max(0, ms - (late?.stageMsBefore.get(stage) ?? 0)));
        }
      }
      this.beforeModelEntryMs = null;
      this.lateResponseEnd = null;
      this.stageMs.clear();
      this.stage = null;
      this.modelEntryAt = null;
    }
    // A response end not yet claimed by a model entry never carries over a
    // dispatch into a later request's gap.
    this.responseEndedAt = null;
    // A transport retry re-dispatches the same request; the first delta then
    // belongs to the latest dispatch.
    this.dispatchedAt = at;
    this.providerFirstRecorded.clear();
    // Later dispatches before the terminal response belong to the same call.
    this.openCall ??= { dispatchedAt: at, preDispatchMs, firstContentAt: null, firstTextAt: null };
  }

  onEvent(type: SessionEventType): void {
    const deltaClass = contentDeltaClass(type);
    if (deltaClass === null) {
      // A non-content event: the model paused emitting. Re-arm TTFT so the next
      // content delta measures (re)start latency, and close every inter-delta run
      // so no gap spans a tool call / model boundary.
      this.ttftAnchor = this.now();
      this.ttftArmed = true;
      this.lastDeltaAt.clear();
      return;
    }
    const at = this.now();
    if (this.openCall) {
      this.openCall.firstContentAt ??= at;
      if (deltaClass === "message") this.openCall.firstTextAt ??= at;
    }
    if (this.ttftArmed) {
      this.observability.observeHistogram({
        name: "opengeni_stream_ttft_seconds",
        help: "Seconds from a stream start or structural boundary to the next streamed content delta (user-perceived; includes Opengeni between-call work).",
        buckets: STREAM_TTFT_BUCKETS,
        labels: { provider: this.options.provider },
        value: Math.max(0, (at - this.ttftAnchor) / 1000),
      });
      this.ttftArmed = false;
    }
    if (this.dispatchedAt !== null) {
      this.observeProviderFirst("any", at);
      if (deltaClass === "message") this.observeProviderFirst("text", at);
    }
    const last = this.lastDeltaAt.get(deltaClass);
    if (last !== undefined) {
      this.observability.observeHistogram({
        name: "opengeni_stream_inter_delta_gap_seconds",
        help: "Seconds between consecutive streamed content deltas of the same class.",
        buckets: STREAM_INTER_DELTA_BUCKETS,
        labels: { provider: this.options.provider, class: deltaClass },
        value: Math.max(0, (at - last) / 1000),
      });
    }
    this.lastDeltaAt.set(deltaClass, at);
  }

  /**
   * Consumer side: the dispatched call's terminal response was read. Returns its
   * timing once, measured from the call's first dispatch, or null when no call
   * is open (for example a mirrored terminal event, or a provider that reports
   * no dispatch).
   */
  completeResponse(): ModelCallTiming | null {
    const call = this.openCall;
    if (!call) return null;
    this.openCall = null;
    const endedAt = this.now();
    if (this.modelEntryAt === null) {
      this.responseEndedAt = endedAt;
    } else {
      // The next request already entered: its gap starts now, with nothing
      // before its model entry, and its stages count only from here.
      const stageMsBefore = new Map<string, number>(this.stageMs);
      if (this.stage) {
        stageMsBefore.set(
          this.stage.name,
          (stageMsBefore.get(this.stage.name) ?? 0) + Math.max(0, endedAt - this.stage.since),
        );
      }
      this.beforeModelEntryMs = 0;
      this.lateResponseEnd = { at: endedAt, stageMsBefore };
    }
    const since = (at: number | null) =>
      at === null ? null : Math.round(Math.max(0, at - call.dispatchedAt));
    return {
      preDispatchMs: call.preDispatchMs === null ? null : Math.round(call.preDispatchMs),
      timeToFirstTokenMs: since(call.firstContentAt),
      timeToFirstTextMs: since(call.firstTextAt),
      durationMs: since(this.now()),
    };
  }

  private observeProviderFirst(content: ProviderFirstContent, at: number): void {
    if (this.dispatchedAt === null || this.providerFirstRecorded.has(content)) return;
    this.providerFirstRecorded.add(content);
    this.observability.observeHistogram({
      name: "opengeni_model_provider_ttft_seconds",
      help: "Seconds from literal provider dispatch to the first streamed content delta (any = reasoning or text, text = answer text).",
      buckets: STREAM_TTFT_BUCKETS,
      labels: { provider: this.options.provider, content },
      value: Math.max(0, (at - this.dispatchedAt) / 1000),
    });
  }
}

// Batch shapes: sizes are small integers; durations are the append+publish round
// trip the flush performs (sub-ms to a couple seconds under contention).
const STREAM_BATCH_SIZE_BUCKETS = [1, 2, 5, 10, 20, 50, 100, 200, 500];

export const STREAM_IO_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
];

/** Flush shape of the streaming batcher: how many events coalesced into one flush
 *  (the coalescing win) and how long that flush took (append + publish). */
export function recordBatchFlush(
  observability: Observability,
  input: { events: number; durationSeconds: number },
): void {
  observability.observeHistogram({
    name: "opengeni_stream_batch_flush_events",
    help: "Session events coalesced into one streaming batcher flush.",
    buckets: STREAM_BATCH_SIZE_BUCKETS,
    value: input.events,
  });
  observability.observeHistogram({
    name: "opengeni_stream_batch_flush_duration_seconds",
    help: "Duration in seconds of one streaming batcher flush (append + publish).",
    buckets: STREAM_IO_BUCKETS,
    value: input.durationSeconds,
  });
}

const MODEL_STEP_PHASE_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30];

/**
 * Opengeni work between two model requests of one stream, measured with local
 * clocks on the side that does it:
 *
 *   - `response_settlement` — consumer: a terminal model response arrived to
 *     the moment the next model request is allowed to proceed (`settle`).
 *   - `response_usage` — the part of settlement that meters the response
 *     (lease renewal, usage and credit recording, the usage event).
 *   - `response_usage_lease`, `response_usage_billing`, `response_usage_cache`,
 *     `response_usage_checkpoint` — the serial parts of `response_usage`:
 *     serving lease renewal, usage and credit recording, the prompt cache
 *     observation, and the usage event with its history checkpoint.
 *   - `response_history` — the part that retains media and reconciles history.
 *   - `settlement_wait` — producer: a model request entered and waited this
 *     long for the previous response's settlement.
 *   - `admission` — producer: the per-request admission revalidation (durable
 *     history checkpoint, subscription source, usage limits).
 *
 * Tool execution runs between a response and the next model entry, in parallel
 * with settlement; only `settlement_wait` and `admission` delay the next
 * request beyond the tools themselves.
 */
export type ResponseUsageStepPhase =
  | "response_usage_lease"
  | "response_usage_billing"
  | "response_usage_cache"
  | "response_usage_checkpoint";

export type ModelStepPhase =
  | "response_settlement"
  | "response_usage"
  | ResponseUsageStepPhase
  | "response_history"
  | "settlement_wait"
  | "admission";

export function recordModelStepPhase(
  observability: Observability,
  input: { provider: string; phase: ModelStepPhase; durationSeconds: number },
): void {
  try {
    observability.observeHistogram({
      name: "opengeni_model_step_phase_duration_seconds",
      help: "Seconds of Opengeni work between model requests of one stream, by phase.",
      buckets: MODEL_STEP_PHASE_BUCKETS,
      labels: { provider: input.provider, phase: input.phase },
      value: Math.max(0, input.durationSeconds),
    });
  } catch {
    // Metrics emission must never affect a model call.
  }
}
