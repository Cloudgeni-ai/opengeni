import { expect, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { APIConnectionTimeoutError } from "openai";
import {
  buildOpenAIClientFromSettings,
  ModelStreamIdleTimeoutError,
  ResponsesStreamingTerminalError,
} from "@opengeni/runtime";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import {
  providerRecoveryResult,
  providerRecoveryJitterMs,
} from "../src/activities/agent-turn/errors/provider-recovery";
import {
  providerRecoveryCause,
  readProviderRecoveryObservation,
  recordProviderRecoveryOutcome,
} from "../src/activities/agent-turn/provider-recovery-metrics";

test("spread only adds to the existing provider delay and never changes the retry budget", () => {
  for (const failureCode of [
    "provider_rate_limited",
    "provider_unavailable",
    "upstream_connectivity_unavailable",
  ]) {
    for (let attemptNumber = 1; attemptNumber <= 5; attemptNumber += 1) {
      const base = providerRecoveryResult({ failureCode, attemptNumber, retryAfterMs: 80_000 });
      if (base.status !== "recovering") throw new Error("Expected recovery");
      for (const jitterSample of [0, 0.2, 0.9, 1, -1, NaN, Infinity]) {
        const spread = providerRecoveryResult({
          failureCode,
          attemptNumber,
          retryAfterMs: 80_000,
          jitterSample,
        });
        if (spread.status !== "recovering") throw new Error("Expected recovery");
        expect(spread.continueDelayMs).toBeGreaterThanOrEqual(base.continueDelayMs);
        expect(spread.continueDelayMs).toBeLessThanOrEqual(base.continueDelayMs + 5_000);
      }
    }
    expect(providerRecoveryResult({ failureCode, attemptNumber: 6, jitterSample: 1 }).status).toBe(
      "exhausted",
    );
  }
  expect(providerRecoveryJitterMs(2_000, 1)).toBe(400);
  expect(
    new Set(Array.from({ length: 100 }, (_, i) => providerRecoveryJitterMs(60_000, i / 100))).size,
  ).toBe(100);
  expect(
    providerRecoveryResult({
      failureCode: "mcp_transport_timeout",
      attemptNumber: 1,
      jitterSample: 1,
    }),
  ).toEqual({ status: "recovering", continueDelayMs: 2_000 });
});

test("sandbox setup retries after a host's agents reconnect together are spread, not in lockstep", () => {
  for (let attemptNumber = 1; attemptNumber <= 3; attemptNumber += 1) {
    const base = providerRecoveryResult({
      failureCode: "sandbox_command_start_unavailable",
      attemptNumber,
    });
    const spread = providerRecoveryResult({
      failureCode: "sandbox_command_start_unavailable",
      attemptNumber,
      jitterSample: 1,
    });
    if (base.status !== "recovering" || spread.status !== "recovering") {
      throw new Error("Expected recovery");
    }
    expect(spread.continueDelayMs).toBeGreaterThan(base.continueDelayMs);
    expect(spread.continueDelayMs).toBeLessThanOrEqual(base.continueDelayMs + 5_000);
  }
});

test("an SDK wrapper cannot turn a definitive HTTP refusal into an automatic retry", () => {
  for (const status of [400, 401, 403, 404, 413, 422]) {
    const cause = Object.assign(new Error("rate limit / overloaded / connection error"), {
      status,
    });
    const wrapped = new Error("rate limit / overloaded / connection error", { cause });
    expect(agentRunFailurePayload(wrapped).retryable).not.toBe(true);
  }
  for (const [status, code] of [
    [429, "provider_rate_limited"],
    [503, "provider_unavailable"],
  ] as const) {
    expect(
      agentRunFailurePayload(
        new Error("SDK wrapper", {
          cause: Object.assign(new Error("Provider refused"), { status }),
        }),
      ),
    ).toMatchObject({ code, retryable: true });
  }
  expect(
    agentRunFailurePayload(
      Object.assign(new Error("overloaded"), {
        status: 403,
        cause: Object.assign(new Error("inner"), { status: 503 }),
      }),
    ).retryable,
  ).not.toBe(true);
});

test("worker retry settings issue one physical Azure request per failed attempt", async () => {
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      requests += 1;
      return Response.json(
        { error: { code: "rate_limit_exceeded", message: "Busy" } },
        {
          status: 429,
          headers: { "retry-after-ms": "1" },
        },
      );
    },
  });
  try {
    const client = buildOpenAIClientFromSettings(
      testSettings({
        openaiProvider: "azure",
        azureOpenaiBaseUrl: `${server.url}openai/v1`,
        azureOpenaiApiKey: "fixture",
        openaiMaxRetries: 0,
      }),
    );
    let failure: unknown;
    try {
      await client.responses.create({ model: "fixture", input: "Hello" });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ status: 429 });
    expect(requests).toBe(1);
  } finally {
    server.stop(true);
  }
});

test("stream failures and successful recovery emit structural model metrics", async () => {
  const observation = readProviderRecoveryObservation({
    providerRecoveryReason: "provider_rate_limited",
    providerRecoveryStartedAt: "2026-01-01T00:00:00Z",
  });
  expect(observation).toEqual({
    cause: "rate_limited",
    startedAt: Date.parse("2026-01-01T00:00:00Z"),
  });
  expect(
    readProviderRecoveryObservation({ providerRecoveryReason: "mcp_transport_timeout" }),
  ).toBeUndefined();
  const streamError = new ResponsesStreamingTerminalError("response.failed", {
    code: "rate_limit_exceeded",
    message: "synthetic provider diagnostic",
  });
  const cause = providerRecoveryCause(agentRunFailurePayload(streamError).code);
  expect(cause).toBe("rate_limited");
  const observability = createObservability(testSettings(), { component: "worker-turn" });
  const route = { provider: "fixture", model: "fixture/model" };
  recordProviderRecoveryOutcome(observability, {
    route,
    cause: cause!,
    outcome: "scheduled",
    delayMs: 62_000,
  });
  recordProviderRecoveryOutcome(observability, {
    route,
    cause: cause!,
    outcome: "recovered",
    elapsedMs: 68_000,
  });
  const metrics = await observability.prometheusMetrics();
  expect(metrics).toMatch(/opengeni_model_recovery_total\{[^}]*outcome="scheduled"[^}]*\} 1/);
  expect(metrics).toMatch(/opengeni_model_recovery_total\{[^}]*outcome="recovered"[^}]*\} 1/);
  expect(metrics).toMatch(/opengeni_model_recovery_delay_seconds_sum\{[^}]*\} 62/);
  expect(metrics).toMatch(/opengeni_model_recovery_duration_seconds_sum\{[^}]*\} 68/);
  expect(metrics).not.toMatch(/synthetic provider diagnostic|session_id|workspace_id|request_id/);
});

test("a stalled model stream is a finite retryable provider failure, never terminal", () => {
  for (const kind of ["bytes", "progress"] as const) {
    const stall = new ModelStreamIdleTimeoutError("azure-sol", kind, 300_000, 512);
    // The Agents SDK and provider wrappers may nest the transport error.
    const wrapped = new Error("Responses stream failed", { cause: stall });
    for (const error of [stall, wrapped]) {
      const payload = agentRunFailurePayload(error);
      expect(payload).toMatchObject({
        code: "provider_unavailable",
        retryable: true,
        timeoutClass: kind === "bytes" ? "idle_stream" : "progress_stream",
        responseObserved: true,
      });
      expect(payload.error).toContain("300s");
    }
  }
  // Same finite same-turn budget as every transient provider failure.
  for (let attemptNumber = 1; attemptNumber <= 5; attemptNumber += 1) {
    expect(
      providerRecoveryResult({ failureCode: "provider_unavailable", attemptNumber }).status,
    ).toBe("recovering");
  }
  expect(providerRecoveryResult({ failureCode: "provider_unavailable", attemptNumber: 6 })).toEqual(
    { status: "exhausted", providerRecoveryCount: 5, maxProviderRecoveryCount: 5 },
  );
  expect(
    providerRecoveryCause(
      agentRunFailurePayload(new ModelStreamIdleTimeoutError("p", "bytes", 1, 0)).code,
    ),
  ).toBe("unavailable");
});

test("a fetch-layer TimeoutError recovers the same turn; explicit cancellation does not", () => {
  // Bun's fetch raises this DOMException after five idle minutes mid-stream.
  const timeout = new DOMException("The operation timed out.", "TimeoutError");
  for (const error of [timeout, new Error("stream failed", { cause: timeout })]) {
    expect(agentRunFailurePayload(error)).toMatchObject({
      code: "provider_unavailable",
      retryable: true,
      timeoutClass: "transport",
      detail: error.message,
    });
  }
  const aborted = new DOMException("The operation was aborted.", "AbortError");
  expect(agentRunFailurePayload(aborted).retryable).not.toBe(true);
  // A real HTTP refusal stays authoritative even when its text mentions a timeout.
  const refused = Object.assign(new Error("The operation timed out."), { status: 400 });
  expect(agentRunFailurePayload(refused).retryable).not.toBe(true);
});

test("the OpenAI SDK's request timeout recovers the same turn like the fetch timeout it replaces", () => {
  // The SDK turns Bun's five-minute fetch TimeoutError into this statusless
  // error and drops the original as `cause`; a rate-limited Gemini request that
  // hung before headers ended the whole turn this way.
  const sdkTimeout = new APIConnectionTimeoutError();
  expect(sdkTimeout.message).toBe("Request timed out.");
  for (const error of [sdkTimeout, new Error("model call failed", { cause: sdkTimeout })]) {
    expect(agentRunFailurePayload(error)).toMatchObject({
      code: "provider_unavailable",
      retryable: true,
      timeoutClass: "transport",
    });
  }
  // The bare text alone has no provider provenance and stays non-retryable.
  expect(agentRunFailurePayload(new Error("Request timed out.")).retryable).not.toBe(true);
  // A confirmed Codex turn keeps its own fail-closed timeout policy.
  expect(agentRunFailurePayload(sdkTimeout, { isCodexTurn: true })).toMatchObject({
    code: "codex_response_timeout",
    retryable: false,
  });
  // ...however the SDK error is wrapped.
  const wrapped = new Error("model call failed", { cause: sdkTimeout });
  expect(agentRunFailurePayload(wrapped, { isCodexTurn: true }).retryable).not.toBe(true);
  // A Codex turn's fetch-layer timeout keeps its existing transport recovery.
  const fetchTimeout = new DOMException("The operation timed out.", "TimeoutError");
  expect(agentRunFailurePayload(fetchTimeout, { isCodexTurn: true })).toMatchObject({
    code: "provider_unavailable",
    timeoutClass: "transport",
  });
});
