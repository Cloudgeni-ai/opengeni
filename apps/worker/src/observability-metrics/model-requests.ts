import type { ResponsesTransportDiagnostic } from "@opengeni/network/responses-websocket";
import type { Observability } from "@opengeni/observability";
import { MODEL_CACHE_HIT_RATIO_BUCKETS } from "./model-usage";

const modelRequestTrackers = new WeakMap<Observability, ModelRequestLifecycleMetrics>();

export function modelRequestLifecycleMetricsFor(
  observability: Observability,
): ModelRequestLifecycleMetrics {
  const existing = modelRequestTrackers.get(observability);
  if (existing) return existing;
  const tracker = new ModelRequestLifecycleMetrics(observability);
  modelRequestTrackers.set(observability, tracker);
  return tracker;
}

export class ModelRequestLifecycleMetrics {
  private readonly requests = new Map<
    string,
    { provider: string; startedAt: number; lastEventAt: number }
  >();
  private readonly providers = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly observability: Observability,
    private readonly options: {
      now?: () => number;
      refreshIntervalMs?: number;
    } = {},
  ) {}

  start(key: string, provider: string): void {
    const now = this.now();
    this.providers.add(provider);
    this.requests.set(key, { provider, startedAt: now, lastEventAt: now });
    this.ensureTimer();
    this.refreshGauges();
  }

  event(key: string, interEventGapMs?: number): void {
    const request = this.requests.get(key);
    if (!request) return;
    request.lastEventAt = this.now();
    this.observability.incrementCounter({
      name: "opengeni_model_request_stream_events_total",
      help: "Complete, valid provider SSE data events by provider.",
      labels: { provider: request.provider },
    });
    if (interEventGapMs !== undefined) {
      this.observability.observeHistogram({
        name: "opengeni_model_request_stream_event_gap_seconds",
        help: "Seconds between complete, valid provider SSE data events.",
        buckets: MODEL_REQUEST_PHASE_BUCKETS,
        labels: { provider: request.provider },
        value: Math.max(0, interEventGapMs / 1000),
      });
    }
  }

  finish(key: string): void {
    this.requests.delete(key);
    this.refreshGauges();
    if (this.requests.size === 0) this.stopTimer();
  }

  refreshGauges(): void {
    const now = this.now();
    for (const provider of this.providers) {
      const active = [...this.requests.values()].filter((request) => request.provider === provider);
      this.observability.setGauge({
        name: "opengeni_model_requests_inflight",
        help: "Current in-flight provider model requests in this worker process.",
        labels: { provider },
        value: active.length,
      });
      this.observability.setGauge({
        name: "opengeni_model_request_oldest_no_event_age_seconds",
        help: "Seconds since the least recently progressing in-flight provider request received a valid SSE event.",
        labels: { provider },
        value:
          active.length === 0
            ? 0
            : Math.max(0, (now - Math.min(...active.map((request) => request.lastEventAt))) / 1000),
      });
    }
  }

  stop(): void {
    this.requests.clear();
    this.refreshGauges();
    this.stopTimer();
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.refreshGauges(), this.options.refreshIntervalMs ?? 15_000);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

const MODEL_REQUEST_PHASE_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.35, 0.5, 1, 2, 5, 10, 30, 60, 300,
];

/**
 * Record provider lifecycle diagnostics from the synchronous transport observer.
 * Provider ids come from the resolved provider registry; phase/outcome are closed
 * enums. This function never performs I/O outside the in-memory metrics registry.
 */
/**
 * How a model request reached its provider, where the provider has more than
 * one transport (Codex: a new or reused Responses WebSocket, a reused one
 * continuing the previous response with only new input, or HTTP). Empty for
 * providers with a single transport.
 */
export type ModelRequestTransportLabel =
  | ""
  | "websocket_new"
  | "websocket_reused"
  | "websocket_incremental"
  | "http";

/** The bounded metric label for how a Codex request was carried. */
export function codexRequestTransportLabel(
  transport:
    | { kind: "websocket"; connection: "new" | "reused"; input: "full" | "incremental" }
    | { kind: "http" },
): ModelRequestTransportLabel {
  if (transport.kind === "http") return "http";
  if (transport.input === "incremental") return "websocket_incremental";
  return transport.connection === "reused" ? "websocket_reused" : "websocket_new";
}

export function recordModelRequestPhase(
  observability: Observability,
  input: {
    provider: string;
    /** `handshake`: the time a request waited for its new WebSocket to open. */
    phase: "handshake" | "headers" | "first_byte" | "terminal";
    outcome?: "completed" | "failed" | "timed_out";
    durationSeconds: number;
    transport?: ModelRequestTransportLabel;
  },
): void {
  const outcome = input.outcome ?? "";
  const transport = input.transport ?? "";
  observability.incrementCounter({
    name: "opengeni_model_request_phases_total",
    help: "Provider model-request lifecycle phases by bounded phase, outcome and transport.",
    labels: { provider: input.provider, phase: input.phase, outcome, transport },
  });
  observability.observeHistogram({
    name: "opengeni_model_request_phase_duration_seconds",
    help: "Monotonic seconds from provider dispatch to a model-request lifecycle phase.",
    buckets: MODEL_REQUEST_PHASE_BUCKETS,
    labels: { provider: input.provider, phase: input.phase, transport },
    value: Math.max(0, input.durationSeconds),
  });
}

/** One bounded metric family shared by every persistent Responses provider. */
export function recordResponsesTransportDiagnostic(
  observability: Observability,
  provider: string,
  event: ResponsesTransportDiagnostic,
): void {
  const labels = {
    provider,
    phase: event.phase,
    position: event.position,
    transport: codexRequestTransportLabel(event.transport),
  };
  observability.observeHistogram({
    name: "opengeni_model_transport_phase_seconds",
    help: "Persistent model transport phase duration, including final-prefix startup overlap.",
    buckets: MODEL_REQUEST_PHASE_BUCKETS,
    labels,
    value: Math.max(0, event.durationMs / 1000),
  });
  if (event.phase === "terminal") {
    observability.incrementCounter({
      name: "opengeni_model_transport_requests_total",
      help: "Persistent model transport request outcomes.",
      labels: {
        ...labels,
        outcome: event.outcome ?? "completed",
        reason: event.transport.kind === "http" ? event.transport.reason : "",
      },
    });
    if (
      event.promptTokens !== undefined &&
      event.promptTokens > 0 &&
      event.cachedTokens !== undefined
    ) {
      observability.observeHistogram({
        name: "opengeni_model_transport_cache_ratio",
        help: "Provider-reported cache ratio on completed persistent requests, first versus later in a turn.",
        labels: { provider, position: event.position },
        buckets: MODEL_CACHE_HIT_RATIO_BUCKETS,
        value: Math.min(1, event.cachedTokens / event.promptTokens),
      });
    }
  }
  if (event.inputBytes !== undefined && event.fullInputBytes !== undefined) {
    for (const [kind, value] of [
      ["wire", event.inputBytes],
      ["full", event.fullInputBytes],
    ] as const) {
      observability.incrementCounter({
        name: "opengeni_model_transport_input_bytes_total",
        help: "Wire and equivalent full request bytes for persistent model transport.",
        labels: { provider, kind },
        amount: value,
      });
    }
  }
}
