import { describe, expect, test } from "bun:test";
import { SandboxBackend } from "@opengeni/contracts";
import { collectDefaultMetrics, Registry } from "prom-client";
import {
  BUN_UNMEASURED_DEFAULT_METRICS,
  createObservability,
  dropBunUnsuitableDefaultMetrics,
  FULL_HEAP_WALK_DEFAULT_METRICS,
  interactionAuthMetricObserver,
  interactionInterventionMetricObserver,
  interactionOperationMetricObserver,
  logStartupDependencyRetry,
  logStartupDependencyWaiting,
  parseHeaders,
  recordTenancyCompatibilityLaneUse,
  sandboxOperationMetricObserver,
  sandboxCaptureWaitMetricObserver,
  TENANCY_COMPATIBILITY_LANES,
  workspaceInsightsMetricObserver,
} from "../src";

const settings = {
  serviceName: "opengeni",
  environment: "test",
  deploymentRevision: "revision-test",
  observabilityStructuredLogs: true,
  observabilityMetricsEnabled: true,
  observabilityOtlpEndpoint: "http://collector:4318",
  observabilityOtlpHeaders: "authorization=Bearer test,x-scope=local",
};

describe("observability", () => {
  test("exposes the generic metrics and debug public methods", () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    expect(typeof obs.setGauge).toBe("function");
    expect(typeof obs.incrementCounter).toBe("function");
    expect(typeof obs.observeHistogram).toBe("function");
    expect(typeof obs.debug).toBe("function");
    expect(typeof obs.flush).toBe("function");
  });

  test("renders prometheus metrics with resource and request labels", async () => {
    const obs = createObservability(settings, { component: "api", now: () => 1 });
    obs.recordHttpRequest({
      method: "GET",
      route: "/healthz",
      status: 200,
      durationSeconds: 0.012,
    });

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toContain("opengeni_http_requests_total");
    expect(metrics).toContain('service="opengeni"');
    expect(metrics).toContain('environment="test"');
    expect(metrics).toContain('deployment_revision="revision-test"');
    expect(metrics).toContain('route="/healthz"');
    expect(metrics).toContain("opengeni_http_request_duration_seconds_bucket");
    expect(metrics).toContain("opengeni_build_info");
    expect(metrics).toContain("opengeni_process_cpu_user_seconds_total");
  });

  test("a scrape on Bun never walks the whole heap for per-space statistics", async () => {
    const obs = createObservability(settings, { component: "api", now: () => 1 });
    const metrics = await obs.prometheusMetrics();
    expect(metrics).toContain("opengeni_nodejs_heap_size_used_bytes");
    for (const name of FULL_HEAP_WALK_DEFAULT_METRICS) {
      expect(metrics).not.toContain(`opengeni_${name}`);
    }
  });

  test("a scrape on Bun publishes no handle, request, resource or heap-total constant", async () => {
    // Live handles of every kind the Node gauges would count.
    const timer = setInterval(() => {}, 60_000);
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    try {
      const obs = createObservability(settings, { component: "worker", now: () => 1 });
      const metrics = (await obs.prometheusMetrics()).split("\n");
      expect(metrics.some((line) => line.startsWith("opengeni_nodejs_heap_size_used_bytes"))).toBe(
        true,
      );
      for (const name of BUN_UNMEASURED_DEFAULT_METRICS) {
        expect(
          metrics.filter(
            (line) => line.startsWith(`opengeni_${name}{`) || line.startsWith(`opengeni_${name} `),
          ),
        ).toEqual([]);
      }
    } finally {
      clearInterval(timer);
      server.stop(true);
    }
  });

  test("fast errors cannot hide slow successful HTTP requests", async () => {
    const obs = createObservability(settings, { component: "api" });
    const request = { method: "GET", route: "/v1/workspaces/:workspaceId/sessions/:id" };
    obs.recordHttpRequest({ ...request, status: 200, durationSeconds: 0.4 });
    obs.recordHttpRequest({ ...request, status: 204, durationSeconds: 2 });
    for (let index = 0; index < 100; index += 1) {
      obs.recordHttpRequest({ ...request, status: 404, durationSeconds: 0.01 });
    }
    const metrics = (await obs.prometheusMetrics()).split("\n");
    const sample = (suffix: string, statusClass: string, bucket?: string) => {
      const line = metrics.find(
        (value) =>
          value.startsWith(`opengeni_http_request_duration_seconds_${suffix}{`) &&
          value.includes(`status_class="${statusClass}"`) &&
          (bucket === undefined || value.includes(`le="${bucket}"`)),
      );
      expect(line).toBeDefined();
      return Number(line?.split(" ").at(-1));
    };
    expect(sample("count", "2xx")).toBe(2);
    expect(sample("bucket", "2xx", "0.5")).toBe(1);
    expect(sample("sum", "2xx")).toBeCloseTo(2.4);
    expect(sample("count", "4xx")).toBe(100);
    expect(sample("bucket", "4xx", "0.5")).toBe(100);
  });

  test("quick refusals share one latency route; counts, slow refusals and 5xx keep theirs", async () => {
    const obs = createObservability(settings, { component: "api" });
    const record = (route: string, status: number, durationSeconds: number) =>
      obs.recordHttpRequest({ method: "GET", route, status, durationSeconds });
    for (let index = 0; index < 50; index += 1) {
      record(`/v1/route-${index}`, 401, 0.004);
      record(`/v1/route-${index}`, 404, 0.999);
    }
    record("/v1/slow", 409, 1);
    record("/v1/broken", 500, 0.004);
    record("/v1/works", 200, 0.004);
    const metrics = (await obs.prometheusMetrics()).split("\n");
    const routes = (name: string) =>
      metrics
        .filter((line) => line.startsWith(`${name}{`))
        .map((line) => [/route="([^"]+)"/.exec(line)![1]!, Number(line.split(" ").at(-1))]);
    expect(routes("opengeni_http_request_duration_seconds_count").sort()).toEqual([
      ["/v1/broken", 1],
      ["/v1/slow", 1],
      ["/v1/works", 1],
      ["rejected", 100],
    ]);
    expect(routes("opengeni_http_requests_total")).toHaveLength(103);
  });

  test("HTTP duration status classes have a closed vocabulary", async () => {
    const obs = createObservability(settings, { component: "api" });
    for (const status of [100, 199, 200, 299, 300, 399, 400, 499, 500, 599, 99, 600, 200.5, NaN]) {
      obs.recordHttpRequest({ method: "GET", route: "/healthz", status, durationSeconds: 0.01 });
    }
    const counts = (await obs.prometheusMetrics())
      .split("\n")
      .filter((line) => line.startsWith("opengeni_http_request_duration_seconds_count{"));
    expect(counts).toHaveLength(6);
    for (const statusClass of ["1xx", "2xx", "3xx", "4xx", "5xx", "unknown"]) {
      const count = counts.find((line) => line.includes(`status_class="${statusClass}"`));
      expect(count).toBeDefined();
      expect(Number(count?.split(" ").at(-1))).toBe(statusClass === "unknown" ? 4 : 2);
    }
  });

  test("per-space heap statistics are kept on a runtime where they are cheap", () => {
    const registry = new Registry();
    collectDefaultMetrics({ register: registry, prefix: "x_" });
    dropBunUnsuitableDefaultMetrics(registry, "x_", {});
    expect(registry.getSingleMetric("x_nodejs_heap_space_size_used_bytes")).toBeDefined();
    expect(registry.getSingleMetric("x_nodejs_active_handles_total")).toBeDefined();
    dropBunUnsuitableDefaultMetrics(registry, "x_", { bun: "1.3.0" });
    expect(registry.getSingleMetric("x_nodejs_heap_space_size_used_bytes")).toBeUndefined();
    expect(registry.getSingleMetric("x_nodejs_active_handles_total")).toBeUndefined();
    expect(registry.getSingleMetric("x_nodejs_heap_size_total_bytes")).toBeUndefined();
  });

  test("a Bun scrape reports the real heap used and external memory, not 0", async () => {
    // prom-client sets both from the heap-total gauge's collect, which is
    // dropped on Bun; they must still be measured at every scrape.
    const sample = (metrics: string, name: string) => {
      const lines = metrics
        .split("\n")
        .filter((line) => line.startsWith(`${name}{`) || line.startsWith(`${name} `));
      expect(lines, name).toHaveLength(1);
      return Number(lines[0]!.split(" ").at(-1));
    };
    const registry = new Registry();
    collectDefaultMetrics({ register: registry, prefix: "x_" });
    dropBunUnsuitableDefaultMetrics(registry, "x_", { bun: "1.3.0" });
    const direct = await registry.metrics();
    expect(sample(direct, "x_nodejs_heap_size_used_bytes")).toBeGreaterThan(1024 * 1024);
    expect(sample(direct, "x_nodejs_external_memory_bytes")).toBeGreaterThan(0);
    expect(direct).toContain("# HELP x_nodejs_heap_size_used_bytes Process heap size used");
    expect(direct).toContain("# HELP x_nodejs_external_memory_bytes Node.js external memory");

    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    const scraped = await obs.prometheusMetrics();
    expect(sample(scraped, "opengeni_nodejs_heap_size_used_bytes")).toBeGreaterThan(1024 * 1024);
    expect(sample(scraped, "opengeni_nodejs_external_memory_bytes")).toBeGreaterThan(0);
  });

  test("records identity-free Insights timing with an exact two-second target bucket", async () => {
    const obs = createObservability(settings, { component: "api", now: () => 1 });
    const observe = workspaceInsightsMetricObserver(obs);
    const observedLogs: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => observedLogs.push(String(message));
    try {
      observe({
        range: "week",
        providerFiltered: false,
        modelFiltered: false,
        outcome: "completed",
        durationMs: 1_750,
      });
      observe({
        range: "caller-controlled-range",
        providerFiltered: true,
        modelFiltered: true,
        outcome: "caller-controlled-outcome",
        durationMs: Number.NaN,
      });
    } finally {
      console.log = originalLog;
    }

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_workspace_insights_request_duration_seconds_bucket\{[^}]*le="2"[^}]*model_filter="all"[^}]*outcome="completed"[^}]*provider_filter="all"[^}]*range="week"[^}]*\} 1\b/,
    );
    expect(metrics).toContain('range="unknown"');
    expect(metrics).toContain('outcome="unknown"');
    expect(metrics).not.toContain("caller-controlled-range");
    expect(metrics).not.toContain("caller-controlled-outcome");

    const completedLog = JSON.parse(observedLogs[0] ?? "{}") as Record<string, unknown>;
    expect(completedLog).toMatchObject({
      message: "Workspace Insights request measured",
      surface: "workspace_insights",
      eventType: "request_latency",
      route: "/v1/workspaces/:workspaceId/insights",
      outcome: "completed",
      durationMs: 1_750,
    });
    expect(completedLog.workspaceId).toBeUndefined();
    expect(completedLog.range).toBeUndefined();
    expect(completedLog.provider).toBeUndefined();
    expect(completedLog.model).toBeUndefined();
  });

  test("reports bounded configured and effective sandbox rollout state", async () => {
    const obs = createObservability(
      {
        ...settings,
        sandboxOwnershipEnabled: true,
        sandboxLazyProvisionEnabled: true,
        rigVerificationLeaseOwnershipEnabled: false,
      },
      { component: "worker-turn", now: () => 1 },
    );

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_rollout_config\{[^}]*feature="ownership"[^}]*state="effective"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_rollout_config\{[^}]*feature="lazy_provision"[^}]*state="effective"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_rollout_config\{[^}]*feature="rig_verification_lease_ownership"[^}]*state="effective"[^}]*\} 0\b/,
    );
    expect(metrics).toContain('deployment_revision="revision-test"');
    expect(metrics).toContain('component="worker-turn"');
  });

  test("reports lazy provisioning as configured but ineffective without ownership", async () => {
    const obs = createObservability(
      {
        ...settings,
        sandboxOwnershipEnabled: false,
        sandboxLazyProvisionEnabled: true,
        rigVerificationLeaseOwnershipEnabled: false,
      },
      { component: "api", now: () => 1 },
    );

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_rollout_config\{[^}]*feature="lazy_provision"[^}]*state="configured"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_rollout_config\{[^}]*feature="lazy_provision"[^}]*state="effective"[^}]*\} 0\b/,
    );
  });

  test("registers generic counters gauges and histograms with bounded labels", async () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    obs.incrementCounter({
      name: "opengeni_model_calls_total",
      help: "Total model calls.",
      labels: { provider: "openai", outcome: "completed" },
    });
    obs.setGauge({
      name: "opengeni_turns_inflight",
      help: "In-flight turns.",
      value: 2,
    });
    obs.observeHistogram({
      name: "opengeni_model_call_duration_seconds",
      help: "Model call duration.",
      labels: { provider: "openai" },
      value: 0.25,
    });

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toContain("opengeni_model_calls_total");
    expect(metrics).toContain('provider="openai"');
    expect(metrics).toContain('outcome="completed"');
    expect(metrics).toContain("opengeni_turns_inflight");
    expect(metrics).toContain("opengeni_model_call_duration_seconds_bucket");
  });

  test("rejects inconsistent metric label registrations", () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    obs.incrementCounter({ name: "opengeni_turns_total", labels: { outcome: "completed" } });

    expect(() =>
      obs.incrementCounter({ name: "opengeni_turns_total", labels: { status: "idle" } }),
    ).toThrow("already registered");
  });

  test("records routed sandbox operations with bounded labels", async () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    const observe = sandboxOperationMetricObserver(obs);
    observe({ backend: "modal", op: "execCommand", outcome: "ok", durationMs: 250 });
    observe({ backend: "modal", op: "listDir", outcome: "not_found", durationMs: 5 });
    observe({
      backend: "sb-user-controlled-provider-id",
      op: "readFile:/private/path",
      outcome: "failed",
      durationMs: 10,
    });

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_operations_total\{[^}]*backend="modal"[^}]*op="execCommand"[^}]*outcome="ok"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_operations_total\{[^}]*backend="unknown"[^}]*op="unknown"[^}]*outcome="failed"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_operations_total\{[^}]*backend="modal"[^}]*op="listDir"[^}]*outcome="not_found"[^}]*\} 1\b/,
    );
    expect(metrics).not.toContain("sb-user-controlled-provider-id");
    expect(metrics).not.toContain("/private/path");
    expect(metrics).toContain("opengeni_sandbox_operation_duration_seconds_bucket");
  });

  test("records a caller path rejection apart from provider failures", async () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    const observe = sandboxOperationMetricObserver(obs);
    observe({ backend: "modal", op: "viewImage", outcome: "rejected", durationMs: 1 });

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_operations_total\{[^}]*backend="modal"[^}]*op="viewImage"[^}]*outcome="rejected"[^}]*\} 1\b/,
    );
    // The failure-ratio alert reads outcome="failed" over outcome=~"ok|failed".
    expect(metrics).not.toMatch(/opengeni_sandbox_operations_total\{[^}]*outcome="(?:failed|ok)"/);
  });

  test("capture waits have distinct bounded metrics and never inflate provider call counts", async () => {
    const exported: unknown[] = [];
    const obs = createObservability(settings, {
      component: "worker",
      now: () => 1,
      exporter: async (_url, body) => {
        exported.push(body);
      },
    });
    const observe = sandboxCaptureWaitMetricObserver(obs);
    observe({
      backend: "modal",
      op: "exec",
      outcome: "ok",
      durationMs: 54_600,
      captureWaitStage: "admission",
    });
    observe({
      backend: "private-provider",
      op: "/private/path",
      outcome: "failed",
      durationMs: 200,
      captureWaitStage: "provider",
    });
    observe({
      backend: "modal",
      op: "exec",
      outcome: "ok",
      durationMs: NaN,
      captureWaitStage: "admission",
    });
    const metrics = await obs.prometheusMetrics();
    expect(metrics).toContain("opengeni_sandbox_capture_wait_duration_seconds");
    expect(metrics).toContain('stage="admission"');
    expect(metrics).toContain('stage="provider"');
    expect(metrics).toContain('outcome="failed"');
    expect(metrics).not.toContain("private-provider");
    expect(metrics).not.toContain("/private/path");
    expect(metrics).not.toContain("opengeni_sandbox_operations_total");
    expect(metrics).not.toContain("NaN");
    await obs.flush();
    expect(JSON.stringify(exported)).toContain("sandbox.capture_wait.admission");
    expect(JSON.stringify(exported)).toContain("sandbox.capture_wait.provider");
    expect(JSON.stringify(exported)).not.toContain("private-provider");
    expect(JSON.stringify(exported)).not.toContain("/private/path");
  });

  test("recognizes every public sandbox backend without collapsing it", async () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    const observe = sandboxOperationMetricObserver(obs);
    for (const backend of SandboxBackend.options) {
      observe({ backend, op: "exec", outcome: "ok", durationMs: 1 });
    }

    const metrics = await obs.prometheusMetrics();
    for (const backend of SandboxBackend.options) {
      expect(metrics).toContain(`backend="${backend}"`);
    }
  });

  test("exports bounded materialization reasons without command or path labels", async () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    expect(await obs.prometheusMetrics()).toMatch(
      /opengeni_sandbox_materialization_verification_failures_total\{[^}]*backend="modal"[^}]*reason="path_not_visible"[^}]*\} 0\b/,
    );
    const observe = sandboxOperationMetricObserver(obs);
    for (const reason of [
      "path_not_visible",
      "command_failed",
      "command_pending",
      "invalid_response",
      "command_error",
      "/private/provider-response",
    ]) {
      observe({
        backend: "modal",
        op: "materializeEntry",
        outcome: "failed",
        durationMs: 10,
        materializationFailureReason: reason,
      });
    }
    const metrics = await obs.prometheusMetrics();
    for (const reason of [
      "path_not_visible",
      "command_failed",
      "command_pending",
      "invalid_response",
      "command_error",
      "unknown",
    ]) {
      expect(metrics).toMatch(
        new RegExp(
          `opengeni_sandbox_materialization_verification_failures_total\\{[^}]*backend="modal"[^}]*reason="${reason}"[^}]*\\} 1\\b`,
        ),
      );
    }
    expect(metrics).not.toContain("/private/provider-response");
  });

  test("counts observer failures without leaking them into sandbox execution", async () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    obs.incrementCounter({
      name: "opengeni_sandbox_operations_total",
      labels: { incompatible_test_label: "seed" },
    });

    expect(() =>
      sandboxOperationMetricObserver(obs)({
        backend: "modal",
        op: "exec",
        outcome: "ok",
        durationMs: 1,
      }),
    ).not.toThrow();

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_observability_observer_errors_total\{[^}]*observer="sandbox_operation"[^}]*\} 1\b/,
    );
  });

  test("records interaction operations with closed low-cardinality labels", async () => {
    const obs = createObservability(settings, { component: "api", now: () => 1 });
    const observe = interactionOperationMetricObserver(obs);
    observe({
      resource: "browser",
      operation: "act",
      mode: "semantic",
      outcome: "completed",
      durationMs: 250,
    });
    observe({
      resource: "browser",
      operation: "act",
      mode: "permission",
      outcome: "completed",
      durationMs: 5,
    });
    observe({
      resource: "browser-session-private-id",
      operation: "click:https://private.example/secret",
      mode: "locator:#private-input",
      outcome: "PRIVATE_PAGE_TEXT",
      durationMs: Number.POSITIVE_INFINITY,
    });

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="semantic"[^}]*operation="act"[^}]*outcome="completed"[^}]*resource="browser"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="permission"[^}]*operation="act"[^}]*outcome="completed"[^}]*resource="browser"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_operations_total\{[^}]*mode="unknown"[^}]*operation="unknown"[^}]*outcome="unknown"[^}]*resource="unknown"[^}]*\} 1\b/,
    );
    expect(metrics).toContain("opengeni_interaction_operation_duration_seconds_bucket");
    expect(metrics).not.toContain("browser-session-private-id");
    expect(metrics).not.toContain("private.example");
    expect(metrics).not.toContain("private-input");
    expect(metrics).not.toContain("PRIVATE_PAGE_TEXT");
  });

  test("records auth and human-intervention lifecycle without replay inflation", async () => {
    const obs = createObservability(settings, { component: "api", now: () => 1 });
    const observeAuth = interactionAuthMetricObserver(obs);
    const observeIntervention = interactionInterventionMetricObserver(obs);

    observeAuth({ state: "awaiting_external_action", durationMs: 25 });
    observeAuth({ state: "verified", durationMs: 10, replayed: true });
    observeAuth({ state: "private-auth-state", durationMs: 1 });
    observeIntervention({ kind: "mfa", outcome: "opened" });
    observeIntervention({ kind: "mfa", outcome: "completed", waitMs: 1_250 });
    observeIntervention({
      kind: "private-kind",
      outcome: "private-outcome",
      waitMs: 50,
      replayed: true,
    });

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_interaction_auth_transitions_total\{[^}]*state="awaiting_external_action"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_auth_transitions_total\{[^}]*state="unknown"[^}]*\} 1\b/,
    );
    expect(metrics).not.toContain('state="verified"');
    expect(metrics).toMatch(
      /opengeni_interaction_interventions_total\{[^}]*kind="mfa"[^}]*outcome="opened"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_interaction_interventions_total\{[^}]*kind="mfa"[^}]*outcome="completed"[^}]*\} 1\b/,
    );
    expect(metrics).toContain("opengeni_interaction_intervention_wait_seconds_bucket");
    expect(metrics).not.toContain("private-kind");
    expect(metrics).not.toContain("private-outcome");
  });

  test("isolates interaction observer registration failures", async () => {
    const obs = createObservability(settings, { component: "api", now: () => 1 });
    obs.incrementCounter({
      name: "opengeni_interaction_operations_total",
      labels: { incompatible_test_label: "seed" },
    });

    expect(() =>
      interactionOperationMetricObserver(obs)({
        resource: "browser",
        operation: "act",
        mode: "semantic",
        outcome: "completed",
        durationMs: 1,
      }),
    ).not.toThrow();

    const metrics = await obs.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_observability_observer_errors_total\{[^}]*observer="interaction_operation"[^}]*\} 1\b/,
    );
  });

  test("exports OTLP JSON spans", async () => {
    const exported: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
    const obs = createObservability(settings, {
      component: "worker",
      now: () => 1,
      exporter: async (url, body, headers) => {
        exported.push({ url, body, headers });
      },
    });

    const span = obs.startSpan("worker.run_agent_segment", {
      "opengeni.session_id": "session-1",
      workspaceId: "workspace-1",
      turn_id: "turn-1",
      sourceKey: "source-1",
    });
    span.end({ attributes: { status: "idle", account_id: "account-1" } });
    await obs.flush(); // spans batch on a short timer

    expect(exported).toHaveLength(1);
    expect(exported[0]!.url).toBe("http://collector:4318/v1/traces");
    expect(exported[0]!.headers.authorization).toBe("Bearer test");
    expect(exported[0]!.body.resourceSpans[0].scopeSpans[0].spans[0].name).toBe(
      "worker.run_agent_segment",
    );
    const rendered = JSON.stringify(exported[0]!.body);
    for (const identifier of ["session-1", "workspace-1", "turn-1", "source-1", "account-1"]) {
      expect(rendered).not.toContain(identifier);
    }
  });

  test("flush waits for every accepted OTLP export", async () => {
    let releaseExport: (() => void) | undefined;
    let markExportStarted: (() => void) | undefined;
    const exportStarted = new Promise<void>((resolve) => {
      markExportStarted = resolve;
    });
    const obs = createObservability(settings, {
      component: "api",
      exporter: async () => {
        markExportStarted?.();
        await new Promise<void>((resolve) => {
          releaseExport = resolve;
        });
      },
    });

    obs.startSpan("api.pending_export").end();
    await exportStarted;
    let flushed = false;
    const flush = obs.flush().then(() => {
      flushed = true;
    });
    await Bun.sleep(0);

    expect(flushed).toBe(false);
    releaseExport?.();
    await flush;
    expect(flushed).toBe(true);
  });

  test("projects span errors and drops unknown attributes before OTLP export", async () => {
    const exported: Array<{ body: any }> = [];
    const obs = createObservability(settings, {
      component: "api",
      exporter: async (_url, body) => {
        exported.push({ body });
      },
    });
    const error = Object.assign(
      new Error("PRIVATE proxy body Bearer super-secret-provider-token"),
      {
        name: "PRIVATE_ERROR_CLASS_SENTINEL",
        code: "PRIVATE_ERROR_CODE_SENTINEL",
        status: 502,
      },
    );

    const span = obs.startSpan("HTTP POST /v1/sessions", {});
    span.end({ error, attributes: { "custom.large": "x".repeat(2_000) } });
    await obs.flush(); // spans batch on a short timer

    expect(exported).toHaveLength(1);
    const body = exported[0]!.body;
    expect(JSON.stringify(body)).not.toContain("PRIVATE");
    expect(JSON.stringify(body)).not.toContain("super-secret-provider-token");
    expect(JSON.stringify(body)).not.toContain("PRIVATE_ERROR_CODE_SENTINEL");
    const spanBody = body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(spanBody.status).toEqual({ code: 2, message: "HTTP 502" });
    expect(spanBody.attributes).toContainEqual({
      key: "error.type",
      value: { stringValue: "OperationError" },
    });
    expect(spanBody.attributes).toContainEqual({
      key: "error.status_code",
      value: { intValue: 502 },
    });
    expect(spanBody.attributes).not.toContainEqual(
      expect.objectContaining({
        key: "custom.large",
      }),
    );
  });

  test("OTLP status projection tolerates hostile proxies without masking the span", async () => {
    const sentinel = "OTLP_HOSTILE_STATUS_SENTINEL_61a0c7";
    const exported: Array<{ body: any }> = [];
    const obs = createObservability(settings, {
      component: "api",
      exporter: async (_url, body) => {
        exported.push({ body });
      },
    });
    const source = new Error(`exact OTLP failure ${sentinel}`);
    const hostile = new Proxy(source, {
      get(target, property, receiver) {
        if (property === "status" || property === "statusCode") {
          throw new Error(`hostile OTLP status getter ${sentinel}`);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const span = obs.startSpan("worker.hostile_status", {});
    expect(() => span.end({ error: hostile })).not.toThrow();
    await obs.flush(); // spans batch on a short timer

    expect(exported).toHaveLength(1);
    const rendered = JSON.stringify(exported[0]!.body);
    expect(rendered).not.toContain(sentinel);
    expect(rendered).toContain("operation failed");
    expect(source.message).toContain(sentinel);
  });

  test("parses OTLP headers", () => {
    expect(parseHeaders("a=b,c=d=e")).toEqual({ a: "b", c: "d=e" });
  });

  test("logs startup dependency retry events", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => {
      observed.push(String(message));
    };
    try {
      const obs = createObservability(
        { ...settings, observabilityStructuredLogs: false },
        { component: "api" },
      );
      logStartupDependencyRetry(obs, {
        label: "Temporal",
        attempt: 1,
        attempts: 3,
        delayMs: 100,
        error: new Error("temporarily unavailable at private-host", {
          cause: Object.assign(new Error("connect private-host"), { code: "ECONNREFUSED" }),
        }),
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(observed).toEqual([
      "Startup dependency Temporal check failed; retrying (1/3 in 100ms); cause_class=Error; cause_code=ECONNREFUSED",
    ]);
  });

  test("snapshot logs preserve closed provider classification and opaque lease correlation", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    const id = "slk_0123456789abcdef0123456789abcdef";
    const sentinel = "private-provider-value";
    try {
      const obs = createObservability(
        { ...settings, observabilityStructuredLogs: true },
        { component: "worker" },
      );
      obs.warn("snapshot failed", {
        errorClass: "SnapshotOperationError",
        errorCode: "snapshot_operation_failed",
        origin: "worker-lifecycle",
        causeName: "SandboxProviderCaptureTimeoutError",
        providerErrorName: "ClientError",
        providerGrpcCode: 4,
        providerHttpStatus: 504,
        providerRetryable: true,
        sandboxLeaseKey: id,
        sessionId: "0ffbda8c-11c6-49dc-b636-b15a58163753",
        leaseEpoch: 3,
        responseBody: sentinel,
        cause: sentinel,
      });
      obs.warn("snapshot failed", {
        errorClass: "SnapshotOperationError",
        causeName: sentinel,
        providerErrorName: sentinel,
        providerGrpcCode: 100,
        providerHttpStatus: NaN,
        providerRetryable: sentinel,
        sessionId: sentinel,
        sandboxLeaseKey: sentinel,
        leaseEpoch: Infinity,
      });
    } finally {
      console.warn = originalWarn;
    }
    expect(JSON.parse(observed[0]!)).toMatchObject({
      origin: "worker-lifecycle",
      causeName: "SandboxProviderCaptureTimeoutError",
      providerErrorName: "ClientError",
      providerGrpcCode: 4,
      providerHttpStatus: 504,
      providerRetryable: true,
      sandboxLeaseKey: id,
      leaseEpoch: 3,
    });
    expect(observed.join(" ")).not.toContain(sentinel);
    expect(observed.join(" ")).not.toContain("0ffbda8c-11c6-49dc-b636-b15a58163753");
    for (const key of [
      "causeName",
      "providerErrorName",
      "providerGrpcCode",
      "providerHttpStatus",
      "providerRetryable",
      "sessionId",
      "sandboxLeaseKey",
      "leaseEpoch",
    ])
      expect(JSON.parse(observed[1]!)).not.toHaveProperty(key);
  });

  test("snapshot logs keep a refused archive's closed class and drop anything else", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    const sentinel = "private-member-path";
    try {
      const obs = createObservability(
        { ...settings, observabilityStructuredLogs: true },
        { component: "worker" },
      );
      obs.warn("snapshot failed", {
        errorClass: "SnapshotOperationError",
        errorCode: "snapshot_operation_failed",
        origin: "worker-lifecycle",
        causeName: "SandboxArchiveError",
        integrityCode: "archive_error",
        archiveReason: "hardlink_member",
        archiveExitCode: 2,
      });
      obs.warn("snapshot failed", {
        errorClass: "SnapshotOperationError",
        causeName: "PrivateCustomError",
        integrityCode: sentinel,
        archiveReason: sentinel,
        archiveExitCode: 999,
      });
    } finally {
      console.warn = originalWarn;
    }
    expect(JSON.parse(observed[0]!)).toMatchObject({
      causeName: "SandboxArchiveError",
      integrityCode: "archive_error",
      archiveReason: "hardlink_member",
      archiveExitCode: 2,
    });
    for (const key of ["causeName", "integrityCode", "archiveReason", "archiveExitCode"])
      expect(JSON.parse(observed[1]!)).not.toHaveProperty(key);
    expect(observed.join(" ")).not.toContain(sentinel);
  });

  test("sandbox reaper failure logs keep lease key, fence code, SQLSTATE and fingerprint only", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    const leaseKey = "slk_0123456789abcdef0123456789abcdef";
    const sentinel = "private-reaper-value";
    const processId = "0ffbda8c-11c6-49dc-b636-b15a58163753";
    try {
      const obs = createObservability(
        { ...settings, observabilityStructuredLogs: true },
        { component: "worker" },
      );
      obs.warn("sandbox reaper: retained-process settlement failed", {
        errorClass: "SandboxReaperOperationError",
        errorCode: "sandbox_reaper_settlement_failed",
        origin: "worker",
        sandboxLeaseKey: leaseKey,
        leaseEpoch: 4,
        backend: "modal",
        causeName: "SandboxWorkspaceMutationFencedError",
        causeFenceCode: "admission_fenced",
        causeSqlState: "40P01",
        causeFingerprint: "m_0123456789",
        causeClass: "LostProviderCommandSessionsChangedError",
        correlationId: "00000000-0000-4000-8000-000000000009",
        processId,
        error: sentinel,
        causeMessage: sentinel,
      });
      obs.warn("sandbox reaper: per-sandbox drain failed", {
        errorClass: "SandboxReaperOperationError",
        errorCode: "sandbox_reaper_drain_failed",
        sandboxLeaseKey: sentinel,
        leaseEpoch: -1,
        backend: sentinel,
        causeName: sentinel,
        causeFenceCode: sentinel,
        causeFingerprint: sentinel,
        causeClass: sentinel,
      });
      obs.warn("unrelated failure", {
        errorClass: "SnapshotOperationError",
        causeName: "Error",
        causeFenceCode: "process_fenced",
        causeFingerprint: "m_0123456789",
      });
      obs.warn("wrong cause class", {
        errorClass: "SandboxReaperOperationError",
        errorCode: "sandbox_reaper_drain_failed",
        causeName: "Error",
        causeFenceCode: "process_fenced",
      });
    } finally {
      console.warn = originalWarn;
    }
    expect(JSON.parse(observed[0]!)).toMatchObject({
      errorClass: "SandboxReaperOperationError",
      errorCode: "sandbox_reaper_settlement_failed",
      errorMessage: "sandbox reaper settlement failed",
      origin: "worker",
      sandboxLeaseKey: leaseKey,
      leaseEpoch: 4,
      backend: "modal",
      causeName: "SandboxWorkspaceMutationFencedError",
      causeFenceCode: "admission_fenced",
      causeSqlState: "40P01",
      causeFingerprint: "m_0123456789",
      causeClass: "LostProviderCommandSessionsChangedError",
      correlationId: "00000000-0000-4000-8000-000000000009",
    });
    const all = observed.join(" ");
    expect(all).not.toContain(sentinel);
    expect(all).not.toContain(processId);
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("causeMessage");
    for (const key of [
      "sandboxLeaseKey",
      "leaseEpoch",
      "backend",
      "causeName",
      "causeFenceCode",
      "causeFingerprint",
      "causeClass",
    ])
      expect(JSON.parse(observed[1]!)).not.toHaveProperty(key);
    expect(JSON.parse(observed[2]!)).not.toHaveProperty("causeFenceCode");
    expect(JSON.parse(observed[2]!)).not.toHaveProperty("causeFingerprint");
    expect(JSON.parse(observed[3]!)).not.toHaveProperty("causeFenceCode");
  });

  test("Knowledge indexing logs keep the reviewed class, code, status, and SQLSTATE only", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    const sentinel = "private-knowledge-value";
    try {
      const obs = createObservability(
        { ...settings, observabilityStructuredLogs: true },
        { component: "worker-control" },
      );
      obs.warn("Knowledge indexing batch deferred", {
        errorClass: "KnowledgeIndexOperationError",
        errorCode: "knowledge_index_persistence_failed",
        origin: "db",
        sqlState: "40001",
        revisionId: "0ffbda8c-11c6-49dc-b636-b15a58163753",
        body: sentinel,
      });
      obs.warn("Knowledge indexing batch deferred", {
        errorClass: "KnowledgeIndexOperationError",
        errorCode: "knowledge_index_embedding_failed",
        origin: "worker",
        status: 503,
        sqlState: sentinel,
      });
    } finally {
      console.warn = originalWarn;
    }
    expect(JSON.parse(observed[0]!)).toMatchObject({
      errorClass: "KnowledgeIndexOperationError",
      errorCode: "knowledge_index_persistence_failed",
      origin: "db",
      sqlState: "40001",
    });
    expect(JSON.parse(observed[1]!)).toMatchObject({
      errorClass: "KnowledgeIndexOperationError",
      errorCode: "knowledge_index_embedding_failed",
      origin: "worker",
      status: 503,
    });
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("sqlState");
    expect(observed.join(" ")).not.toContain(sentinel);
    expect(observed.join(" ")).not.toContain("0ffbda8c-11c6-49dc-b636-b15a58163753");
  });

  test("session archive logs keep the reviewed class, code, and SQLSTATE only", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    const sentinel = "private-archive-value";
    try {
      const obs = createObservability(
        { ...settings, observabilityStructuredLogs: true },
        { component: "worker-control" },
      );
      obs.warn("session archive restore failed; it will be retried", {
        errorClass: "SessionArchiveOperationError",
        errorCode: "session_archive_failed",
        sqlState: "23514",
        detail: sentinel,
      });
      obs.warn("session archive restore failed; it will be retried", {
        errorClass: "SessionArchiveOperationError",
        errorCode: "session_archive_failed",
        sqlState: sentinel,
      });
    } finally {
      console.warn = originalWarn;
    }
    expect(JSON.parse(observed[0]!)).toMatchObject({
      errorClass: "SessionArchiveOperationError",
      errorCode: "session_archive_failed",
      sqlState: "23514",
    });
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("sqlState");
    expect(observed.join(" ")).not.toContain(sentinel);
  });

  test("keeps safe retry context in structured startup logs", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => {
      observed.push(String(message));
    };
    try {
      const obs = createObservability(
        { ...settings, observabilityStructuredLogs: true },
        { component: "worker" },
      );
      logStartupDependencyRetry(obs, {
        label: "PostgreSQL runtime posture",
        attempt: 2,
        attempts: 5,
        delayMs: 250,
        error: new Error("must remain private"),
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(JSON.parse(observed[0]!)).toMatchObject({
      dependency: "PostgreSQL runtime posture",
      attempt: 2,
      attempts: 5,
      delayMs: 250,
      errorClass: "StartupDependencyError",
      errorCode: "startup_dependency_retry",
      origin: "observability",
    });
    expect(observed[0]).not.toContain("must remain private");
  });

  test("names a startup dependency that has not answered yet", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(
        { ...settings, observabilityStructuredLogs: true },
        { component: "worker" },
      );
      logStartupDependencyWaiting(obs, { label: "NATS", waitedMs: 15_004 });
      logStartupDependencyWaiting(obs, { label: "nats://user:secret@host", waitedMs: 15_004 });
      logStartupDependencyWaiting(obs, { label: "Modal private-registry image", waitedMs: 1_000 });
    } finally {
      console.warn = originalWarn;
    }
    expect(JSON.parse(observed[0]!)).toMatchObject({
      dependency: "NATS",
      errorClass: "StartupDependencyError",
      errorCode: "startup_dependency_waiting",
    });
    expect(observed[0]).toContain(
      "NATS is not ready after 15s; still waiting. Check that it is running",
    );
    expect(observed[1]).not.toContain("secret");
    // A step that builds or downloads is slow without anything being wrong.
    expect(observed[2]).toContain("Modal private-registry image is not ready after 1s");
    expect(observed[2]).not.toContain("credentials");
  });

  test("public structured logs omit identifiers and arbitrary source fields", () => {
    const sentinel = "PUBLIC_LOG_SENTINEL_93fbe7";
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.warn("operation failed", {
        accountId: `account-${sentinel}`,
        workspace_id: `workspace-${sentinel}`,
        "opengeni.session_id": `session-${sentinel}`,
        turnId: `turn-${sentinel}`,
        sourceKey: `source-${sentinel}`,
        consumerId: `consumer-${sentinel}`,
        error: `message-${sentinel}`,
        command: `command-${sentinel}`,
        responseBody: `body-${sentinel}`,
        endpoint: `https://provider.example/${sentinel}`,
        toolResult: `result-${sentinel}`,
        errorClass: "OperationError",
        errorCode: "worker_operation_failed",
        status: 503,
        origin: "worker",
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(observed).toHaveLength(1);
    expect(observed[0]).not.toContain(sentinel);
    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "operation failed",
      errorClass: "OperationError",
      errorCode: "worker_operation_failed",
      status: 503,
      origin: "worker",
    });
  });

  test("public structured logs fail closed for unknown ordinary attributes", () => {
    const sentinel = "PUBLIC_ORDINARY_ATTRIBUTE_SENTINEL_8d0cc3";
    const observed: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.info("fixed operational message", {
        method: "GET",
        status: 200,
        arbitraryDiagnostic: sentinel,
      });
    } finally {
      console.log = originalLog;
    }

    expect(observed).toHaveLength(1);
    expect(observed[0]).not.toContain(sentinel);
    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "fixed operational message",
      method: "GET",
      status: 200,
    });
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("arbitraryDiagnostic");
  });

  test("reviewed operational codes retain fixed descriptions, never raw exception messages", () => {
    const sentinel = "PRIVATE_OPERATIONAL_MESSAGE_SENTINEL_98cabc";
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "worker", now: () => 1 });
      for (const [errorClass, errorCode] of [
        ["ParallelSessionTitleGenerationError", "parallel_session_title_generation_failed"],
        ["ParallelSessionTitlePersistenceError", "parallel_session_title_persistence_failed"],
        ["KnowledgeIndexOperationError", "knowledge_index_embedding_failed"],
        ["WorkerOperationError", "worker_operation_failed"],
        ["IndependentSessionTitleError", "independent_session_title_provider_request_failed"],
      ]) {
        obs.warn("fixed operational failure", {
          errorClass,
          errorCode,
          origin: "worker",
          errorMessage: sentinel,
          error: sentinel,
          cause: sentinel,
          status: 503,
          sessionTitleErrorName: "RateLimitError",
          providerErrorCode: "rate_limit_exceeded",
        });
      }
      obs.warn("unknown operational failure", {
        errorClass: "UnreviewedFailure",
        errorCode: "unreviewed_failure",
        errorMessage: sentinel,
        error: sentinel,
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(observed).toHaveLength(6);
    expect(observed.join("\n")).not.toContain(sentinel);
    const records = observed.map((record) => JSON.parse(record));
    expect(records[0]).toMatchObject({
      errorClass: "ParallelSessionTitleGenerationError",
      errorCode: "parallel_session_title_generation_failed",
      errorMessage: "parallel session title generation failed",
      origin: "worker",
      status: 503,
    });
    expect(records[1]).toMatchObject({
      errorClass: "ParallelSessionTitlePersistenceError",
      errorMessage: "parallel session title persistence failed",
    });
    expect(records[2]).toMatchObject({
      errorCode: "knowledge_index_embedding_failed",
      errorMessage: "knowledge index embedding failed",
    });
    expect(records[3]).toMatchObject({
      errorCode: "worker_operation_failed",
      errorMessage: "worker operation failed",
    });
    expect(records[4]).toMatchObject({
      errorClass: "IndependentSessionTitleError",
      errorCode: "independent_session_title_provider_request_failed",
      errorMessage: "independent session title provider request failed",
      sessionTitleErrorName: "RateLimitError",
      providerErrorCode: "rate_limit_exceeded",
      status: 503,
    });
    expect(records[5]).toMatchObject({ errorClass: "OperationError" });
    expect(records[5]).not.toHaveProperty("errorCode");
    expect(records[5]).not.toHaveProperty("errorMessage");
  });

  test("public structured logs admit only validated opaque sandbox correlation keys", () => {
    const observed: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "worker", now: () => 1 });
      obs.info("valid", {
        sandboxLeaseKey: "slk_0123456789abcdef0123456789abcdef",
        workspaceId: "workspace-must-not-leak",
      });
      obs.info("invalid", { sandboxLeaseKey: "raw-workspace-or-group-id" });
    } finally {
      console.log = originalLog;
    }

    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "valid",
      sandboxLeaseKey: "slk_0123456789abcdef0123456789abcdef",
    });
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("workspaceId");
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("sandboxLeaseKey");
  });

  test("public structured logs admit web client route patterns, never concrete paths", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.warn("valid", {
        surface: "web",
        reason: "chunk_load",
        clientRoute: "/workspaces/$workspaceId/sessions/$sessionId",
        clientRevision: "0123456789abcdef0123456789abcdef01234567",
      });
      obs.warn("concrete", {
        clientRoute: "/workspaces/3f2a9c1e-0000-4000-8000-000000000001/sessions",
        clientRevision: "rev with spaces",
      });
      obs.warn("unknown", { clientRoute: "unknown", clientRevision: "dev" });
    } finally {
      console.warn = originalWarn;
    }

    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "valid",
      surface: "web",
      reason: "chunk_load",
      clientRoute: "/workspaces/$workspaceId/sessions/$sessionId",
      clientRevision: "0123456789abcdef0123456789abcdef01234567",
    });
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("clientRoute");
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("clientRevision");
    expect(JSON.parse(observed[2]!)).toMatchObject({
      clientRoute: "unknown",
      clientRevision: "dev",
    });
  });

  test("public structured logs admit a desktop app version, never other text", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      for (const clientAppVersion of [
        "0.1.32",
        "1.2.3-beta.4",
        "unknown",
        "0.1",
        "x0.1.32",
        "0.1.32 (Mac)",
      ]) {
        obs.warn("version", { clientAppVersion });
      }
    } finally {
      console.warn = originalWarn;
    }
    expect(observed.map((line) => JSON.parse(line).clientAppVersion ?? null)).toEqual([
      "0.1.32",
      "1.2.3-beta.4",
      "unknown",
      null,
      null,
      null,
    ]);
  });

  test("public structured logs admit projected web client error text and nothing raw", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    const stack = "TypeError: x is undefined\n    at A (https://app.example.test/assets/a.js:1:2)";
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.warn("projected", {
        clientErrorName: "TypeError",
        clientErrorMessage: "token=[redacted] rejected",
        clientErrorStack: stack,
        clientComponentStack: "\n    at ArtifactPageChrome\n    at Suspense",
      });
      obs.warn("raw", {
        clientErrorName: "x".repeat(129),
        clientErrorMessage: "token=abc rejected",
        clientErrorStack: "GET https://api.example.test/v1/files?sig=abc",
        clientComponentStack: 42,
        clientErrorCode: "free text under an unreviewed name",
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(JSON.parse(observed[0]!)).toMatchObject({
      clientErrorName: "TypeError",
      clientErrorMessage: "token=[redacted] rejected",
      clientErrorStack: stack,
      clientComponentStack: "\n    at ArtifactPageChrome\n    at Suspense",
    });
    const raw = JSON.parse(observed[1]!);
    for (const key of [
      "clientErrorName",
      "clientErrorMessage",
      "clientErrorStack",
      "clientComponentStack",
      "clientErrorCode",
    ]) {
      expect(raw).not.toHaveProperty(key);
    }
  });

  test("public structured logs retain only grammar-validated request correlation ids", () => {
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.warn("valid", {
        correlationId: "request.2026-08-19:abc_123",
        errorClass: "HttpOperationError",
        errorCode: "internal_error",
        status: 502,
        workspaceId: "workspace-must-not-leak",
      });
      obs.warn("invalid", {
        correlationId: "request id with spaces and bearer material",
        errorClass: "HttpOperationError",
        errorCode: "internal_error",
        status: 502,
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "valid",
      correlationId: "request.2026-08-19:abc_123",
      errorClass: "HttpOperationError",
      errorCode: "internal_error",
      status: 502,
    });
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("workspaceId");
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("correlationId");
  });

  test("HTTP failure logs keep bounded request and cause context without error text or credentials", () => {
    const sentinel = "HTTP_DIAGNOSTIC_SECRET_CANARY";
    const observed: string[] = [];
    const originalError = console.error;
    console.error = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.error("HTTP request failed", {
        errorClass: "HttpOperationError",
        errorCode: "internal_error",
        status: 500,
        method: "GET",
        route: "/v1/workspaces/:workspaceId/mcp",
        reasonKind: "TypeError",
        diagnosticId: "00000000-0000-4000-8000-000000000001",
        correlationId: "request-1",
        error: new Error(sentinel),
        errorMessage: sentinel,
        authorization: sentinel,
        cookie: sentinel,
        body: sentinel,
        sessionId: sentinel,
      });
      obs.error("HTTP request failed", {
        errorClass: "HttpOperationError",
        errorCode: "internal_error",
        status: 500,
        method: sentinel,
        route: `/v1/workspaces/workspace/mcp?token=${sentinel}`,
        reasonKind: sentinel,
        diagnosticId: sentinel,
      });
    } finally {
      console.error = originalError;
    }
    expect(JSON.parse(observed[0]!)).toMatchObject({
      method: "GET",
      route: "/v1/workspaces/:workspaceId/mcp",
      reasonKind: "TypeError",
      diagnosticId: "00000000-0000-4000-8000-000000000001",
      correlationId: "request-1",
    });
    for (const field of ["method", "route", "reasonKind", "diagnosticId"]) {
      expect(JSON.parse(observed[1]!)).not.toHaveProperty(field);
    }
    expect(observed.join("\n")).not.toContain(sentinel);
  });

  test("public fatal diagnostics retain only closed structural fields", () => {
    const sentinel = "PUBLIC_FATAL_DIAGNOSTIC_SENTINEL_1c3f91";
    const observed: string[] = [];
    const originalError = console.error;
    console.error = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.error("fixed fatal diagnostic", {
        errorClass: "ApiFatalOperationError",
        errorCode: "api_unhandled_rejection",
        origin: "api",
        phase: "running",
        reasonKind: "object",
        correlationId: "api-fatal.test-public",
        rejection: sentinel,
      });
      obs.error("invalid fatal diagnostic", {
        errorClass: "ApiFatalOperationError",
        errorCode: "api_uncaught_exception",
        origin: "api",
        phase: sentinel,
        reasonKind: sentinel,
        correlationId: `invalid correlation ${sentinel}`,
      });
    } finally {
      console.error = originalError;
    }

    expect(observed).toHaveLength(2);
    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "fixed fatal diagnostic",
      errorClass: "ApiFatalOperationError",
      errorCode: "api_unhandled_rejection",
      origin: "api",
      phase: "running",
      reasonKind: "object",
      correlationId: "api-fatal.test-public",
    });
    expect(observed.join("\n")).not.toContain(sentinel);
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("phase");
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("reasonKind");
    expect(JSON.parse(observed[1]!)).not.toHaveProperty("correlationId");
  });

  test("physical cancellation logs retain duration and safe sandbox correlation", () => {
    const observed: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "worker", now: () => 1 });
      obs.info("agent turn physical cancellation completed", {
        durationMs: 1_487,
        sandboxLeaseKey: "slk_0123456789abcdef0123456789abcdef",
        "opengeni.session_id": "session-must-not-leak",
        "opengeni.turn_id": "turn-must-not-leak",
        "opengeni.attempt_id": "attempt-must-not-leak",
      });
    } finally {
      console.log = originalLog;
    }

    expect(observed).toHaveLength(1);
    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "agent turn physical cancellation completed",
      durationMs: 1_487,
      sandboxLeaseKey: "slk_0123456789abcdef0123456789abcdef",
    });
    expect(observed[0]).not.toContain("must-not-leak");
  });

  test("public diagnostics retain safe operation fields and validated lease correlation", () => {
    const sentinel = "DIAGNOSTIC_PRIVATE_SENTINEL_6a44f8";
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.warn("Channel-A operation failed", {
        errorClass: "SandboxChannelAOperationError",
        errorCode: "sandbox_channel_a_provider_unavailable",
        origin: "api",
        status: 503,
        backend: "modal",
        op: "git.read-batch",
        reason: "provider_unavailable",
        outcome: "failed",
        durationMs: 812,
        sandboxLeaseKey: "slk_0123456789abcdef0123456789abcdef",
        workspaceId: sentinel,
        error: sentinel,
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(observed).toHaveLength(1);
    expect(observed[0]).not.toContain(sentinel);
    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "Channel-A operation failed",
      errorClass: "SandboxChannelAOperationError",
      errorCode: "sandbox_channel_a_provider_unavailable",
      origin: "api",
      status: 503,
      backend: "modal",
      op: "git.read-batch",
      reason: "provider_unavailable",
      outcome: "failed",
      durationMs: 812,
      sandboxLeaseKey: "slk_0123456789abcdef0123456789abcdef",
    });
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("workspaceId");
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("error");
  });

  test("Channel-A diagnostics reject unreviewed operational values", () => {
    const sentinel = "DIAGNOSTIC_VALUE_SENTINEL_58c2";
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "api", now: () => 1 });
      obs.warn("Channel-A operation failed", {
        errorClass: "SandboxChannelAOperationError",
        errorCode: "sandbox_channel_a_operation_failed",
        backend: sentinel,
        op: sentinel,
        outcome: sentinel,
        reason: sentinel,
        durationMs: -1,
        sandboxLeaseKey: `slk_${sentinel}`,
      });
    } finally {
      console.warn = originalWarn;
    }

    const parsed = JSON.parse(observed[0]!);
    expect(observed[0]).not.toContain(sentinel);
    expect(parsed).not.toHaveProperty("backend");
    expect(parsed).not.toHaveProperty("op");
    expect(parsed).not.toHaveProperty("outcome");
    expect(parsed).not.toHaveProperty("reason");
    expect(parsed).not.toHaveProperty("durationMs");
    expect(parsed).not.toHaveProperty("sandboxLeaseKey");
  });

  test("public diagnostics reject syntactically valid secret-shaped classes and codes", () => {
    const sentinel = "SECRET_SENTINEL_123";
    const SecretSentinelError = class SECRET_SENTINEL_123 extends Error {};
    const exactError = Object.assign(new SecretSentinelError(`exact ${sentinel}`), {
      name: sentinel,
      code: sentinel,
      status: 503,
      cause: { exact: sentinel },
    });
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, { component: "worker", now: () => 1 });
      obs.warn("operation failed", {
        errorClass: exactError.constructor.name,
        errorCode: exactError.code,
        status: exactError.status,
        origin: sentinel,
        arbitraryDiagnostic: sentinel,
      });
    } finally {
      console.warn = originalWarn;
    }

    expect(exactError.message).toBe(`exact ${sentinel}`);
    expect(exactError.constructor.name).toBe(sentinel);
    expect(exactError.code).toBe(sentinel);
    expect(observed).toHaveLength(1);
    expect(observed[0]).not.toContain(sentinel);
    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "operation failed",
      errorClass: "OperationError",
      status: 503,
    });
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("errorCode");
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("origin");
    expect(JSON.parse(observed[0]!)).not.toHaveProperty("arbitraryDiagnostic");
  });

  test("OTLP exporter failures expose only a fixed structural diagnostic", async () => {
    const sentinel = "OTLP_EXPORT_SENTINEL_d3d7f1";
    const observed: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => observed.push(String(message));
    try {
      const obs = createObservability(settings, {
        component: "worker",
        exporter: async () => {
          throw Object.assign(new Error(`collector body ${sentinel}`), {
            name: sentinel,
            code: sentinel,
            endpoint: `https://collector.example/${sentinel}`,
          });
        },
      });
      obs.startSpan("worker.operation").end();
      await obs.flush();
    } finally {
      console.warn = originalWarn;
    }

    expect(observed).toHaveLength(1);
    expect(observed[0]).not.toContain(sentinel);
    expect(JSON.parse(observed[0]!)).toMatchObject({
      message: "OTLP span export failed",
      errorClass: "TelemetryExportError",
      errorCode: "otlp_export_failed",
      origin: "observability",
    });
  });

  test("publishes every tenancy compatibility lane at zero before any use", async () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    const metrics = await obs.prometheusMetrics();
    for (const lane of TENANCY_COMPATIBILITY_LANES) {
      expect(metrics).toContain(`lane="${lane}"`);
    }
    // An operator watching the migration drain must be able to tell "this lane
    // is already dead" from "this lane was never wired up".
    expect(
      metrics
        .split("\n")
        .filter((line) => line.startsWith("opengeni_tenancy_compatibility_lane_uses_total{")),
    ).toHaveLength(TENANCY_COMPATIBILITY_LANES.length);
    expect(metrics).toContain(
      "# HELP opengeni_tenancy_compatibility_lane_uses_total " +
        "Live uses of an organization-tenancy compatibility lane, by lane.",
    );
  });

  test("counts one compatibility-lane use with the lane as its only label", async () => {
    const obs = createObservability(settings, { component: "worker", now: () => 1 });
    recordTenancyCompatibilityLaneUse(obs, "workspace_writer_unattributed");
    recordTenancyCompatibilityLaneUse(obs, "workspace_writer_unattributed");

    const metrics = await obs.prometheusMetrics();
    const sample = (lane: string): string =>
      metrics
        .split("\n")
        .find(
          (line) =>
            line.startsWith("opengeni_tenancy_compatibility_lane_uses_total{") &&
            line.includes(`lane="${lane}"`),
        ) ?? "";
    expect(sample("workspace_writer_unattributed")).toMatch(/\s2$/);
    // Content-free: only the reviewed lane name plus the registry's fixed
    // deployment labels. No tenant, subject, connection, or resource identity.
    const labels = sample("workspace_writer_unattributed").slice(
      sample("workspace_writer_unattributed").indexOf("{") + 1,
      sample("workspace_writer_unattributed").indexOf("}"),
    );
    expect(
      labels
        .split(",")
        .map((pair) => pair.split("=")[0])
        .sort(),
    ).toEqual(["component", "deployment_revision", "environment", "lane", "service"]);
  });

  test("ignores a lane name outside the reviewed set and a missing observability", async () => {
    const obs = createObservability(settings, { component: "api", now: () => 1 });
    recordTenancyCompatibilityLaneUse(
      obs,
      "connection_id_47f0d0a1" as unknown as (typeof TENANCY_COMPATIBILITY_LANES)[number],
    );
    expect(() =>
      recordTenancyCompatibilityLaneUse(null, "workspace_writer_unattributed"),
    ).not.toThrow();
    expect(() =>
      recordTenancyCompatibilityLaneUse(undefined, "workspace_writer_unattributed"),
    ).not.toThrow();

    const metrics = await obs.prometheusMetrics();
    expect(metrics).not.toContain("connection_id_47f0d0a1");
  });

  test("a compatibility-lane registry failure never escapes to the caller", () => {
    const obs = createObservability(settings, { component: "api", now: () => 1 });
    const failing = Object.create(obs) as typeof obs;
    failing.incrementCounter = () => {
      throw new Error("registry unhealthy");
    };
    expect(() =>
      recordTenancyCompatibilityLaneUse(failing, "workspace_writer_unattributed"),
    ).not.toThrow();
  });
});
