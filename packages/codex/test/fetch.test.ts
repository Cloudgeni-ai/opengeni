import { describe, expect, test } from "bun:test";
import {
  CODEX_TRANSPORT_ERROR_HEADER,
  CODEX_TRANSPORT_HEADER,
  CODEX_REQUEST_BODY_NORMALIZED_HEADER,
  CODEX_REQUEST_MODEL_HEADER,
  CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
  type CodexModelRequestEvent,
  type CodexReportedUsage,
  type CodexRequestContext,
  type CodexTokenSnapshot,
  type CodexUsageHeaderSnapshot,
  type FetchLike,
  classifyCodexEncryptedArtifactRejection,
  classifyCodexUsageLimitError,
  classifyCodexResponseTimeoutError,
  codexRequestStorage,
  codexSubscriptionFetch,
  createCodexTurnState,
  warmCodexResponsesConnection,
  isCodexTransportError,
  opaqueProviderArtifactFingerprint,
  parseCodexReportedUsage,
  parseCodexUsageHeaders,
  withCodexRequestOverrides,
} from "../src";

type Capture = { url: string; init?: RequestInit | undefined };
type TerminalPhase = Extract<CodexModelRequestEvent["phase"], "completed" | "failed" | "timed_out">;

function expectExactlyOneTerminalPerAttempt(
  events: readonly CodexModelRequestEvent[],
  expected: ReadonlyArray<{
    requestId?: string;
    transportAttempt: number;
    phase: TerminalPhase;
  }>,
): void {
  const terminalEvents = events.filter(
    (event): event is CodexModelRequestEvent & { phase: TerminalPhase } =>
      event.phase === "completed" || event.phase === "failed" || event.phase === "timed_out",
  );
  expect(terminalEvents).toHaveLength(expected.length);
  expect(
    new Set(terminalEvents.map((event) => `${event.requestId}:${event.transportAttempt}`)).size,
  ).toBe(expected.length);
  expect(
    terminalEvents.map((event) => ({
      transportAttempt: event.transportAttempt,
      phase: event.phase,
    })),
  ).toEqual(
    expected.map(({ transportAttempt, phase }) => ({
      transportAttempt,
      phase,
    })),
  );
  for (const [index, expectation] of expected.entries()) {
    if (expectation.phase === "failed") {
      expect(terminalEvents[index]?.failureCause).toBeDefined();
    } else {
      expect(terminalEvents[index]?.failureCause).toBeUndefined();
    }
    if (expectation.requestId !== undefined) {
      expect(terminalEvents[index]?.requestId).toBe(expectation.requestId);
    }
  }
}

function baseRecorder(statuses: number[] = [200]): {
  base: FetchLike;
  captures: Capture[];
} {
  const captures: Capture[] = [];
  let i = 0;
  const base: FetchLike = async (input, init) => {
    captures.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      init,
    });
    const status = statuses[Math.min(i, statuses.length - 1)] ?? 200;
    i += 1;
    return new Response(
      'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
      {
        status,
        headers: { "content-type": "text/event-stream" },
      },
    );
  };
  return { base, captures };
}

function ctx(overrides: Partial<CodexRequestContext> = {}): CodexRequestContext {
  const token: CodexTokenSnapshot = {
    accessToken: "AC1",
    chatgptAccountId: "acct_1",
    isFedramp: false,
  };
  return {
    clientVersion: "1.2.3",
    getToken: async () => token,
    refresh: async () => ({
      accessToken: "AC2",
      chatgptAccountId: "acct_1",
      isFedramp: false,
    }),
    resolveModel: (s) => s,
    ...overrides,
  };
}

describe("Codex request failure causes", () => {
  function capture() {
    const events: CodexModelRequestEvent[] = [];
    const diagnostics: CodexModelRequestEvent[] = [];
    const failureObserved = Promise.withResolvers<void>();
    return {
      events,
      diagnostics,
      failureObserved: failureObserved.promise,
      send: (base: FetchLike, signal?: AbortSignal, stream = true) =>
        codexRequestStorage.run(
          ctx({
            onModelRequestEvent: (event) => {
              events.push(event);
              if (event.phase === "failed") failureObserved.resolve();
            },
            onModelRequestDiagnostic: (event) => diagnostics.push(event),
          }),
          () =>
            codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
              method: "POST",
              ...(signal ? { signal } : {}),
              body: JSON.stringify({ stream }),
            }),
        ),
      failure: () => {
        expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "failed" }]);
        expect(diagnostics).toEqual(events);
        expect(JSON.stringify(events)).not.toContain("private");
        expect(
          events.filter((event) => event.phase !== "failed").every((event) => !event.failureCause),
        ).toBe(true);
        return events.find((event) => event.phase === "failed")?.failureCause;
      },
    };
  }

  test.each(["before dispatch", "before headers", "after headers"])(
    "records caller abort %s with the abort reason name",
    async (when) => {
      const audit = capture();
      const controller = new AbortController();
      const reason = Object.assign(new Error("private abort message"), { name: "StopRequested" });
      const transportError = Object.assign(new Error("private transport message"), {
        name: "AbortError",
        code: "ABORT_ERR",
      });
      if (when === "before dispatch") controller.abort(reason);
      if (when === "after headers") {
        const response = await audit.send(
          async () => new Response(new ReadableStream<Uint8Array>({})),
          controller.signal,
        );
        controller.abort(reason);
        await expect(response.text()).rejects.toBe(reason);
      } else {
        await expect(
          audit.send(async () => {
            controller.abort(reason);
            throw transportError;
          }, controller.signal),
        ).rejects.toBe(when === "before dispatch" ? reason : transportError);
      }
      expect(audit.failure()).toEqual({
        kind: "caller_abort",
        errorName: when === "before headers" ? "AbortError" : "StopRequested",
        ...(when === "before headers" ? { errorCode: "ABORT_ERR" } : {}),
        abortReasonName: "StopRequested",
      });
      expect(JSON.stringify(audit.events)).not.toContain("private");
    },
  );

  test("records a pre-headers transport error, not an unproven caller abort", async () => {
    const audit = capture();
    const error = Object.assign(new Error("private connection details"), {
      name: "AbortError",
      code: "ECONNRESET",
    });
    await expect(
      audit.send(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(audit.failure()).toEqual({
      kind: "transport_error",
      errorName: "AbortError",
      errorCode: "ECONNRESET",
    });
  });

  test("records the original response-body reset before error translation", async () => {
    const audit = capture();
    const error = Object.assign(new Error("private stream details"), { code: "ECONNRESET" });
    const response = await audit.send(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(error);
            },
          }),
        ),
    );
    await expect(response.text()).rejects.toMatchObject({
      code: "invalid_sse_terminal",
      cause: error,
    });
    expect(audit.failure()).toEqual({
      kind: "stream_reset",
      errorName: "Error",
      errorCode: "ECONNRESET",
    });
  });

  test("records consumer cancellation without treating its reason as a caller abort", async () => {
    const audit = capture();
    const reason = Object.assign(new Error("private cancellation details"), {
      name: "AbortError",
      code: "CANCELLED",
    });
    const response = await audit.send(async () => new Response(new ReadableStream<Uint8Array>({})));
    await response.body!.cancel(reason);
    await audit.failureObserved;
    expect(audit.failure()).toEqual({
      kind: "consumer_cancel",
      errorName: "AbortError",
      errorCode: "CANCELLED",
    });
  });

  test("bounds metadata and never serializes messages or other error content", async () => {
    const audit = capture();
    const secret = "sensitive-message-token-body-header-url-id";
    const reason = Object.assign(new Error(secret), { name: "R".repeat(100) });
    const error = Object.assign(new Error(secret), {
      name: "N".repeat(100),
      code: "C".repeat(100),
      cause: new Error(secret),
      body: secret,
      headers: { authorization: secret },
      url: secret,
      token: secret,
      id: secret,
      toJSON() {
        throw new Error("must not serialize the error");
      },
    });
    const controller = new AbortController();
    await expect(
      audit.send(async () => {
        controller.abort(reason);
        throw error;
      }, controller.signal),
    ).rejects.toBe(error);
    expect(audit.failure()).toEqual({
      kind: "caller_abort",
      errorName: "N".repeat(64),
      errorCode: "C".repeat(64),
      abortReasonName: "R".repeat(64),
    });
    expect(JSON.stringify(audit.events)).not.toContain(secret);
    expect(JSON.stringify(audit.diagnostics)).not.toContain(secret);
  });

  test.each(["private primitive reason", null, { name: 123, code: {} }])(
    "ignores non-string metadata: %#",
    async (error) => {
      const audit = capture();
      await expect(
        audit.send(async () => {
          throw error;
        }),
      ).rejects.toBe(error);
      expect(audit.failure()).toEqual({ kind: "transport_error" });
    },
  );

  test("diagnostics tolerate throwing cancellation-reason getters", async () => {
    const audit = capture();
    const reason = {
      get name() {
        throw new Error("private getter failure");
      },
      get code() {
        throw new Error("private getter failure");
      },
    };
    const response = await audit.send(async () => new Response(new ReadableStream<Uint8Array>({})));
    await response.body!.cancel(reason);
    await audit.failureObserved;
    expect(audit.failure()).toEqual({ kind: "consumer_cancel" });
  });

  test.each([true, false])(
    "records missing SSE terminals as stream resets (stream=%s)",
    async (stream) => {
      const audit = capture();
      const response = await audit.send(
        async () => new Response(": keepalive\n\n"),
        undefined,
        stream,
      );
      if (stream)
        await expect(response.text()).rejects.toMatchObject({ code: "invalid_sse_terminal" });
      else await response.text();
      expect(audit.failure()?.kind).toBe("stream_reset");
    },
  );

  test.each([true, false])(
    "records HTTP refusals without response body content (body=%s)",
    async (body) => {
      const audit = capture();
      const response = await audit.send(
        async () => new Response(body ? "private provider error" : null, { status: 403 }),
      );
      await response.text();
      expect(audit.failure()).toEqual({ kind: "transport_error" });
      expect(JSON.stringify(audit.events)).not.toContain("private provider error");
    },
  );

  test("successful events have no failure cause", async () => {
    const audit = capture();
    const response = await audit.send(baseRecorder().base);
    await response.text();
    expectExactlyOneTerminalPerAttempt(audit.events, [{ transportAttempt: 1, phase: "completed" }]);
    expect(audit.events.every((event) => !("failureCause" in event))).toBe(true);
  });
});

describe("Codex streaming EOF audit", () => {
  test.each(["\n\n", "\n", "", "\r", "\r\n"])(
    "successful terminal ending in %j settles exactly once after parsing",
    async (suffix) => {
      const events: CodexModelRequestEvent[] = [];
      const terminal = {
        type: "response.completed",
        response: {
          id: "synthetic-eof",
          status: "completed",
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
          ],
        },
      };
      const response = await codexRequestStorage.run(
        ctx({
          onModelRequestEvent: (event) => {
            events.push(event);
          },
        }),
        () =>
          codexSubscriptionFetch(
            async () =>
              new Response(`data: ${JSON.stringify(terminal)}${suffix}`, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
          )("https://chatgpt.com/backend-api/responses", {
            method: "POST",
            body: JSON.stringify({ stream: true, input: [] }),
          }),
      );
      expect(await response.text()).toContain("synthetic-eof");
      expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "completed" }]);
      expect(events.at(-1)?.meaningfulOutput).toBe(true);
    },
  );

  test.each([
    'data: {"type":"response.created"}',
    'data: {"type":"response.failed","response":{"status":"failed"}}',
    'data: {"type":"response.completed","response":{"status":"incomplete"}}',
  ])("invalid or failed trailing terminal stays failed: %s", async (body) => {
    const events: CodexModelRequestEvent[] = [];
    const response = await codexRequestStorage.run(
      ctx({
        onModelRequestEvent: (event) => {
          events.push(event);
        },
      }),
      () =>
        codexSubscriptionFetch(
          async () =>
            new Response(body, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        )("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ stream: true, input: [] }),
        }),
    );
    await expect(response.text()).rejects.toThrow();
    expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "failed" }]);
  });
});

describe("Codex encrypted artifact rejection classifier", () => {
  const markedError = (message: string, status = 400) => ({
    status,
    headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
    error: { type: "invalid_request_error", message },
  });

  test.each([
    "Encrypted content could not be decrypted",
    "The reasoning encrypted_content could not be parsed",
    "The encrypted reasoning artifact failed to parse",
  ])("accepts the exact provider-bound 400 family: %s", (message) => {
    expect(classifyCodexEncryptedArtifactRejection(markedError(message))).toEqual({
      status: 400,
      kind: "encrypted_content_rejected",
    });
  });

  test("accepts the exact provider error code without a message match", () => {
    // Production compaction requests were rejected with this code while the
    // human-readable text did not match the sentence patterns above.
    const coded = {
      status: 400,
      headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
      error: {
        type: "invalid_request_error",
        code: "invalid_encrypted_content",
        message: "Invalid encrypted reasoning artifact",
      },
    };
    expect(classifyCodexEncryptedArtifactRejection(coded)).toEqual({
      status: 400,
      kind: "encrypted_content_rejected",
    });
    expect(classifyCodexEncryptedArtifactRejection(new Error("wrapped", { cause: coded }))).toEqual(
      { status: 400, kind: "encrypted_content_rejected" },
    );
    expect(classifyCodexEncryptedArtifactRejection({ ...coded, status: 500 })).toBeNull();
    expect(
      classifyCodexEncryptedArtifactRejection({
        ...coded,
        error: { ...coded.error, code: "invalid_value" },
      }),
    ).toBeNull();
    expect(
      classifyCodexEncryptedArtifactRejection({ ...coded, headers: new Headers() }),
    ).toBeNull();
  });

  test.each([
    markedError("Encrypted content could not be decrypted", 500),
    markedError("Input JSON could not be parsed"),
    markedError("Invalid tool output"),
    markedError(
      "Invalid value: 'reasoning.encrypted_content'. Supported values are: 'message' and 'reasoning'.",
    ),
    markedError("Unsupported field reasoning.encrypted_content"),
    markedError("Invalid encrypted reasoning artifact"),
    {
      status: 400,
      headers: new Headers(),
      error: { message: "Encrypted content could not be decrypted" },
    },
  ])("rejects unrelated or unproven errors", (error) => {
    expect(classifyCodexEncryptedArtifactRejection(error)).toBeNull();
  });
});

describe("codexSubscriptionFetch", () => {
  test("CODEX_DEBUG request logs omit rewritten URLs, query values, and body keys", async () => {
    const sentinel = "SECRET_SENTINEL_123_query_and_body_key";
    const { base } = baseRecorder();
    const errors: unknown[][] = [];
    const originalDebug = process.env.CODEX_DEBUG;
    const originalError = console.error;
    process.env.CODEX_DEBUG = "1";
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      const url = new URL("https://chatgpt.com/backend-api/responses");
      url.searchParams.set("credential", sentinel);
      await codexRequestStorage.run(ctx(), () =>
        codexSubscriptionFetch(base)(url, {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6-sol",
            stream: true,
            [sentinel]: "exact internal request content",
          }),
        }),
      );
    } finally {
      console.error = originalError;
      if (originalDebug === undefined) delete process.env.CODEX_DEBUG;
      else process.env.CODEX_DEBUG = originalDebug;
    }

    expect(errors[0]).toEqual([
      "[codex-debug] request dispatched",
      {
        method: "POST",
        origin: "codex-subscription",
        route: "codex_responses",
        stream: true,
      },
    ]);
    expect(JSON.stringify(errors)).not.toContain(sentinel);
    expect(JSON.stringify(errors)).not.toContain("chatgpt.com");
  });

  test("rewrites /responses, swaps headers, normalizes the body", async () => {
    const { base, captures } = baseRecorder();
    const fetchImpl = codexSubscriptionFetch(base);
    await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        headers: {
          "OpenAI-Beta": "responses=experimental",
          "x-api-key": "secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-5.6-sol",
          store: true,
          max_output_tokens: 50,
          input: [{ type: "message", id: "m1", role: "user", content: [] }],
        }),
      }),
    );
    const cap = captures[0];
    expect(cap?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    const headers = new Headers(cap?.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer AC1");
    expect(headers.get("chatgpt-account-id")).toBe("acct_1");
    expect(headers.get("originator")).toBe("codex_cli_rs");
    expect(headers.get("version")).toBe("1.2.3");
    expect(headers.get("openai-beta")).toBeNull(); // deleted
    expect(headers.get("x-api-key")).toBeNull(); // deleted
    const sent = JSON.parse(cap?.init?.body as string);
    expect(sent.store).toBe(false);
    expect("max_output_tokens" in sent).toBe(false);
    expect(sent.include).toEqual(["reasoning.encrypted_content"]);
    expect("id" in sent.input[0]).toBe(false);
  });

  test("rejects a malformed model request before network I/O", async () => {
    let calls = 0;
    await expect(
      codexRequestStorage.run(ctx(), () =>
        codexSubscriptionFetch(async () => {
          calls += 1;
          return new Response("{}");
        })("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: "{not-json",
        }),
      ),
    ).rejects.toThrow("Model request could not be prepared");
    expect(calls).toBe(0);
  });

  test("reports only the exact opaque artifacts on the normalized wire request", async () => {
    const { base } = baseRecorder();
    const observed: Array<{
      requestId: string;
      fingerprints: readonly string[];
    }> = [];
    const opaque = {
      type: "reasoning",
      id: "rs-wire",
      content: [],
      providerData: { encrypted_content: "opaque-wire-secret" },
    };
    await codexRequestStorage.run(
      ctx({
        nextRequestId: () => "request-wire-1",
        onRequestOpaqueArtifacts: (artifacts) => observed.push(artifacts),
      }),
      () =>
        codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6-sol",
            input: [opaque, { type: "message", role: "user", content: "continue" }],
          }),
        }),
    );

    const fingerprint = opaqueProviderArtifactFingerprint(opaque);
    if (!fingerprint) throw new Error("opaque fixture did not produce a fingerprint");
    expect(observed).toEqual([
      {
        requestId: "request-wire-1",
        fingerprints: [fingerprint],
      },
    ]);
    expect(JSON.stringify(observed)).not.toContain("opaque-wire-secret");
  });

  test("sends the session_id affinity header when the context carries a sessionId", async () => {
    // Existing library callers retain their per-session affinity fallback.
    const { base, captures } = baseRecorder();
    const fetchImpl = codexSubscriptionFetch(base);
    await codexRequestStorage.run(ctx({ sessionId: "11111111-2222-4333-8444-555555555555" }), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: "{}",
      }),
    );
    const headers = new Headers(captures[0]?.init?.headers);
    expect(headers.get("session_id")).toBe("11111111-2222-4333-8444-555555555555");
  });

  test("shared affinity changes only the header, including the credential-refresh retry", async () => {
    const { base, captures } = baseRecorder([401, 200, 200]);
    const fetchImpl = codexSubscriptionFetch(base);
    const input = [{ role: "user", content: "Keep this exact prefix." }];
    for (const sessionId of ["session-a", "session-b"]) {
      await codexRequestStorage.run(ctx({ sessionId, cacheAffinityKey: "shared-cohort" }), () =>
        fetchImpl("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "m",
            instructions: "Unchanged",
            input,
            prompt_cache_key: sessionId,
          }),
        }),
      );
    }
    expect(captures).toHaveLength(3);
    for (const [index, capture] of captures.entries()) {
      expect(new Headers(capture.init?.headers).get("session_id")).toBe("shared-cohort");
      const body = JSON.parse(String(capture.init?.body));
      expect(body.prompt_cache_key).toBe(index < 2 ? "session-a" : "session-b");
      expect(body.instructions).toBe("Unchanged");
      expect(body.input).toEqual(input);
    }
  });

  test("omits the session_id header when the context has none (legacy behavior)", async () => {
    const { base, captures } = baseRecorder();
    const fetchImpl = codexSubscriptionFetch(base);
    await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(new Headers(captures[0]?.init?.headers).get("session_id")).toBeNull();
  });

  test("WebSocket pre-open uses the same shared affinity as dispatch", async () => {
    const { base, captures } = baseRecorder();
    const warmed: Headers[] = [];
    const transport = Object.assign(base, {
      warm: (_url: string, headers: HeadersInit) => warmed.push(new Headers(headers)),
    });
    await codexRequestStorage.run(
      ctx({ sessionId: "session-a", cacheAffinityKey: "cohort" }),
      async () => {
        await warmCodexResponsesConnection(transport, "https://chatgpt.com/backend-api");
        expect(captures).toHaveLength(0);
        await codexSubscriptionFetch(transport)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: "{}",
        });
      },
    );
    expect(warmed).toHaveLength(1);
    expect(warmed[0]!.get("session_id")).toBe("cohort");
    expect(new Headers(captures[0]!.init?.headers).get("session_id")).toBe("cohort");
  });

  test("advertises remote compaction v2 beta features and turn metadata", async () => {
    const { base, captures } = baseRecorder();
    const fetchImpl = codexSubscriptionFetch(base);
    await codexRequestStorage.run(
      ctx({
        betaFeatures: ["remote_compaction_v2"],
        turnMetadata: {
          request_kind: "compaction",
          compaction: {
            implementation: "responses_compaction_v2",
            strategy: "memento",
          },
        },
      }),
      () =>
        fetchImpl("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.4",
            input: [{ type: "compaction_trigger" }],
            stream: false,
          }),
        }),
    );
    const headers = new Headers(captures[0]?.init?.headers);
    expect(headers.get("x-codex-beta-features")).toBe("remote_compaction_v2");
    expect(JSON.parse(headers.get("x-codex-turn-metadata")!)).toEqual({
      request_kind: "compaction",
      compaction: {
        implementation: "responses_compaction_v2",
        strategy: "memento",
      },
    });
    const body = JSON.parse(captures[0]?.init?.body as string) as {
      input: Array<{ type: string }>;
    };
    expect(body.input.some((item) => item.type === "compaction_trigger")).toBe(true);
  });

  test("replays the turn's routing token on its later requests, for the issuing account only", async () => {
    const sent: Array<string | null> = [];
    const issued = ["turn-a", null, "turn-b-500", "turn-b", null, null];
    const statuses = [200, 200, 500, 200, 200, 200];
    let call = 0;
    const base: FetchLike = async (_input, init) => {
      sent.push(new Headers(init?.headers).get("x-codex-turn-state"));
      const index = call++;
      const token = issued[index];
      return new Response(
        'data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[]}}\n\n',
        {
          status: statuses[index] ?? 200,
          headers: {
            "content-type": "text/event-stream",
            ...(token ? { "x-codex-turn-state": token } : {}),
          },
        },
      );
    };
    let account = "acct_1";
    const turnState = createCodexTurnState();
    const turn = ctx({
      turnState,
      getToken: async () => ({ accessToken: "AC", chatgptAccountId: account, isFedramp: false }),
    });
    const fetchImpl = codexSubscriptionFetch(base);
    const send = () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "m", input: [], stream: true }),
      }).then((response) => response.text().catch(() => ""));
    await codexRequestStorage.run(turn, async () => {
      await send(); // first request of the turn: no token yet; the backend issues one
      await send(); // replays it
      account = "acct_2";
      await send().catch(() => ""); // another account: fresh routing; a failed reply is not kept
      await send(); // the new account's first successful reply issues its token
      await send(); // replays the new account's token
    });
    // Outside the turn (for example a session title) no token is sent.
    await codexRequestStorage.run(ctx(), send);
    expect(sent).toEqual([null, "turn-a", null, null, "turn-b", null]);
    expect(turnState.current).toEqual({ token: "turn-b", accountId: "acct_2" });
  });

  test("keeps the turn's routing token on remote compaction requests", async () => {
    const { base, captures } = baseRecorder();
    const turnState = createCodexTurnState();
    turnState.current = { token: "turn-a", accountId: "acct_1" };
    await codexRequestStorage.run(ctx({ turnState }), () =>
      withCodexRequestOverrides(
        { betaFeatures: ["remote_compaction_v2"], turnMetadata: { request_kind: "compaction" } },
        () =>
          codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
            method: "POST",
            body: JSON.stringify({ model: "m", input: [{ type: "compaction_trigger" }] }),
          }),
      ),
    );
    expect(new Headers(captures[0]?.init?.headers).get("x-codex-turn-state")).toBe("turn-a");
  });

  test("does not double-rewrite when url already targets /codex/responses", async () => {
    const { base, captures } = baseRecorder();
    const fetchImpl = codexSubscriptionFetch(base);
    await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/codex/responses", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(captures[0]?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
  });

  test("retries once with a refreshed token on 401", async () => {
    const { base, captures } = baseRecorder([401, 200]);
    const events: CodexModelRequestEvent[] = [];
    let refreshed = 0;
    const fetchImpl = codexSubscriptionFetch(base);
    const res = await codexRequestStorage.run(
      ctx({
        nextRequestId: () => "dispatch-401",
        onModelRequestEvent: (event) => {
          events.push(event);
        },
        refresh: async () => {
          refreshed += 1;
          return {
            accessToken: "AC2",
            chatgptAccountId: "acct_1",
            isFedramp: false,
          };
        },
      }),
      () =>
        fetchImpl("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: "{}",
        }),
    );
    expect(refreshed).toBe(1);
    expect(captures.length).toBe(2);
    expect(new Headers(captures[1]?.init?.headers).get("authorization")).toBe("Bearer AC2");
    expect(new Headers(captures[0]?.init?.headers).get("idempotency-key")).not.toBe(
      new Headers(captures[1]?.init?.headers).get("idempotency-key"),
    );
    expect(res.status).toBe(200);
    expectExactlyOneTerminalPerAttempt(events, [
      { requestId: "dispatch-401", transportAttempt: 1, phase: "failed" },
      { requestId: "dispatch-401", transportAttempt: 2, phase: "completed" },
    ]);
  });

  test("replays a pristine streamed JSON body on the 401 refresh retry", async () => {
    const bodies: string[] = [];
    let calls = 0;
    const base: FetchLike = async (_input, init) => {
      calls += 1;
      bodies.push(await new Response(init?.body).text());
      return new Response(
        'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
        {
          status: calls === 1 ? 401 : 200,
          headers: { "content-type": "text/event-stream" },
        },
      );
    };
    const expected = JSON.stringify({
      model: "gpt-5.6-sol",
      stream: true,
      input: [],
    });
    const bytes = new TextEncoder().encode(expected);
    const factory = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice());
          controller.close();
        },
      });
    const replayFactory = Symbol.for("opengeni.replayable-request-body-factory");
    const init = {
      method: "POST",
      headers: {
        [CODEX_REQUEST_BODY_NORMALIZED_HEADER]: "1",
        [CODEX_REQUEST_MODEL_HEADER]: "gpt-5.6-sol",
      },
      body: factory(),
      [replayFactory]: factory,
    } as RequestInit & { [replayFactory]: () => ReadableStream<Uint8Array> };

    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", init),
    );

    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(bodies).toEqual([expected, expected]);
  });

  test("a second 401 is returned after exactly one refresh and two requests", async () => {
    const { base, captures } = baseRecorder([401, 401, 200]);
    let refreshed = 0;
    const response = await codexRequestStorage.run(
      ctx({
        refresh: async () => {
          refreshed += 1;
          return {
            accessToken: "AC2",
            chatgptAccountId: "acct_1",
            isFedramp: false,
          };
        },
      }),
      () =>
        codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: "{}",
        }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get(CODEX_TRANSPORT_ERROR_HEADER)).toBe("1");
    expect(refreshed).toBe(1);
    expect(captures).toHaveLength(2);
  });

  test("403 is definitive and never spends the refresh retry", async () => {
    const { base, captures } = baseRecorder([403, 200]);
    let refreshed = 0;
    const response = await codexRequestStorage.run(
      ctx({
        refresh: async () => {
          refreshed += 1;
          return {
            accessToken: "AC2",
            chatgptAccountId: "acct_1",
            isFedramp: false,
          };
        },
      }),
      () =>
        codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: "{}",
        }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get(CODEX_TRANSPORT_ERROR_HEADER)).toBe("1");
    expect(refreshed).toBe(0);
    expect(captures).toHaveLength(1);
  });

  test("malformed non-streaming SSE fails truthfully without a transport replay", async () => {
    let calls = 0;
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(async () => {
        calls += 1;
        return new Response("data: not-json\n\n", { status: 200 });
      })("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ stream: false }),
      }),
    );
    expect(response.status).toBe(502);
    expect(response.headers.get(CODEX_TRANSPORT_ERROR_HEADER)).toBe("1");
    expect(await response.json()).toEqual({
      error: {
        type: "invalid_sse_terminal",
        code: "invalid_sse_terminal",
        message: "The Codex response stream ended without a terminal response",
      },
    });
    expect(calls).toBe(1);
  });

  test("non-streaming response.failed becomes a normal SDK error response", async () => {
    let calls = 0;
    const failure = [
      "event: response.failed",
      'data: {"type":"response.failed","response":{"id":"resp_failed","status":"failed","error":{"code":"context_length_exceeded","message":"input too large"}}}',
      "",
    ].join("\n");
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(async () => {
        calls += 1;
        return new Response(failure, {
          status: 200,
          headers: { "x-request-id": "req_failed" },
        });
      })("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ stream: false }),
      }),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get(CODEX_TRANSPORT_ERROR_HEADER)).toBe("1");
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toEqual({
      error: {
        type: "context_length_exceeded",
        code: "context_length_exceeded",
        message: "input too large",
        event_type: "response.failed",
        response_id: "resp_failed",
        response_status: "failed",
      },
    });
    expect(calls).toBe(1);
  });

  test("non-streaming top-level error and response.error terminal forms do not become empty success", async () => {
    for (const event of [
      {
        type: "error",
        code: "server_error",
        message: "backend unavailable",
        param: null,
      },
      {
        type: "response.error",
        error: { code: "server_error", message: "backend unavailable" },
      },
    ]) {
      const response = await codexRequestStorage.run(ctx(), () =>
        codexSubscriptionFetch(
          async () => new Response(`data: ${JSON.stringify(event)}\n\n`, { status: 200 }),
        )("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ stream: false }),
        }),
      );
      expect(response.status).toBe(502);
      expect((await response.json()) as { error?: { code?: string } }).toMatchObject({
        error: { code: "server_error" },
      });
    }
  });

  test("non-streaming response.incomplete is a provider failure like Codex CLI", async () => {
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(
        async () =>
          new Response(
            'data: {"type":"response.incomplete","response":{"id":"resp_inc","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
            { status: 200 },
          ),
      )("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ stream: false }),
      }),
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: {
        code: "response_incomplete",
        message: "The Codex response was incomplete (max_output_tokens)",
      },
    });
  });

  test.each([
    [
      "response.failed",
      {
        type: "response.failed",
        response: {
          id: "resp_nonstream_failed",
          status: "failed",
          error: { code: "provider_failed", message: "provider failed" },
        },
      },
    ],
    [
      "response.incomplete",
      {
        type: "response.incomplete",
        response: {
          id: "resp_nonstream_incomplete",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        },
      },
    ],
    ["top-level error", { type: "error", code: "provider_error", message: "provider error" }],
    [
      "response.error",
      {
        type: "response.error",
        error: { code: "response_error", message: "response error" },
      },
    ],
  ] as const)("non-streaming %s emits exactly one failed terminal", async (_name, event) => {
    const events: CodexModelRequestEvent[] = [];
    const response = await codexRequestStorage.run(
      ctx({
        nextRequestId: () => `nonstream-${_name}`,
        onModelRequestEvent: (observed) => {
          events.push(observed);
        },
      }),
      () =>
        codexSubscriptionFetch(
          async () =>
            new Response(`data: ${JSON.stringify(event)}\n\n`, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        )("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6-sol",
            stream: false,
            input: [],
          }),
        }),
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
    await response.text();
    expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "failed" }]);
  });

  test("partial streaming body failure is surfaced without a transport replay", async () => {
    let calls = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"type":"response.output_item.done","item":{"type":"message"}}\n\n',
          ),
        );
        controller.error(new Error("injected partial stream failure"));
      },
    });
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(async () => {
        calls += 1;
        return new Response(body, { status: 200 });
      })("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ stream: true }),
      }),
    );
    let observed: unknown;
    try {
      await response.text();
    } catch (error) {
      observed = error;
    }
    expect(observed).toMatchObject({ code: "invalid_sse_terminal" });
    expect(String((observed as Error).cause)).toContain("injected partial stream failure");
    expect(calls).toBe(1);
  });

  test("a pre-headers timeout never replays an acceptance-unknown request and returns a typed 504", async () => {
    const events: CodexModelRequestEvent[] = [];
    const idempotencyKeys: string[] = [];
    let calls = 0;
    const base: FetchLike = async (_input, init) => {
      calls += 1;
      idempotencyKeys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("aborted")),
          { once: true },
        );
      });
    };
    const response = await codexRequestStorage.run(
      ctx({
        nextRequestId: () => "dispatch-1:1",
        responseTimeoutPolicy: {
          headersTimeoutMs: 15,
          streamIdleTimeoutMs: 100,
          wholeRequestTimeoutMs: 200,
          noByteRetries: 1,
          retryBackoffMs: 0,
        },
        onModelRequestEvent: (event) => {
          events.push(event);
        },
      }),
      () =>
        codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ model: "gpt-5.6-sol", stream: true }),
        }),
    );
    expect(calls).toBe(1);
    expect(idempotencyKeys).toEqual(["dispatch-1:1"]);
    expect(response.status).toBe(504);
    expect(response.headers.get("x-should-retry")).toBe("false");
    const body = (await response.json()) as { error: Record<string, unknown> };
    expect(body.error.type).toBe(CODEX_RESPONSE_TIMEOUT_ERROR_TYPE);
    expect(body.error.timeout_class).toBe("headers");
    expect(body.error.response_observed).toBe(false);
    expect(events.map((event) => event.phase)).toEqual(["started", "timed_out"]);
    expect(events[0]?.timeoutPolicy.noByteRetries).toBe(0);
    expect(events[1]?.willRetry).toBe(false);
    expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "timed_out" }]);
  });

  test("a late response after a pre-headers timeout does not trigger a second upstream call", async () => {
    let calls = 0;
    let resolveUpstream!: (response: Response) => void;
    const response = await codexRequestStorage.run(
      ctx({
        responseTimeoutPolicy: {
          headersTimeoutMs: 15,
          streamIdleTimeoutMs: 100,
          wholeRequestTimeoutMs: 100,
          noByteRetries: 1,
          retryBackoffMs: 0,
        },
      }),
      () =>
        codexSubscriptionFetch(async () => {
          calls += 1;
          return await new Promise<Response>((resolve) => {
            resolveUpstream = resolve;
          });
        })("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ model: "gpt-5.6-sol", stream: true }),
        }),
    );

    resolveUpstream(new Response('data: {"type":"response.completed"}\n\n', { status: 200 }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(calls).toBe(1);
    expect(response.status).toBe(504);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toMatchObject({
      error: {
        type: CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
        response_observed: false,
      },
    });
  });

  test("a pre-headers timeout stays typed when audit persistence rejects", async () => {
    let calls = 0;
    const response = await codexRequestStorage.run(
      ctx({
        responseTimeoutPolicy: {
          headersTimeoutMs: 15,
          streamIdleTimeoutMs: 100,
          wholeRequestTimeoutMs: 100,
          noByteRetries: 0,
          retryBackoffMs: 0,
        },
        onModelRequestEvent: (event) => {
          if (event.phase === "timed_out") {
            throw new Error("injected audit write failure");
          }
        },
      }),
      () =>
        codexSubscriptionFetch(async (_input, init) => {
          calls += 1;
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new Error("aborted")),
              { once: true },
            );
          });
        })("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ model: "gpt-5.6-sol", stream: true }),
        }),
    );

    expect(calls).toBe(1);
    expect(response.status).toBe(504);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toMatchObject({
      error: {
        type: CODEX_RESPONSE_TIMEOUT_ERROR_TYPE,
        timeout_class: "headers",
        response_observed: false,
      },
    });
  });

  test("a native connect timeout is typed and never retried", async () => {
    const events: CodexModelRequestEvent[] = [];
    let calls = 0;
    const response = await codexRequestStorage.run(
      ctx({
        responseTimeoutPolicy: {
          headersTimeoutMs: 100,
          streamIdleTimeoutMs: 100,
          wholeRequestTimeoutMs: 500,
          noByteRetries: 1,
          retryBackoffMs: 0,
        },
        onModelRequestEvent: (event) => {
          events.push(event);
        },
      }),
      () =>
        codexSubscriptionFetch(async () => {
          calls += 1;
          throw Object.assign(new Error("Connect Timeout Error"), {
            name: "ConnectTimeoutError",
            code: "UND_ERR_CONNECT_TIMEOUT",
          });
        })("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ stream: true }),
        }),
    );
    expect(calls).toBe(1);
    expect(response.status).toBe(504);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(events.find((event) => event.phase === "timed_out")?.timeoutClass).toBe("connect");
    expect(events.find((event) => event.phase === "timed_out")?.willRetry).toBe(false);
  });

  test("an idle timeout after the first byte stays typed without replay when audit persistence rejects", async () => {
    const events: CodexModelRequestEvent[] = [];
    let calls = 0;
    const response = await codexRequestStorage.run(
      ctx({
        nextRequestId: () => "dispatch-2:1",
        responseTimeoutPolicy: {
          headersTimeoutMs: 100,
          streamIdleTimeoutMs: 15,
          wholeRequestTimeoutMs: 200,
          noByteRetries: 1,
          retryBackoffMs: 0,
        },
        onModelRequestEvent: (event) => {
          events.push(event);
          if (event.phase === "timed_out") {
            throw new Error("injected audit write failure");
          }
        },
      }),
      () =>
        codexSubscriptionFetch(async () => {
          calls += 1;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('data: {"type":"response.created"}\n\n'),
                );
              },
            }),
            { status: 200 },
          );
        })("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ stream: true }),
        }),
    );
    let observed: unknown;
    try {
      await response.text();
    } catch (error) {
      observed = error;
    }
    expect(calls).toBe(1);
    expect(classifyCodexResponseTimeoutError(observed)).toMatchObject({
      timeoutClass: "idle_stream",
      requestId: "dispatch-2:1",
      responseObserved: true,
    });
    expect(events.map((event) => event.phase)).toContain("first_byte");
    expect(events.at(-1)).toMatchObject({
      phase: "timed_out",
      timeoutClass: "idle_stream",
      responseObserved: true,
    });
    expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "timed_out" }]);
  });

  test("slow first-byte audit persistence cannot manufacture an idle timeout", async () => {
    const events: CodexModelRequestEvent[] = [];
    const response = await codexRequestStorage.run(
      ctx({
        responseTimeoutPolicy: {
          headersTimeoutMs: 100,
          streamIdleTimeoutMs: 10,
          wholeRequestTimeoutMs: 500,
          noByteRetries: 0,
          retryBackoffMs: 0,
        },
        onModelRequestEvent: async (event) => {
          events.push(event);
          if (event.phase === "first_byte") {
            await new Promise((resolve) => setTimeout(resolve, 40));
          }
        },
      }),
      () =>
        codexSubscriptionFetch(
          async () =>
            new Response(
              'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
              { status: 200 },
            ),
        )("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ stream: true }),
        }),
    );
    expect(await response.text()).toContain("response.completed");
    expect(events.map((event) => event.phase)).toEqual([
      "started",
      "headers",
      "first_byte",
      "completed",
    ]);
  });

  test("the headers event reports how the request was carried", async () => {
    const carried = async (transportHeader: string | null) => {
      const events: CodexModelRequestEvent[] = [];
      const response = await codexRequestStorage.run(
        ctx({
          onModelRequestEvent: (event) => {
            events.push(event);
          },
        }),
        () =>
          codexSubscriptionFetch(
            async () =>
              new Response(
                'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
                {
                  status: 200,
                  headers: transportHeader ? { [CODEX_TRANSPORT_HEADER]: transportHeader } : {},
                },
              ),
          )("https://chatgpt.com/backend-api/responses", {
            method: "POST",
            body: JSON.stringify({ stream: true }),
          }),
      );
      await response.text();
      return events.find((event) => event.phase === "headers")?.transport;
    };
    expect(await carried("websocket; connection=reused")).toEqual({
      kind: "websocket",
      connection: "reused",
      input: "full",
    });
    expect(await carried("websocket; connection=reused; input=incremental")).toEqual({
      kind: "websocket",
      connection: "reused",
      input: "incremental",
    });
    expect(await carried("websocket; connection=new; handshake_ms=180")).toEqual({
      kind: "websocket",
      connection: "new",
      input: "full",
      handshakeMs: 180,
    });
    expect(await carried("http; reason=connection_busy")).toEqual({
      kind: "http",
      reason: "connection_busy",
    });
    // A response the socket transport never labelled did not pass through it.
    expect(await carried(null)).toEqual({ kind: "http", reason: "unavailable" });
  });

  test("whole-request deadline wins over a longer stream-idle deadline", async () => {
    const events: CodexModelRequestEvent[] = [];
    const response = await codexRequestStorage.run(
      ctx({
        responseTimeoutPolicy: {
          headersTimeoutMs: 100,
          streamIdleTimeoutMs: 100,
          wholeRequestTimeoutMs: 15,
          noByteRetries: 0,
          retryBackoffMs: 0,
        },
        onModelRequestEvent: (event) => {
          events.push(event);
        },
      }),
      () =>
        codexSubscriptionFetch(
          async () => new Response(new ReadableStream<Uint8Array>({}), { status: 200 }),
        )("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ stream: true }),
        }),
    );
    await response.text().catch(() => undefined);
    expect(events.at(-1)).toMatchObject({
      phase: "timed_out",
      timeoutClass: "whole_request",
      responseObserved: true,
    });
    expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "timed_out" }]);
  });

  test("external cancellation after headers cancels the body without a timeout retry", async () => {
    const events: CodexModelRequestEvent[] = [];
    const controller = new AbortController();
    const abortReason = new Error("pause requested");
    let calls = 0;
    const response = await codexRequestStorage.run(
      ctx({
        responseTimeoutPolicy: {
          headersTimeoutMs: 100,
          streamIdleTimeoutMs: 1_000,
          wholeRequestTimeoutMs: 2_000,
          noByteRetries: 1,
          retryBackoffMs: 0,
        },
        onModelRequestEvent: (event) => {
          events.push(event);
          if (event.phase === "failed") {
            throw new Error("injected audit write failure");
          }
        },
      }),
      () =>
        codexSubscriptionFetch(async () => {
          calls += 1;
          return new Response(new ReadableStream<Uint8Array>({}), {
            status: 200,
          });
        })("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          signal: controller.signal,
          body: JSON.stringify({ stream: true }),
        }),
    );
    controller.abort(abortReason);
    let observed: unknown;
    try {
      await response.text();
    } catch (error) {
      observed = error;
    }
    expect(calls).toBe(1);
    expect(events.some((event) => event.phase === "timed_out")).toBe(false);
    expect(events.at(-1)?.phase).toBe("failed");
    expect(observed).toBe(abortReason);
    expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "failed" }]);
  });

  // A realistic stream: response.completed leaves output empty and the assistant
  // message arrives via output_item.done. The model reducer owns reconstruction.
  const CODEX_SSE = [
    'data: {"type":"response.created","response":{"id":"r1"}}',
    'data: {"type":"response.output_item.done","item":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi"}]}}',
    'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"output_tokens":2}}}',
    "",
  ].join("\n\n");
  const codexBase: FetchLike = async () => new Response(CODEX_SSE, { status: 200 });

  test("non-streaming caller: SSE collapses to one JSON Response with output assembled from item events", async () => {
    const fetchImpl = codexSubscriptionFetch(codexBase);
    const res = await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
      }),
    );
    expect(res.headers.get("content-type")).toContain("application/json");
    const json = (await res.json()) as {
      status: string;
      output: Array<{ type: string }>;
    };
    expect(json.status).toBe("completed");
    expect(json.output).toHaveLength(1); // assembled from output_item.done, not the empty terminal output
    expect(json.output[0]?.type).toBe("message");
  });

  test("non-streaming caller accepts canonical CRLF SSE framing", async () => {
    const fetchImpl = codexSubscriptionFetch(
      async () => new Response(CODEX_SSE.replaceAll("\n", "\r\n"), { status: 200 }),
    );
    const res = await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "r1", status: "completed" });
  });

  test.each([
    [
      "response.completed with embedded failed",
      {
        type: "response.completed",
        response: {
          id: "resp_failed_completed",
          status: "failed",
          error: { code: "provider_failed", message: "provider failed" },
        },
      },
      "failed",
      "provider_failed",
    ],
    [
      "response.done with embedded incomplete",
      {
        type: "response.done",
        response: {
          id: "resp_incomplete_done",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        },
      },
      "incomplete",
      "response_incomplete",
    ],
  ] as const)(
    "non-streaming success-spelled terminal honors embedded %s status",
    async (_name, event, responseStatus, errorCode) => {
      const events: CodexModelRequestEvent[] = [];
      const response = await codexRequestStorage.run(
        ctx({
          nextRequestId: () => `nonstream-contradictory-${responseStatus}`,
          onModelRequestEvent: (observed) => {
            events.push(observed);
          },
        }),
        () =>
          codexSubscriptionFetch(
            async () =>
              new Response(`data: ${JSON.stringify(event)}\n\n`, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
          )("https://chatgpt.com/backend-api/responses", {
            method: "POST",
            body: JSON.stringify({
              model: "gpt-5.6-sol",
              stream: false,
              input: [],
            }),
          }),
      );

      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({
        error: {
          code: errorCode,
          response_status: responseStatus,
        },
      });
      expect(events.map((observed) => observed.phase)).toEqual([
        "started",
        "headers",
        "first_byte",
        "failed",
      ]);
      expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "failed" }]);
    },
  );

  test.each([
    [
      "response.completed with embedded failed",
      {
        type: "response.completed",
        response: {
          id: "resp_failed_completed_stream",
          status: "failed",
          error: { code: "provider_failed", message: "provider failed" },
        },
      },
      "failed",
      "provider_failed",
    ],
    [
      "response.done with embedded incomplete",
      {
        type: "response.done",
        response: {
          id: "resp_incomplete_done_stream",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        },
      },
      "incomplete",
      "response_incomplete",
    ],
  ] as const)(
    "streaming success-spelled terminal honors embedded %s status",
    async (_name, terminalEvent, _responseStatus, errorCode) => {
      const events: CodexModelRequestEvent[] = [];
      const response = await codexRequestStorage.run(
        ctx({
          nextRequestId: () => `stream-contradictory-${errorCode}`,
          onModelRequestEvent: (observed) => {
            events.push(observed);
          },
        }),
        () =>
          codexSubscriptionFetch(
            async () =>
              new Response(`data: ${JSON.stringify(terminalEvent)}\n\n`, {
                status: 200,
                headers: { "content-type": "text/event-stream" },
              }),
          )("https://chatgpt.com/backend-api/responses", {
            method: "POST",
            body: JSON.stringify({
              model: "gpt-5.6-sol",
              stream: true,
              input: [],
            }),
          }),
      );

      let observed: unknown;
      try {
        await response.text();
      } catch (error) {
        observed = error;
      }
      expect(response.status).toBe(200);
      expect(observed).toMatchObject({ status: 502, code: errorCode });
      expect(isCodexTransportError(observed)).toBe(true);
      expect(events.map((observedEvent) => observedEvent.phase)).toEqual([
        "started",
        "headers",
        "first_byte",
        "failed",
      ]);
      expectExactlyOneTerminalPerAttempt(events, [{ transportAttempt: 1, phase: "failed" }]);
    },
  );

  test("non-streaming caller: response.failed becomes a marked non-retried provider error", async () => {
    let calls = 0;
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(async () => {
        calls += 1;
        return new Response(
          [
            'data: {"type":"response.created","response":{"id":"resp_failed"}}',
            'data: {"type":"response.failed","response":{"id":"resp_failed","status":"failed","error":{"type":"server_error","code":"upstream_failed","message":"checkpoint backend failed"}}}',
            "",
          ].join("\n\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      })("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({
          model: "gpt-5.6-sol",
          stream: false,
          input: [],
        }),
      }),
    );

    expect(calls).toBe(1);
    expect(response.status).toBe(502);
    expect(response.headers.get(CODEX_TRANSPORT_ERROR_HEADER)).toBe("1");
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toEqual({
      error: {
        type: "server_error",
        code: "upstream_failed",
        message: "checkpoint backend failed",
        event_type: "response.failed",
        response_id: "resp_failed",
        response_status: "failed",
      },
    });
  });

  test("non-streaming caller: response.error preserves its top-level diagnostic", async () => {
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(
        async () =>
          new Response(
            'data: {"type":"response.error","code":"service_unavailable","message":"stream worker unavailable","param":"input"}\n\n',
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      )("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({
          model: "gpt-5.6-sol",
          stream: false,
          input: [],
        }),
      }),
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: {
        type: "service_unavailable",
        code: "service_unavailable",
        message: "stream worker unavailable",
        param: "input",
        event_type: "response.error",
      },
    });
  });

  test.each([
    ["CRLF response.failed", "\r\n", "response.failed"],
    ["bare-CR response.error", "\r", "response.error"],
  ] as const)(
    "non-streaming caller: parses %s terminal events",
    async (_name, newline, eventType) => {
      const event =
        eventType === "response.failed"
          ? {
              type: eventType,
              response: {
                id: "resp_line_endings",
                status: "failed",
                error: {
                  type: "server_error",
                  code: "line_ending_failure",
                  message: "provider failed",
                },
              },
            }
          : {
              type: eventType,
              code: "line_ending_failure",
              message: "provider failed",
            };
      const body = [
        'data: {"type":"response.created","response":{"id":"resp_line_endings"}}',
        `data: ${JSON.stringify(event)}`,
        "",
      ].join(`${newline}${newline}`);
      const response = await codexRequestStorage.run(ctx(), () =>
        codexSubscriptionFetch(
          async () =>
            new Response(body, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        )("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6-sol",
            stream: false,
            input: [],
          }),
        }),
      );

      expect(response.status).toBe(502);
      expect(response.headers.get(CODEX_TRANSPORT_ERROR_HEADER)).toBe("1");
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(await response.json()).toMatchObject({
        error: {
          code: "line_ending_failure",
          message: "provider failed",
        },
      });
    },
  );

  test("non-streaming caller: parses mixed line endings and multiline data", async () => {
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(
        async () =>
          new Response(
            [
              ": keepalive\r\n",
              'data: {"type":"response.created","response":{"id":"mixed"}}\r\n\r\n',
              'data: {"type":"response.error",\n',
              'data: "code":"mixed_failure","message":"mixed failed"}\r\r',
            ].join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      )("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({
          model: "gpt-5.6-sol",
          stream: false,
          input: [],
        }),
      }),
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: {
        code: "mixed_failure",
        message: "mixed failed",
      },
    });
  });

  test("a usage limit reported in the stream keeps its reset time", async () => {
    const limited = (stream: boolean) =>
      codexRequestStorage.run(ctx(), () =>
        codexSubscriptionFetch(
          async () =>
            new Response(
              `data: ${JSON.stringify({
                type: "response.failed",
                response: {
                  id: "resp_limited",
                  status: "failed",
                  error: {
                    type: "usage_limit_reached",
                    message: "The usage limit has been reached",
                    resets_in_seconds: 1800,
                    resets_at: 1782700000,
                  },
                },
              })}\n\n`,
              { status: 200, headers: { "content-type": "text/event-stream" } },
            ),
        )("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ model: "gpt-5.6-sol", stream, input: [] }),
        }),
      );
    const { error: limit } = (await (await limited(false)).json()) as {
      error: Record<string, unknown>;
    };
    expect(limit).toMatchObject({ type: "usage_limit_reached", resets_in_seconds: 1800 });
    expect(limit).not.toHaveProperty("diagnostic_truncated");
    const thrown = await limited(true)
      .then((response) => response.text())
      .catch((error: unknown) => error);
    expect(classifyCodexUsageLimitError(thrown)).toEqual({ resetsInSeconds: 1800 });
  });

  test("non-streaming caller: terminal diagnostics are projected and explicitly bounded", async () => {
    const oversized = "x".repeat(100_000);
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(
        async () =>
          new Response(
            `data: ${JSON.stringify({
              type: "response.failed",
              response: {
                id: `resp_${oversized}`,
                status: oversized,
                error: {
                  type: "server_error",
                  code: "diagnostic_too_large",
                  message: oversized,
                  stack: oversized,
                  nested: { opaque: oversized },
                },
              },
            })}\n\n`,
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      )("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({
          model: "gpt-5.6-sol",
          stream: false,
          input: [],
        }),
      }),
    );

    const body = await response.text();
    expect(Buffer.byteLength(body)).toBeLessThan(6 * 1024);
    expect(JSON.parse(body)).toEqual({
      error: {
        type: "server_error",
        code: "diagnostic_too_large",
        message: expect.stringMatching(/… \[truncated\]$/),
        event_type: "response.failed",
        response_id: expect.stringMatching(/… \[truncated\]$/),
        response_status: expect.stringMatching(/… \[truncated\]$/),
        diagnostic_truncated: true,
      },
    });
    expect(body).not.toContain("stack");
    expect(body).not.toContain("nested");
  });

  test("semantic success remains completed when downstream cleanup cancels after response.completed", async () => {
    const auditEvents: CodexModelRequestEvent[] = [];
    const diagnosticEvents: CodexModelRequestEvent[] = [];
    const response = await codexRequestStorage.run(
      ctx({
        onModelRequestDiagnostic: (event) => diagnosticEvents.push(event),
        onModelRequestEvent: (event) => {
          auditEvents.push(event);
        },
      }),
      () =>
        codexSubscriptionFetch(codexBase)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6-sol",
            stream: true,
            input: [],
          }),
        }),
    );

    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel("downstream parsed the semantic terminal");

    expect(auditEvents.map((event) => event.phase)).toEqual([
      "started",
      "headers",
      "first_byte",
      "completed",
    ]);
    expect(diagnosticEvents.map((event) => event.phase)).toEqual(
      auditEvents.map((event) => event.phase),
    );
    expect(auditEvents.at(-1)?.phase).toBe("completed");
    expect(auditEvents.filter((event) => event.phase === "failed")).toHaveLength(0);
    expect(auditEvents.every((event) => event.durationMs >= 0)).toBe(true);
  });

  test("semantic success remains completed when the stream is fully drained", async () => {
    const auditEvents: CodexModelRequestEvent[] = [];
    const response = await codexRequestStorage.run(
      ctx({
        onModelRequestEvent: (event) => {
          auditEvents.push(event);
        },
      }),
      () =>
        codexSubscriptionFetch(codexBase)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6-sol",
            stream: true,
            input: [],
          }),
        }),
    );

    await response.text();

    expect(auditEvents.at(-1)?.phase).toBe("completed");
    expect(auditEvents.filter((event) => event.phase === "failed")).toHaveLength(0);
  });

  test("diagnostic observer is synchronous/no-throw and runs before durable audit", async () => {
    const order: string[] = [];
    const response = await codexRequestStorage.run(
      ctx({
        onModelRequestDiagnostic: () => {
          order.push("diagnostic");
          throw new Error("metrics exporter failure");
        },
        onModelRequestEvent: (event) => {
          order.push(`audit:${event.phase}`);
        },
      }),
      () =>
        codexSubscriptionFetch(codexBase)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
        }),
    );

    expect(response.status).toBe(200);
    expect(order.slice(0, 2)).toEqual(["diagnostic", "audit:started"]);
  });

  test("request-preparation diagnostics expose bounded pre-network checkpoints", async () => {
    const phases: string[] = [];
    const response = await codexRequestStorage.run(
      ctx({
        onRequestPreparationDiagnostic: (phase) => phases.push(phase),
      }),
      () =>
        codexSubscriptionFetch(codexBase)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
        }),
    );

    expect(response.status).toBe(200);
    expect(phases).toEqual(["transport_entry", "credential_ready", "wire_request_ready"]);
  });

  test("runs the durable dispatch fence after audit on every authentication attempt", async () => {
    const { base, captures } = baseRecorder([401, 200]);
    const order: string[] = [];
    let fences = 0;
    const response = await codexRequestStorage.run(
      ctx({
        onModelRequestEvent: (event) => {
          if (event.phase === "started") order.push("audit");
        },
        beforeProviderDispatch: () => {
          fences += 1;
          order.push(`fence:${fences}`);
        },
      }),
      () =>
        codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
        }),
    );

    expect(response.status).toBe(200);
    expect(captures).toHaveLength(2);
    expect(order).toEqual(["audit", "fence:1", "audit", "fence:2"]);
  });

  test("preserves a dispatch-fence error and prevents the provider call", async () => {
    class LeaseFenceError extends Error {}
    const fenceError = new LeaseFenceError("Codex credential lease lost");
    let calls = 0;
    await expect(
      codexRequestStorage.run(
        ctx({ beforeProviderDispatch: () => Promise.reject(fenceError) }),
        () =>
          codexSubscriptionFetch(async () => {
            calls += 1;
            return new Response(null, { status: 200 });
          })("https://chatgpt.com/backend-api/responses", {
            method: "POST",
            body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
          }),
      ),
    ).rejects.toBe(fenceError);
    expect(calls).toBe(0);
  });

  test("compaction-style request overrides retain the durable dispatch fence", async () => {
    const { base } = baseRecorder();
    let fences = 0;
    const response = await codexRequestStorage.run(
      ctx({
        beforeProviderDispatch: () => {
          fences += 1;
        },
      }),
      () =>
        withCodexRequestOverrides(
          {
            betaFeatures: ["remote_compaction_v2"],
            turnMetadata: { request_kind: "compaction" },
          },
          () =>
            codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
              method: "POST",
              body: JSON.stringify({ model: "gpt-5.6-sol", input: [] }),
            }),
        ),
    );

    expect(response.status).toBe(200);
    expect(fences).toBe(1);
  });

  test("streaming caller: successful bytes pass through for model-level reconstruction", async () => {
    const fetchImpl = codexSubscriptionFetch(codexBase);
    const res = await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", stream: true, input: [] }),
      }),
    );
    const text = await res.text();
    const terminal = text
      .split("\n\n")
      .map((b) =>
        b
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n"),
      )
      .filter(Boolean)
      .map((d) => JSON.parse(d) as { type?: string; response?: { output?: unknown[] } })
      .find((e) => e.type === "response.completed");
    expect(terminal?.response?.output).toHaveLength(0);
    expect(text).toBe(CODEX_SSE);
  });

  test.each([
    [
      "response.failed",
      {
        type: "response.failed",
        response: {
          id: "resp_stream_failed",
          status: "failed",
          error: {
            type: "server_error",
            code: "upstream_failed",
            message: "provider secret failure detail",
          },
        },
      },
      502,
      "upstream_failed",
      "provider secret failure detail",
    ],
    [
      "nested response.error",
      {
        type: "response.error",
        response: {
          id: "resp_stream_error",
          status: "failed",
          error: {
            type: "server_error",
            code: "nested_stream_error",
            message: "provider secret nested detail",
          },
        },
      },
      502,
      "nested_stream_error",
      "provider secret nested detail",
    ],
    [
      "top-level error",
      {
        type: "error",
        code: "service_unavailable",
        message: "provider secret top-level detail",
      },
      502,
      "service_unavailable",
      "provider secret top-level detail",
    ],
    [
      "response.incomplete",
      {
        type: "response.incomplete",
        response: {
          id: "resp_stream_incomplete",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
        },
      },
      502,
      "response_incomplete",
      "The Codex response was incomplete (max_output_tokens)",
    ],
    [
      "non-retryable failed request",
      {
        type: "response.failed",
        response: {
          id: "resp_stream_context",
          status: "failed",
          error: {
            code: "context_length_exceeded",
            message: "provider echoed private input",
          },
        },
      },
      400,
      "context_length_exceeded",
      "provider echoed private input",
    ],
  ] as const)(
    "streaming caller: %s preserves the bounded exact provider failure without replay",
    async (_name, event, expectedStatus, expectedCode, expectedMessage) => {
      let calls = 0;
      const response = await codexRequestStorage.run(ctx(), () =>
        codexSubscriptionFetch(async () => {
          calls += 1;
          return new Response(`data: ${JSON.stringify(event)}\n\n`, {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "x-request-id": "req-stream",
            },
          });
        })("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6-sol",
            stream: true,
            input: [],
          }),
        }),
      );

      let observed: unknown;
      try {
        await response.text();
      } catch (error) {
        observed = error;
      }
      expect(observed).toBeInstanceOf(Error);
      expect(observed).toMatchObject({
        status: expectedStatus,
        code: expectedCode,
      });
      expect(isCodexTransportError(observed)).toBe(true);
      expect(String((observed as Error).message)).toBe(expectedMessage);
      expect(JSON.stringify(observed)).toContain(expectedMessage);
      expect(Buffer.byteLength(JSON.stringify(observed), "utf8")).toBeLessThan(4 * 1024);
      expect(calls).toBe(1);
    },
  );

  test("streaming caller: a missing terminal fails as invalid_sse_terminal", async () => {
    let calls = 0;
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(async () => {
        calls += 1;
        return new Response('data: {"type":"response.created","response":{"id":"r1"}}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      })("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", stream: true, input: [] }),
      }),
    );

    let observed: unknown;
    try {
      await response.text();
    } catch (error) {
      observed = error;
    }
    expect(observed).toMatchObject({
      status: 502,
      code: "invalid_sse_terminal",
    });
    expect(isCodexTransportError(observed)).toBe(true);
    expect(calls).toBe(1);
  });

  test("streaming caller: a connection lost mid-response fails as invalid_sse_terminal", async () => {
    const lost = new Error("Codex response WebSocket closed before the response finished (1006)");
    let calls = 0;
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(async () => {
        calls += 1;
        const encoder = new TextEncoder();
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(
                encoder.encode('data: {"type":"response.created","response":{"id":"r1"}}\n\n'),
              );
              return;
            }
            controller.error(lost);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      })("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", stream: true, input: [] }),
      }),
    );

    let observed: unknown;
    try {
      await response.text();
    } catch (error) {
      observed = error;
    }
    expect(observed).toMatchObject({
      status: 502,
      code: "invalid_sse_terminal",
    });
    expect(isCodexTransportError(observed)).toBe(true);
    expect((observed as Error).cause).toBe(lost);
    expect(calls).toBe(1);
  });

  test("streaming caller: a null accepted body fails as invalid_sse_terminal", async () => {
    let calls = 0;
    const response = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(async () => {
        calls += 1;
        return new Response(null, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      })("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", stream: true, input: [] }),
      }),
    );

    let observed: unknown;
    try {
      await response.text();
    } catch (error) {
      observed = error;
    }
    expect(observed).toMatchObject({
      status: 502,
      code: "invalid_sse_terminal",
    });
    expect(isCodexTransportError(observed)).toBe(true);
    expect(calls).toBe(1);
  });

  test.each([
    ["CRLF", "\r\n"],
    ["bare CR", "\r"],
  ] as const)(
    "streaming caller: preserves %s SSE across one-byte chunk boundaries",
    async (_name, lineEnding) => {
      const source = [
        ": keepalive",
        'data: {"type":"response.output_item.done","item":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"hi 🙂"}]}}',
        "event: response.completed" +
          lineEnding +
          'data: {"type":"response.completed","response":{"id":"r_line","status":"completed","output":[]}}',
        "",
      ].join(`${lineEnding}${lineEnding}`);
      const bytes = new TextEncoder().encode(source);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          // Deliberately split CRLF pairs, blank-line delimiters, and the emoji's
          // multibyte UTF-8 sequence across chunks.
          for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
      const response = await codexRequestStorage.run(ctx(), () =>
        codexSubscriptionFetch(
          async () =>
            new Response(body, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            }),
        )("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6-sol",
            stream: true,
            input: [],
          }),
        }),
      );

      const validated = await response.text();
      const terminal = validated
        .replaceAll("\r\n", "\n")
        .replaceAll("\r", "\n")
        .split("\n\n")
        .map((block) =>
          block
            .split(/\r\n|\r|\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n"),
        )
        .filter(Boolean)
        .map(
          (data) =>
            JSON.parse(data) as {
              type?: string;
              response?: { output?: unknown[] };
            },
        )
        .find((event) => event.type === "response.completed");
      expect(terminal?.response?.output).toHaveLength(0);
      expect(validated).toBe(source);
      expect(validated).toContain("hi 🙂");
      expect(validated).toContain(`${lineEnding}${lineEnding}`);
    },
  );

  test("passes through untouched when there is no codex context", async () => {
    const { base, captures } = baseRecorder();
    const fetchImpl = codexSubscriptionFetch(base);
    await fetchImpl("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { "OpenAI-Beta": "x" },
      body: '{"model":"gpt-5.6-sol"}',
    });
    expect(captures[0]?.url).toBe("https://api.openai.com/v1/responses"); // not rewritten
    expect(new Headers(captures[0]?.init?.headers).get("openai-beta")).toBe("x"); // not stripped
    expect(captures[0]?.init?.body).toBe('{"model":"gpt-5.6-sol"}'); // not normalized
  });

  test("P1-d: a 429 usage_limit_reached is re-emitted as JSON with x-should-retry:false (preserving the body)", async () => {
    const body = JSON.stringify({
      error: {
        type: "usage_limit_reached",
        message: "limit hit",
        resets_in_seconds: 3600,
      },
    });
    const base: FetchLike = async () =>
      new Response(body, {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    const fetchImpl = codexSubscriptionFetch(base);
    const res = await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", stream: true, input: [] }),
      }),
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-should-retry")).toBe("false");
    // The JSON error body survives so the SDK can reconstruct error.error (no
    // "429 status code (no body)").
    const parsed = JSON.parse(await res.text()) as {
      error?: { type?: string; resets_in_seconds?: number };
    };
    expect(parsed.error?.type).toBe("usage_limit_reached");
    expect(parsed.error?.resets_in_seconds).toBe(3600);
  });

  test("P1-d: a generic 5xx error body is preserved WITHOUT forcing x-should-retry", async () => {
    const base: FetchLike = async () =>
      new Response(JSON.stringify({ error: { type: "server_error", message: "boom" } }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    const fetchImpl = codexSubscriptionFetch(base);
    const res = await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", stream: true, input: [] }),
      }),
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("x-should-retry")).toBeNull(); // only usage caps are pinned non-retryable
    expect(JSON.parse(await res.text())).toEqual({
      error: { type: "server_error", message: "boom" },
    });
  });

  test("bounds oversized provider error bodies and cancels the remainder", async () => {
    let cancelled = false;
    const base: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(128 * 1024).fill(97));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 500, headers: { "content-type": "text/plain" } },
      );
    const res = await codexRequestStorage.run(ctx(), () =>
      codexSubscriptionFetch(base)("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({
          model: "gpt-5.6-sol",
          stream: true,
          input: [],
        }),
      }),
    );
    expect(cancelled).toBe(true);
    expect(res.headers.get("x-opengeni-provider-error-truncated")).toBe("1");
    expect(await res.json()).toEqual({
      error: {
        type: "provider_error_body_too_large",
        code: "provider_error_body_too_large",
        message: "The provider returned an error body larger than 65536 bytes",
      },
    });
  });

  test("the 401-refresh retry still fires; the final non-OK error is buffered", async () => {
    let call = 0;
    const base: FetchLike = async () => {
      call += 1;
      return call === 1
        ? new Response("unauth", {
            status: 401,
            headers: { "content-type": "text/plain" },
          })
        : new Response(JSON.stringify({ error: { type: "usage_limit_reached" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
    };
    const fetchImpl = codexSubscriptionFetch(base);
    const res = await codexRequestStorage.run(ctx(), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-5.6-sol", stream: true, input: [] }),
      }),
    );
    expect(call).toBe(2); // 401 → refresh → retry
    expect(res.status).toBe(429);
    expect(res.headers.get("x-should-retry")).toBe("false");
  });
});

describe("classifyCodexUsageLimitError", () => {
  test("recognizes only buffered Codex transport provenance through an SDK cause chain", () => {
    const inner = Object.assign(new Error("provider refusal"), {
      headers: new Headers({ [CODEX_TRANSPORT_ERROR_HEADER]: "1" }),
    });
    expect(isCodexTransportError(Object.assign(new Error("wrapped"), { cause: inner }))).toBe(true);
    expect(
      isCodexTransportError(Object.assign(new Error("unrelated MCP refusal"), { status: 403 })),
    ).toBe(false);
  });
  test("detects an OpenAI-shaped 429 usage_limit_reached and extracts the reset window", () => {
    const err = Object.assign(new Error("429 limit"), {
      status: 429,
      type: "usage_limit_reached",
      error: { type: "usage_limit_reached", resets_in_seconds: 1800 },
    });
    expect(classifyCodexUsageLimitError(err)).toEqual({
      resetsInSeconds: 1800,
    });
  });

  test("reads the reset time when the backend sends no countdown", () => {
    const inTenMinutes = Object.assign(new Error("429 limit"), {
      status: 429,
      error: {
        type: "usage_limit_reached",
        resets_at: Math.floor(Date.now() / 1000) + 600,
      },
    });
    const { resetsInSeconds } = classifyCodexUsageLimitError(inTenMinutes)!;
    expect(resetsInSeconds).toBeGreaterThan(590);
    expect(resetsInSeconds).toBeLessThanOrEqual(600);
  });

  test("ignores a reset time no usage window could have", () => {
    const resets = (error: Record<string, unknown>) =>
      classifyCodexUsageLimitError({
        status: 429,
        error: { type: "usage_limit_reached", ...error },
      });
    expect(resets({ resets_at: Date.now() + 600_000 })).toEqual({ resetsInSeconds: null });
    expect(resets({ resets_in_seconds: 1e12 })).toEqual({ resetsInSeconds: null });
    const month = 31 * 24 * 60 * 60;
    expect(resets({ resets_in_seconds: month })).toEqual({ resetsInSeconds: month });
  });

  test("detects via the error body type when the top-level type is absent", () => {
    const err = Object.assign(new Error("boom"), {
      status: 429,
      error: { type: "usage_limit_reached" },
    });
    expect(classifyCodexUsageLimitError(err)).toEqual({
      resetsInSeconds: null,
    });
  });

  test("walks the cause chain (SDK re-wrap)", () => {
    const inner = Object.assign(new Error("inner"), {
      status: 429,
      error: { type: "usage_limit_reached", resets_in_seconds: 60 },
    });
    const outer = Object.assign(new Error("wrapped"), { cause: inner });
    expect(classifyCodexUsageLimitError(outer)).toEqual({
      resetsInSeconds: 60,
    });
  });

  test("returns null for a plain rate-limit (no usage cap)", () => {
    const err = Object.assign(new Error("429 Too Many Requests"), {
      status: 429,
      code: "rate_limit_exceeded",
    });
    expect(classifyCodexUsageLimitError(err)).toBeNull();
  });

  test("returns null for non-objects and unrelated errors", () => {
    expect(classifyCodexUsageLimitError(new Error("nope"))).toBeNull();
    expect(classifyCodexUsageLimitError("string")).toBeNull();
    expect(classifyCodexUsageLimitError(null)).toBeNull();
  });
});

// Multi-account P4 (Part A): the free per-turn usage scrape.
describe("parseCodexUsageHeaders", () => {
  test("both windows present → full 5-column snapshot (epoch seconds → ms)", () => {
    const resetPrimary = 1782700000;
    const resetSecondary = 1783200000;
    const snap = parseCodexUsageHeaders(
      new Headers({
        "x-codex-primary-used-percent": "42",
        "x-codex-primary-limit-window-seconds": "18000",
        "x-codex-primary-reset-at": String(resetPrimary),
        "x-codex-secondary-used-percent": "7",
        "x-codex-secondary-limit-window-seconds": "604800",
        "x-codex-secondary-reset-at": String(resetSecondary),
      }),
    );
    expect(snap).not.toBeNull();
    expect(snap!.primaryUsedPercent).toBe(42);
    expect(snap!.secondaryUsedPercent).toBe(7);
    expect(snap!.primaryResetAt?.getTime()).toBe(resetPrimary * 1000);
    expect(snap!.secondaryResetAt?.getTime()).toBe(resetSecondary * 1000);
    expect(snap!.checkedAt).toBeInstanceOf(Date);
  });

  test("primary-only (missing secondary) → null (NO partial-window clobber)", () => {
    expect(
      parseCodexUsageHeaders(
        new Headers({
          "x-codex-primary-used-percent": "42",
          "x-codex-primary-limit-window-seconds": "18000",
          "x-codex-primary-reset-at": "1782700000",
        }),
      ),
    ).toBeNull();
  });

  test("untyped headers cannot overwrite a weekly-only account with fabricated windows", () => {
    expect(
      parseCodexUsageHeaders(
        new Headers({
          "x-codex-primary-used-percent": "66",
          "x-codex-secondary-used-percent": "0",
        }),
      ),
    ).toBeNull();
    expect(
      parseCodexUsageHeaders(
        new Headers({
          "x-codex-primary-used-percent": "66",
          "x-codex-primary-limit-window-seconds": "604800",
          "x-codex-secondary-used-percent": "0",
        }),
      ),
    ).toBeNull();
  });

  test("explicit durations without reset headers leave exhausted windows unknown", () => {
    const snap = parseCodexUsageHeaders(
      new Headers({
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-limit-window-seconds": "18000",
        "x-codex-secondary-used-percent": "100",
        "x-codex-secondary-limit-window-seconds": "604800",
      }),
    );
    expect(snap).not.toBeNull();
    expect(snap?.primaryResetAt).toBeNull();
    expect(snap?.secondaryResetAt).toBeNull();
  });

  test("explicit reversed durations are placed into the canonical cache columns", () => {
    const snap = parseCodexUsageHeaders(
      new Headers({
        "x-codex-primary-used-percent": "66",
        "x-codex-primary-limit-window-seconds": "604800",
        "x-codex-primary-reset-at": "1783200000",
        "x-codex-secondary-used-percent": "10",
        "x-codex-secondary-limit-window-seconds": "18000",
        "x-codex-secondary-reset-at": "1782700000",
      }),
    );
    expect(snap?.primaryUsedPercent).toBe(10);
    expect(snap?.primaryResetAt?.getTime()).toBe(1782700000 * 1000);
    expect(snap?.secondaryUsedPercent).toBe(66);
    expect(snap?.secondaryResetAt?.getTime()).toBe(1783200000 * 1000);
  });

  test("absent / non-integer used-percent → null (safe no-op)", () => {
    expect(parseCodexUsageHeaders(new Headers({}))).toBeNull();
    expect(
      parseCodexUsageHeaders(
        new Headers({
          "x-codex-primary-used-percent": "n/a",
          "x-codex-secondary-used-percent": "3",
        }),
      ),
    ).toBeNull();
  });

  test("reset-after-seconds fallback when no absolute reset-at", () => {
    const before = Date.now();
    const snap = parseCodexUsageHeaders(
      new Headers({
        "x-codex-primary-used-percent": "10",
        "x-codex-primary-limit-window-seconds": "18000",
        "x-codex-primary-reset-after-seconds": "3600",
        "x-codex-secondary-used-percent": "20",
        "x-codex-secondary-limit-window-seconds": "604800",
        "x-codex-secondary-reset-after-seconds": "7200",
      }),
    );
    expect(snap).not.toBeNull();
    expect(snap!.primaryResetAt?.getTime()).toBeGreaterThanOrEqual(before + 3600 * 1000);
    expect(snap!.secondaryResetAt?.getTime()).toBeGreaterThanOrEqual(before + 7200 * 1000);
  });
});

describe("parseCodexReportedUsage", () => {
  test("reports a weekly-only account's windows that the labeled snapshot cannot hold", () => {
    const headers = new Headers({
      "x-codex-primary-used-percent": "66",
      "x-codex-primary-limit-window-seconds": "604800",
      "x-codex-primary-reset-at": "1783200000",
      "x-codex-secondary-used-percent": "0",
    });
    expect(parseCodexUsageHeaders(headers)).toBeNull();
    const reported = parseCodexReportedUsage(headers);
    expect(reported?.windows).toEqual([
      { usedPercent: 66, resetAt: new Date(1783200000 * 1000) },
      { usedPercent: 0, resetAt: null },
    ]);
  });

  test("reports a single slot, resolving reset-after-seconds", () => {
    const before = Date.now();
    const reported = parseCodexReportedUsage(
      new Headers({
        "x-codex-secondary-used-percent": "100",
        "x-codex-secondary-reset-after-seconds": "3600",
      }),
    );
    expect(reported?.windows).toHaveLength(1);
    expect(reported!.windows[0]!.usedPercent).toBe(100);
    expect(reported!.windows[0]!.resetAt!.getTime()).toBeGreaterThanOrEqual(before + 3600 * 1000);
  });

  test("absent or non-integer used-percent reports nothing", () => {
    expect(parseCodexReportedUsage(new Headers({}))).toBeNull();
    expect(
      parseCodexReportedUsage(new Headers({ "x-codex-primary-used-percent": "n/a" })),
    ).toBeNull();
  });
});

describe("codexSubscriptionFetch — usage-header sink (P4 Part A)", () => {
  function usageBase(status: number, headers: Record<string, string>): FetchLike {
    return async () =>
      new Response("data: {}\n\n", {
        status,
        headers: { "content-type": "text/event-stream", ...headers },
      });
  }

  test("joins each durable reading before returning a response, without replacing a provider response on telemetry failure", async () => {
    const persisted: number[] = [];
    const fetchImpl = codexSubscriptionFetch(
      usageBase(200, {
        "x-codex-primary-used-percent": "55",
        "x-codex-primary-limit-window-seconds": "18000",
        "x-codex-secondary-used-percent": "12",
        "x-codex-secondary-limit-window-seconds": "604800",
      }),
    );
    const request = () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ stream: true }),
      });
    await codexRequestStorage.run(
      ctx({
        persistUsageHeaders: async (snapshot) => {
          await Promise.resolve();
          persisted.push(snapshot.primaryUsedPercent);
        },
      }),
      async () => {
        for (let index = 1; index <= 3; index++) {
          const response = await request();
          expect(response.status).toBe(200);
          expect(persisted).toHaveLength(index);
        }
      },
    );
    for (const persistUsageHeaders of [
      async () => {
        throw new Error("fixture rejected persistence");
      },
      () => {
        throw new Error("fixture synchronous persistence failure");
      },
    ]) {
      await codexRequestStorage.run(ctx({ persistUsageHeaders }), async () => {
        expect((await request()).status).toBe(200);
      });
    }
  });

  test("fires onUsageHeaders on the OK path with the parsed snapshot", async () => {
    const seen: CodexUsageHeaderSnapshot[] = [];
    const fetchImpl = codexSubscriptionFetch(
      usageBase(200, {
        "x-codex-primary-used-percent": "55",
        "x-codex-primary-limit-window-seconds": "18000",
        "x-codex-primary-reset-at": "1782700000",
        "x-codex-secondary-used-percent": "12",
        "x-codex-secondary-limit-window-seconds": "604800",
        "x-codex-secondary-reset-at": "1783200000",
      }),
    );
    await codexRequestStorage.run(ctx({ onUsageHeaders: (s) => seen.push(s) }), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ stream: true }),
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.primaryUsedPercent).toBe(55);
    expect(seen[0]!.secondaryUsedPercent).toBe(12);
  });

  test("fires on the 429 hard-cap path too (an exhausted account stamps its own usage)", async () => {
    const seen: CodexUsageHeaderSnapshot[] = [];
    const fetchImpl = codexSubscriptionFetch(
      usageBase(429, {
        "x-codex-primary-used-percent": "100",
        "x-codex-primary-limit-window-seconds": "18000",
        "x-codex-secondary-used-percent": "100",
        "x-codex-secondary-limit-window-seconds": "604800",
      }),
    );
    await codexRequestStorage.run(ctx({ onUsageHeaders: (s) => seen.push(s) }), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ stream: true }),
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.primaryUsedPercent).toBe(100);
  });

  test("does NOT fire when headers are absent/partial (safe no-op)", async () => {
    const seen: CodexUsageHeaderSnapshot[] = [];
    const fetchImpl = codexSubscriptionFetch(
      usageBase(200, { "x-codex-primary-used-percent": "55" }),
    );
    await codexRequestStorage.run(ctx({ onUsageHeaders: (s) => seen.push(s) }), () =>
      fetchImpl("https://chatgpt.com/backend-api/responses", {
        method: "POST",
        body: JSON.stringify({ stream: true }),
      }),
    );
    expect(seen).toHaveLength(0);
  });

  test("reports a weekly-only account's usage even though no labeled snapshot exists", async () => {
    const labeled: CodexUsageHeaderSnapshot[] = [];
    const reported: CodexReportedUsage[] = [];
    for (const status of [200, 429]) {
      const fetchImpl = codexSubscriptionFetch(
        usageBase(status, {
          "x-codex-primary-used-percent": "100",
          "x-codex-primary-limit-window-seconds": "604800",
        }),
      );
      await codexRequestStorage.run(
        ctx({
          onUsageHeaders: (s) => labeled.push(s),
          onReportedUsage: (usage) => reported.push(usage),
        }),
        () =>
          fetchImpl("https://chatgpt.com/backend-api/responses", {
            method: "POST",
            body: JSON.stringify({ stream: true }),
          }),
      );
    }
    expect(labeled).toHaveLength(0);
    expect(reported.map((usage) => usage.windows.map((w) => w.usedPercent))).toEqual([
      [100],
      [100],
    ]);
  });
});
