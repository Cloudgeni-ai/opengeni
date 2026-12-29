import { expect, test } from "bun:test";
import { createObservability } from "../src";

test("structured logs keep closed model-request timeout fields and drop anything else", () => {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  console.log = (line: string) => lines.push(line);
  console.warn = (line: string) => lines.push(line);
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "worker" },
    );
    observability.warn("model request did not complete", {
      timeoutClass: "progress_stream",
      transport: "websocket_incremental",
      lastStreamEventType: "response.reasoning_summary_part.added",
      streamEvents: 12,
      streamProgressEvents: 3,
      msSinceProgress: 600_001,
    });
    observability.warn("model request did not complete", {
      timeoutClass: "something else",
      transport: "carrier pigeon",
      lastStreamEventType: 'leak "quoted request text"',
    });
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
  }
  const [kept, rejected] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(kept).toMatchObject({
    timeoutClass: "progress_stream",
    transport: "websocket_incremental",
    lastStreamEventType: "response.reasoning_summary_part.added",
    streamEvents: 12,
    streamProgressEvents: 3,
    msSinceProgress: 600_001,
  });
  expect(rejected).not.toHaveProperty("timeoutClass");
  expect(rejected).not.toHaveProperty("transport");
  expect(rejected).not.toHaveProperty("lastStreamEventType");
});

test("structured logs keep the closed model-stream failure fields and drop anything else", () => {
  const lines: string[] = [];
  const originalWarn = console.warn;
  console.warn = (line: string) => lines.push(line);
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "worker" },
    );
    observability.warn("model stream failed after first byte", {
      correlationId: "turn_0123456789abcdef0123456789abcdef",
      streamStage: "after_first_byte",
      provider: "organization-compatible-9c58b8c2",
      providerKind: "openai-compatible",
      model: "deepseek-v4-flash-0731",
      durationMs: 812,
      msAfterFirstByte: 10,
      failureCode: "provider_stream_failed",
      providerErrorClass: "APIError",
      providerErrorCode: "server_error",
      providerErrorType: "api_error",
      providerStatus: 500,
      sessionId: "0a258efd-0000-4000-8000-000000000000",
    });
    observability.warn("model stream failed after first byte", {
      streamStage: "the prompt said hello",
      providerKind: "Openai Compatible!",
      failureCode: "The provider said no",
      providerErrorClass: "leak: quoted request text",
    });
  } finally {
    console.warn = originalWarn;
  }
  const [kept, rejected] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(kept).toMatchObject({
    correlationId: "turn_0123456789abcdef0123456789abcdef",
    streamStage: "after_first_byte",
    provider: "organization-compatible-9c58b8c2",
    providerKind: "openai-compatible",
    model: "deepseek-v4-flash-0731",
    durationMs: 812,
    msAfterFirstByte: 10,
    failureCode: "provider_stream_failed",
    providerErrorClass: "APIError",
    providerErrorCode: "server_error",
    providerErrorType: "api_error",
    providerStatus: 500,
  });
  // Raw identifiers stay out, as for every other log.
  expect(kept).not.toHaveProperty("sessionId");
  expect(rejected).not.toHaveProperty("streamStage");
  expect(rejected).not.toHaveProperty("providerKind");
  expect(rejected).not.toHaveProperty("failureCode");
  expect(rejected).not.toHaveProperty("providerErrorClass");
});

test("structured logs keep what a subscription account change records", () => {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "worker" },
    ).info("subscription account changed since previous model call", {
      provider: "codex-subscription",
      model: "codex/gpt-5.5",
      reason: "failover_same_provider",
      promptCacheWarm: true,
      msSincePreviousCall: 20_000,
      connectionId: "0a258efd-0000-4000-8000-000000000000",
    });
  } finally {
    console.log = originalLog;
  }
  const [kept] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(kept).toMatchObject({
    provider: "codex-subscription",
    model: "codex/gpt-5.5",
    reason: "failover_same_provider",
    promptCacheWarm: true,
    msSincePreviousCall: 20_000,
  });
  expect(kept).not.toHaveProperty("connectionId");
});
