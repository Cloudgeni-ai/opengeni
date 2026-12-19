import { expect, test } from "bun:test";
import { APIError } from "openai";
import { failureOrigin } from "@opengeni/observability";
import { IncompleteChatCompletionError } from "@opengeni/runtime";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors";
import { settlingTurnFailureOrigin } from "../src/activities/agent-turn/failure-attribution";
import {
  logProviderStreamFailure,
  markProviderStreamFailure,
  PROVIDER_STREAM_FAILED_CODE,
} from "../src/activities/agent-turn/provider-stream-failure";

// What the OpenAI SDK throws for a Chat Completions SSE chunk that carries
// `error` after an HTTP 200 (DeepSeek documents this for a generation that
// fails after it started): no status, and the provider's own fields.
const streamError = (error: Record<string, unknown>) =>
  new APIError(undefined, error, undefined, new Headers());

const PROVIDER_TEXT = "The model failed to generate a complete response. SECRET-PROMPT-ECHO";

test("an unclassified error the provider's stream raised after it started gets its own code", () => {
  const unmarked = streamError({ message: PROVIDER_TEXT });
  // Without stream evidence the payload is what it always was.
  const before = agentRunFailurePayload(unmarked);
  expect(before.code).toBeUndefined();
  expect(before.retryable).toBeUndefined();

  const error = streamError({ message: PROVIDER_TEXT, type: "api_error", code: null });
  markProviderStreamFailure(error);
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

test("a stream failure another classifier names keeps that classification", () => {
  const rateLimited = streamError({ message: "slow down", code: "rate_limit_exceeded" });
  markProviderStreamFailure(rateLimited);
  expect(agentRunFailurePayload(rateLimited)).toMatchObject({
    code: "provider_rate_limited",
    retryable: true,
  });
  const incomplete = new IncompleteChatCompletionError();
  markProviderStreamFailure(incomplete);
  expect(agentRunFailurePayload(incomplete).code).toBe("provider_incomplete_response");
  const overloaded = streamError({ message: "The server is overloaded, please retry" });
  markProviderStreamFailure(overloaded);
  const overloadedPayload = agentRunFailurePayload(overloaded);
  expect(overloadedPayload.code).toBe("provider_unavailable");
  expect(overloadedPayload.retryable).toBe(true);
});

test("a provider stream failure is the customer's on their provider and ours on a deployment-paid one", () => {
  const error = streamError({ message: PROVIDER_TEXT });
  markProviderStreamFailure(error);
  const events = [{ type: "turn.failed", payload: agentRunFailurePayload(error) }];
  for (const upstreamPayer of ["workspace", "organization", "connected_subscription"] as const)
    expect(
      settlingTurnFailureOrigin({}, { upstreamPayer, metering: "external" }, "failed", events),
    ).toBe("customer_provider");
  for (const metering of ["external", "opengeni_credits"] as const)
    expect(
      settlingTurnFailureOrigin(
        {},
        { upstreamPayer: "deployment", metering },
        "failed",
        events,
      ),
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
    { warn: (message, attributes) => lines.push({ message, ...(attributes ? { attributes } : {}) }) },
    {
      correlationId: "turn_0123456789abcdef0123456789abcdef",
      provider: "organization-compatible-9c58b8c2",
      providerKind: "openai-compatible",
      model: "deepseek-v4-flash-0731",
      durationMs: 812.4,
      msAfterFirstByte: 10.2,
      failureCode: PROVIDER_STREAM_FAILED_CODE,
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
    { warn: (message, attributes) => lines.push({ message, ...(attributes ? { attributes } : {}) }) },
    {
      correlationId: "c",
      provider: "p",
      durationMs: 1,
      msAfterFirstByte: 1,
      error: streamError({ message: "x", code: "the prompt said SECRET-PROMPT-ECHO" }),
    },
  );
  expect(JSON.stringify(lines)).not.toContain("SECRET-PROMPT-ECHO");
  // Logging never throws, whatever the observer does.
  expect(() =>
    logProviderStreamFailure(
      {
        warn: () => {
          throw new Error("sink down");
        },
      },
      {
        correlationId: "c",
        provider: "p",
        durationMs: 1,
        msAfterFirstByte: 1,
        error: null,
      },
    ),
  ).not.toThrow();
});
