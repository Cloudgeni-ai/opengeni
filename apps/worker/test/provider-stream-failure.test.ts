import { expect, test } from "bun:test";
import type { StreamEvent } from "@openai/agents";
import { APIError } from "openai";
import { failureOrigin } from "@opengeni/observability";
import {
  AnthropicProtocolError,
  AnthropicRequestError,
  IncompleteModelResponseError,
  isProviderStreamFailure,
  observeProviderStream,
} from "@opengeni/runtime";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { settlingTurnFailureOrigin } from "../src/activities/agent-turn/failure-attribution";
import {
  logProviderStreamFailure,
  PROVIDER_STREAM_FAILED_CODE,
} from "../src/activities/agent-turn/provider-stream-failure";

// What the OpenAI SDK throws for a Chat Completions SSE chunk that carries
// `error` after an HTTP 200 (DeepSeek documents this for a generation that
// fails after it started): no status, and the provider's own fields.
const streamError = (error: Record<string, unknown>) =>
  new APIError(undefined, error, undefined, new Headers());

const PROVIDER_TEXT = "The model failed to generate a complete response. SECRET-PROMPT-ECHO";

const STARTED = { type: "response_started" } as StreamEvent;
const DELTA = { type: "output_text_delta", delta: "Let me" } as StreamEvent;
const DONE = { type: "response_done", response: { id: "r", output: [] } } as unknown as StreamEvent;

/** A provider stream that sends `events` and then raises `error`, read through the runtime boundary. */
async function throughProviderStream<T>(
  error: T,
  events: StreamEvent[] = [STARTED, DELTA],
  signal?: AbortSignal,
): Promise<T> {
  async function* provider(): AsyncIterable<StreamEvent> {
    yield* events;
    throw error;
  }
  try {
    for await (const _event of observeProviderStream(provider(), signal)) {
      // Drained by the consumer.
    }
  } catch (caught) {
    expect(caught).toBe(error);
    return error;
  }
  throw new Error("Expected the provider stream to fail");
}

test("only the provider's own stream failing mid-response is marked", async () => {
  const providerError = () => streamError({ message: "x" });
  expect(isProviderStreamFailure(await throughProviderStream(providerError()))).toBe(true);
  // Before it answered: a synthesized response_started proves no network answer.
  expect(isProviderStreamFailure(await throughProviderStream(providerError(), [STARTED]))).toBe(
    false,
  );
  expect(isProviderStreamFailure(await throughProviderStream(providerError(), []))).toBe(false);
  // After its terminal response.
  expect(
    isProviderStreamFailure(await throughProviderStream(providerError(), [STARTED, DELTA, DONE])),
  ).toBe(false);
  // An aborted request (Stop, Pause, preemption, shutdown) is ours.
  const aborted = new AbortController();
  aborted.abort();
  expect(
    isProviderStreamFailure(
      await throughProviderStream(providerError(), [STARTED, DELTA], aborted.signal),
    ),
  ).toBe(false);
  // Our model adapters' own errors inside the provider's stream are not the
  // provider's: a protocol check, a parser bug.
  for (const ours of [
    new AnthropicProtocolError("Claude tool call did not finish with tool_use"),
    new TypeError("Cannot read properties of undefined (reading 'delta')"),
  ]) {
    const result = await throughProviderStream(ours);
    expect(isProviderStreamFailure(result)).toBe(false);
    expect(agentRunFailurePayload(result).code).not.toBe(PROVIDER_STREAM_FAILED_CODE);
  }
  // An error our handling of an event raises never reaches the provider boundary.
  async function* answering(): AsyncIterable<StreamEvent> {
    yield STARTED;
    yield DELTA;
    yield DELTA;
  }
  const ours = new Error("our transform failed");
  await expect(
    (async () => {
      for await (const event of observeProviderStream(answering(), undefined)) {
        if (event.type === "output_text_delta") throw ours;
      }
    })(),
  ).rejects.toBe(ours);
  expect(isProviderStreamFailure(ours)).toBe(false);
  // A fresh request inside the same logical stream that fails with an HTTP
  // status (a Claude `pause_turn` continuation) never streamed.
  const continuation = new AnthropicRequestError(
    "Claude request failed",
    500,
    "anthropic_request_failed",
    { type: "api_error", message: "x" },
    new Headers(),
  );
  expect(isProviderStreamFailure(await throughProviderStream(continuation))).toBe(false);
  // Claude's own `event: error` mid-response carries a status mapped from its
  // type (529 for overloaded); it is the provider's stream failure all the same.
  const claudeStreamError = new AnthropicRequestError(
    "Claude stream failed (HTTP 529)",
    529,
    "anthropic_stream_error",
    { type: "overloaded_error", message: "Overloaded" },
    new Headers(),
    { streamEvent: true },
  );
  const claudeWrapper = Object.assign(new Error("Claude stream failed (HTTP 529)"), {
    status: 529,
    code: "anthropic_stream_error",
    cause: claudeStreamError,
  });
  expect(isProviderStreamFailure(await throughProviderStream(claudeWrapper))).toBe(true);
  // It keeps its own code; only the log is new for it, with the provider's facts.
  expect(agentRunFailurePayload(claudeWrapper).code).not.toBe(PROVIDER_STREAM_FAILED_CODE);
  const warnings: Record<string, unknown>[] = [];
  logProviderStreamFailure(
    { warn: (_message, attributes) => warnings.push(attributes ?? {}) },
    {
      correlationId: () => "turn_x",
      provider: "claude",
      durationMs: 1,
      failureCode: () => "anthropic_stream_error",
      error: claudeWrapper,
    },
  );
  expect(warnings[0]).toMatchObject({
    providerErrorClass: "AnthropicRequestError",
    providerErrorType: "overloaded_error",
  });
  expect(warnings[0]).not.toHaveProperty("providerErrorCode");
  expect(warnings[0]).not.toHaveProperty("providerStatus");
  expect(
    isProviderStreamFailure(
      await throughProviderStream(new APIError(400, { message: "x" }, undefined, new Headers())),
    ),
  ).toBe(false);
});

test("an unclassified error the provider's stream raised after it started gets its own code", async () => {
  const unmarked = streamError({ message: PROVIDER_TEXT });
  // Without stream evidence the payload is what it always was.
  const before = agentRunFailurePayload(unmarked);
  expect(before.code).toBeUndefined();
  expect(before.retryable).toBeUndefined();

  const error = await throughProviderStream(
    streamError({ message: PROVIDER_TEXT, type: "api_error", code: null }),
  );
  const payload = agentRunFailurePayload(error);
  expect(payload).toMatchObject({
    code: PROVIDER_STREAM_FAILED_CODE,
    retryable: false,
    error: "The model provider ended its response with an error.",
    providerErrorType: "api_error",
  });
  // The provider's own text stays on the record, as detail.
  expect(payload.detail).toContain("The model failed to generate a complete response.");
  expect(payload.providerErrorCode).toBeUndefined();

  // A wrapper of the marked error keeps the evidence.
  const wrapped = new Error(PROVIDER_TEXT, { cause: error });
  expect(agentRunFailurePayload(wrapped).code).toBe(PROVIDER_STREAM_FAILED_CODE);
});

test("a provider's own request rejection mid-stream keeps its uncoded, platform record", async () => {
  for (const fields of [
    { message: PROVIDER_TEXT, type: "invalid_request_error" },
    { message: PROVIDER_TEXT, code: "context_length_exceeded" },
    { message: PROVIDER_TEXT, type: "BadRequest" },
    // A proxy's bare request-shape status as its code (LiteLLM sends "400").
    { message: PROVIDER_TEXT, code: "400" },
    { message: PROVIDER_TEXT, code: 422 },
  ]) {
    const payload = agentRunFailurePayload(await throughProviderStream(streamError(fields)));
    expect(payload.code).toBeUndefined();
    expect(payload.retryable).toBeUndefined();
  }
  // A wrapper's own fields never hide the provider's rejection.
  const rejection = await throughProviderStream(
    streamError({ message: PROVIDER_TEXT, type: "invalid_request_error" }),
  );
  const wrapper = Object.assign(new Error("wrapped", { cause: rejection }), { code: "wrapped" });
  expect(agentRunFailurePayload(wrapper).code).not.toBe(PROVIDER_STREAM_FAILED_CODE);
});

test("a stream failure another classifier names keeps that classification", async () => {
  const rateLimited = await throughProviderStream(
    streamError({ message: "slow down", code: "rate_limit_exceeded" }),
  );
  expect(agentRunFailurePayload(rateLimited)).toMatchObject({
    code: "provider_rate_limited",
    retryable: true,
  });
  const incomplete = await throughProviderStream(new IncompleteModelResponseError());
  expect(agentRunFailurePayload(incomplete)).toMatchObject({
    code: "provider_unavailable",
    retryable: true,
  });
  const overloaded = await throughProviderStream(
    streamError({ message: "The server is overloaded, please retry" }),
  );
  const overloadedPayload = agentRunFailurePayload(overloaded);
  expect(overloadedPayload.code).toBe("provider_unavailable");
  expect(overloadedPayload.retryable).toBe(true);
});

test("a provider stream failure is the customer's on their provider and ours on a deployment-paid one", async () => {
  const error = await throughProviderStream(streamError({ message: PROVIDER_TEXT }));
  const events = [{ type: "turn.failed", payload: agentRunFailurePayload(error) }];
  for (const upstreamPayer of ["workspace", "organization", "connected_subscription"] as const)
    expect(
      settlingTurnFailureOrigin({}, { upstreamPayer, metering: "external" }, "failed", events),
    ).toBe("customer_provider");
  for (const metering of ["external", "opengeni_credits"] as const)
    expect(
      settlingTurnFailureOrigin({}, { upstreamPayer: "deployment", metering }, "failed", events),
    ).toBe("platform");
  // The bare code is what attribution reads, so old records read the same.
  expect(
    failureOrigin({ customerManaged: true, outcome: "failed", code: PROVIDER_STREAM_FAILED_CODE }),
  ).toBe("customer_provider");
  expect(
    failureOrigin({ customerManaged: false, outcome: "failed", code: PROVIDER_STREAM_FAILED_CODE }),
  ).toBe("platform");
});

test("the stream failure log is content-free and carries the ids and route", () => {
  const lines: { message: string; attributes?: Record<string, unknown> }[] = [];
  const error = streamError({ message: PROVIDER_TEXT, type: "api_error", code: "server_error" });
  logProviderStreamFailure(
    {
      warn: (message, attributes) => lines.push({ message, ...(attributes ? { attributes } : {}) }),
    },
    {
      correlationId: () => "turn_0123456789abcdef0123456789abcdef",
      provider: "organization-compatible-9c58b8c2",
      providerKind: "openai-compatible",
      model: "deepseek-v4-flash-0731",
      durationMs: 812.4,
      msAfterFirstByte: 10.2,
      failureCode: () => PROVIDER_STREAM_FAILED_CODE,
      error,
    },
  );
  expect(lines).toEqual([
    {
      message: "model stream failed after first byte",
      attributes: {
        correlationId: "turn_0123456789abcdef0123456789abcdef",
        streamStage: "after_first_byte",
        provider: "organization-compatible-9c58b8c2",
        providerKind: "openai-compatible",
        model: "deepseek-v4-flash-0731",
        durationMs: 812,
        msAfterFirstByte: 10,
        failureCode: PROVIDER_STREAM_FAILED_CODE,
        providerErrorClass: "APIError",
        providerErrorCode: "server_error",
        providerErrorType: "api_error",
      },
    },
  ]);
  expect(JSON.stringify(lines)).not.toContain("SECRET-PROMPT-ECHO");
  // A provider field that is prose, not an identifier, is left out.
  lines.length = 0;
  logProviderStreamFailure(
    {
      warn: (message, attributes) => lines.push({ message, ...(attributes ? { attributes } : {}) }),
    },
    {
      correlationId: () => "c",
      provider: "p",
      durationMs: 1,
      msAfterFirstByte: 1,
      failureCode: () => undefined,
      error: streamError({ message: "x", code: "the prompt said SECRET-PROMPT-ECHO" }),
    },
  );
  expect(JSON.stringify(lines)).not.toContain("SECRET-PROMPT-ECHO");
  // Logging never throws, whatever the observer or the code lookup does.
  expect(() =>
    logProviderStreamFailure(
      {
        warn: () => {
          throw new Error("sink down");
        },
      },
      {
        correlationId: () => "c",
        provider: "p",
        durationMs: 1,
        msAfterFirstByte: 1,
        failureCode: () => undefined,
        error: null,
      },
    ),
  ).not.toThrow();
  expect(() =>
    logProviderStreamFailure(
      { warn: () => undefined },
      {
        correlationId: () => "c",
        provider: "p",
        durationMs: 1,
        failureCode: () => {
          throw new Error("classifier failed");
        },
        error: null,
      },
    ),
  ).not.toThrow();
});
