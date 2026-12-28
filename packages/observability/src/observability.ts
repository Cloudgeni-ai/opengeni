import { randomUUID } from "node:crypto";
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import { dropBunUnsuitableDefaultMetrics } from "./default-metrics";
import { ExportQueue } from "./export-queue";
import { type FailureDiagnosticInput, failureDiagnostic } from "./failure-diagnostic";
import { operationalErrorDiagnostic } from "./operational-error";
import {
  OTLP_SPAN_KIND,
  SPAN_BATCH_MAX_SPANS,
  SPAN_BATCH_WINDOW_MS,
  boundedOtlpString,
  millisToNanos,
  otlpAttributes,
  parseHeaders,
  randomHex,
} from "./otlp";
import { projectPublicTelemetryAttributes } from "./public-telemetry";
import {
  HTTP_REJECTION_CODE_PATTERN,
  HTTP_REJECTION_REASON_PATTERN,
} from "./public-telemetry-policy";
import {
  MATERIALIZATION_FAILURE_METRIC,
  MATERIALIZATION_FAILURE_REASONS,
  SANDBOX_OPERATION_BACKENDS,
} from "./sandbox-operation-metrics";
import {
  type TelemetrySpanError,
  errorToAttributes,
  projectSpanErrorForTelemetry,
} from "./span-errors";
import {
  TENANCY_COMPATIBILITY_LANES,
  TENANCY_COMPATIBILITY_LANE_METRIC,
} from "./tenancy-compatibility";
import {
  type ChildSpanRecorder,
  type SpanKind,
  type TraceContext,
  admissionTraceContext,
  currentTraceContext,
  validTraceContext,
  withoutTraceContext,
} from "./trace-context";
import { type Attributes, type MetricLabels, cleanAttributes, normalizeLabels } from "./values";
import {
  WORKFLOW_WAKE_ADMISSION_BLOCKERS,
  WORKFLOW_WAKE_BLOCKER_METRIC,
  WORKFLOW_WAKE_METRIC,
  WORKFLOW_WAKE_OUTCOMES,
} from "./workflow-wake-metrics";

// Opaque runtime identity shared by observers in this process, never a metric label.
const serviceInstanceId = randomUUID();

export type ObservabilitySettings = {
  serviceName: string;
  environment: string;
  deploymentRevision?: string | undefined;
  observabilityStructuredLogs: boolean;
  observabilityMetricsEnabled: boolean;
  observabilityOtlpEndpoint?: string | undefined;
  observabilityOtlpHeaders: string;
  /** Explicit restricted OTLP logs destination; never falls back to the public exporter. */
  observabilityDiagnosticsEndpoint?: string | undefined;
  observabilityDiagnosticsHeaders?: string | undefined;
  sandboxOwnershipEnabled?: boolean | undefined;
  sandboxLazyProvisionEnabled?: boolean | undefined;
  rigVerificationLeaseOwnershipEnabled?: boolean | undefined;
};

export type ObservabilityOptions = {
  component: string;
  now?: () => number;
  exporter?: (url: string, body: unknown, headers: Record<string, string>) => Promise<void>;
};

export type Span = {
  traceId: string;
  spanId: string;
  traceFlags?: string;
  addLink?: (context: TraceContext) => void;
  /** Present on roots started with `childSpanLimit`; scoped by withTraceContext. */
  childSpans?: ChildSpanRecorder;
  end: (input?: { attributes?: Attributes; error?: unknown }) => void;
};

// Every latency threshold an alert compares a quantile of this histogram
// against must be a bucket bound: histogram_quantile interpolates linearly
// inside a bucket, so a threshold between bounds measures where in the bucket
// the quantile lands, not how many requests exceed it. 2s is the core read
// alert's threshold (OpenGeniCoreReadLatencyHigh).
const httpHistogramBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 2.5, 5, 10];

/** The `route` value that refused requests (4xx) share in the latency histogram.
 * One sweep by a signed-out client touches every route, and each route would
 * otherwise keep a full set of buckets until the next release. */
const REJECTED_HTTP_ROUTE = "rejected";
/** A refusal at least this slow keeps its own route: it is rare and worth finding. */
const SLOW_HTTP_REJECTION_SECONDS = 1;

const durationHistogramBuckets = [
  0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 900, 1800, 3600,
];

type MetricRegistration = {
  kind: "counter" | "gauge" | "histogram";
  labelNames: string[];
};

export class Observability {
  private spanBatch: unknown[] = [];
  private spanBatchScheduled = false;
  private readonly diagnosticQueue = new ExportQueue((outcome) => {
    this.incrementCounter({
      name: "opengeni_diagnostic_exports_total",
      help: "Protected diagnostic export outcomes.",
      labels: { outcome },
    });
  });
  private readonly registry = new Registry();
  private readonly counters = new Map<string, Counter<string>>();
  private readonly gauges = new Map<string, Gauge<string>>();
  private readonly histograms = new Map<string, Histogram<string>>();
  private readonly registrations = new Map<string, MetricRegistration>();
  private readonly exportQueue = new ExportQueue((outcome) => {
    this.incrementCounter({
      name: "opengeni_telemetry_exports_total",
      help: "Bounded telemetry export outcomes.",
      labels: { outcome },
    });
    if (outcome === "failed")
      this.warn("OTLP span export failed", {
        errorClass: "TelemetryExportError",
        errorCode: "otlp_export_failed",
        origin: "observability",
      });
  }, 8);
  private readonly now: () => number;
  private readonly exporter: (
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ) => Promise<void>;
  private readonly resourceAttributes: Attributes;

  constructor(
    private readonly settings: ObservabilitySettings,
    private readonly options: ObservabilityOptions,
  ) {
    this.now = options.now ?? Date.now;
    const exporter = options.exporter ?? defaultExporter;
    // Export runs outside the trace that produced the data, or an outbound-call
    // span would record (and then export) the export request itself.
    this.exporter = (url, body, headers) => withoutTraceContext(() => exporter(url, body, headers));
    this.resourceAttributes = {
      "service.name": settings.serviceName,
      "service.instance.id": serviceInstanceId,
      "deployment.environment": settings.environment,
      "opengeni.component": options.component,
      "opengeni.deployment_revision": settings.deploymentRevision || undefined,
    };
    this.registry.setDefaultLabels({
      service: settings.serviceName,
      environment: settings.environment,
      component: options.component,
      deployment_revision: settings.deploymentRevision ?? "dev",
    });
    if (settings.observabilityMetricsEnabled) {
      collectDefaultMetrics({
        register: this.registry,
        prefix: "opengeni_",
        // The event loop delay timer wakes the process this often (ms). At 50 it
        // costs an idle process about a third of what the default 10 does. Long
        // blocks stay visible; a free loop reads as about 50 ms.
        eventLoopMonitoringPrecision: 50,
      });
      dropBunUnsuitableDefaultMetrics(this.registry, "opengeni_");
      this.setGauge({
        name: "opengeni_build_info",
        help: "Opengeni build information.",
        labels: {
          version: buildVersion(),
          revision: settings.deploymentRevision ?? "dev",
        },
        value: 1,
      });
      this.registerSandboxRolloutConfig();
      this.registerTenancyCompatibilityLanes();
      if (["worker", "worker-control", "worker-turn", "api"].includes(options.component)) {
        // Publish the finite series at startup so a first failure has a zero
        // baseline and healthy zeroes differ from a missing instrumentation path.
        for (const backend of [...SANDBOX_OPERATION_BACKENDS, "unknown"]) {
          for (const reason of [...MATERIALIZATION_FAILURE_REASONS, "unknown"]) {
            this.incrementCounter({
              ...MATERIALIZATION_FAILURE_METRIC,
              labels: { backend, reason },
              amount: 0,
            });
          }
        }
      }
      if (options.component === "worker" || options.component === "worker-control") {
        for (const outcome of WORKFLOW_WAKE_OUTCOMES) {
          this.incrementCounter({ ...WORKFLOW_WAKE_METRIC, labels: { outcome }, amount: 0 });
        }
        for (const reason of [...WORKFLOW_WAKE_ADMISSION_BLOCKERS, "unknown"]) {
          this.incrementCounter({ ...WORKFLOW_WAKE_BLOCKER_METRIC, labels: { reason }, amount: 0 });
        }
      }
    }
  }

  /**
   * Publish every compatibility lane at zero on startup. Without this an
   * un-exercised lane has no series at all, and an operator cannot tell "this
   * lane is dormant" from "this lane was never wired up" - the two readings
   * that matter most to a cutover gate.
   */
  private registerTenancyCompatibilityLanes(): void {
    for (const lane of TENANCY_COMPATIBILITY_LANES) {
      this.incrementCounter({ ...TENANCY_COMPATIBILITY_LANE_METRIC, labels: { lane }, amount: 0 });
    }
  }

  private registerSandboxRolloutConfig(): void {
    const ownership = this.settings.sandboxOwnershipEnabled;
    const lazyConfigured = this.settings.sandboxLazyProvisionEnabled;
    const rigVerification = this.settings.rigVerificationLeaseOwnershipEnabled;
    if (
      typeof ownership !== "boolean" ||
      typeof lazyConfigured !== "boolean" ||
      typeof rigVerification !== "boolean"
    ) {
      return;
    }

    const values = [
      ["ownership", "configured", ownership],
      ["ownership", "effective", ownership],
      ["lazy_provision", "configured", lazyConfigured],
      ["lazy_provision", "effective", ownership && lazyConfigured],
      ["rig_verification_lease_ownership", "configured", rigVerification],
      ["rig_verification_lease_ownership", "effective", rigVerification],
    ] as const;
    for (const [feature, state, enabled] of values) {
      this.setGauge({
        name: "opengeni_sandbox_rollout_config",
        help: "Configured and effective sandbox rollout state for this workload revision.",
        labels: { feature, state },
        value: enabled ? 1 : 0,
      });
    }
  }

  debug(message: string, attributes: Attributes = {}): void {
    this.log("debug", message, attributes);
  }

  info(message: string, attributes: Attributes = {}): void {
    this.log("info", message, attributes);
  }

  warn(message: string, attributes: Attributes = {}): void {
    this.log("warn", message, attributes);
  }

  error(message: string, attributes: Record<string, unknown> = {}): void {
    const context: Attributes = Object.fromEntries(
      Object.entries(attributes).filter(
        ([key, value]) =>
          key !== "error" &&
          (value == null || ["string", "number", "boolean"].includes(typeof value)),
      ),
    ) as Attributes;
    if (attributes.error === undefined) {
      this.log("error", message, context);
      return;
    }
    const error = attributes.error;
    const sessionId = context.childSessionId ?? context.sessionId ?? context["opengeni.session_id"];
    const attemptId = context.attemptId ?? context["opengeni.attempt_id"];
    const input: FailureDiagnosticInput = {
      code: "operational_failure",
      stage: "observability.error",
      error,
      ...(typeof sessionId === "string" ? { sessionId } : {}),
      ...(typeof context.parentSessionId === "string"
        ? { parentSessionId: context.parentSessionId }
        : {}),
      ...(typeof context.turnId === "string" ? { turnId: context.turnId } : {}),
      ...(typeof attemptId === "string" ? { attemptId } : {}),
    };
    const projected = operationalErrorDiagnostic(input);
    try {
      this.recordFailureDiagnostic({ ...input, diagnosticId: projected.diagnostic.diagnosticId });
    } catch {
      // An unavailable diagnostic exporter must not suppress the local failure.
    }
    this.emitLog("error", message, context, projected.attributes);
  }

  log(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    attributes: Attributes = {},
  ): void {
    this.emitLog(level, message, attributes);
  }

  private emitLog(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    attributes: Attributes,
    failureAttributes: Attributes = {},
  ): void {
    const publicAttributes = projectPublicTelemetryAttributes(attributes);
    if (!this.settings.observabilityStructuredLogs) {
      if (level === "warn") {
        console.warn(message);
      } else if (level === "error") {
        console.error(message);
      } else {
        console.log(message);
      }
      return;
    }
    const context = currentTraceContext();
    const record = {
      timestamp: new Date(this.now()).toISOString(),
      level,
      message,
      service: this.settings.serviceName,
      environment: this.settings.environment,
      component: this.options.component,
      ...cleanAttributes(publicAttributes),
      ...failureAttributes,
      ...(context ? { traceId: context.traceId, spanId: context.spanId } : {}),
    };
    const serialized = JSON.stringify(record);
    if (level === "warn") {
      console.warn(serialized);
    } else if (level === "error") {
      console.error(serialized);
    } else {
      console.log(serialized);
    }
  }

  startSpan(
    name: string,
    attributes: Attributes = {},
    options: {
      parent?: TraceContext | null;
      links?: TraceContext[];
      startTimeMs?: number;
      kind?: SpanKind;
      /**
       * Let code running under this span (database queries, outbound calls)
       * record child spans through startChildSpan, at most this many for the
       * whole tree and only until this span ends. Ignored while no OTLP
       * endpoint is configured, so unexported spans cost nothing.
       */
      childSpanLimit?: number;
    } = {},
  ): Span {
    const parent =
      options.parent === null
        ? undefined
        : validTraceContext(options.parent ?? currentTraceContext());
    const links = (options.links ?? []).slice(0, 8).flatMap((link) => {
      const valid = validTraceContext(link);
      return valid ? [valid] : [];
    });
    const traceId = parent?.traceId ?? randomHex(16);
    const spanId = randomHex(8);
    const now = this.now();
    const startMs = Number.isFinite(options.startTimeMs)
      ? Math.min(now, Math.max(0, options.startTimeMs!))
      : now;
    const kind = options.kind ?? "internal";
    let ended = false;
    let childSpansDropped = 0;
    const childSpanLimit =
      this.settings.observabilityOtlpEndpoint &&
      Number.isInteger(options.childSpanLimit) &&
      options.childSpanLimit! > 0
        ? options.childSpanLimit!
        : 0;
    let childSpansRemaining = childSpanLimit;
    const childSpans: ChildSpanRecorder | undefined =
      childSpanLimit > 0
        ? (childName, childAttributes, childKind, childParent) => {
            if (ended) return undefined;
            if (childSpansRemaining <= 0) {
              childSpansDropped++;
              return undefined;
            }
            childSpansRemaining--;
            return this.startSpan(childName, childAttributes, {
              parent: childParent,
              kind: childKind,
            });
          }
        : undefined;
    return {
      traceId,
      spanId,
      ...(parent?.traceFlags === undefined ? {} : { traceFlags: parent.traceFlags }),
      ...(childSpans ? { childSpans } : {}),
      addLink: (context) => {
        const valid = validTraceContext(context);
        if (
          !ended &&
          valid &&
          links.length < 8 &&
          !links.some((link) => link.traceId === valid.traceId && link.spanId === valid.spanId)
        )
          links.push(valid);
      },
      end: (input = {}) => {
        if (ended) {
          return;
        }
        ended = true;
        const telemetryError =
          input.error !== undefined && input.error !== null
            ? projectSpanErrorForTelemetry(input.error)
            : undefined;
        const errorAttributes = telemetryError ? errorToAttributes(telemetryError) : {};
        this.exportSpan({
          traceId,
          spanId,
          ...(parent ? { parentSpanId: parent.spanId } : {}),
          links,
          name: boundedOtlpString(name),
          kind,
          startMs,
          endMs: this.now(),
          attributes: {
            ...projectPublicTelemetryAttributes({
              ...attributes,
              ...input.attributes,
              ...(childSpansDropped > 0
                ? { "opengeni.child_spans_dropped": childSpansDropped }
                : {}),
              ...errorAttributes,
            }),
          },
          ...(telemetryError ? { error: telemetryError } : {}),
        });
      },
    };
  }

  recordHttpRequest(input: {
    method: string;
    route: string;
    status: number;
    durationSeconds: number;
  }): void {
    // Keep successful latency separate from fast denials without adding one
    // histogram family per exact status code.
    const statusClass =
      Number.isInteger(input.status) && input.status >= 100 && input.status < 600
        ? `${Math.floor(input.status / 100)}xx`
        : "unknown";
    this.incrementCounter({
      name: "opengeni_http_requests_total",
      help: "Total HTTP requests handled by Opengeni.",
      labels: {
        method: input.method,
        route: input.route,
        status: String(input.status),
        component: this.options.component,
      },
    });
    this.observeHistogram({
      name: "opengeni_http_request_duration_seconds",
      help: "HTTP request duration in seconds.",
      buckets: httpHistogramBuckets,
      value: input.durationSeconds,
      labels: {
        method: input.method,
        // The counter above still has every refusal by route and exact status.
        route:
          statusClass === "4xx" && input.durationSeconds < SLOW_HTTP_REJECTION_SECONDS
            ? REJECTED_HTTP_ROUTE
            : input.route,
        status_class: statusClass,
        component: this.options.component,
      },
    });
  }

  /**
   * Count a rejected API request by route, status, public error code, and a
   * bounded reason (`permission:<name>`, a typed detail code, or
   * `unclassified`). Values outside the closed grammars collapse to `other` so
   * a malformed caller can never mint a free-form series.
   */
  recordHttpRejection(input: {
    method: string;
    route: string;
    status: number;
    code: string;
    reason: string;
  }): void {
    this.incrementCounter({
      name: "opengeni_http_request_rejections_total",
      help: "Rejected HTTP requests (status >= 400) by route, status, public error code, and bounded reason.",
      labels: {
        method: input.method,
        route: input.route,
        status: String(input.status),
        code: HTTP_REJECTION_CODE_PATTERN.test(input.code) ? input.code : "other",
        reason: HTTP_REJECTION_REASON_PATTERN.test(input.reason) ? input.reason : "other",
        component: this.options.component,
      },
    });
  }

  recordWorkerActivity(input: { activity: string; status: string; durationSeconds: number }): void {
    this.incrementCounter({
      name: "opengeni_worker_activity_runs_total",
      help: "Total worker activity executions.",
      labels: {
        activity: input.activity,
        status: input.status,
        component: this.options.component,
      },
    });
    this.observeHistogram({
      name: "opengeni_worker_activity_duration_seconds",
      help: "Worker activity duration in seconds.",
      buckets: durationHistogramBuckets,
      value: input.durationSeconds,
      labels: {
        activity: input.activity,
        component: this.options.component,
      },
    });
  }

  incrementCounter(input: {
    name: string;
    help?: string;
    labels?: MetricLabels;
    amount?: number;
  }): void {
    if (!this.settings.observabilityMetricsEnabled) {
      return;
    }
    const labels = normalizeLabels(input.labels);
    const counter = this.counter(
      input.name,
      input.help ?? `${input.name} counter.`,
      Object.keys(labels),
    );
    counter.inc(labels as never, input.amount ?? 1);
  }

  setGauge(input: { name: string; help?: string; labels?: MetricLabels; value: number }): void {
    if (!this.settings.observabilityMetricsEnabled) {
      return;
    }
    const labels = normalizeLabels(input.labels);
    const gauge = this.gauge(input.name, input.help ?? `${input.name} gauge.`, Object.keys(labels));
    gauge.set(labels as never, input.value);
  }

  incrementGauge(input: {
    name: string;
    help?: string;
    labels?: MetricLabels;
    amount?: number;
  }): void {
    if (!this.settings.observabilityMetricsEnabled) {
      return;
    }
    const labels = normalizeLabels(input.labels);
    const gauge = this.gauge(input.name, input.help ?? `${input.name} gauge.`, Object.keys(labels));
    gauge.inc(labels as never, input.amount ?? 1);
  }

  observeHistogram(input: {
    name: string;
    help?: string;
    labels?: MetricLabels;
    value: number;
    buckets?: number[];
  }): void {
    if (!this.settings.observabilityMetricsEnabled) {
      return;
    }
    const labels = normalizeLabels(input.labels);
    const histogram = this.histogram(
      input.name,
      input.help ?? `${input.name} histogram.`,
      Object.keys(labels),
      input.buckets ?? durationHistogramBuckets,
    );
    histogram.observe(labels as never, input.value);
  }

  async prometheusMetrics(): Promise<string> {
    if (!this.settings.observabilityMetricsEnabled) {
      return "";
    }
    return await this.registry.metrics();
  }

  /** Emit a content-free anchor after successful, non-replayed admission. */
  recordAdmissionTrace(eventId: string): void {
    const identity = admissionTraceContext(eventId);
    if (!identity) return;
    const current = currentTraceContext();
    const now = this.now();
    this.exportSpan({
      ...identity,
      name: "api.turn.admitted",
      startMs: now,
      endMs: now,
      attributes: {},
      links: current ? [current] : [],
    });
  }

  /** Emit a closed protected record independently of application persistence. */
  recordFailureDiagnostic(input: FailureDiagnosticInput): string {
    const record = failureDiagnostic(input, this.settings.deploymentRevision);
    const endpoint = this.settings.observabilityDiagnosticsEndpoint;
    if (!endpoint) {
      this.incrementCounter({
        name: "opengeni_diagnostic_exports_total",
        help: "Protected diagnostic export outcomes.",
        labels: { outcome: "disabled" },
      });
      return record.diagnosticId;
    }
    const context = currentTraceContext();
    const body = {
      resourceLogs: [
        {
          resource: { attributes: otlpAttributes(this.resourceAttributes) },
          scopeLogs: [
            {
              scope: { name: "@opengeni/observability/diagnostics", version: "1" },
              logRecords: [
                {
                  timeUnixNano: millisToNanos(this.now()),
                  severityNumber: 17,
                  severityText: "ERROR",
                  ...(context ? { traceId: context.traceId, spanId: context.spanId } : {}),
                  body: { stringValue: JSON.stringify(record) },
                },
              ],
            },
          ],
        },
      ],
    };
    this.diagnosticQueue.enqueue(() =>
      this.exporter(
        `${endpoint.replace(/\/$/, "")}/v1/logs`,
        body,
        parseHeaders(this.settings.observabilityDiagnosticsHeaders ?? ""),
      ),
    );
    return record.diagnosticId;
  }

  /** Best-effort bounded drain, including when a custom transport never settles. */
  async flush(timeoutMs = 1_000): Promise<void> {
    this.submitSpanBatch();
    await Promise.all([this.exportQueue.flush(timeoutMs), this.diagnosticQueue.flush(timeoutMs)]);
  }

  private counter(name: string, help: string, labelNames: string[]): Counter<string> {
    const existing = this.counters.get(name);
    if (existing) {
      this.assertRegistration(name, "counter", labelNames);
      return existing;
    }
    this.register(name, "counter", labelNames);
    const metric = new Counter({ name, help, labelNames, registers: [this.registry] });
    this.counters.set(name, metric);
    return metric;
  }

  private gauge(name: string, help: string, labelNames: string[]): Gauge<string> {
    const existing = this.gauges.get(name);
    if (existing) {
      this.assertRegistration(name, "gauge", labelNames);
      return existing;
    }
    this.register(name, "gauge", labelNames);
    const metric = new Gauge({ name, help, labelNames, registers: [this.registry] });
    this.gauges.set(name, metric);
    return metric;
  }

  private histogram(
    name: string,
    help: string,
    labelNames: string[],
    buckets: number[],
  ): Histogram<string> {
    const existing = this.histograms.get(name);
    if (existing) {
      this.assertRegistration(name, "histogram", labelNames);
      return existing;
    }
    this.register(name, "histogram", labelNames);
    const metric = new Histogram({ name, help, labelNames, buckets, registers: [this.registry] });
    this.histograms.set(name, metric);
    return metric;
  }

  private register(name: string, kind: MetricRegistration["kind"], labelNames: string[]): void {
    const sorted = [...labelNames].sort();
    this.registrations.set(name, { kind, labelNames: sorted });
  }

  private assertRegistration(
    name: string,
    kind: MetricRegistration["kind"],
    labelNames: string[],
  ): void {
    const registration = this.registrations.get(name);
    const sorted = [...labelNames].sort();
    if (
      !registration ||
      registration.kind !== kind ||
      registration.labelNames.length !== sorted.length ||
      registration.labelNames.some((label, index) => label !== sorted[index])
    ) {
      throw new Error(
        `Metric ${name} was already registered as ${registration?.kind ?? "unknown"} ` +
          `with labels [${registration?.labelNames.join(",") ?? ""}], not ${kind} [${sorted.join(",")}]`,
      );
    }
  }

  private exportSpan(span: {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    links: TraceContext[];
    name: string;
    kind?: SpanKind;
    startMs: number;
    endMs: number;
    attributes: Attributes;
    error?: TelemetrySpanError;
  }): void {
    if (!this.settings.observabilityOtlpEndpoint) {
      return;
    }
    const body = {
      resourceSpans: [
        {
          resource: {
            attributes: otlpAttributes(this.resourceAttributes),
          },
          scopeSpans: [
            {
              scope: {
                name: "@opengeni/observability",
                version: "0.1.0",
              },
              spans: [
                {
                  traceId: span.traceId,
                  spanId: span.spanId,
                  ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                  links: span.links.map(({ traceId, spanId }) => ({ traceId, spanId })),
                  name: span.name,
                  kind: OTLP_SPAN_KIND[span.kind ?? "internal"],
                  startTimeUnixNano: millisToNanos(span.startMs),
                  endTimeUnixNano: millisToNanos(span.endMs),
                  attributes: otlpAttributes(span.attributes),
                  status: span.error ? { code: 2, message: span.error.statusMessage } : { code: 1 },
                },
              ],
            },
          ],
        },
      ],
    };
    this.spanBatch.push(body.resourceSpans[0]);
    // Coalesce spans for a short window: a per-microtask flush sent nearly every
    // span as its own request through the single serial export lane, which
    // overflowed the bounded queue under concurrent turns and dropped spans.
    if (!this.spanBatchScheduled) {
      this.spanBatchScheduled = true;
      const timer = setTimeout(() => {
        this.spanBatchScheduled = false;
        this.submitSpanBatch();
      }, SPAN_BATCH_WINDOW_MS);
      (timer as { unref?: () => void }).unref?.();
    }
    if (this.spanBatch.length >= SPAN_BATCH_MAX_SPANS) this.submitSpanBatch();
  }

  private submitSpanBatch(): void {
    if (!this.spanBatch.length || !this.settings.observabilityOtlpEndpoint) return;
    const resourceSpans = this.spanBatch;
    this.spanBatch = [];
    const endpoint = `${this.settings.observabilityOtlpEndpoint.replace(/\/$/, "")}/v1/traces`;
    this.exportQueue.enqueue(() =>
      this.exporter(
        endpoint,
        { resourceSpans },
        parseHeaders(this.settings.observabilityOtlpHeaders),
      ),
    );
  }
}

function buildVersion(): string {
  return process.env.OPENGENI_VERSION ?? process.env.npm_package_version ?? "dev";
}

async function defaultExporter(
  url: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(1_000),
  });
  // Export decisions use only the status; release the ignored response body.
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    throw new Error(`OTLP endpoint returned HTTP ${response.status}`);
  }
}
