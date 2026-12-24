// A model request over a WebSocket is sent from the model client's own object.
// What travels must be byte for byte what the encoded body says, and a request
// that waits for its answer must not hold a copy of the chat.
import { heapStats } from "bun:jsc";
import { expect, spyOn, test } from "bun:test";
import {
  OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
  responsesTransport,
  withResponsesConversation,
  type ModelWebSocketLike,
} from "@opengeni/network/responses-websocket";
import { ReplayableJsonBody, ReplayableJsonOpenAI } from "../src/replayable-json-body";

const URL = "https://api.openai.com/v1/responses";

class TextSocket implements ModelWebSocketLike {
  readyState = 0;
  frames: string[] = [];
  bytes = 0;
  onopen: ModelWebSocketLike["onopen"] = null;
  onmessage: ModelWebSocketLike["onmessage"] = null;
  onerror: ModelWebSocketLike["onerror"] = null;
  onclose: ModelWebSocketLike["onclose"] = null;
  constructor(readonly keepFrames: boolean) {}
  send(data: string) {
    this.bytes += data.length;
    if (this.keepFrames) this.frames.push(data);
  }
  emit(event: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

function openTransport(options: { refuse?: boolean; keepFrames?: boolean } = {}) {
  const sockets: TextSocket[] = [];
  const httpBodies: unknown[] = [];
  const transport = responsesTransport(
    async (_input, init) => {
      httpBodies.push(init?.body);
      return new Response("http");
    },
    {
      endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
      createSocket: () => {
        const socket = new TextSocket(options.keepFrames ?? true);
        sockets.push(socket);
        queueMicrotask(() => {
          if (options.refuse) {
            Object.defineProperty(socket, "handshakeStatus", { value: 426 });
            socket.onclose?.({ code: 1006 });
          } else {
            socket.readyState = 1;
            socket.onopen?.({});
          }
        });
        return socket;
      },
    },
  );
  return { transport, sockets, httpBodies };
}

async function until(ready: () => boolean) {
  for (let i = 0; i < 500 && !ready(); i++) await Bun.sleep(1);
  expect(ready()).toBe(true);
}

/** The same bytes through a stream the transport knows nothing about. */
function unknownStream(source: unknown): ReadableStream<Uint8Array> {
  const chunks = new ReplayableJsonBody(source)[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
}

const knownStream = (source: unknown) => new ReplayableJsonBody(source).createStream();
const init = (body: ReadableStream<Uint8Array>): RequestInit => ({
  method: "POST",
  headers: { authorization: "Bearer token" },
  body,
});

const cycle: Record<string, unknown> = { type: "message", role: "user" };
cycle.content = [cycle];
const user = (content: unknown, extra: Record<string, unknown> = {}) => ({
  role: "user",
  content,
  ...extra,
});
const inputs: Array<[string, unknown]> = [
  ["plain text", [user("Hello")]],
  ["a string input", "Hello"],
  ["fields without a value", [user("Hello", { id: undefined, name: null, list: [undefined, 1] })]],
  ["other scripts and escapes", [user('æøå 🧱 "quoted" \u2028 \u0000 \ud800 \\')]],
  ["values with their own JSON form", [user(new Date(0), { at: { toJSON: () => ({ a: 1 }) } })]],
  ["number-like and odd keys", [user("x", { b: 1, 10: "ten", 2: "two", "": 0, a: -0, f: 1e21 })]],
  ["values JSON can't carry", [user(10n), user(() => 1), Symbol("s"), Number.NaN]],
  ["an item that contains itself", [cycle]],
  ["a long text", [user("long æ ".repeat(20_000))]],
];

/** Two requests of one conversation: the second continues the first. Returns every frame. */
async function framesOf(input: unknown, stream: typeof knownStream): Promise<string[]> {
  const { transport, sockets, httpBodies } = openTransport();
  const tools = [{ type: "function", name: "act", parameters: { z: 1, a: undefined } }];
  const body = (items: unknown) => ({ model: "m", stream: true, tools, input: items });
  await withResponsesConversation("chat", async () => {
    const first = transport(URL, init(stream(body(input))));
    await until(() => sockets[0]?.frames.length === 1);
    sockets[0]!.emit({ type: "response.completed", response: { id: "r1", output: [] } });
    await (await first).text();
    if (!Array.isArray(input)) return;
    const second = transport(URL, init(stream(body([...input, user("More")]))));
    await until(() => sockets[0]!.frames.length === 2);
    // The provider no longer holds the first response: the request goes out whole.
    sockets[0]!.emit({
      type: "error",
      status: 400,
      error: { code: "previous_response_not_found", param: "previous_response_id" },
    });
    await until(() => sockets[0]!.frames.length === 3);
    sockets[0]!.emit({ type: "response.completed", response: { id: "r2", output: [] } });
    await (await second).text();
  });
  expect(httpBodies).toHaveLength(0);
  expect(sockets).toHaveLength(1);
  sockets[0]!.close();
  return sockets[0]!.frames;
}

for (const [name, input] of inputs) {
  test(`the frames are those of the encoded body: ${name}`, async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const frames = await framesOf(input, knownStream);
      expect(frames).toEqual(await framesOf(input, unknownStream));
      if (Array.isArray(input)) {
        expect(JSON.parse(frames[1]!)).toMatchObject({
          previous_response_id: "r1",
          input: [user("More")],
        });
        expect(JSON.parse(frames[2]!).input).toHaveLength(input.length + 1);
      }
    } finally {
      warn.mockRestore();
    }
  });
}

test("a refused socket sends the same text over HTTP", async () => {
  const source = { model: "m", stream: true, input: [user("æ".repeat(100_000)), user(10n)] };
  const sent: unknown[] = [];
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    for (const stream of [knownStream, unknownStream]) {
      const { transport, httpBodies } = openTransport({ refuse: true });
      const response = await withResponsesConversation("chat", () =>
        transport(URL, init(stream(source))),
      );
      expect(await response.text()).toBe("http");
      sent.push(...httpBodies);
    }
  } finally {
    warn.mockRestore();
  }
  expect(sent).toHaveLength(2);
  expect(typeof sent[0]).toBe("string");
  expect(sent[0]).toBe(sent[1]);
});

test("requests that wait for their answer hold no copy of the chat", async () => {
  const CHATS = 8;
  const CHARS = 4_000_000;
  // Read from bytes, as stored history is; a repeated string is only a recipe.
  const text = (seed: string) =>
    new TextDecoder().decode(new TextEncoder().encode(seed.repeat(CHARS / 4 / seed.length)));
  const { transport, sockets } = openTransport({ keepFrames: false });
  const sources = Array.from({ length: CHATS }, (_, chat) => ({
    model: "m",
    stream: true,
    input: [0, 1, 2, 3].map((item) => user(text(`${chat}:${item} `))),
  }));
  const measure = async () => {
    Bun.gc(true);
    await Bun.sleep(20);
    Bun.gc(true);
    return heapStats().heapSize;
  };
  const client = new ReplayableJsonOpenAI({ apiKey: "token", fetch: transport });
  const before = await measure();
  const pending = sources.map((body, chat) =>
    withResponsesConversation(`chat-${chat}`, () =>
      client.post("/responses", { body, stream: true }).asResponse(),
    ),
  );
  await until(() => sockets.length === CHATS && sockets.every((socket) => socket.bytes > 0));
  // The answer has begun and goes on for minutes.
  for (const socket of sockets) socket.emit({ type: "response.created", response: {} });
  const responses = await Promise.all(pending);
  const held = (await measure()) - before;
  for (const [chat, socket] of sockets.entries())
    socket.emit({ type: "response.completed", response: { id: `r${chat}`, output: [] } });
  await Promise.all(responses.map((response) => response.text()));
  for (const socket of sockets) socket.close();
  // A single copy per chat would be 32 million characters.
  expect(held).toBeLessThan(CHARS / 2);
  expect(sources).toHaveLength(CHATS);
});
