import { describe, expect, spyOn, test } from "bun:test";
import { createObservability, withTraceContext } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import {
  initializeContextCompactionMetrics,
  recordContextCompaction,
  recordContextCompactionStarted,
} from "../src/observability-metrics/compaction";
import {
  ModelRequestLifecycleMetrics,
  codexRequestTransportLabel,
  recordModelRequestPhase,
} from "../src/observability-metrics/model-requests";
import { recordBatchFlush, StreamTimingMetrics } from "../src/observability-metrics/streaming";
import {
  recordCompanyBrainContributions,
  recordModelInputTokens,
} from "../src/observability-metrics/model-usage";
import {
  recordSandboxLogicalProvision,
  recordSandboxProvisionAttempt,
  recordTurnSandboxEstablishPolicy,
} from "../src/observability-metrics/sandbox-provision";
import {
  recordSessionEventAppendLatency,
  recordSessionEventAppendPhase,
  recordSessionEventPublishLatency,
  sessionEventBatchSizeClass,
} from "../src/observability-metrics/session-events";
import {
  recordTurnStartupMilestone,
  recordTurnStartupPhase,
  recordTurnWorkerPreparationTotal,
  turnStartupCountBucket,
} from "../src/observability-metrics/turn-startup";
import { recordToolPreparationPhase } from "../src/observability-metrics/tool-preparation";

// Streaming SLIs: pin that each new metric hook fires with the right series, the
// right bounded labels, and the right value — so "streaming is sluggish" resolves
// to a number and the layer (model / write / delivery) is attributable.

function worker() {
  return createObservability(testSettings(), { component: "worker" });
}

describe("logical sandbox provision metrics", () => {
  test("separates internal lifecycle retries from one terminal logical outcome", async () => {
    const observability = worker();
    recordSandboxProvisionAttempt(observability, {
      backend: "modal",
      stage: "lease_admission",
      category: "lease_superseded",
      outcome: "retrying",
      durationSeconds: 0.25,
    });
    recordSandboxProvisionAttempt(observability, {
      backend: "modal",
      stage: "resume",
      category: "resume",
      outcome: "completed",
      durationSeconds: 0.5,
    });
    recordSandboxLogicalProvision(observability, {
      backend: "modal",
      stage: "resume",
      category: "none",
      outcome: "completed",
      expected: false,
      internalAttempts: 2,
      durationSeconds: 1,
    });
    recordSandboxLogicalProvision(observability, {
      backend: "modal",
      stage: "lifecycle_wait",
      category: "drain_capture_wait",
      outcome: "expected_transition",
      expected: true,
      internalAttempts: 3,
      durationSeconds: 2,
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_sandbox_provision_attempts_total\{[^}]*category="lease_superseded"[^}]*outcome="retrying"[^}]*stage="lease_admission"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_provisions_total\{[^}]*category="none"[^}]*expected="false"[^}]*outcome="completed"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_provisions_total\{[^}]*category="drain_capture_wait"[^}]*expected="true"[^}]*outcome="expected_transition"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_sandbox_provision_internal_attempts_sum\{[^}]*category="none"[^}]*\} 2\b/,
    );
  });
});

describe("StreamTimingMetrics — TTFT + inter-delta gaps", () => {
  test("first content delta records TTFT from the response (re)start anchor", async () => {
    const observability = worker();
    let now = 1_000;
    const timing = new StreamTimingMetrics(observability, {
      provider: "openai",
      now: () => now,
    });

    now = 2_000; // 1.0s after construction (≈ runStream start)
    timing.onEvent("agent.message.delta");

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_stream_ttft_seconds_sum\{[^}]*provider="openai"[^}]*\} 1\b/);
    expect(metrics).toMatch(
      /opengeni_stream_ttft_seconds_count\{[^}]*provider="openai"[^}]*\} 1\b/,
    );
  });

  test("re-arms TTFT after a non-content event (a post-tool response measures model restart)", async () => {
    const observability = worker();
    let now = 1_000;
    const timing = new StreamTimingMetrics(observability, {
      provider: "openai",
      now: () => now,
    });

    now = 2_000;
    timing.onEvent("agent.message.delta"); // TTFT #1 = 1.0
    now = 3_000;
    timing.onEvent("agent.toolCall.output"); // non-content → re-arm anchor to 3_000
    now = 4_000;
    timing.onEvent("agent.reasoning.delta"); // TTFT #2 = 1.0 (measured from the tool boundary)

    const metrics = await observability.prometheusMetrics();
    // Two observations, summing to 2.0 — the second did NOT include the 1.0s tool gap.
    expect(metrics).toMatch(/opengeni_stream_ttft_seconds_sum\{[^}]*provider="openai"[^}]*\} 2\b/);
    expect(metrics).toMatch(
      /opengeni_stream_ttft_seconds_count\{[^}]*provider="openai"[^}]*\} 2\b/,
    );
  });

  test("inter-delta gaps are measured per class and reset across a boundary", async () => {
    const observability = worker();
    let now = 1_000;
    const timing = new StreamTimingMetrics(observability, {
      provider: "azure",
      now: () => now,
    });

    timing.onEvent("agent.message.delta"); // first — no gap
    now = 1_500;
    timing.onEvent("agent.message.delta"); // gap 0.5
    now = 2_000;
    timing.onEvent("agent.message.delta"); // gap 0.5
    now = 2_500;
    timing.onEvent("agent.toolCall.output"); // boundary → clears the run
    now = 5_000;
    timing.onEvent("agent.message.delta"); // first after boundary — NO gap spanning the tool

    const metrics = await observability.prometheusMetrics();
    // Two gaps of 0.5s each: sum 1.0, count 2 — the 2.5s tool gap is excluded.
    expect(metrics).toMatch(
      /opengeni_stream_inter_delta_gap_seconds_sum\{[^}]*class="message"[^}]*provider="azure"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_stream_inter_delta_gap_seconds_count\{[^}]*class="message"[^}]*provider="azure"[^}]*\} 2\b/,
    );
  });

  test("reasoning and message deltas carry distinct class labels", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "openai",
      now: () => now,
    });

    timing.onEvent("agent.reasoning.delta");
    now = 100;
    timing.onEvent("agent.reasoning.delta"); // reasoning gap 0.1

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_stream_inter_delta_gap_seconds_count\{[^}]*class="reasoning"[^}]*\} 1\b/,
    );
  });

  test("TTFT buckets resolve a slow first token instead of saturating at 10s", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "codex-subscription",
      now: () => now,
    });

    now = 25_000;
    timing.onEvent("agent.reasoning.delta");

    const metrics = await observability.prometheusMetrics();
    for (const le of ["10", "20"]) {
      expect(metrics).toMatch(
        new RegExp(`opengeni_stream_ttft_seconds_bucket\\{[^}]*le="${le}"[^}]*\\} 0\\b`),
      );
    }
    for (const le of ["30", "120", "300"]) {
      expect(metrics).toMatch(
        new RegExp(`opengeni_stream_ttft_seconds_bucket\\{[^}]*le="${le}"[^}]*\\} 1\\b`),
      );
    }
  });

  test("splits Opengeni pre-dispatch work from provider first-content latency", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "codex-subscription",
      now: () => now,
    });

    now = 1_000;
    timing.onModelRequestEntry();
    now = 1_500;
    timing.onModelRequestEntry(); // re-entered admission keeps the earliest entry
    now = 3_000;
    timing.onProviderDispatch(); // ours: 2.0s
    now = 10_000;
    timing.onEvent("agent.reasoning.delta"); // provider any: 7.0s; user TTFT 10.0s
    now = 11_000;
    timing.onEvent("agent.reasoning.delta"); // not a first delta
    now = 15_000;
    timing.onEvent("agent.message.delta"); // provider text: 12.0s

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_request_pre_dispatch_seconds_sum\{[^}]*provider="codex-subscription"[^}]*\} 2\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_provider_ttft_seconds_sum\{[^}]*content="any"[^}]*provider="codex-subscription"[^}]*\} 7\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_provider_ttft_seconds_count\{[^}]*content="any"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_provider_ttft_seconds_sum\{[^}]*content="text"[^}]*provider="codex-subscription"[^}]*\} 12\b/,
    );
    expect(metrics).toMatch(/opengeni_stream_ttft_seconds_sum\{[^}]*\} 10\b/);
  });

  test("transport admission after native dispatch cannot time the previous response as preparation", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "codex-subscription",
      now: () => now,
    });

    now = 1_000;
    timing.onModelRequestEntry("model_entry");
    now = 1_200;
    timing.onProviderDispatch();
    // Native dispatch admission runs outside instrumentedModelFetch. Its inner
    // transport admission therefore follows the dispatch notification.
    timing.onModelRequestEntry("transport");
    now = 6_200;
    expect(timing.completeResponse()?.preDispatchMs).toBe(200);

    // One second of tool work is not preparation for the next model call.
    now = 7_200;
    timing.onModelRequestEntry("model_entry");
    now = 7_400;
    timing.onProviderDispatch();
    timing.onModelRequestEntry("transport");
    now = 8_400;
    expect(timing.completeResponse()).toEqual({
      preDispatchMs: 200,
      timeToFirstTokenMs: null,
      timeToFirstTextMs: null,
      durationMs: 1_000,
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_request_pre_dispatch_seconds_sum\{[^}]*provider="codex-subscription"[^}]*\} 0\.4\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_request_pre_dispatch_seconds_count\{[^}]*provider="codex-subscription"[^}]*\} 2\b/,
    );
  });

  test("transport rechecks before dispatch and on retries do not create model-entry samples", async () => {
    const observability = worker();
    let now = 1_000;
    const timing = new StreamTimingMetrics(observability, { provider: "openai", now: () => now });
    timing.onModelRequestEntry("model_entry");
    now = 1_100;
    timing.onModelRequestEntry("transport");
    now = 1_200;
    timing.onProviderDispatch();
    now = 2_000;
    timing.onModelRequestEntry("transport");
    now = 2_100;
    timing.onProviderDispatch();
    now = 2_300;
    timing.onEvent("agent.message.delta");
    now = 3_000;
    expect(timing.completeResponse()).toEqual({
      preDispatchMs: 200,
      timeToFirstTokenMs: 1_100,
      timeToFirstTextMs: 1_100,
      durationMs: 1_800,
    });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_request_pre_dispatch_seconds_count\{[^}]*provider="openai"[^}]*\} 1\b/,
    );
  });

  test("pre-dispatch stages are exclusive and add up to the request's pre-dispatch time", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "codex-subscription",
      now: () => now,
    });

    timing.onModelRequestEntry("model_entry");
    now = 50; // previous response settled
    timing.enterPreDispatchStage("admission");
    now = 250;
    timing.enterPreDispatchStage("request_build");
    now = 300;
    timing.enterPreDispatchStage("credential");
    now = 400;
    timing.enterPreDispatchStage("request_build");
    now = 410;
    timing.enterPreDispatchStage("dispatch_checkpoint");
    now = 460;
    timing.enterPreDispatchStage("request_audit");
    now = 600;
    timing.enterPreDispatchStage("provider_admission");
    now = 1_400;
    timing.enterPreDispatchStage("transport");
    now = 1_500;
    timing.onProviderDispatch();

    // After dispatch, a continuation's re-admission belongs to no request.
    timing.enterPreDispatchStage("provider_admission");
    now = 9_000;
    timing.onProviderDispatch();

    const metrics = await observability.prometheusMetrics();
    const stageSum = (stage: string) =>
      Number(
        metrics.match(
          new RegExp(
            `opengeni_model_request_pre_dispatch_stage_seconds_sum\\{[^}]*stage="${stage}"[^}]*\\} ([0-9.e-]+)`,
          ),
        )?.[1],
      );
    expect(stageSum("settlement_wait")).toBeCloseTo(0.05, 6);
    expect(stageSum("admission")).toBeCloseTo(0.2, 6);
    // Re-entered stages accumulate within one request.
    expect(stageSum("request_build")).toBeCloseTo(0.06, 6);
    expect(stageSum("credential")).toBeCloseTo(0.1, 6);
    expect(stageSum("dispatch_checkpoint")).toBeCloseTo(0.05, 6);
    expect(stageSum("request_audit")).toBeCloseTo(0.14, 6);
    expect(stageSum("provider_admission")).toBeCloseTo(0.8, 6);
    expect(stageSum("transport")).toBeCloseTo(0.1, 6);
    expect(metrics).toMatch(
      /opengeni_model_request_pre_dispatch_stage_seconds_count\{[^}]*provider="codex-subscription"[^}]*stage="provider_admission"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_request_pre_dispatch_seconds_sum\{[^}]*provider="codex-subscription"[^}]*\} 1\.5\b/,
    );
  });

  test("a request without stage marks reports its whole pre-dispatch time as settlement wait", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, { provider: "openai", now: () => now });
    // Stage marks before any model entry are ignored.
    timing.enterPreDispatchStage("admission");
    timing.onModelRequestEntry("model_entry");
    now = 300;
    timing.onProviderDispatch();

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_request_pre_dispatch_stage_seconds_sum\{[^}]*stage="settlement_wait"[^}]*\} 0\.3\b/,
    );
    expect(metrics).not.toMatch(
      /opengeni_model_request_pre_dispatch_stage_seconds_count\{[^}]*stage="admission"/,
    );
  });

  test("provider TTFT survives a lagging structural event and follows the latest dispatch", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "azure",
      now: () => now,
    });

    timing.onModelRequestEntry();
    now = 100;
    timing.onProviderDispatch(); // first request: tool-call only, no content
    now = 5_000;
    timing.onModelRequestEntry();
    now = 5_200;
    timing.onProviderDispatch(); // transport retry / next request
    now = 5_300;
    timing.onEvent("agent.toolCall.output"); // consumer catches up after dispatch
    now = 6_200;
    timing.onEvent("agent.message.delta");

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_model_request_pre_dispatch_seconds_count\{[^}]*\} 2\b/);
    // 0.1 + 0.2 seconds of our own work.
    expect(metrics).toMatch(/opengeni_model_request_pre_dispatch_seconds_sum\{[^}]*\} 0\.30*\d*\b/);
    expect(metrics).toMatch(
      /opengeni_model_provider_ttft_seconds_sum\{[^}]*content="any"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_provider_ttft_seconds_count\{[^}]*content="any"[^}]*\} 1\b/,
    );
  });

  test("records no provider TTFT without an observed dispatch", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "openai",
      now: () => now,
    });
    now = 1_000;
    timing.onEvent("agent.message.delta");

    const metrics = await observability.prometheusMetrics();
    expect(metrics).not.toContain("opengeni_model_provider_ttft_seconds_count{");
    expect(metrics).not.toContain("opengeni_model_request_pre_dispatch_seconds_count{");
  });

  test("response end to next dispatch splits into before-model-entry and pre-dispatch stages", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, { provider: "openai", now: () => now });

    // First call: no previous response, so no gap sample.
    timing.onModelRequestEntry();
    now = 100;
    timing.onProviderDispatch();
    now = 2_000;
    timing.completeResponse();

    // Tools run, then the SDK asks for the next request.
    now = 2_300;
    timing.onModelRequestEntry();
    timing.enterPreDispatchStage("admission");
    now = 2_350;
    timing.enterPreDispatchStage("request_build");
    now = 2_450;
    timing.onProviderDispatch();

    const metrics = await observability.prometheusMetrics();
    const sum = (phase: string) =>
      Number(
        metrics.match(
          new RegExp(
            `opengeni_model_response_to_next_dispatch_seconds_sum\\{[^}]*phase="${phase}"[^}]*\\} ([0-9.e-]+)`,
          ),
        )?.[1],
      );
    expect(sum("total")).toBeCloseTo(0.45, 6);
    expect(sum("before_model_entry")).toBeCloseTo(0.3, 6);
    expect(sum("admission")).toBeCloseTo(0.05, 6);
    expect(sum("request_build")).toBeCloseTo(0.1, 6);
    expect(metrics).toMatch(
      /opengeni_model_response_to_next_dispatch_seconds_count\{[^}]*phase="total"[^}]*provider="openai"[^}]*\} 1\b/,
    );
  });

  test("a response read after the next request entered starts that request's gap at the read", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, { provider: "openai", now: () => now });

    // Call 1.
    timing.onModelRequestEntry();
    now = 10;
    timing.onProviderDispatch();

    // Call 2 enters before call 1's terminal event is read (twice in a row).
    now = 1_000;
    timing.onModelRequestEntry();
    now = 1_100;
    timing.completeResponse(); // call 1 read during call 2's settlement wait
    now = 1_150;
    timing.enterPreDispatchStage("request_build");
    now = 1_200;
    timing.onProviderDispatch();

    // Call 2 runs for 60 s; call 3 enters before its terminal event is read.
    now = 61_000;
    timing.onModelRequestEntry();
    now = 61_040;
    timing.completeResponse();
    now = 61_100;
    timing.onProviderDispatch();

    const metrics = await observability.prometheusMetrics();
    const series = (phase: string, kind: "sum" | "count") =>
      Number(
        metrics.match(
          new RegExp(
            `opengeni_model_response_to_next_dispatch_seconds_${kind}\\{[^}]*phase="${phase}"[^}]*\\} ([0-9.e-]+)`,
          ),
        )?.[1],
      );
    // Gaps: 1,100 → 1,200 (0.1 s) and 61,040 → 61,100 (0.06 s); never call 2's 60 s.
    expect(series("total", "count")).toBe(2);
    expect(series("total", "sum")).toBeCloseTo(0.16, 6);
    expect(series("before_model_entry", "sum")).toBe(0);
    expect(series("settlement_wait", "sum")).toBeCloseTo(0.05 + 0.06, 6);
    expect(series("request_build", "sum")).toBeCloseTo(0.05, 6);
  });

  test("a response end with no following model entry never carries over a dispatch", async () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, { provider: "openai", now: () => now });
    timing.onProviderDispatch(); // a provider without a model-entry hook
    now = 1_000;
    timing.completeResponse();
    now = 2_000;
    timing.onProviderDispatch(); // claims no model entry; the response end is dropped
    now = 50_000;
    timing.onModelRequestEntry();
    now = 50_100;
    timing.onProviderDispatch();
    const metrics = await observability.prometheusMetrics();
    expect(metrics).not.toContain("opengeni_model_response_to_next_dispatch_seconds_count{");
  });

  test("completeResponse returns each dispatched call's timing exactly once", () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "openai",
      now: () => now,
    });

    // No dispatch observed: no timing.
    expect(timing.completeResponse()).toBeNull();

    now = 1_000;
    timing.onModelRequestEntry();
    now = 1_040;
    timing.onProviderDispatch();
    now = 1_300;
    timing.onEvent("agent.reasoning.delta");
    now = 1_900;
    timing.onEvent("agent.message.delta");
    now = 2_000;
    timing.onEvent("agent.message.delta");
    now = 3_040;
    expect(timing.completeResponse()).toEqual({
      preDispatchMs: 40,
      timeToFirstTokenMs: 260,
      timeToFirstTextMs: 860,
      durationMs: 2_000,
    });
    // A mirrored terminal event for the same call gets nothing.
    expect(timing.completeResponse()).toBeNull();

    // A tool-call-only response has no first text. A transport retry goes
    // through admission again (a second model entry) and re-dispatches; the
    // call keeps its first request's pre-dispatch work and is measured from
    // its first dispatch.
    now = 5_000;
    timing.onModelRequestEntry();
    now = 5_040;
    timing.onProviderDispatch();
    now = 5_495;
    timing.onModelRequestEntry();
    now = 5_500;
    timing.onProviderDispatch();
    now = 5_700;
    timing.onEvent("agent.toolCall.output");
    now = 6_000;
    expect(timing.completeResponse()).toEqual({
      preDispatchMs: 40,
      timeToFirstTokenMs: null,
      timeToFirstTextMs: null,
      durationMs: 960,
    });
  });

  test("a provider continuation (Claude pause_turn) is timed as one call from its first dispatch", () => {
    const observability = worker();
    let now = 0;
    const timing = new StreamTimingMetrics(observability, {
      provider: "claude-subscription",
      now: () => now,
    });
    timing.onModelRequestEntry();
    now = 20;
    timing.onProviderDispatch();
    now = 120;
    timing.onEvent("agent.reasoning.delta");
    now = 1_000;
    timing.onModelRequestEntry();
    now = 1_010;
    timing.onProviderDispatch(); // continuation request, same logical response
    now = 1_400;
    timing.onEvent("agent.message.delta");
    now = 2_020;
    expect(timing.completeResponse()).toEqual({
      preDispatchMs: 20,
      timeToFirstTokenMs: 100,
      timeToFirstTextMs: 1_380,
      durationMs: 2_000,
    });
    expect(timing.completeResponse()).toBeNull();
  });
});

describe("provider request lifecycle diagnostics", () => {
  test("labels Codex request phases with how the request was carried", async () => {
    const observability = worker();
    expect(
      codexRequestTransportLabel({ kind: "websocket", connection: "new", input: "full" }),
    ).toBe("websocket_new");
    expect(
      codexRequestTransportLabel({ kind: "websocket", connection: "reused", input: "incremental" }),
    ).toBe("websocket_incremental");
    expect(codexRequestTransportLabel({ kind: "http" })).toBe("http");
    recordModelRequestPhase(observability, {
      provider: "codex-subscription",
      phase: "first_byte",
      durationSeconds: 0.2,
      transport: codexRequestTransportLabel({
        kind: "websocket",
        connection: "reused",
        input: "full",
      }),
    });
    recordModelRequestPhase(observability, {
      provider: "codex-subscription",
      phase: "handshake",
      durationSeconds: 0.12,
      transport: "websocket_new",
    });
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_request_phase_duration_seconds_count\{[^}]*phase="first_byte"[^}]*transport="websocket_reused"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_request_phase_duration_seconds_count\{[^}]*phase="handshake"[^}]*transport="websocket_new"[^}]*\} 1\b/,
    );
  });

  test("records bounded phase/outcome labels and monotonic duration", async () => {
    const observability = worker();
    recordModelRequestPhase(observability, {
      provider: "codex-subscription",
      phase: "headers",
      durationSeconds: 0.12,
    });
    recordModelRequestPhase(observability, {
      provider: "codex-subscription",
      phase: "first_byte",
      durationSeconds: 0.34,
    });
    recordModelRequestPhase(observability, {
      provider: "codex-subscription",
      phase: "terminal",
      outcome: "completed",
      durationSeconds: 1.2,
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_request_phases_total\{[^}]*outcome=""[^}]*phase="headers"[^}]*provider="codex-subscription"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_request_phases_total\{[^}]*outcome="completed"[^}]*phase="terminal"[^}]*provider="codex-subscription"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_request_phase_duration_seconds_count\{[^}]*phase="first_byte"[^}]*provider="codex-subscription"[^}]*\} 1\b/,
    );
    expect(metrics).not.toContain("requestId");
  });

  test("tracks active SuperGrok requests and valid-event liveness without identity labels", async () => {
    const observability = worker();
    let now = 1_000;
    const lifecycle = new ModelRequestLifecycleMetrics(observability, {
      now: () => now,
      refreshIntervalMs: 60_000,
    });

    lifecycle.start("private-request-id:1", "supergrok-subscription");
    now = 2_500;
    lifecycle.event("private-request-id:1", 1_500);
    now = 7_500;
    lifecycle.refreshGauges();

    let metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_requests_inflight\{[^}]*provider="supergrok-subscription"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_request_oldest_no_event_age_seconds\{[^}]*provider="supergrok-subscription"[^}]*\} 5\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_request_stream_events_total\{[^}]*provider="supergrok-subscription"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_model_request_stream_event_gap_seconds_sum\{[^}]*provider="supergrok-subscription"[^}]*\} 1\.5\b/,
    );
    expect(metrics).not.toContain("private-request-id");

    lifecycle.finish("private-request-id:1");
    metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_requests_inflight\{[^}]*provider="supergrok-subscription"[^}]*\} 0\b/,
    );
    lifecycle.stop();
  });
});

describe("turn startup phase diagnostics", () => {
  test("records cumulative queue-to-milestone SLOs with bounded labels", async () => {
    const observability = worker();
    recordTurnStartupMilestone(observability, {
      milestone: "queue",
      provider: "codex-subscription",
      backend: "modal",
      outcome: "completed",
      durationSeconds: 1.714,
    });
    recordTurnStartupMilestone(observability, {
      milestone: "first_byte",
      provider: "codex-subscription",
      backend: "modal",
      outcome: "completed",
      durationSeconds: 93.168,
    });
    recordTurnStartupMilestone(observability, {
      milestone: "first_byte",
      provider: "codex-subscription",
      backend: "modal",
      outcome: "failed",
      durationSeconds: 120,
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_startup_milestone_duration_seconds_sum\{[^}]*backend="modal"[^}]*milestone="queue"[^}]*outcome="completed"[^}]*provider="codex-subscription"[^}]*\} 1\.714\b/,
    );
    expect(metrics).toMatch(
      /opengeni_turn_startup_milestone_duration_seconds_sum\{[^}]*milestone="first_byte"[^}]*\} 93\.168\b/,
    );
    expect(metrics).toMatch(
      /opengeni_turn_startup_milestone_duration_seconds_count\{[^}]*milestone="first_byte"[^}]*outcome="failed"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_turn_startup_milestone_duration_seconds_bucket\{[^}]*le="7200"[^}]*milestone="queue"[^}]*\}/,
    );
    expect(metrics).not.toContain("sessionId");
    expect(metrics).not.toContain("turnId");
  });

  test("records milestones since turn start separately, excluding time behind an active turn", async () => {
    const observability = worker();
    recordTurnStartupMilestone(observability, {
      milestone: "queue",
      provider: "codex-subscription",
      backend: "modal",
      outcome: "completed",
      durationSeconds: 900,
      sinceAttemptStartSeconds: 0,
    });
    recordTurnStartupMilestone(observability, {
      milestone: "provider_dispatch",
      provider: "codex-subscription",
      backend: "modal",
      outcome: "completed",
      durationSeconds: 903.5,
      sinceAttemptStartSeconds: 3.5,
    });
    recordTurnStartupMilestone(observability, {
      milestone: "first_byte",
      provider: "codex-subscription",
      backend: "modal",
      outcome: "completed",
      durationSeconds: 910,
      sinceAttemptStartSeconds: null,
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_startup_milestone_duration_seconds_sum\{[^}]*milestone="provider_dispatch"[^}]*\} 903\.5\b/,
    );
    expect(metrics).toMatch(
      /opengeni_turn_startup_since_attempt_start_seconds_sum\{[^}]*milestone="provider_dispatch"[^}]*outcome="completed"[^}]*\} 3\.5\b/,
    );
    // The queue milestone has no since-start meaning, and a missing start is
    // never recorded as a fabricated sample.
    expect(metrics).not.toMatch(
      /opengeni_turn_startup_since_attempt_start_seconds_count\{[^}]*milestone="queue"/,
    );
    expect(metrics).not.toMatch(
      /opengeni_turn_startup_since_attempt_start_seconds_count\{[^}]*milestone="first_byte"/,
    );
  });

  test("records one bounded phase series without request identity", async () => {
    const observability = worker();
    recordTurnStartupPhase(observability, {
      phase: "file_materialization",
      provider: "codex-subscription",
      backend: "selfhosted",
      outcome: "completed",
      durationSeconds: 0.42,
      count: 5,
      cache: "disabled",
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_startup_phase_duration_seconds_sum\{[^}]*backend="selfhosted"[^}]*cache="disabled"[^}]*count_bucket="2-5"[^}]*outcome="completed"[^}]*phase="file_materialization"[^}]*provider="codex-subscription"[^}]*\} 0\.42\b/,
    );
    expect(metrics).not.toContain("sessionId");
    expect(metrics).not.toContain("turnId");
    expect(metrics).not.toContain("credentialId");
  });

  test("exposes a trace-only claim lookup before the execution root ends", async () => {
    const observability = worker();
    const root = observability.startSpan("worker.run_agent_segment");
    const spans = spyOn(observability, "startSpan");
    const correlationId = "turn_0123456789abcdef0123456789abcdef";
    try {
      withTraceContext(root, () =>
        recordTurnStartupPhase(observability, {
          phase: "claim_and_policy",
          provider: "codex-subscription",
          backend: "modal",
          outcome: "completed",
          durationSeconds: 0.5,
          executionCorrelationId: correlationId,
        }),
      );
      expect(spans.mock.calls[0]?.[1]).toMatchObject({ correlationId });
      expect(spans.mock.results[0]?.value.traceId).toBe(root.traceId);
      for (const [phase, key] of [
        ["claim_and_policy", "raw-session-id"],
        ["tool_preparation", correlationId],
      ] as const) {
        recordTurnStartupPhase(observability, {
          phase,
          provider: "codex-subscription",
          backend: "modal",
          outcome: "completed",
          durationSeconds: 0.1,
          executionCorrelationId: key,
        });
        expect(spans.mock.calls.at(-1)?.[1]).not.toHaveProperty("correlationId");
      }
      const metrics = await observability.prometheusMetrics();
      expect(metrics).not.toContain(correlationId);
      expect(metrics).not.toContain("correlationId");
      expect(metrics).not.toContain("raw-session-id");
    } finally {
      spans.mockRestore();
      root.end();
    }
  });

  test("separates lazy request preparation from the durable request-start audit", async () => {
    const observability = worker();
    recordTurnStartupPhase(observability, {
      phase: "model_request_preparation",
      provider: "codex-subscription",
      backend: "docker",
      outcome: "completed",
      durationSeconds: 0.21,
    });
    recordTurnStartupPhase(observability, {
      phase: "model_request_audit",
      provider: "codex-subscription",
      backend: "docker",
      outcome: "completed",
      durationSeconds: 0.08,
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_startup_phase_duration_seconds_sum\{[^}]*phase="model_request_preparation"[^}]*\} 0\.21\b/,
    );
    expect(metrics).toMatch(
      /opengeni_turn_startup_phase_duration_seconds_sum\{[^}]*phase="model_request_audit"[^}]*\} 0\.08\b/,
    );
  });

  test("records bounded tool-preparation subphases", async () => {
    const observability = worker();
    for (const phase of [
      "tool_server_construction",
      "tool_required_connect",
      "tool_optional_connect",
      "tool_attempt_catalog_build",
      "tool_attempt_catalog_persist",
    ] as const) {
      recordTurnStartupPhase(observability, {
        phase,
        provider: "codex-subscription",
        backend: "docker",
        outcome: "completed",
        durationSeconds: 0.01,
        count: 1,
      });
    }

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_startup_phase_duration_seconds_count\{[^}]*phase="tool_server_construction"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_turn_startup_phase_duration_seconds_count\{[^}]*phase="tool_attempt_catalog_persist"[^}]*\} 1\b/,
    );
  });

  test("background tool preparation cannot inflate startup histograms", async () => {
    const observability = worker();
    for (const execution of ["blocking", "background"] as const) {
      recordToolPreparationPhase(observability, {
        phase: "optional_connect",
        execution,
        provider: "codex-subscription",
        backend: "modal",
        outcome: "completed",
        durationSeconds: execution === "blocking" ? 0.01 : 30,
      });
    }
    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_startup_phase_duration_seconds_count\{[^}]*phase="tool_optional_connect"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_turn_startup_phase_duration_seconds_sum\{[^}]*phase="tool_optional_connect"[^}]*\} 0\.01\b/,
    );
    expect(metrics).toMatch(
      /opengeni_tool_background_preparation_duration_seconds_sum\{[^}]*phase="optional_connect"[^}]*\} 30\b/,
    );
  });

  test("records worker preparation separately from lazy request phases", async () => {
    const observability = worker();
    recordTurnWorkerPreparationTotal(observability, {
      provider: "codex-subscription",
      backend: "docker",
      outcome: "completed",
      durationSeconds: 1.4,
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_worker_preparation_duration_seconds_sum\{[^}]*backend="docker"[^}]*outcome="completed"[^}]*provider="codex-subscription"[^}]*\} 1\.4\b/,
    );
  });

  test("records only bounded sandbox establish-policy labels", async () => {
    const observability = worker();
    recordTurnSandboxEstablishPolicy(observability, {
      policy: "on-demand",
      reason: "eligible",
      backend: "docker",
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_turn_sandbox_establish_policy_total\{[^}]*backend="docker"[^}]*policy="on-demand"[^}]*reason="eligible"[^}]*\} 1\b/,
    );
    expect(metrics).not.toContain("sessionId");
    expect(metrics).not.toContain("sandboxId");
    expect(metrics).not.toContain("credentialId");
  });

  test("buckets setup cardinality without exposing raw counts", () => {
    expect([-1, Number.NaN, Number.POSITIVE_INFINITY].map(turnStartupCountBucket)).toEqual([
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect([0, 1, 2, 5, 6, 20, 21].map(turnStartupCountBucket)).toEqual([
      "0",
      "1",
      "2-5",
      "2-5",
      "6-20",
      "6-20",
      "21+",
    ]);
  });
});

describe("batcher flush shape", () => {
  test("records flush event count and duration histograms", async () => {
    const observability = worker();
    recordBatchFlush(observability, { events: 50, durationSeconds: 0.01 });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_stream_batch_flush_events_sum\{[^}]*\} 50\b/);
    expect(metrics).toMatch(/opengeni_stream_batch_flush_duration_seconds_count\{[^}]*\} 1\b/);
  });
});

describe("event I/O latency split (write path vs delivery)", () => {
  test("append and publish latency are distinct series", async () => {
    const observability = worker();
    recordSessionEventAppendLatency(observability, { durationSeconds: 0.02 });
    recordSessionEventPublishLatency(observability, { durationSeconds: 0.03 });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(/opengeni_session_event_append_seconds_sum\{[^}]*\} 0\.02\b/);
    expect(metrics).toMatch(/opengeni_session_event_publish_seconds_sum\{[^}]*\} 0\.03\b/);
  });

  test("records bounded append phase attribution without tenant identifiers", async () => {
    const observability = worker();
    recordSessionEventAppendPhase(observability, {
      phase: "turn_attempt_fence",
      eventClass: "mixed",
      eventCount: 12,
      outcome: "rejected",
      durationSeconds: 0.04,
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_session_event_append_phase_seconds_sum\{[^}]*batch_size_class="11-25"[^}]*event_class="mixed"[^}]*outcome="rejected"[^}]*path="turn_attempt"[^}]*phase="turn_attempt_fence"[^}]*\} 0\.04\b/,
    );
    expect(metrics).not.toContain("workspace_id");
    expect(metrics).not.toContain("session_id");
  });

  test("buckets append batch sizes into a closed label set", () => {
    expect([0, 1, 2, 5, 6, 10, 11, 25, 26, 50, 51].map(sessionEventBatchSizeClass)).toEqual([
      "unknown",
      "1",
      "2-5",
      "2-5",
      "6-10",
      "6-10",
      "11-25",
      "11-25",
      "26-50",
      "26-50",
      "51+",
    ]);
  });
});

describe("context-pressure signals", () => {
  test("model input tokens histogram labels by provider and skips non-positive", async () => {
    const observability = worker();
    recordModelInputTokens(observability, "openai", 50_000);
    recordModelInputTokens(observability, "openai", 0); // skipped
    recordModelInputTokens(observability, "openai", -5); // skipped

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_model_input_tokens_sum\{[^}]*provider="openai"[^}]*\} 50000\b/,
    );
    expect(metrics).toMatch(/opengeni_model_input_tokens_count\{[^}]*provider="openai"[^}]*\} 1\b/);
  });

  test("publishes every closed compaction trigger at zero before the first event", async () => {
    const observability = worker();
    initializeContextCompactionMetrics(observability);

    const metrics = await observability.prometheusMetrics();
    for (const trigger of ["auto", "operator", "proactive", "overflow"]) {
      expect(metrics).toMatch(
        new RegExp(
          `opengeni_context_compaction_starts_total\\{[^}]*trigger="${trigger}"[^}]*\\} 0\\b`,
        ),
      );
      expect(metrics).toMatch(
        new RegExp(`opengeni_context_compactions_total\\{[^}]*trigger="${trigger}"[^}]*\\} 0\\b`),
      );
    }
  });

  test("compaction lifecycle metrics update by trigger", async () => {
    const observability = worker();
    initializeContextCompactionMetrics(observability);
    recordContextCompactionStarted(observability, "auto");
    initializeContextCompactionMetrics(observability);
    recordContextCompactionStarted(observability, "operator");
    recordContextCompaction(observability, "overflow");
    recordContextCompaction(observability, "overflow");
    recordContextCompaction(observability, "operator");

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toMatch(
      /opengeni_context_compaction_starts_total\{[^}]*trigger="auto"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_context_compaction_starts_total\{[^}]*trigger="operator"[^}]*\} 1\b/,
    );
    expect(metrics).toMatch(
      /opengeni_context_compactions_total\{[^}]*trigger="overflow"[^}]*\} 2\b/,
    );
    expect(metrics).toMatch(
      /opengeni_context_compactions_total\{[^}]*trigger="operator"[^}]*\} 1\b/,
    );
    expect(metrics).not.toContain("opengeni_context_compaction_last_event_timestamp_seconds");
  });

  test("Company Brain exposure metrics use only bounded classification labels", async () => {
    const observability = worker();
    recordCompanyBrainContributions(observability, {
      attemptId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      sessionRole: "child",
      memoryPromptMode: "retrieval_only",
      instructionPolicySnapshotId: crypto.randomUUID(),
      preferenceSnapshotId: null,
      companyProfileSnapshotId: crypto.randomUUID(),
      contributions: [
        {
          category: "mandatory_rule",
          source: "workspace_instruction_policy",
          inclusionReason: "active_instruction_policy",
          authorityScope: "workspace",
          utf8Bytes: 40,
          estimatedTokens: 10,
        },
      ],
    });

    const metrics = await observability.prometheusMetrics();
    expect(metrics).toContain('category="mandatory_rule"');
    expect(metrics).toContain('session_role="child"');
    expect(metrics).toContain('memory_prompt_mode="retrieval_only"');
    expect(metrics).not.toContain("attemptId");
  });
});
