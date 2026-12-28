import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { RealtimeControllerTransportStarter } from "../src/codex-realtime-controller";
import { createRealtimeWebsocketTransportStarter } from "../src/realtime-websocket-transport";
import type { RealtimeWebsocketProtocol } from "../src/types";

// A local stand-in for a voice provider: it runs one response at a time and
// refuses a request made while one runs. Text a client sends stays unread until
// that client requests a response, as Eleven Realtime does. It shows the
// client's side of the protocol, not how a real provider times its events.

const REFUSAL = "Conversation already has an active response.";
const original = { WebSocket: globalThis.WebSocket, AudioContext: globalThis.AudioContext };

type Wire = Record<string, unknown> & { type: string };

class FakeSource {
  buffer: { duration: number } | null = null;
  startAt = 0;
  onended: (() => void) | null = null;
  connect() {}
  start(at: number) {
    this.startAt = at;
  }
  // A real source reports its end after a stop too.
  stop() {
    queueMicrotask(() => this.onended?.());
  }
}

class FakeAudio {
  static sources: FakeSource[] = [];
  static now = 0;
  state = "running";
  destination = {};
  get currentTime() {
    return FakeAudio.now;
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    return { connect() {}, disconnect() {}, onaudioprocess: null };
  }
  createGain() {
    return { gain: { value: 1, setValueAtTime() {} }, connect() {}, disconnect() {} };
  }
  createBuffer(_channels: number, length: number, rate: number) {
    const data = new Float32Array(length);
    return { duration: length / rate, getChannelData: () => data };
  }
  createBufferSource() {
    const source = new FakeSource();
    FakeAudio.sources.push(source);
    return source;
  }
  async resume() {}
  async close() {}
  /** Plays up to `seconds`, ending the sources that are through. */
  static playTo(seconds: number) {
    FakeAudio.now = seconds;
    const ended = FakeAudio.sources.filter(
      (source) => source.startAt + source.buffer!.duration <= seconds,
    );
    FakeAudio.sources = FakeAudio.sources.filter((source) => !ended.includes(source));
    for (const source of ended) source.onended?.();
  }
}

class FakeProvider extends EventTarget {
  static OPEN = 1;
  static CONNECTING = 0;
  static protocol: RealtimeWebsocketProtocol = "openai";
  static last: FakeProvider;
  readyState = 0;
  sent: Wire[] = [];
  unread: string[] = [];
  /** Texts read by each response the client requested. */
  asked: string[][] = [];
  refusals = 0;
  active: string | null = null;
  /** Requests that never get any answer. */
  silent = false;
  private ordinal = 0;
  constructor() {
    super();
    FakeProvider.last = this;
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }
  private get gateway() {
    return FakeProvider.protocol === "ai-gateway";
  }
  send(value: string) {
    const event = JSON.parse(value) as Wire;
    if (event.type.startsWith("input")) return;
    this.sent.push(event);
    if (event.type === "conversation.item.create" || event.type === "conversation-item-create") {
      const item = event.item as { type: string; text?: string; content?: { text: string }[] };
      const text = item.text ?? item.content?.map((part) => part.text).join("");
      if (text) this.unread.push(text);
    }
    if (event.type === "response.create" || event.type === "response-create") {
      if (this.silent) return;
      if (this.active) this.refuse();
      else {
        this.asked.push(this.unread);
        this.unread = [];
        this.start();
      }
    }
  }
  close() {
    this.readyState = 3;
  }
  emit(event: Wire) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
  }
  refuse() {
    this.refusals += 1;
    this.emit(
      this.gateway
        ? { type: "error", message: REFUSAL }
        : {
            type: "error",
            error: { code: "conversation_already_has_active_response", message: REFUSAL },
          },
    );
  }
  start(announce = true) {
    const id = (this.active = `resp_${++this.ordinal}`);
    if (announce) this.announce(id);
    return id;
  }
  announce(id: string) {
    this.emit(
      this.gateway
        ? { type: "response-created", responseId: id }
        : { type: "response.created", response: { id } },
    );
  }
  audio(seconds: number, itemId = `item_${this.active}`, id = this.active) {
    const delta = Buffer.alloc(seconds * 24_000 * 2).toString("base64");
    this.emit(
      this.gateway
        ? { type: "audio-delta", responseId: id, itemId, delta }
        : { type: "response.output_audio.delta", response_id: id, item_id: itemId, delta },
    );
  }
  end(status = "completed") {
    const id = this.active;
    this.active = null;
    this.emit(
      this.gateway
        ? { type: "response-done", responseId: id, status }
        : { type: "response.done", response: { id, status } },
    );
  }
  say(status = "completed") {
    this.audio(1);
    this.end(status);
  }
  speechStarted() {
    this.emit({ type: this.gateway ? "speech-started" : "input_audio_buffer.speech_started" });
  }
  speechStopped() {
    this.emit({ type: this.gateway ? "speech-stopped" : "input_audio_buffer.speech_stopped" });
  }
  tool(name: string) {
    this.emit(
      this.gateway
        ? { type: "function-call-arguments-done", callId: "call_1", name, arguments: "{}" }
        : {
            type: "response.function_call_arguments.done",
            call_id: "call_1",
            name,
            arguments: "{}",
          },
    );
  }
  requests() {
    return this.sent.filter((event) => /^response.create$/.test(event.type)).length;
  }
  truncations() {
    return this.sent
      .filter((event) => /truncate$/.test(event.type))
      .map((event) => [event.item_id ?? event.itemId, event.audio_end_ms ?? event.audioEndMs]);
  }
}

beforeEach(() => {
  jest.useFakeTimers();
  FakeAudio.now = 0;
  FakeAudio.sources = [];
  globalThis.WebSocket = FakeProvider as unknown as typeof WebSocket;
  globalThis.AudioContext = FakeAudio as unknown as typeof AudioContext;
});
afterEach(() => {
  jest.useRealTimers();
  Object.assign(globalThis, original);
});

async function call() {
  let events!: RTCDataChannel;
  const input = {
    client: {
      negotiateRealtimeWebsocket: async () => ({
        protocol: FakeProvider.protocol,
        protocols: [],
        sessionUpdate: null,
        url: "wss://provider.invalid",
      }),
    },
    signal: new AbortController().signal,
    media: { getTracks: () => [], getAudioTracks: () => [] },
    onEventsCreated: (channel: RTCDataChannel) => (events = channel),
    onConnectionHealth() {},
    onMicrophoneEnded() {},
    onAudibleOutputState() {},
  } as unknown as Parameters<RealtimeControllerTransportStarter>[0];
  const connection = await createRealtimeWebsocketTransportStarter()(input);
  const errors: string[] = [];
  events.addEventListener("message", (event) => {
    const parsed = JSON.parse((event as MessageEvent).data as string) as Wire;
    if (parsed.type === "error") errors.push(String(parsed.message));
  });
  return {
    connection,
    errors,
    provider: FakeProvider.last,
    undelivered: () => events.bufferedAmount > 0,
    answer: async (text: string) => {
      events.send(
        JSON.stringify({
          type: "delegation.context.append",
          delegation_item_id: `call_${text}`,
          channel: "speakable",
          content: [{ type: "text", text }],
        }),
      );
      await Promise.resolve();
    },
  };
}
/** Lets the call go on for `seconds`, with the sound played meanwhile. */
function listen(seconds: number) {
  for (let second = 0; second < seconds; second += 1) {
    FakeAudio.playTo(FakeAudio.now + 1);
    jest.advanceTimersByTime(1_000);
  }
}
const result = (text: string) => `<execution_result>\n${text}\n</execution_result>`;

for (const protocol of ["openai", "ai-gateway"] as const) {
  describe(`answers over the ${protocol} protocol`, () => {
    beforeEach(() => {
      FakeProvider.protocol = protocol;
    });

    test("an answer with nothing running is spoken at once, also as the call starts", async () => {
      const { provider, answer, undelivered, connection } = await call();
      await answer("A");
      expect(provider.asked).toEqual([[result("A")]]);
      expect(undelivered()).toBe(true);
      provider.say();
      expect(undelivered()).toBe(false);
      jest.advanceTimersByTime(120_000);
      expect(provider.requests()).toBe(1);
      connection.stop();
    });

    test("an answer that arrives while the voice talks is spoken when it is done", async () => {
      const { provider, answer, errors, connection } = await call();
      provider.start();
      provider.audio(1);
      await answer("A");
      expect(provider.sent).toEqual([]);
      provider.end();
      expect(provider.asked).toEqual([[result("A")]]);
      provider.say();
      jest.advanceTimersByTime(120_000);
      expect([provider.requests(), provider.refusals, errors.length]).toEqual([1, 0, 0]);
      connection.stop();
    });

    test("two answers close together share one request", async () => {
      const { provider, answer, connection } = await call();
      provider.start();
      await answer("A");
      await answer("B");
      provider.end();
      expect(provider.asked).toEqual([[`${result("A")}\n${result("B")}`]]);
      provider.say();
      jest.advanceTimersByTime(120_000);
      expect(provider.requests()).toBe(1);
      connection.stop();
    });

    test("an answer that arrives while another is spoken gets its own request", async () => {
      const { provider, answer, connection } = await call();
      await answer("A");
      await answer("B");
      expect(provider.requests()).toBe(1);
      provider.say();
      provider.say();
      jest.advanceTimersByTime(120_000);
      expect(provider.asked).toEqual([[result("A")], [result("B")]]);
      connection.stop();
    });

    test("a response the provider starts itself does not stand in for the answer", async () => {
      const { provider, answer, connection } = await call();
      provider.start();
      await answer("A");
      provider.speechStarted();
      provider.end("cancelled");
      jest.advanceTimersByTime(10_000);
      expect(provider.requests()).toBe(0);
      provider.speechStopped();
      jest.advanceTimersByTime(500);
      expect(provider.requests()).toBe(0);
      provider.start();
      provider.say();
      expect(provider.asked).toEqual([[result("A")]]);
      connection.stop();
    });

    test("speech the provider does not reply to only delays the answer", async () => {
      const { provider, answer, connection } = await call();
      provider.speechStarted();
      await answer("A");
      provider.speechStopped();
      jest.advanceTimersByTime(2_900);
      expect(provider.requests()).toBe(0);
      jest.advanceTimersByTime(200);
      expect(provider.asked).toEqual([[result("A")]]);
      connection.stop();
    });

    test("a refused request is made again, and shown to nobody", async () => {
      const { provider, answer, errors, undelivered, connection } = await call();
      // The provider's own response starts as the request is on its way.
      const own = provider.start(false);
      await answer("A");
      expect(provider.refusals).toBe(1);
      provider.announce(own);
      provider.say();
      expect(undelivered()).toBe(true);
      expect(provider.asked).toEqual([[result("A")]]);
      provider.say();
      jest.advanceTimersByTime(120_000);
      expect([provider.requests(), errors.length, undelivered()]).toEqual([2, 0, false]);
      connection.stop();
    });

    test("a refusal that follows the start of the provider's response is not mistaken", async () => {
      const { provider, answer, connection } = await call();
      provider.silent = true;
      await answer("A");
      provider.silent = false;
      provider.start();
      provider.refuse();
      provider.say();
      expect(provider.asked).toEqual([[result("A")]]);
      provider.say();
      jest.advanceTimersByTime(120_000);
      expect(provider.requests()).toBe(2);
      connection.stop();
    });

    test("an interrupted answer is covered by the reply to the person", async () => {
      for (const generated of [false, true]) {
        const { provider, answer, undelivered, connection } = await call();
        await answer("A");
        provider.audio(4);
        if (generated) provider.end();
        FakeAudio.playTo(FakeAudio.now + 1);
        provider.speechStarted();
        if (!generated) provider.end("cancelled");
        expect(undelivered()).toBe(true);
        provider.speechStopped();
        provider.start();
        provider.say();
        expect(undelivered()).toBe(false);
        jest.advanceTimersByTime(120_000);
        expect(provider.requests()).toBe(1);
        connection.stop();
      }
    });

    test("an answer interrupted by a noise is asked for again", async () => {
      const { provider, answer, connection } = await call();
      await answer("A");
      provider.audio(4);
      provider.speechStarted();
      provider.end("cancelled");
      provider.speechStopped();
      jest.advanceTimersByTime(3_100);
      expect(provider.requests()).toBe(2);
      provider.say();
      jest.advanceTimersByTime(120_000);
      expect(provider.requests()).toBe(2);
      connection.stop();
    });

    test("a response whose end never comes does not hold the answer for ever", async () => {
      const { provider, answer, connection } = await call();
      provider.start();
      await answer("A");
      jest.advanceTimersByTime(14_000);
      provider.audio(1);
      listen(14);
      expect(provider.requests()).toBe(0);
      provider.active = null;
      listen(2);
      expect(provider.asked).toEqual([[result("A")]]);
      connection.stop();
    });

    test("a long response is not taken for ended while it is still played", async () => {
      // The answer arrives while the reply is played, or just after its sound.
      for (const seconds of [0, 35]) {
        const { provider, answer, connection } = await call();
        provider.start();
        provider.audio(35);
        listen(seconds);
        await answer("A");
        listen(35 - seconds);
        expect(provider.requests()).toBe(0);
        provider.end();
        expect(provider.asked).toEqual([[result("A")]]);
        expect(provider.refusals).toBe(0);
        connection.stop();
      }
    });

    test("a response whose end is missing is given up on once its sound has ended", async () => {
      const { provider, answer, connection } = await call();
      provider.start();
      provider.audio(35);
      await answer("A");
      listen(49);
      expect(provider.requests()).toBe(0);
      provider.active = null;
      listen(2);
      expect(provider.requests()).toBe(1);
      connection.stop();
    });

    test("an end that comes late still counts", async () => {
      const { provider, answer, undelivered, connection } = await call();
      await answer("A");
      provider.audio(1);
      listen(20);
      expect([provider.requests(), provider.refusals]).toEqual([2, 1]);
      provider.end();
      expect(undelivered()).toBe(false);
      jest.advanceTimersByTime(120_000);
      expect(provider.asked).toEqual([[result("A")]]);
      connection.stop();
    });

    test("a provider that never answers is asked a few times, not for ever", async () => {
      const { provider, answer, undelivered, connection } = await call();
      provider.silent = true;
      await answer("A");
      jest.advanceTimersByTime(600_000);
      expect(provider.requests()).toBe(3);
      expect(undelivered()).toBe(true);
      // The next thing that happens gives it another chance.
      provider.silent = false;
      provider.start();
      provider.say();
      expect(provider.asked).toEqual([[result("A")]]);
      connection.stop();
    });

    test("a dropped request is not settled by the reply to the person", async () => {
      const { provider, answer, undelivered, connection } = await call();
      provider.silent = true;
      await answer("A");
      provider.silent = false;
      jest.advanceTimersByTime(500);
      provider.speechStarted();
      jest.advanceTimersByTime(2_000);
      provider.speechStopped();
      provider.start();
      provider.say();
      expect(undelivered()).toBe(true);
      expect(provider.asked).toEqual([[result("A")]]);
      provider.say();
      jest.advanceTimersByTime(120_000);
      expect([provider.requests(), undelivered()]).toEqual([2, false]);
      connection.stop();
    });

    test("ends that match no start do not renew the attempts", async () => {
      const { provider, answer, connection } = await call();
      provider.silent = true;
      await answer("A");
      for (let index = 0; index < 20; index += 1) {
        provider.active = `resp_unannounced_${index}`;
        provider.end();
        jest.advanceTimersByTime(11_000);
      }
      expect(provider.requests()).toBe(3);
      connection.stop();
    });

    test("responses that keep failing are asked for a few times, not for ever", async () => {
      const { provider, answer, connection } = await call();
      await answer("A");
      for (let index = 0; index < 10; index += 1) {
        if (provider.active) provider.end("failed");
        jest.advanceTimersByTime(20_000);
      }
      expect(provider.requests()).toBe(3);
      connection.stop();
    });

    test("an answer still waiting when the call drops counts as undelivered", async () => {
      const { provider, answer, undelivered, connection } = await call();
      provider.start();
      await answer("A");
      expect(undelivered()).toBe(true);
      connection.stop();
      jest.advanceTimersByTime(120_000);
      expect(provider.sent).toEqual([]);
      // The replacement connection is sent it again, and it is spoken once.
      const next = await call();
      await next.answer("A");
      next.provider.say();
      jest.advanceTimersByTime(120_000);
      expect(next.provider.asked).toEqual([[result("A")]]);
      expect(next.undelivered()).toBe(false);
      next.connection.stop();
    });

    test("an unsupported tool call waits for the response that made it", async () => {
      const { provider, connection } = await call();
      provider.start();
      provider.tool("unknown_tool");
      expect([provider.sent.length, provider.requests()]).toEqual([1, 0]);
      provider.end();
      expect([provider.requests(), provider.refusals]).toEqual([1, 0]);
      connection.stop();
    });

    test("interrupting truncates the item being heard, never beyond its audio", async () => {
      const { provider, connection } = await call();
      provider.start();
      provider.audio(1, "item_first");
      provider.audio(1, "item_first");
      provider.audio(1, "item_second");
      FakeAudio.playTo(1.5);
      provider.speechStarted();
      expect(provider.truncations()).toEqual([
        ["item_first", 1500],
        ["item_second", 0],
      ]);
      connection.stop();
    });

    test("the second of two items played back to back is measured from its own start", async () => {
      const { provider, connection } = await call();
      provider.start();
      provider.audio(2, "item_first");
      provider.audio(1, "item_second");
      FakeAudio.playTo(2.25);
      provider.speechStarted();
      expect(provider.truncations()).toEqual([["item_second", 250]]);
      // Nothing is playing any more, so more speech truncates nothing.
      await Promise.resolve();
      provider.speechStarted();
      expect(provider.truncations()).toHaveLength(1);
      connection.stop();
    });

    test("audio that arrives after an interruption is not played", async () => {
      const { provider, connection } = await call();
      provider.start();
      provider.audio(1);
      provider.speechStarted();
      await Promise.resolve();
      FakeAudio.sources = [];
      provider.audio(1);
      provider.speechStopped();
      provider.audio(1);
      expect(connection.outputPlaying?.()).toBe(false);
      provider.end("cancelled");
      expect(FakeAudio.sources).toHaveLength(0);
      provider.start();
      provider.audio(1);
      expect(FakeAudio.sources).toHaveLength(1);
      connection.stop();
    });

    test("a response cancelled before it was heard is never played", async () => {
      const { provider, connection } = await call();
      provider.start();
      provider.speechStarted();
      provider.audio(1);
      provider.end("cancelled");
      provider.speechStopped();
      expect(FakeAudio.sources).toHaveLength(0);
      connection.stop();
    });

    test("a response the provider does not cancel is played when the person stops", async () => {
      for (const endsFirst of [false, true]) {
        FakeAudio.sources = [];
        const { provider, connection } = await call();
        provider.start();
        provider.speechStarted();
        provider.audio(1);
        provider.audio(2);
        expect(FakeAudio.sources).toHaveLength(0);
        if (endsFirst) provider.end();
        else provider.speechStopped();
        expect(FakeAudio.sources.map((source) => source.buffer!.duration)).toEqual([1, 2]);
        connection.stop();
      }
    });

    test("speech that interrupts nothing leaves later responses alone", async () => {
      const { provider, connection } = await call();
      provider.speechStarted();
      provider.speechStopped();
      provider.start();
      provider.audio(1);
      expect(FakeAudio.sources).toHaveLength(1);
      connection.stop();
    });
  });
}
