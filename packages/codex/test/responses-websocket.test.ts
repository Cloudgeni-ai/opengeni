import { describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  CODEX_RESPONSES_WEBSOCKET_BETA,
  CODEX_TRANSPORT_HEADER,
  codexResponsesTransport,
  formatCodexRequestTransport,
  parseCodexRequestTransport,
  OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
  withResponsesConversation,
  createResponsesTurn,
  type CodexWebSocketLike,
  type ResponsesWebSocketEndpoint,
} from "../src/responses-websocket";
import { codexSubscriptionFetch, parseCodexUsageHeaders } from "../src/fetch";
import {
  codexRequestStorage,
  createCodexTurnState,
  type CodexRequestContext,
} from "../src/request-context";
import { normalizeCodexRequestBody } from "../src/normalize";
import {
  markResponsesPrefixReady,
  hasResponsesTurn,
  withResponsesWarmup,
  type ResponsesTransportDiagnostic,
} from "@opengeni/network/responses-websocket";
import {
  holdsServerOnlyResults,
  REPLAY_STATUS_ITEM_TYPES,
  SERVER_HELD_RESULT_ITEM_TYPES,
  preservesReplayStatus,
  replayedResponsesItem,
} from "@opengeni/network/responses-replay";

const URL = "https://chatgpt.example/backend-api/codex/responses";

class FakeSocket implements CodexWebSocketLike {
  readyState = 0;
  handshakeStatus?: number;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  onopen: CodexWebSocketLike["onopen"] = null;
  onmessage: CodexWebSocketLike["onmessage"] = null;
  onerror: CodexWebSocketLike["onerror"] = null;
  onclose: CodexWebSocketLike["onclose"] = null;
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  emit(event: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  drop(code = 1006) {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function harness(
  options: {
    autoOpen?: boolean;
    now?: () => number;
    endpoint?: ResponsesWebSocketEndpoint;
    observe?: (event: ResponsesTransportDiagnostic) => void;
    httpOnly?: boolean;
    httpResponse?: () => Response;
    onFallback?: () => Promise<void>;
  } = {},
) {
  const sockets: FakeSocket[] = [];
  const httpCalls: string[] = [];
  const transport = codexResponsesTransport(
    async (input) => {
      httpCalls.push(String(input));
      return options.httpResponse?.() ?? new Response("http", { status: 200 });
    },
    {
      createSocket: (url, headers) => {
        const socket = new FakeSocket(url, headers);
        sockets.push(socket);
        if (options.autoOpen !== false) queueMicrotask(() => socket.open());
        return socket;
      },
      connectTimeoutMs: 1_000,
      // A fixed clock by default: a new connection's handshake reports 0 ms.
      now: options.now ?? (() => 1_000),
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    },
  );
  let turn = createResponsesTurn("conversation", options.observe, {
    httpOnly: options.httpOnly ?? false,
    ...(options.onFallback ? { onFallback: options.onFallback } : {}),
  });
  const scoped = options.endpoint?.conversationScoped
    ? transport
    : Object.assign(
        (...args: Parameters<typeof transport>) =>
          withResponsesConversation(turn, () => transport(...args)),
        {
          warm: (...args: Parameters<typeof transport.warm>) =>
            withResponsesConversation(turn, () => transport.warm(...args)),
        },
      );
  return {
    transport: scoped,
    rawTransport: transport,
    sockets,
    httpCalls,
    prefixReady: () => withResponsesConversation(turn, markResponsesPrefixReady),
    nextTurn: () => {
      turn = createResponsesTurn("conversation", options.observe);
    },
  };
}

test("a title outside the conversation cannot take its warmed main socket", async () => {
  const { transport, rawTransport, sockets, httpCalls } = harness();
  transport.warm(URL, request().headers);
  await Bun.sleep(1);
  const titlePending = rawTransport(
    URL,
    request(
      { model: "m", input: [], stream: true },
      {
        headers: {
          ...request().headers,
          "x-codex-turn-metadata": JSON.stringify({ request_kind: "session_title" }),
        },
      },
    ),
  );
  await Bun.sleep(1);
  const main = transport(URL, request());
  await Bun.sleep(1);
  for (const socket of sockets)
    socket.emit({ type: "response.completed", response: { id: "main-1", output: [] } });
  const title = await titlePending;
  expect(title.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=not_eligible");
  expect(sockets).toHaveLength(1);
  expect(sockets[0]!.sent).toHaveLength(1);
  const first = await main;
  expect(first.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "websocket; connection=new; input=full; handshake_ms=0",
  );
  await first.text();
  expect(httpCalls).toHaveLength(1);
});

test("clearing an inherited conversation keeps title traffic off the socket and preserves continuation", async () => {
  const { rawTransport, sockets, httpCalls } = harness();
  const turn = createResponsesTurn("conversation");
  const user = { role: "user", content: "Question" };
  await withResponsesConversation(turn, async () => {
    const first = rawTransport(URL, request({ model: "m", input: [user], stream: true }));
    const socket = await nextSend(() => sockets[0]);
    socket.emit({ type: "response.completed", response: { id: "main-first", output: [] } });
    await (await first).text();
    await withResponsesConversation(undefined, async () => {
      expect(hasResponsesTurn()).toBe(false);
      rawTransport.warm(URL, request().headers);
      const title = await rawTransport(URL, request());
      expect(title.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=not_eligible");
    });
    expect(hasResponsesTurn()).toBe(true);
    const second = rawTransport(
      URL,
      request({ model: "m", input: [user, { role: "user", content: "Follow-up" }], stream: true }),
    );
    for (let i = 0; i < 50 && socket.sent.length < 2; i++) await Bun.sleep(1);
    expect(socket.sent[1]).toMatchObject({
      previous_response_id: "main-first",
      input: [{ role: "user", content: "Follow-up" }],
    });
    socket.emit({ type: "response.completed", response: { id: "main-second", output: [] } });
    await (await second).text();
    expect(sockets).toHaveLength(1);
    expect(socket.closed).toBe(false);
    expect(httpCalls).toHaveLength(1);
    socket.close();
  });
  expect(hasResponsesTurn()).toBe(false);
});

function request(
  body: Record<string, unknown> = { model: "m", input: [], stream: true },
  extra = {},
) {
  return {
    method: "POST",
    headers: {
      authorization: "Bearer token",
      "chatgpt-account-id": "acct",
      session_id: "conversation",
      "idempotency-key": `req-${Math.random()}`,
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    ...extra,
  } satisfies RequestInit;
}

test("shared cache affinity never shares sockets or continuation between conversations", async () => {
  const { rawTransport, sockets, httpCalls } = harness();
  const turns = [createResponsesTurn("session-a"), createResponsesTurn("session-b")];
  const inputs = turns.map((_, i) => [{ role: "user", content: `Private conversation ${i}` }]);
  const outputs = turns.map((_, i) => [
    { type: "message", role: "assistant", content: `Answer ${i}` },
  ]);
  try {
    const first = turns.map((turn, i) =>
      withResponsesConversation(turn, () =>
        rawTransport(
          URL,
          request({
            model: "m",
            stream: true,
            input: inputs[i],
            prompt_cache_key: `session-${i}`,
          }),
        ),
      ),
    );
    for (const i of [0, 1]) {
      const socket = await nextSend(() => sockets[i]);
      expect(socket.headers.session_id).toBe("conversation");
      socket.emit({
        type: "response.completed",
        response: { id: `response-${i}`, output: outputs[i] },
      });
      await (await first[i]!).text();
    }
    expect(sockets).toHaveLength(2);
    for (const i of [0, 1]) {
      const followup = { role: "user", content: `Continue ${i}` };
      const pending = withResponsesConversation(turns[i], () =>
        rawTransport(
          URL,
          request({
            model: "m",
            stream: true,
            input: [...inputs[i]!, ...outputs[i]!, followup],
            prompt_cache_key: `session-${i}`,
          }),
        ),
      );
      await Bun.sleep(1);
      expect(sockets[i]!.sent[1]?.previous_response_id).toBe(`response-${i}`);
      expect(sockets[i]!.sent[1]?.input).toEqual([followup]);
      sockets[i]!.emit({ type: "response.completed", response: { id: `later-${i}`, output: [] } });
      await (await pending).text();
    }
    expect(sockets).toHaveLength(2);
    expect(httpCalls).toHaveLength(0);
  } finally {
    for (const socket of sockets) socket.close();
  }
});

async function nextSend(socket: () => FakeSocket | undefined) {
  for (let i = 0; i < 50; i++) {
    const current = socket();
    if (current && current.sent.length > 0) return current;
    await Bun.sleep(1);
  }
  throw new Error("request was never sent");
}

const rateLimits = {
  type: "codex.rate_limits",
  rate_limits: {
    primary: {
      used_percent: 12,
      window_minutes: 300,
      reset_after_seconds: 60,
      reset_at: 1_900_000_000,
    },
    secondary: {
      used_percent: 40,
      window_minutes: 10_080,
      reset_after_seconds: 600,
      reset_at: 1_900_000_600,
    },
  },
};

test("transient handshake failure stays on sockets for the next durable retry", async () => {
  const { transport, sockets, httpCalls } = harness({ autoOpen: false });
  const first = transport(URL, request());
  const rejection = expect(first).rejects.toThrow("WebSocket");
  for (let i = 0; i < 50 && !sockets[0]; i++) await Bun.sleep(1);
  sockets[0]!.drop();
  await rejection;
  const retry = transport(URL, request());
  for (let i = 0; i < 50 && !sockets[1]; i++) await Bun.sleep(1);
  sockets[1]!.open();
  const socket = await nextSend(() => sockets[1]);
  socket.emit({ type: "response.completed", response: { id: "retry" } });
  await (await retry).text();
  expect(httpCalls).toEqual([]);
});

test("a recovered HTTP-only turn skips warming and opens again on the next turn", async () => {
  const { transport, sockets, nextTurn } = harness({ httpOnly: true });
  transport.warm(URL, request().headers);
  expect((await transport(URL, request())).headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "http; reason=turn_fallback",
  );
  expect(sockets).toHaveLength(0);
  nextTurn();
  const pending = transport(URL, request());
  const socket = await nextSend(() => sockets[0]);
  socket.emit({ type: "response.completed", response: { id: "new-turn" } });
  await (await pending).text();
});

test.each([
  'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
  'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
])("HTTP reader cancellation is not a model failure: %s", async (body) => {
  const events: ResponsesTransportDiagnostic[] = [];
  const cancellations: unknown[] = [];
  const { transport } = harness({
    httpOnly: true,
    observe: (event) => events.push(event),
    httpResponse: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(body));
          },
          cancel(reason) {
            cancellations.push(reason);
          },
        }),
      ),
  });
  const reader = (await transport(URL, request())).body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(body);
  const pending = reader.read();
  const reason = new Error("consumer finished reading");
  await reader.cancel(reason);
  expect((await pending).done).toBe(true);
  expect(cancellations).toEqual([reason]);
  expect(events.filter((event) => event.phase === "terminal")).toMatchObject([
    { transport: { kind: "http" }, outcome: "cancelled" },
  ]);
});

test.each([200, 503])("HTTP EOF retains status-based outcome for %s", async (status) => {
  const events: ResponsesTransportDiagnostic[] = [];
  const { transport } = harness({
    httpOnly: true,
    observe: (event) => events.push(event),
    httpResponse: () => new Response("body", { status }),
  });
  expect(await (await transport(URL, request())).text()).toBe("body");
  expect(events.filter((event) => event.phase === "terminal")).toMatchObject([
    { outcome: status === 200 ? "completed" : "failed" },
  ]);
});

test("HTTP read errors still record one failure", async () => {
  const events: ResponsesTransportDiagnostic[] = [];
  const { transport } = harness({
    httpOnly: true,
    observe: (event) => events.push(event),
    httpResponse: () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error("broken response"));
          },
        }),
      ),
  });
  await expect((await transport(URL, request())).text()).rejects.toThrow("broken response");
  expect(events.filter((event) => event.phase === "terminal")).toMatchObject([
    { outcome: "failed" },
  ]);
});

test("diagnostics separate first/later calls, wire bytes, cache usage, and final prefix readiness", async () => {
  const events: ResponsesTransportDiagnostic[] = [];
  const { transport, sockets, prefixReady } = harness({ observe: (event) => events.push(event) });
  const user = { role: "user", content: "x".repeat(1000) };
  prefixReady();
  const first = transport(URL, request({ model: "m", input: [user], stream: true }));
  const socket = await nextSend(() => sockets[0]);
  socket.emit({
    type: "response.completed",
    response: {
      id: "r1",
      usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 20 } },
    },
  });
  await (await first).text();
  prefixReady();
  const second = transport(
    URL,
    request({ model: "m", input: [user, { role: "user", content: "next" }], stream: true }),
  );
  for (let i = 0; i < 50 && socket.sent.length < 2; i++) await Bun.sleep(1);
  socket.emit({
    type: "response.completed",
    response: {
      id: "r2",
      usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 100 } },
    },
  });
  await (await second).text();
  const terminals = events.filter((event) => event.phase === "terminal");
  expect(terminals).toMatchObject([
    { position: "first", outcome: "completed", promptTokens: 100, cachedTokens: 20 },
    { position: "later", outcome: "completed", promptTokens: 120, cachedTokens: 100 },
  ]);
  expect(events.filter((event) => event.phase === "prefix_ready_to_send")).toHaveLength(2);
  const sends = events.filter((event) => event.phase === "send");
  expect(sends).toHaveLength(2);
  expect(sends[1]!.inputBytes!).toBeLessThan(sends[1]!.fullInputBytes!);
});

test("diagnostic observer failures cannot fail a model request", async () => {
  const { transport, sockets } = harness({
    observe: () => {
      throw new Error("observer unavailable");
    },
  });
  const pending = transport(URL, request());
  const socket = await nextSend(() => sockets[0]);
  socket.emit({ type: "response.completed", response: { id: "r1" } });
  expect((await pending).status).toBe(200);
});

test("socket refusal persists its turn policy before dispatching HTTP", async () => {
  let release!: () => void;
  const write = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { transport, sockets, httpCalls } = harness({ autoOpen: false, onFallback: () => write });
  const pending = transport(URL, request());
  for (let i = 0; i < 50 && !sockets[0]; i++) await Bun.sleep(1);
  sockets[0]!.handshakeStatus = 426;
  sockets[0]!.drop();
  await Bun.sleep(1);
  expect(httpCalls).toHaveLength(0);
  release();
  expect((await pending).status).toBe(200);
  expect(httpCalls).toHaveLength(1);
});

test("persistent socket resources do not inherit the opening request context", async () => {
  const execution = new AsyncLocalStorage<{ turn: string }>();
  let socket!: FakeSocket;
  let openingContext: unknown = "not opened";
  const transport = codexResponsesTransport(async () => new Response("HTTP"), {
    createSocket: (url, headers) => {
      openingContext = execution.getStore();
      socket = new FakeSocket(url, headers);
      queueMicrotask(() => socket.open());
      return socket;
    },
  });
  const pending = execution.run({ turn: "opening-turn" }, () =>
    withResponsesConversation("conversation", () => transport(URL, request())),
  );
  await nextSend(() => socket);
  expect(openingContext).toBeUndefined();
  socket.emit({ type: "response.completed", response: { id: "first" } });
  await (await pending).text();
  socket.close();
});

test("the turn's routing token comes back as a header but never splits or reaches the connection", async () => {
  const { transport, sockets, httpCalls } = harness();
  transport.warm(URL, request().headers);
  const first = transport(URL, request());
  const socket = await nextSend(() => sockets[0]);
  socket.emit({ type: "codex.response.metadata", headers: { "x-codex-turn-state": "turn-a" } });
  socket.emit({ type: "response.completed", response: { id: "r1", output: [] } });
  const response = await first;
  expect(response.headers.get("x-codex-turn-state")).toBe("turn-a");
  await response.text();
  const later = request();
  const second = transport(
    URL,
    request(undefined, { headers: { ...later.headers, "x-codex-turn-state": "turn-a" } }),
  );
  for (let i = 0; i < 50 && socket.sent.length < 2; i++) await Bun.sleep(1);
  socket.emit({ type: "response.completed", response: { id: "r2", output: [] } });
  const reused = await second;
  expect(reused.headers.get(CODEX_TRANSPORT_HEADER)).toStartWith("websocket; connection=reused");
  await reused.text();
  expect(sockets).toHaveLength(1);
  expect(socket.headers["x-codex-turn-state"]).toBeUndefined();
  expect(socket.sent.every((message) => !("x-codex-turn-state" in message))).toBe(true);
  expect(httpCalls).toEqual([]);
  socket.close();
});

test("a routing token that arrives after the first event is kept for the turn's later requests", async () => {
  const { transport, sockets } = harness();
  const turnState = createCodexTurnState();
  const context: CodexRequestContext = {
    clientVersion: "test",
    getToken: async () => ({ accessToken: "A", chatgptAccountId: "acct_1", isFedramp: false }),
    refresh: async () => ({ accessToken: "A", chatgptAccountId: "acct_1", isFedramp: false }),
    resolveModel: (slug) => slug,
    turnState,
  };
  const pending = codexRequestStorage.run(context, () =>
    codexSubscriptionFetch(transport)("https://chatgpt.example/backend-api/responses", request()),
  );
  const socket = await nextSend(() => sockets[0]);
  socket.emit({ type: "response.created", response: { id: "r1" } });
  const response = await pending;
  expect(turnState.current).toBeNull();
  socket.emit({ type: "codex.response.metadata", headers: { "x-codex-turn-state": "turn-a" } });
  socket.emit({
    type: "response.completed",
    response: { id: "r1", status: "completed", output: [] },
  });
  await response.text();
  expect(turnState.current).toEqual({ token: "turn-a", accountId: "acct_1" });
  // Compaction leaves the turn's socket and is routed by the token.
  let sent: string | null = null;
  await codexRequestStorage.run(context, () =>
    codexSubscriptionFetch(async (_url, init) => {
      sent = new Headers(init?.headers).get("x-codex-turn-state");
      return new Response("{}", { status: 400 });
    })("https://chatgpt.example/backend-api/responses", request()),
  );
  expect(sent as string | null).toBe("turn-a");
  socket.close();
});

test("streams a response over one reused connection as SSE with usage headers", async () => {
  const { transport, sockets, httpCalls } = harness();
  const pending = transport(URL, request());
  const socket = await nextSend(() => sockets[0]);
  expect(socket.url).toBe("wss://chatgpt.example/backend-api/codex/responses");
  expect(socket.headers["openai-beta"]).toBe(CODEX_RESPONSES_WEBSOCKET_BETA);
  expect(socket.headers["idempotency-key"]).toBeUndefined();
  expect(socket.sent[0]).toMatchObject({ type: "response.create", model: "m", stream: true });
  socket.emit(rateLimits);
  socket.emit({ type: "codex.response.metadata", headers: { "x-request-id": "upstream-1" } });
  socket.emit({ type: "response.created", response: { id: "r1" } });
  const response = await pending;
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("x-request-id")).toBe("upstream-1");
  expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "websocket; connection=new; input=full; handshake_ms=0",
  );
  expect(parseCodexUsageHeaders(response.headers)).toMatchObject({
    primaryUsedPercent: 12,
    secondaryUsedPercent: 40,
  });
  socket.emit({ type: "responsesapi.websocket_timing", timing_metrics: {} });
  socket.emit({ type: "response.output_text.delta", delta: "ok" });
  socket.emit({ type: "response.completed", response: { id: "r1" } });
  const text = await response.text();
  expect(text).toBe(
    [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}\n\n',
    ].join(""),
  );

  const second = transport(URL, request());
  for (let i = 0; i < 50 && socket.sent.length < 2; i++) await Bun.sleep(1);
  expect(socket.sent).toHaveLength(2);
  socket.emit({ type: "response.completed", response: { id: "r2" } });
  const reused = await second;
  expect(reused.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "websocket; connection=reused; input=full",
  );
  await reused.text();
  expect(sockets).toHaveLength(1);
  expect(httpCalls).toEqual([]);
});

test("a connection warmed ahead of the first request carries it without another handshake", async () => {
  const { transport, sockets, httpCalls } = harness();
  const { headers } = request();
  // The model SDK's telemetry headers never split a conversation's connection.
  transport.warm(URL, { ...headers, "x-stainless-os": "Linux" });
  transport.warm(URL, headers);
  expect(sockets).toHaveLength(1);
  expect(sockets[0]!.url).toBe("wss://chatgpt.example/backend-api/codex/responses");
  expect(sockets[0]!.headers).toEqual({
    authorization: "Bearer token",
    "chatgpt-account-id": "acct",
    session_id: "conversation",
    "openai-beta": CODEX_RESPONSES_WEBSOCKET_BETA,
  });
  await Bun.sleep(1);
  transport.warm(URL, headers);
  expect(sockets).toHaveLength(1);

  const pending = transport(
    URL,
    request(undefined, { headers: { ...headers, "x-stainless-retry-count": "0" } }),
  );
  const socket = await nextSend(() => sockets[0]);
  socket.emit({ type: "response.completed", response: { id: "r1" } });
  const response = await pending;
  // The request waited for none of the handshake.
  expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "websocket; connection=new; input=full; handshake_ms=0",
  );
  await response.text();
  expect(sockets).toHaveLength(1);
  expect(httpCalls).toEqual([]);
});

test("a request waits for its conversation's handshake already in progress", async () => {
  let clock = 1_000;
  const { transport, sockets, httpCalls } = harness({ autoOpen: false, now: () => clock });
  transport.warm(URL, request().headers);
  const pending = transport(URL, request());
  await Bun.sleep(2);
  expect(sockets).toHaveLength(1);
  clock += 120;
  sockets[0]!.open();
  const socket = await nextSend(() => sockets[0]);
  socket.emit({ type: "response.completed", response: { id: "r1" } });
  const response = await pending;
  expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "websocket; connection=new; input=full; handshake_ms=120",
  );
  await response.text();
  expect(sockets).toHaveLength(1);
  expect(httpCalls).toEqual([]);
});

test("a failed warm handshake sends the waiting request over HTTP and backs off", async () => {
  const { transport, sockets, httpCalls } = harness({ autoOpen: false });
  transport.warm(URL, request().headers);
  const pending = transport(URL, request());
  await Bun.sleep(1);
  sockets[0]!.handshakeStatus = 426;
  sockets[0]!.drop(1006);
  const failed = await pending;
  expect(failed.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=handshake_failed");
  expect(await failed.text()).toBe("http");
  transport.warm(URL, request().headers);
  const backedOff = await transport(URL, request());
  expect(backedOff.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=turn_fallback");
  expect(sockets).toHaveLength(1);
  expect(httpCalls).toHaveLength(2);
});

test("warming ignores other URLs and transports without WebSockets", async () => {
  const { transport, sockets } = harness();
  transport.warm("https://chatgpt.example/backend-api/codex/models", request().headers);
  expect(sockets).toHaveLength(0);
  const plain = codexResponsesTransport(async () => new Response("http"), { createSocket: null });
  expect(() => plain.warm(URL, request().headers)).not.toThrow();
});

test("a warm-up through an HTTP-only transport sends nothing", async () => {
  let httpCalls = 0;
  const plain = codexResponsesTransport(
    async () => {
      httpCalls += 1;
      return new Response("http");
    },
    { createSocket: null },
  );
  const warmed = await withResponsesWarmup(() => plain(URL, request()));
  expect(warmed.status).toBe(204);
  expect(httpCalls).toBe(0);
  expect(await (await plain(URL, request())).text()).toBe("http");
  expect(httpCalls).toBe(1);
});

function streamedRequest(body: Record<string, unknown>) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return request(body, {
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 7));
        controller.enqueue(bytes.subarray(7));
        controller.close();
      },
    }),
    duplex: "half",
  });
}

test("a streamed request body, as the model client sends it, goes over the socket", async () => {
  const sockets: FakeSocket[] = [];
  const httpBodies: string[] = [];
  const transport = codexResponsesTransport(
    async (_input, init) => {
      httpBodies.push(await new Response(init?.body).text());
      return new Response("http", { status: 200 });
    },
    {
      createSocket: (url, headers) => {
        const socket = new FakeSocket(url, headers);
        sockets.push(socket);
        queueMicrotask(() => socket.open());
        return socket;
      },
      connectTimeoutMs: 1_000,
      // A fixed clock, as in harness(): the new connection's handshake reports 0 ms.
      now: () => 1_000,
    },
  );
  const body = { model: "m", input: [{ role: "user", content: "hi" }], stream: true };
  const pending = withResponsesConversation("conversation", () =>
    transport(URL, streamedRequest(body)),
  );
  const socket = await nextSend(() => sockets[0]);
  expect(socket.sent[0]).toMatchObject({ type: "response.create", ...body });
  // While the socket is busy, the same kind of request still reaches HTTP whole.
  const busy = await withResponsesConversation("conversation", () =>
    transport(URL, streamedRequest(body)),
  );
  expect(busy.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=connection_busy");
  expect(httpBodies).toEqual([JSON.stringify(body)]);
  socket.emit({ type: "response.completed", response: { id: "r1" } });
  const response = await pending;
  expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "websocket; connection=new; input=full; handshake_ms=0",
  );
  await response.text();
});

test("a concurrent request of the same conversation uses HTTP while the socket is busy", async () => {
  const { transport, sockets, httpCalls } = harness();
  const first = transport(URL, request());
  const socket = await nextSend(() => sockets[0]);
  const second = await transport(URL, request());
  expect(second.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=connection_busy");
  expect(await second.text()).toBe("http");
  expect(httpCalls).toEqual([URL]);
  socket.emit({ type: "response.completed", response: {} });
  await (await first).text();
});

test("concurrent cold requests join one handshake, never opening two sockets", async () => {
  const { transport, sockets, httpCalls } = harness({ autoOpen: false });
  const first = transport(URL, request());
  const second = transport(URL, request());
  for (let i = 0; i < 50 && !sockets[0]; i++) await Bun.sleep(1);
  expect(sockets).toHaveLength(1);
  sockets[0]!.open();
  const socket = await nextSend(() => sockets[0]);
  socket.emit({ type: "response.completed", response: { id: "r1" } });
  await (await first).text();
  await (await second).text();
  expect(sockets).toHaveLength(1);
  expect(httpCalls).toHaveLength(1);
});

test("cancellation during a handshake returns promptly and sends no model request", async () => {
  const { transport, sockets, httpCalls } = harness({ autoOpen: false });
  const controller = new AbortController();
  const pending = transport(URL, request(undefined, { signal: controller.signal }));
  for (let i = 0; i < 50 && !sockets[0]; i++) await Bun.sleep(1);
  controller.abort(new Error("cancel during handshake"));
  await expect(pending).rejects.toThrow("cancel during handshake");
  sockets[0]!.open();
  await Bun.sleep(1);
  expect(sockets[0]!.sent).toEqual([]);
  expect(httpCalls).toEqual([]);
  sockets[0]!.close();
});

test("credential rotation retires the old idle connection for the conversation", async () => {
  const { transport, sockets } = harness();
  const first = transport(URL, request());
  const old = await nextSend(() => sockets[0]);
  old.emit({ type: "response.completed", response: { id: "r1" } });
  await (await first).text();
  const headers = new Headers(request().headers);
  headers.set("authorization", "Bearer rotated");
  const second = transport(URL, request(undefined, { headers }));
  const next = await nextSend(() => sockets[1]);
  expect(old.closed).toBe(true);
  next.emit({ type: "response.completed", response: { id: "r2" } });
  await (await second).text();
});

test("a refused handshake falls back only for this turn; the next turn tries immediately", async () => {
  const { transport, sockets, httpCalls, nextTurn } = harness({ autoOpen: false });
  const pending = transport(URL, request());
  for (let i = 0; i < 50 && !sockets[0]; i++) await Bun.sleep(1);
  sockets[0]!.handshakeStatus = 426;
  sockets[0]!.drop(1006);
  const failed = await pending;
  expect(failed.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=handshake_failed");
  expect(await failed.text()).toBe("http");
  const backedOff = await transport(URL, request());
  expect(backedOff.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=turn_fallback");
  expect(await backedOff.text()).toBe("http");
  expect(sockets).toHaveLength(1);
  expect(httpCalls).toHaveLength(2);
  nextTurn();
  const next = transport(URL, request());
  for (let i = 0; i < 50 && !sockets[1]; i++) await Bun.sleep(1);
  sockets[1]!.open();
  const socket = await nextSend(() => sockets[1]);
  socket.emit({ type: "response.completed", response: {} });
  await (await next).text();
  expect(sockets).toHaveLength(2);
});

test("a refused request keeps the HTTP error shape and the connection", async () => {
  const { transport, sockets } = harness();
  const pending = transport(URL, request());
  const socket = await nextSend(() => sockets[0]);
  socket.emit({
    type: "error",
    status: 429,
    error: { type: "usage_limit_reached", message: "limit" },
  });
  const response = await pending;
  expect(response.status).toBe(429);
  expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "websocket; connection=new; input=full; handshake_ms=0",
  );
  expect(await response.json()).toEqual({
    error: { type: "usage_limit_reached", message: "limit" },
  });
  const next = transport(URL, request());
  for (let i = 0; i < 50 && socket.sent.length < 2; i++) await Bun.sleep(1);
  socket.emit({ type: "response.completed", response: {} });
  await (await next).text();
  expect(sockets).toHaveLength(1);
});

test("a connection lost mid-response fails that stream and is never reused", async () => {
  const { transport, sockets } = harness();
  const pending = transport(URL, request());
  const socket = await nextSend(() => sockets[0]);
  socket.emit({ type: "response.created", response: {} });
  const response = await pending;
  socket.drop(1006);
  await expect(response.text()).rejects.toThrow("closed before the response finished");
  const next = transport(URL, request());
  const replacement = await nextSend(() => sockets[1]);
  replacement.emit({ type: "response.completed", response: {} });
  await (await next).text();
  expect(sockets).toHaveLength(2);
});

test("independent dropped requests never accumulate a timer-based fallback", async () => {
  let clock = 1_000;
  const { transport, sockets, httpCalls } = harness({ now: () => clock });
  const dropOnce = async (index: number) => {
    const pending = transport(URL, request());
    const socket = await nextSend(() => sockets[index]);
    socket.emit({ type: "response.created", response: {} });
    const response = await pending;
    socket.drop(1012);
    await expect(response.text()).rejects.toThrow("closed before the response finished (1012)");
  };

  // One drop is retried on a new socket, and a completed response clears it.
  await dropOnce(0);
  const recovered = transport(URL, request());
  const replacement = await nextSend(() => sockets[1]);
  replacement.emit({ type: "response.completed", response: {} });
  await (await recovered).text();
  await dropOnce(1);
  expect(httpCalls).toEqual([]);

  // A different request's drop must not silently consume this step's budget.
  await dropOnce(2);
  const again = transport(URL, request());
  const fresh = await nextSend(() => sockets[3]);
  fresh.emit({ type: "response.completed", response: {} });
  expect((await again).headers.get(CODEX_TRANSPORT_HEADER)).toBe(
    "websocket; connection=new; input=full; handshake_ms=0",
  );
  expect(parseCodexRequestTransport("http; reason=stream_dropped")).toEqual({
    kind: "http",
    reason: "stream_dropped",
  });
  expect(httpCalls).toEqual([]);
});

test("aborting a request closes its socket", async () => {
  const { transport, sockets } = harness();
  const controller = new AbortController();
  const pending = transport(URL, request(undefined, { signal: controller.signal }));
  const socket = await nextSend(() => sockets[0]);
  controller.abort(new Error("deadline"));
  await expect(pending).rejects.toThrow("deadline");
  expect(socket.closed).toBe(true);
});

test("non-streaming and non-Responses requests stay on HTTP", async () => {
  const { transport, sockets, httpCalls } = harness();
  const nonStreaming = await transport(URL, request({ model: "m", input: [], stream: false }));
  expect(nonStreaming.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=not_eligible");
  const models = await transport("https://chatgpt.example/backend-api/codex/models", request());
  expect(models.headers.get(CODEX_TRANSPORT_HEADER)).toBeNull();
  const { body: _body, ...withoutBody } = request();
  await transport(URL, { ...withoutBody, method: "GET" });
  expect(sockets).toHaveLength(0);
  expect(httpCalls).toHaveLength(3);
});

test("a transport label round-trips and unknown labels are refused", () => {
  for (const transport of [
    { kind: "websocket", connection: "new", input: "full" },
    { kind: "websocket", connection: "new", input: "full", handshakeMs: 240 },
    { kind: "websocket", connection: "reused", input: "incremental" },
    { kind: "http", reason: "connection_busy" },
    { kind: "http", reason: "unavailable" },
  ] as const) {
    expect(parseCodexRequestTransport(formatCodexRequestTransport(transport))).toEqual(transport);
  }
  expect(parseCodexRequestTransport(null)).toBeNull();
  expect(parseCodexRequestTransport("websocket; connection=other")).toBeNull();
  expect(parseCodexRequestTransport("websocket; connection=new; input=partial")).toBeNull();
  // Labels written before continuations existed always sent the full input.
  expect(parseCodexRequestTransport("websocket; connection=reused")).toEqual({
    kind: "websocket",
    connection: "reused",
    input: "full",
  });
  expect(parseCodexRequestTransport("http; reason=other")).toBeNull();
  expect(parseCodexRequestTransport("carrier-pigeon")).toBeNull();
});

test("an immutable HTTP response is labelled without losing its body", async () => {
  const transport = codexResponsesTransport(
    async () => {
      const response = await fetch("data:text/plain,from-http");
      return response;
    },
    { createSocket: null },
  );
  // Without a socket factory the transport is plain HTTP and adds nothing.
  const plain = await transport(URL, request({ model: "m", input: [], stream: false }));
  expect(plain.headers.get(CODEX_TRANSPORT_HEADER)).toBeNull();

  const labelled = codexResponsesTransport(async () => await fetch("data:text/plain,from-http"), {
    createSocket: () => new FakeSocket(URL, {}),
  });
  const response = await labelled(URL, request({ model: "m", input: [], stream: false }));
  expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=not_eligible");
  expect(await response.text()).toBe("from-http");
});

describe("continuing the previous response on a connection", () => {
  const tools = [{ type: "function", name: "get_time", parameters: { type: "object" } }];
  const base = { model: "m", instructions: "be brief", tools, stream: true, store: false };
  const user = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "what time is it?" }],
  };
  // As the backend streams them: ids, status, annotations and logprobs.
  const reasoning = {
    id: "rs_1",
    type: "reasoning",
    summary: [],
    encrypted_content: "opaque-reasoning",
  };
  const preamble = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Checking.", annotations: [], logprobs: [] }],
  };
  const call = {
    id: "fc_1",
    type: "function_call",
    status: "completed",
    call_id: "call_1",
    name: "get_time",
    arguments: "{}",
  };
  // As the client sends the same items back.
  const sentBack = [
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-reasoning" },
    {
      type: "message",
      role: "assistant",
      id: "msg_1",
      content: [{ type: "output_text", text: "Checking.", annotations: [] }],
    },
    { type: "function_call", call_id: "call_1", name: "get_time", arguments: "{}" },
  ];
  const result = { type: "function_call_output", call_id: "call_1", output: "12:34" };

  async function complete(socket: FakeSocket, pending: Promise<Response>, id: string) {
    for (const [output_index, item] of [reasoning, preamble, call].entries()) {
      socket.emit({ type: "response.output_item.done", output_index, item });
    }
    socket.emit({ type: "response.completed", response: { id } });
    const response = await pending;
    await response.text();
    return response;
  }

  async function sendNext(
    transport: ReturnType<typeof harness>["transport"],
    socket: FakeSocket,
    body: Record<string, unknown>,
  ) {
    const count = socket.sent.length;
    const pending = transport(URL, request(body));
    for (let i = 0; i < 50 && socket.sent.length === count; i++) await Bun.sleep(1);
    return { pending, sent: socket.sent.at(-1)! };
  }

  test("a request extending the previous response sends only its new items", async () => {
    const { transport, sockets } = harness();
    const first = transport(URL, request({ ...base, input: [user] }));
    const socket = await nextSend(() => sockets[0]);
    expect(socket.sent[0]).not.toHaveProperty("previous_response_id");
    const firstResponse = await complete(socket, first, "resp_1");
    expect(firstResponse.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
      "websocket; connection=new; input=full; handshake_ms=0",
    );

    const { pending, sent } = await sendNext(transport, socket, {
      ...base,
      input: [user, ...sentBack, result],
    });
    expect(sent).toEqual({
      ...base,
      type: "response.create",
      previous_response_id: "resp_1",
      input: [result],
    });
    socket.emit({ type: "response.completed", response: { id: "resp_2" } });
    const second = await pending;
    expect(second.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
      "websocket; connection=reused; input=incremental",
    );
    await second.text();

    // The chain carries on from the response the continuation produced.
    const { pending: third, sent: thirdSent } = await sendNext(transport, socket, {
      ...base,
      input: [user, ...sentBack, result, { type: "message", role: "user", content: "thanks" }],
    });
    expect(thirdSent).toMatchObject({
      previous_response_id: "resp_2",
      input: [{ type: "message", role: "user", content: "thanks" }],
    });
    socket.emit({ type: "response.completed", response: { id: "resp_3" } });
    await (await third).text();
  });

  test("a client tool search replayed without its id and status continues the response", async () => {
    const { transport, sockets } = harness();
    const normalized = (input: unknown[]) =>
      normalizeCodexRequestBody(structuredClone({ ...base, input }), (slug) => slug);
    // As the backend streams a client-executed tool search.
    const search = {
      id: "tsc_1",
      type: "tool_search_call",
      status: "completed",
      arguments: { query: "calendar", limit: 3 },
      call_id: "call_search",
      execution: "client",
    };
    const first = transport(URL, request(normalized([user])));
    const socket = await nextSend(() => sockets[0]);
    socket.emit({ type: "response.output_item.done", output_index: 0, item: reasoning });
    socket.emit({ type: "response.output_item.done", output_index: 1, item: search });
    socket.emit({ type: "response.completed", response: { id: "resp_1" } });
    await (await first).text();

    // The SDK sends the call back with its id and status, and the Codex
    // normalizer strips both before the transport sees the request.
    const disclosure = {
      type: "tool_search_output",
      call_id: "call_search",
      execution: "client",
      status: "completed",
      tools: [{ type: "function", name: "create_event", parameters: { type: "object" } }],
    };
    const { pending, sent } = await sendNext(
      transport,
      socket,
      normalized([user, sentBack[0], { ...search, status: "completed" }, disclosure]),
    );
    expect(sent.previous_response_id).toBe("resp_1");
    expect(sent.input).toEqual([
      {
        type: "tool_search_output",
        call_id: "call_search",
        execution: "client",
        tools: disclosure.tools,
      },
    ]);
    socket.emit({ type: "response.completed", response: { id: "resp_2" } });
    const continued = await pending;
    expect(continued.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
      "websocket; connection=reused; input=incremental",
    );
    await continued.text();
  });

  // Every hosted or tool item type a response can stream, as the backend
  // streams it (with its provider id), and one real change to what replay
  // keeps. Each must continue the chain when replayed unchanged and send the
  // full input when the change is replayed instead.
  const streamedItems: Array<{ item: Record<string, unknown>; change: Record<string, unknown> }> = [
    {
      item: {
        id: "ws_1",
        type: "web_search_call",
        status: "completed",
        action: { type: "search", query: "radon rules", queries: ["radon rules"] },
      },
      change: { action: { type: "open_page", url: "https://example.com" } },
    },
    {
      item: {
        id: "fs_1",
        type: "file_search_call",
        status: "completed",
        queries: ["radon"],
        results: null,
      },
      change: { queries: ["radon limits"] },
    },
    {
      item: {
        id: "ci_1",
        type: "code_interpreter_call",
        status: "completed",
        code: "print(1)",
        container_id: "cntr_1",
        outputs: null,
      },
      change: { code: "print(2)" },
    },
    {
      item: { id: "ig_1", type: "image_generation_call", status: "completed", result: "aW1n" },
      change: { result: "b3RoZXI=" },
    },
    {
      item: {
        id: "cu_1",
        type: "computer_call",
        status: "completed",
        call_id: "call_cu",
        action: { type: "screenshot" },
        pending_safety_checks: [],
      },
      change: { action: { type: "click", x: 1, y: 2, button: "left" } },
    },
    {
      item: {
        id: "lsh_1",
        type: "local_shell_call",
        status: "completed",
        call_id: "call_sh",
        action: { type: "exec", command: ["ls"], env: {} },
      },
      change: { action: { type: "exec", command: ["pwd"], env: {} } },
    },
    {
      item: {
        id: "apc_1",
        type: "apply_patch_call",
        status: "completed",
        call_id: "call_patch",
        operation: { type: "update_file", path: "a.txt", diff: "@@\n-a\n+b" },
      },
      change: { operation: { type: "delete_file", path: "a.txt" } },
    },
    {
      item: {
        id: "mcp_1",
        type: "mcp_call",
        status: "completed",
        server_label: "docs",
        name: "lookup",
        arguments: "{}",
        output: "ok",
      },
      change: { output: "different" },
    },
    {
      item: { id: "mcpl_1", type: "mcp_list_tools", server_label: "docs", tools: [] },
      change: { tools: [{ name: "lookup", input_schema: { type: "object" } }] },
    },
    {
      item: {
        id: "tsc_1",
        type: "tool_search_call",
        status: "completed",
        call_id: "call_search",
        execution: "client",
        arguments: { query: "calendar" },
      },
      change: { arguments: { query: "mail" } },
    },
    {
      item: {
        id: "ctc_1",
        type: "custom_tool_call",
        status: "completed",
        call_id: "call_custom",
        name: "grammar",
        input: "x",
      },
      change: { input: "y" },
    },
    { item: call, change: { arguments: '{"zone":"UTC"}' } },
  ];
  const normalized = (input: unknown[]) =>
    normalizeCodexRequestBody(structuredClone({ ...base, input }), (slug) => slug);
  const next = { type: "message", role: "user", content: "next" };

  async function replayAfter(item: Record<string, unknown>, replayed: Record<string, unknown>) {
    const { transport, sockets } = harness();
    const first = transport(URL, request(normalized([user])));
    const socket = await nextSend(() => sockets[0]);
    socket.emit({ type: "response.output_item.done", output_index: 0, item: reasoning });
    socket.emit({ type: "response.output_item.done", output_index: 1, item });
    socket.emit({ type: "response.completed", response: { id: "resp_1" } });
    await (await first).text();
    const { pending, sent } = await sendNext(
      transport,
      socket,
      normalized([user, sentBack[0], replayed, next]),
    );
    socket.emit({ type: "response.completed", response: { id: "resp_2" } });
    const response = await pending;
    await response.text();
    return { sent, transport: response.headers.get(CODEX_TRANSPORT_HEADER) };
  }

  for (const { item, change } of streamedItems) {
    if (holdsServerOnlyResults(item)) {
      test(`a response with a ${item.type} never starts a chain`, async () => {
        // The backend holds results the replayed item cannot carry. The next
        // request replays the item once, so later full requests match it.
        const { sent, transport } = await replayAfter(item, item);
        expect(sent).not.toHaveProperty("previous_response_id");
        expect(transport).toBe("websocket; connection=reused; input=full");
      });
      continue;
    }
    test(`a replayed ${item.type} continues the response`, async () => {
      // The SDK sends the item back as stored; replay strips what it strips.
      const { sent, transport } = await replayAfter(item, item);
      expect(sent.previous_response_id).toBe("resp_1");
      expect(sent.input).toEqual([next]);
      expect(transport).toBe("websocket; connection=reused; input=incremental");
    });

    test(`a replayed ${item.type} with a real change sends the full input`, async () => {
      const { sent } = await replayAfter(item, { ...item, ...change });
      expect(sent).not.toHaveProperty("previous_response_id");
    });

    if (preservesReplayStatus(item.type)) {
      test(`a replayed ${item.type} with a different required status sends the full input`, async () => {
        const { sent } = await replayAfter(item, { ...item, status: "incomplete" });
        expect(sent).not.toHaveProperty("previous_response_id");
      });
    }
  }

  test("the continuation check mirrors everything the Codex normalizer strips", () => {
    // Every hosted call with server-held results is covered above.
    for (const type of SERVER_HELD_RESULT_ITEM_TYPES)
      expect(streamedItems.some(({ item }) => item.type === type)).toBe(true);
    // Every item type the normalizer may see, including one it has never seen.
    const items = [
      ...streamedItems.map(({ item }) => item),
      ...REPLAY_STATUS_ITEM_TYPES.map((type) => ({ id: "x_1", type, status: "completed" })),
      reasoning,
      preamble,
      { id: "fco_1", type: "function_call_output", status: "completed", call_id: "c", output: "" },
      { id: "fut_1", type: "future_hosted_call", status: "completed", payload: { a: 1 } },
      { id: "tsc_2", type: "tool_search_call", status: "completed", arguments: '{"query":"q"}' },
    ];
    for (const item of items) {
      // The normalizer changes each item exactly as the shared replay
      // normalization does, and nothing more, byte for byte.
      const [replayed] = normalized([item]).input as unknown[];
      expect(JSON.stringify(replayed)).toBe(JSON.stringify(replayedResponsesItem(item)));
      // The shared normalization is idempotent, so normalizing the replay
      // again (as the continuation check does) never changes it further.
      expect(replayedResponsesItem(replayed)).toEqual(replayed);
    }
  });

  test("after a hosted web search the chain resumes from the request that replayed it", async () => {
    const { transport, sockets } = harness();
    const search = streamedItems.find(({ item }) => item.type === "web_search_call")!.item;
    const first = transport(URL, request(normalized([user])));
    const socket = await nextSend(() => sockets[0]);
    socket.emit({ type: "response.output_item.done", output_index: 0, item: search });
    socket.emit({ type: "response.completed", response: { id: "resp_1" } });
    await (await first).text();

    // The replay sends the search without its results once...
    const { pending, sent } = await sendNext(transport, socket, normalized([user, search, next]));
    expect(sent).not.toHaveProperty("previous_response_id");
    socket.emit({ type: "response.output_item.done", output_index: 0, item: preamble });
    socket.emit({ type: "response.completed", response: { id: "resp_2" } });
    await (await pending).text();

    // ...and the request after it continues that replay.
    const after = { type: "message", role: "user", content: "after" };
    const { pending: third, sent: thirdSent } = await sendNext(
      transport,
      socket,
      normalized([user, search, next, preamble, after]),
    );
    expect(thirdSent.previous_response_id).toBe("resp_2");
    expect(thirdSent.input).toEqual([after]);
    socket.emit({ type: "response.completed", response: { id: "resp_3" } });
    await (await third).text();
  });

  test("a replayed tool search with different arguments sends the full input", async () => {
    const { transport, sockets } = harness();
    const search = {
      id: "tsc_1",
      type: "tool_search_call",
      status: "completed",
      arguments: { query: "calendar" },
      call_id: "call_search",
      execution: "client",
    };
    const first = transport(URL, request({ ...base, input: [user] }));
    const socket = await nextSend(() => sockets[0]);
    socket.emit({ type: "response.output_item.done", output_index: 0, item: search });
    socket.emit({ type: "response.completed", response: { id: "resp_1" } });
    await (await first).text();
    const changed = { ...search, arguments: { query: "mail" } };
    delete (changed as { id?: string }).id;
    const { pending, sent } = await sendNext(transport, socket, {
      ...base,
      input: [user, changed, result],
    });
    expect(sent).not.toHaveProperty("previous_response_id");
    socket.emit({ type: "response.completed", response: { id: "resp_2" } });
    await (await pending).text();
  });

  test("empty terminal output reconstructs completed items in index order", async () => {
    const { transport, sockets } = harness();
    const first = transport(URL, request({ ...base, input: [user] }));
    const socket = await nextSend(() => sockets[0]);
    for (const index of [2, 0, 1])
      socket.emit({
        type: "response.output_item.done",
        output_index: index,
        item: [reasoning, preamble, call][index],
      });
    socket.emit({ type: "response.completed", response: { id: "r1", output: [] } });
    await (await first).text();
    const { pending, sent } = await sendNext(transport, socket, {
      ...base,
      input: [user, ...sentBack, result],
    });
    expect(sent.input).toEqual([result]);
    expect(sent.previous_response_id).toBe("r1");
    socket.emit({ type: "response.completed", response: { id: "r2" } });
    await (await pending).text();
  });

  for (const response of [{ status: "incomplete" }, { error: { code: "failed" } }]) {
    test(`unsuccessful completed-event payload never establishes continuation ${JSON.stringify(response)}`, async () => {
      const { transport, sockets } = harness();
      const first = transport(URL, request({ ...base, input: [user] }));
      const socket = await nextSend(() => sockets[0]);
      socket.emit({ type: "response.completed", response: { id: "r1", ...response } });
      await (await first).text();
      const { pending, sent } = await sendNext(transport, socket, {
        ...base,
        input: [user, result],
      });
      expect(sent).not.toHaveProperty("previous_response_id");
      socket.emit({ type: "response.completed", response: { id: "r2" } });
      await (await pending).text();
    });
  }

  test("explicit caller continuation is never replaced by the pooled chain", async () => {
    const { transport, sockets } = harness();
    const first = transport(URL, request({ ...base, input: [user] }));
    const socket = await nextSend(() => sockets[0]);
    await complete(socket, first, "pooled");
    const { pending, sent } = await sendNext(transport, socket, {
      ...base,
      previous_response_id: "caller",
      input: [user, ...sentBack, result],
    });
    expect(sent.previous_response_id).toBe("caller");
    expect(sent.input).toHaveLength(5);
    socket.emit({ type: "response.completed", response: { id: "r2" } });
    await (await pending).text();
  });

  for (const [label, body] of [
    [
      "changed instructions",
      { ...base, instructions: "be thorough", input: [user, ...sentBack, result] },
    ],
    [
      "an edited earlier item",
      {
        ...base,
        input: [
          { ...user, content: [{ type: "input_text", text: "edited" }] },
          ...sentBack,
          result,
        ],
      },
    ],
    [
      "a different model output",
      {
        ...base,
        input: [user, ...sentBack.slice(0, 2), { ...sentBack[2], arguments: '{"tz":"x"}' }, result],
      },
    ],
    [
      "changed reasoning",
      {
        ...base,
        input: [user, { ...sentBack[0], encrypted_content: "other" }, ...sentBack.slice(1), result],
      },
    ],
    ["no new item", { ...base, input: [user, ...sentBack] }],
  ] as const) {
    test(`${label} sends the full request`, async () => {
      const { transport, sockets } = harness();
      const first = transport(URL, request({ ...base, input: [user] }));
      const socket = await nextSend(() => sockets[0]);
      await complete(socket, first, "resp_1");
      const { pending, sent } = await sendNext(transport, socket, body as Record<string, unknown>);
      expect(sent).not.toHaveProperty("previous_response_id");
      expect(sent.input).toEqual((body as unknown as { input: unknown[] }).input);
      socket.emit({ type: "response.completed", response: { id: "resp_2" } });
      const response = await pending;
      expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
        "websocket; connection=reused; input=full",
      );
      await response.text();
    });
  }

  test("a response that did not complete is never continued", async () => {
    const { transport, sockets } = harness();
    const first = transport(URL, request({ ...base, input: [user] }));
    const socket = await nextSend(() => sockets[0]);
    socket.emit({ type: "response.output_item.done", output_index: 0, item: call });
    socket.emit({ type: "response.failed", response: { id: "resp_1" } });
    await (await first).text();
    const { pending, sent } = await sendNext(transport, socket, {
      ...base,
      input: [user, sentBack[2], result],
    });
    expect(sent).not.toHaveProperty("previous_response_id");
    socket.emit({ type: "response.completed", response: { id: "resp_2" } });
    await (await pending).text();
  });

  test("a continuation the backend refuses is sent again in full on the same socket", async () => {
    const { transport, sockets } = harness();
    const first = transport(URL, request({ ...base, input: [user] }));
    const socket = await nextSend(() => sockets[0]);
    await complete(socket, first, "resp_1");
    const full = { ...base, input: [user, ...sentBack, result] };
    const { pending, sent } = await sendNext(transport, socket, full);
    expect(sent).toMatchObject({ previous_response_id: "resp_1", input: [result] });
    socket.emit({
      type: "error",
      status: 400,
      error: { type: "invalid_request_error", message: "Invalid `previous_response_id`." },
    });
    for (let i = 0; i < 50 && socket.sent.length < 3; i++) await Bun.sleep(1);
    expect(socket.sent.at(-1)).toEqual({ ...full, type: "response.create" });
    socket.emit({ type: "response.output_text.delta", delta: "12:34" });
    socket.emit({ type: "response.completed", response: { id: "resp_2" } });
    const response = await pending;
    expect(response.status).toBe(200);
    expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
      "websocket; connection=reused; input=full",
    );
    expect(await response.text()).toContain("12:34");
    expect(sockets).toHaveLength(1);
  });

  test("another refusal of a continuation keeps its error", async () => {
    const { transport, sockets } = harness();
    const first = transport(URL, request({ ...base, input: [user] }));
    const socket = await nextSend(() => sockets[0]);
    await complete(socket, first, "resp_1");
    const { pending } = await sendNext(transport, socket, {
      ...base,
      input: [user, ...sentBack, result],
    });
    socket.emit({ type: "error", status: 429, error: { type: "usage_limit_reached" } });
    const response = await pending;
    expect(response.status).toBe(429);
    expect(socket.sent).toHaveLength(2);
  });
});

describe("OpenAI API and Azure OpenAI endpoints", () => {
  const OPENAI_URL = "https://api.openai.com/v1/responses";
  const AZURE_URL = "https://example-resource.openai.azure.com/openai/v1/responses";
  const openAIRequest = (body: Record<string, unknown> = { model: "m", input: [], stream: true }) =>
    ({
      method: "POST",
      headers: {
        authorization: "Bearer key",
        "idempotency-key": `req-${Math.random()}`,
        accept: "text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }) satisfies RequestInit;

  test("matches only the OpenAI API and Azure v1 responses URLs", () => {
    const { url } = OPENAI_RESPONSES_WEBSOCKET_ENDPOINT;
    expect(url.test(OPENAI_URL)).toBe(true);
    expect(url.test(AZURE_URL)).toBe(true);
    expect(url.test("https://r.cognitiveservices.azure.com/openai/v1/responses")).toBe(true);
    expect(url.test("https://r.openai.azure.com/openai/deployments/d/responses")).toBe(false);
    expect(url.test("https://openrouter.ai/api/v1/responses")).toBe(false);
    expect(url.test("https://ai-gateway.vercel.sh/v1/responses")).toBe(false);
    expect(url.test("https://api.openai.com/v1/responses/compact")).toBe(false);
  });

  test("requests outside a conversation stay on HTTP", async () => {
    const { transport, sockets, httpCalls } = harness({
      endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
    });
    const response = await transport(OPENAI_URL, openAIRequest());
    expect(response.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=not_eligible");
    transport.warm(OPENAI_URL, openAIRequest().headers);
    expect(sockets).toHaveLength(0);
    expect(httpCalls).toEqual([OPENAI_URL]);
  });

  test("each conversation gets its own connection and continues its previous response", async () => {
    const { transport, sockets, httpCalls } = harness({
      endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
    });
    const user = { type: "message", role: "user", content: "hi" };
    const call = { type: "function_call", call_id: "c1", name: "f", arguments: "{}" };
    const result = { type: "function_call_output", call_id: "c1", output: "ok" };

    const first = withResponsesConversation("chat-a", () =>
      transport(AZURE_URL, openAIRequest({ model: "m", input: [user], stream: true })),
    );
    const socket = await nextSend(() => sockets[0]);
    expect(socket.url).toBe("wss://example-resource.openai.azure.com/openai/v1/responses");
    expect(socket.headers["openai-beta"]).toBeUndefined();
    expect(socket.headers.authorization).toBe("Bearer key");
    // WebSocket mode always streams; the HTTP-only field is not sent.
    expect(socket.sent[0]).toEqual({ type: "response.create", model: "m", input: [user] });
    socket.emit({
      type: "response.output_item.done",
      output_index: 0,
      item: { id: "fc_1", ...call },
    });
    socket.emit({ type: "response.completed", response: { id: "resp_1" } });
    await (await first).text();

    // Another conversation never shares, or continues, chat-a's connection.
    const other = withResponsesConversation("chat-b", () =>
      transport(AZURE_URL, openAIRequest({ model: "m", input: [user], stream: true })),
    );
    const otherSocket = await nextSend(() => sockets[1]);
    expect(otherSocket).not.toBe(socket);
    expect(otherSocket.sent[0]).toEqual({ type: "response.create", model: "m", input: [user] });
    otherSocket.emit({ type: "response.completed", response: { id: "resp_b" } });
    await (await other).text();

    const second = withResponsesConversation("chat-a", () =>
      transport(
        AZURE_URL,
        openAIRequest({ model: "m", input: [user, call, result], stream: true }),
      ),
    );
    for (let i = 0; i < 50 && socket.sent.length < 2; i++) await Bun.sleep(1);
    expect(socket.sent[1]).toEqual({
      type: "response.create",
      model: "m",
      previous_response_id: "resp_1",
      input: [result],
    });
    socket.emit({ type: "response.completed", response: { id: "resp_2" } });
    const continued = await second;
    expect(continued.headers.get(CODEX_TRANSPORT_HEADER)).toBe(
      "websocket; connection=reused; input=incremental",
    );
    await continued.text();
    expect(sockets).toHaveLength(2);
    expect(httpCalls).toEqual([]);
  });

  // A provider that binds a connection to the model of its first request.
  const boundToFirstModel = (sockets: FakeSocket[]) => {
    const answered: string[] = [];
    return {
      answered,
      answer: async (response: Promise<Response>, id: string) => {
        const isWaiting = (socket: FakeSocket) => socket.sent.length > (served.get(socket) ?? 0);
        for (let i = 0; i < 200 && !sockets.some(isWaiting); i++) await Bun.sleep(1);
        const socket = sockets.find(isWaiting)!;
        served.set(socket, socket.sent.length);
        const model = socket.sent[0]!.model as string;
        answered.push(model);
        socket.emit({ type: "response.completed", response: { id, model } });
        return await (await response).text();
      },
    };
  };
  const served = new WeakMap<FakeSocket, number>();
  const ask = (
    transport: ReturnType<typeof harness>["transport"],
    model: string,
    input: unknown[] = [{ type: "message", role: "user", content: "hi" }],
  ) =>
    withResponsesConversation("chat-a", () =>
      transport(AZURE_URL, openAIRequest({ model, input, stream: true })),
    );

  for (const [from, to] of [
    ["small", "large"],
    ["large", "small"],
  ] as const) {
    test(`a chat that changes model from ${from} to ${to} is answered by ${to}`, async () => {
      const { transport, sockets, httpCalls } = harness({
        endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
      });
      const provider = boundToFirstModel(sockets);
      await provider.answer(ask(transport, from), "r1");
      await provider.answer(ask(transport, from), "r2");
      expect(sockets).toHaveLength(1);

      await provider.answer(ask(transport, to), "r3");
      await provider.answer(ask(transport, to), "r4");
      expect(provider.answered).toEqual([from, from, to, to]);
      // One new connection for the change, the old one closed, nothing on HTTP.
      expect(sockets).toHaveLength(2);
      expect(sockets[0]!.closed).toBe(true);
      expect(sockets[1]!.sent[0]!.previous_response_id).toBeUndefined();

      await provider.answer(ask(transport, from), "r5");
      expect(provider.answered.at(-1)).toBe(from);
      expect(httpCalls).toEqual([]);
    });
  }

  test("a model change while a call is running leaves that call's connection alone", async () => {
    const { transport, sockets, httpCalls } = harness({
      endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
    });
    const provider = boundToFirstModel(sockets);
    const running = ask(transport, "small");
    const socket = await nextSend(() => sockets[0]);
    const changed = await ask(transport, "large");
    expect(changed.headers.get(CODEX_TRANSPORT_HEADER)).toBe("http; reason=connection_busy");
    expect(httpCalls).toEqual([AZURE_URL]);
    expect(socket.sent).toHaveLength(1);

    await provider.answer(running, "r1");
    await provider.answer(ask(transport, "large"), "r2");
    expect(provider.answered).toEqual(["small", "large"]);
    expect(sockets).toHaveLength(2);
  });

  test("two first calls after a model change share one new connection's handshake", async () => {
    const { transport, sockets } = harness({ endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT });
    const provider = boundToFirstModel(sockets);
    await provider.answer(ask(transport, "small"), "r1");
    const calls = [ask(transport, "large"), ask(transport, "large")];
    const socket = await nextSend(() => sockets[1]);
    socket.emit({ type: "response.completed", response: { id: "r2" } });
    await Promise.all(calls.map(async (call) => await (await call).text()));
    expect(sockets).toHaveLength(2);
    expect(socket.sent[0]!.model).toBe("large");
  });

  test("a dropped OpenAI socket names the provider in the stream error", async () => {
    const { transport, sockets } = harness({ endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT });
    const pending = withResponsesConversation("chat-a", () =>
      transport(OPENAI_URL, openAIRequest()),
    );
    const socket = await nextSend(() => sockets[0]);
    socket.emit({ type: "response.created", response: { id: "r1" } });
    const response = await pending;
    socket.drop(1006);
    await expect(response.text()).rejects.toThrow(
      "OpenAI response WebSocket closed before the response finished (1006)",
    );
  });
});
