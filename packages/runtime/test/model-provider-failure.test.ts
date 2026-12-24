import { describe, expect, test } from "bun:test";
import { APIConnectionError, APIError } from "openai";
import {
  AnthropicRequestError,
  AnthropicStreamInterruptedError,
  IncompleteModelResponseError,
  ResponsesStreamingTerminalError,
  classifyMcpTransportTimeout,
  classifyModelProviderFailure,
  isTransientModelProviderFailure,
  mcpTransportErrorWithRetryMetadata,
} from "../src/index";

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function claude(status: number, type: string, message = "fixture"): AnthropicRequestError {
  return new AnthropicRequestError(
    `Claude request failed (HTTP ${status})`,
    status,
    "anthropic_http_error",
    { type, message },
    new Headers(),
  );
}

function openai(status: number, error: Record<string, unknown>): APIError {
  return APIError.generate(status, { error }, undefined, new Headers());
}

describe("model provider failure classes", () => {
  test("a request the provider timed out before answering is a retryable request timeout", () => {
    for (const error of [
      claude(408, "timeout_error", "Request timed out"),
      openai(408, { type: "timeout_error", message: "Request timed out" }),
      // However the runner or SDK wraps it.
      new Error("model call failed", { cause: claude(408, "timeout_error") }),
    ]) {
      const failure = classifyModelProviderFailure(error);
      expect(failure).toMatchObject({
        failureClass: "request_timeout",
        evidence: "http_status",
        status: 408,
      });
      expect(isTransientModelProviderFailure(failure)).toBe(true);
    }
  });

  test("a real HTTP status decides the class whatever the body says", () => {
    expect(classifyModelProviderFailure(claude(529, "overloaded_error"))).toMatchObject({
      failureClass: "unavailable",
      overloaded: true,
    });
    expect(classifyModelProviderFailure(claude(500, "api_error"))).toMatchObject({
      failureClass: "unavailable",
      overloaded: false,
    });
    expect(classifyModelProviderFailure(claude(429, "rate_limit_error"))).toMatchObject({
      failureClass: "rate_limited",
    });
    // A 4xx that reads like a transient fault is still a request fault.
    for (const message of ["Connection error.", "overloaded", "please retry"]) {
      expect(
        classifyModelProviderFailure(Object.assign(new Error(message), { status: 400 })),
      ).toMatchObject({ failureClass: "rejected", status: 400 });
    }
    expect(
      classifyModelProviderFailure(
        openai(400, { code: "context_length_exceeded", message: "The input is too long." }),
      ),
    ).toMatchObject({
      failureClass: "context_overflow",
      evidence: "provider_code",
      code: "context_length_exceeded",
      status: 400,
    });
    // A throttle that mentions the context window keeps its retry class.
    expect(
      classifyModelProviderFailure(openai(429, { message: "exceeds the context window" })),
    ).toMatchObject({ failureClass: "rate_limited" });
  });

  test("an overflow in another provider's wording is a context overflow", () => {
    for (const body of [
      { code: "input_too_large", message: "Request rejected." },
      {
        message:
          "This model's maximum prompt length is 131072 but the request contains 140000 tokens.",
      },
      {
        message:
          "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
      },
    ]) {
      expect(classifyModelProviderFailure(openai(400, body))).toMatchObject({
        failureClass: "context_overflow",
      });
      expect(classifyModelProviderFailure(openai(429, body))).toMatchObject({
        failureClass: "rate_limited",
      });
    }
  });

  test("a streamed terminal is classified by its closed category", () => {
    const terminal = (error: Record<string, unknown>) =>
      new ResponsesStreamingTerminalError("response.failed", error);
    expect(classifyModelProviderFailure(terminal({ code: "server_is_overloaded" }))).toMatchObject({
      failureClass: "unavailable",
      evidence: "stream_terminal",
    });
    expect(classifyModelProviderFailure(terminal({ code: "slow_down" }))).toMatchObject({
      failureClass: "rate_limited",
    });
    expect(classifyModelProviderFailure(terminal({ code: "content_filter" }))).toMatchObject({
      failureClass: "safety_refusal",
    });
    expect(
      classifyModelProviderFailure(
        terminal({ code: "invalid_prompt", message: "Your input exceeds the context window." }),
      ),
    ).toMatchObject({ failureClass: "context_overflow" });
    expect(classifyModelProviderFailure(terminal({ code: "new_code" }))).toMatchObject({
      failureClass: "rejected",
    });
  });

  test("statusless transport evidence separates unreachable endpoints from dropped connections", () => {
    expect(
      classifyModelProviderFailure(coded("getaddrinfo EAI_AGAIN api.example.test", "EAI_AGAIN")),
    ).toMatchObject({ failureClass: "unreachable", evidence: "transport_code" });
    expect(classifyModelProviderFailure(new APIConnectionError({}))).toMatchObject({
      failureClass: "unreachable",
      evidence: "sdk_connection",
    });
    expect(
      classifyModelProviderFailure(
        coded("Unable to connect. Is the computer able to access the url?", "ConnectionRefused"),
      ),
    ).toMatchObject({ failureClass: "unreachable", evidence: "fetch_message" });
    expect(classifyModelProviderFailure(coded("read ECONNRESET", "ECONNRESET"))).toMatchObject({
      failureClass: "connection_lost",
      evidence: "transport_code",
    });
    expect(
      classifyModelProviderFailure(
        new Error(
          "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
        ),
      ),
    ).toMatchObject({ failureClass: "connection_lost", evidence: "fetch_message" });
    // A stream that closed before its final event: a proxy often turns a
    // dropped connection into a clean close.
    for (const ended of [
      new IncompleteModelResponseError(),
      new AnthropicStreamInterruptedError("Claude stream ended without message_stop"),
    ]) {
      for (const error of [ended, new Error("wrapped", { cause: ended })]) {
        const failure = classifyModelProviderFailure(error);
        expect(failure).toMatchObject({ failureClass: "connection_lost" });
        expect(isTransientModelProviderFailure(failure)).toBe(true);
      }
    }
    // Bun's codes for a stream or connection the provider ended over HTTP/2.
    for (const code of ["HTTP2StreamReset", "HTTP2RefusedStream", "HTTP2GoAway"]) {
      const lost = coded(`${code} fetching "https://models.example.test/v1/messages"`, code);
      for (const error of [lost, new APIConnectionError({ cause: lost })]) {
        const failure = classifyModelProviderFailure(error);
        expect(failure).toMatchObject({
          failureClass: "connection_lost",
          evidence: "transport_code",
        });
        expect(isTransientModelProviderFailure(failure)).toBe(true);
      }
    }
    // A protocol violation is a fault to look at, not a lost connection.
    expect(
      classifyModelProviderFailure(coded("HTTP2FrameSizeError fetching", "HTTP2FrameSizeError")),
    ).toBeNull();
    // A name that does not exist is not an unreachable machine.
    expect(
      classifyModelProviderFailure(
        new APIConnectionError({ cause: coded("getaddrinfo ENOTFOUND x.test", "ENOTFOUND") }),
      ),
    ).toMatchObject({ failureClass: "unavailable", evidence: "provider_message" });
  });

  test("statusless provider wording is read only in the provider's own error format", () => {
    expect(
      classifyModelProviderFailure(
        new Error("model returned malformed tool_call output; please retry"),
      ),
    ).toMatchObject({ failureClass: "unavailable", evidence: "provider_message" });
    expect(
      classifyModelProviderFailure(coded("Rate limit reached", "rate_limit_exceeded")),
    ).toMatchObject({ failureClass: "rate_limited", evidence: "provider_code" });
    expect(classifyModelProviderFailure(new Error("something unrelated failed"))).toBeNull();
    expect(
      classifyModelProviderFailure(new Error("This request was blocked by our safety systems.")),
    ).toMatchObject({ failureClass: "safety_refusal" });
  });
});

describe("MCP transport timeouts", () => {
  test("the MCP boundary recognizes its own timeout formats only", () => {
    expect(classifyMcpTransportTimeout(new Error("MCP error -32001: Request timed out"))).toEqual({
      evidence: "MCP error -32001: Request timed out",
    });
    expect(
      classifyMcpTransportTimeout(
        mcpTransportErrorWithRetryMetadata(
          Object.assign(new Error("Request timed out"), { name: "McpError", code: -32_001 }),
        ),
      ),
    ).not.toBeNull();
    expect(
      classifyMcpTransportTimeout(
        new Error("MCP error -32001: Authentication required - a connection link was posted"),
      ),
    ).toBeNull();
    expect(classifyMcpTransportTimeout(new Error("sandbox creation timed out"))).toBeNull();
  });
});
