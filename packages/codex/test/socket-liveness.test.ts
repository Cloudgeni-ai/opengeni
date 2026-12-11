import { describe, expect, test } from "bun:test";
import {
  type CodexModelRequestEvent,
  type CodexRequestContext,
  type CodexResponseTimeoutPolicy,
  CodexResponseTimeoutError,
  classifyCodexResponseTimeoutError,
  codexRequestStorage,
  codexSubscriptionFetch,
} from "../src";
import {
  codexResponsesTransport,
  createResponsesTurn,
  withResponsesConversation,
  type CodexWebSocketLike,
} from "../src/responses-websocket";

// Record-only ping/pong on the Codex WebSocket: every request receipt says
// how many pings it sent, how many pongs came back and how long ago the last
// one did, so a stalled response can be told apart as a dead path or a
// provider stall. Pings and pongs never change what times out or when.

type PongMode = "answer" | "silent" | "throws" | "unsupported";

class PingSocket implements CodexWebSocketLike {
  readyState = 0;
  handshakeStatus?: number;
  closed = false;
  /** Wire order of frames this socket sent: "ping" or the message type. */
  wire: string[] = [];
  onopen: CodexWebSocketLike["onopen"] = null;
  onmessage: CodexWebSocketLike["onmessage"] = null;
  onerror: CodexWebSocketLike["onerror"] = null;
  onclose: CodexWebSocketLike["onclose"] = null;
  private pongListeners: Array<() => void> = [];
  ping?: () => void;
  constructor(
    private readonly scripts: Array<(socket: PingSocket) => void>,
    mode: PongMode,
  ) {
    if (mode === "unsupported") return;
    this.ping = () => {
      if (mode === "throws") throw new Error("WebSocket is not open");
      this.wire.push("ping");
      if (mode === "answer") queueMicrotask(() => this.pong());
    };
  }
  on(event: "pong", listener: () => void) {
    if (event === "pong") this.pongListeners.push(listener);
    return this;
  }
  pong() {
    if (!this.closed) for (const listener of this.pongListeners) listener();
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  emit(event: Record<string, unknown>) {
    if (!this.closed) this.onmessage?.({ data: JSON.stringify(event) });
  }
  send(data: string) {
    this.wire.push(String((JSON.parse(data) as { type?: unknown }).type));
    this.scripts.shift()?.(this);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

const POLICY: Partial<CodexResponseTimeoutPolicy> = {
  headersTimeoutMs: 1_000,
  streamIdleTimeoutMs: 80,
  streamProgressTimeoutMs: 240,
  wholeRequestTimeoutMs: 3_000,
};

const created = { type: "response.created", response: { id: "resp_1", status: "in_progress" } };
const delta = {
  type: "response.output_text.delta",
  item_id: "msg_1",
  output_index: 0,
  content_index: 0,
  delta: "ok",
};
const completed = {
  type: "response.completed",
  response: {
    id: "resp_1",
    status: "completed",
    output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    ],
  },
};
const inProgress = {
  type: "response.in_progress",
  response: { id: "resp_1", status: "in_progress" },
};

/** Emit `frames` one after another, `everyMs` apart; stop when the socket closes. */
function play(socket: PingSocket, frames: Array<Record<string, unknown> | null>, everyMs = 10) {
  let index = 0;
  const timer = setInterval(() => {
    if (socket.closed || index >= frames.length) {
      clearInterval(timer);
      return;
    }
    const frame = frames[index++];
    if (frame) socket.emit(frame);
  }, everyMs);
}

/** Run each script as one request, in order, on one conversation's transport. */
async function run(
  mode: PongMode,
  scripts: Array<(socket: PingSocket) => void>,
  pingIntervalMs = 10,
) {
  const sockets: PingSocket[] = [];
  const events: CodexModelRequestEvent[] = [];
  const pending = [...scripts];
  const transport = codexResponsesTransport(
    async () => new Response("unexpected http", { status: 500 }),
    {
      createSocket: () => {
        const socket = new PingSocket(pending, mode);
        sockets.push(socket);
        queueMicrotask(() => socket.open());
        return socket;
      },
      connectTimeoutMs: 1_000,
      pingIntervalMs,
    },
  );
  const context: CodexRequestContext = {
    clientVersion: "1.2.3",
    getToken: async () => ({ accessToken: "AC1", chatgptAccountId: "acct_1", isFedramp: false }),
    refresh: async () => ({ accessToken: "AC2", chatgptAccountId: "acct_1", isFedramp: false }),
    resolveModel: (model) => model,
    responseTimeoutPolicy: POLICY,
    onModelRequestEvent: (event) => {
      events.push(event);
    },
  };
  const turn = createResponsesTurn("conversation");
  const results: Array<{ body: string; error: unknown; elapsedMs: number }> = [];
  for (let index = 0; index < scripts.length; index += 1) {
    const startedAt = performance.now();
    const response = await codexRequestStorage.run(context, () =>
      withResponsesConversation(turn, () =>
        codexSubscriptionFetch(transport)("https://chatgpt.com/backend-api/responses", {
          method: "POST",
          headers: { session_id: "conversation" },
          body: JSON.stringify({ model: "m", input: [], stream: true }),
        }),
      ),
    );
    let body = "";
    let error: unknown;
    try {
      body = await response.text();
    } catch (caught) {
      error = caught;
    }
    results.push({ body, error, elapsedMs: performance.now() - startedAt });
    // The idle gap the next request reports.
    await Bun.sleep(5);
  }
  const terminals = events.filter((event) =>
    ["completed", "failed", "timed_out"].includes(event.phase),
  );
  return { results, events, terminals, sockets };
}

const liveness = (event: CodexModelRequestEvent | undefined) =>
  event?.transport?.kind === "websocket" ? event.transport.liveness : undefined;

const timeoutError = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (current instanceof CodexResponseTimeoutError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
};

describe("record-only WebSocket ping/pong", () => {
  test("answered pongs are recorded on a stalled request's timeout and its audit event", async () => {
    const { results, terminals } = await run("answer", [(s) => play(s, [created, delta])]);
    const [result] = results;
    expect(classifyCodexResponseTimeoutError(result!.error)).toMatchObject({
      timeoutClass: "idle_stream",
    });
    expect(terminals).toHaveLength(1);
    const record = liveness(terminals[0]);
    // One ping as the request starts, then one per 10 ms through the stall.
    expect(record?.pingsSent).toBeGreaterThanOrEqual(5);
    expect(record?.pongsReceived).toBe(record?.pingsSent);
    expect(record?.msSinceLastPong).toBeLessThan(40);
    expect(record?.socketAgeMs).toBeGreaterThanOrEqual(0);
    expect(record?.idleBeforeMs).toBeUndefined();
    const error = timeoutError(result!.error);
    expect(error?.socketReused).toBe(false);
    expect(error?.socketLiveness?.pongsReceived).toBeGreaterThanOrEqual(5);
    expect(error?.socketLiveness?.msSinceLastPong).toBeLessThan(40);
  });

  test("a reused socket is pinged before its request is sent, and healthy requests carry the same fields", async () => {
    const { results, terminals, sockets } = await run("answer", [
      (s) => play(s, [created, delta, completed]),
      (s) => play(s, [created, delta, completed]),
    ]);
    expect(results.map((result) => result.error)).toEqual([undefined, undefined]);
    expect(sockets).toHaveLength(1);
    expect(terminals.map((event) => event.phase)).toEqual(["completed", "completed"]);
    const second = terminals[1]!;
    expect(second.transport).toMatchObject({ kind: "websocket", connection: "reused" });
    expect(liveness(second)?.idleBeforeMs).toBeGreaterThanOrEqual(1);
    expect(liveness(second)?.pongsReceived).toBeGreaterThanOrEqual(1);
    // Each request pings before its response.create, so a reused socket's path
    // is probed before the request goes out.
    expect(sockets[0]!.wire.filter((frame) => frame === "response.create")).toHaveLength(2);
    const secondCreate = sockets[0]!.wire.lastIndexOf("response.create");
    expect(sockets[0]!.wire[secondCreate - 1]).toBe("ping");
  });

  test("a provider that never answers pings is recorded and causes no error", async () => {
    const healthy = await run("silent", [(s) => play(s, [created, delta, completed])]);
    expect(healthy.results[0]!.error).toBeUndefined();
    expect(healthy.terminals.map((event) => event.phase)).toEqual(["completed"]);
    expect(liveness(healthy.terminals[0])).toMatchObject({ pongsReceived: 0 });
    expect(liveness(healthy.terminals[0])?.pingsSent).toBeGreaterThanOrEqual(1);
    expect(liveness(healthy.terminals[0])?.lastPongAt).toBeUndefined();
    expect(liveness(healthy.terminals[0])?.msSinceLastPong).toBeUndefined();

    const stalled = await run("silent", [(s) => play(s, [created, delta])]);
    expect(classifyCodexResponseTimeoutError(stalled.results[0]!.error)).toMatchObject({
      timeoutClass: "idle_stream",
    });
    expect(timeoutError(stalled.results[0]!.error)?.socketLiveness).toMatchObject({
      pongsReceived: 0,
    });
  });

  test("a ping that throws is ignored, and a socket without pings reports no liveness", async () => {
    const throwing = await run("throws", [(s) => play(s, [created, delta, completed])]);
    expect(throwing.results[0]!.error).toBeUndefined();
    expect(liveness(throwing.terminals[0])).toMatchObject({ pingsSent: 0, pongsReceived: 0 });

    const unsupported = await run("unsupported", [(s) => play(s, [created, delta, completed])]);
    expect(unsupported.results[0]!.error).toBeUndefined();
    expect(liveness(unsupported.terminals[0])).toBeUndefined();
  });

  describe("pings never change timeout behaviour", () => {
    // The same stalls with pongs answered every 5 ms, unanswered, or without
    // pings at all time out the same way: a pong is not response progress.
    const modes: PongMode[] = ["answer", "silent", "unsupported"];

    test("silence after a delta is an idle-stream timeout one idle window later", async () => {
      for (const mode of modes) {
        const { results, terminals } = await run(mode, [(s) => play(s, [created, delta])], 5);
        expect(classifyCodexResponseTimeoutError(results[0]!.error)).toMatchObject({
          timeoutClass: "idle_stream",
        });
        expect(terminals).toEqual([
          expect.objectContaining({ phase: "timed_out", timeoutClass: "idle_stream" }),
        ]);
        expect(results[0]!.elapsedMs).toBeGreaterThanOrEqual(80);
        expect(results[0]!.elapsedMs).toBeLessThan(220);
      }
    });

    test("status frames without progress are a progress-stream timeout", async () => {
      for (const mode of modes) {
        const frames = [created, delta, ...Array.from({ length: 200 }, () => inProgress)];
        const { results, terminals } = await run(mode, [(s) => play(s, frames)], 5);
        expect(classifyCodexResponseTimeoutError(results[0]!.error)).toMatchObject({
          timeoutClass: "progress_stream",
        });
        expect(terminals).toEqual([
          expect.objectContaining({ phase: "timed_out", timeoutClass: "progress_stream" }),
        ]);
        expect(results[0]!.elapsedMs).toBeGreaterThanOrEqual(240);
        expect(results[0]!.elapsedMs).toBeLessThan(800);
      }
    });

    test("a slow but steady response completes", async () => {
      for (const mode of modes) {
        const frames = [created, ...Array.from({ length: 12 }, () => delta), completed];
        const { results, terminals } = await run(mode, [(s) => play(s, frames, 30)], 5);
        expect(results[0]!.error).toBeUndefined();
        expect(terminals.map((event) => event.phase)).toEqual(["completed"]);
      }
    });
  });
});
