import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { AzureLiveDataChannel } from "../src/azure-live-transport";
import type { RealtimeControllerTransportStarter } from "../src/codex-realtime-controller";
import { ChannelEventTarget } from "../src/dom-compat";
import { createRealtimeWebsocketTransportStarter } from "../src/realtime-websocket-transport";

// React Native's Hermes runtime has no MessageEvent, DOMException, CloseEvent
// or ErrorEvent, and older React Native versions have no Event or EventTarget.
// These tests remove all of them and drive the realtime channels the React
// Native client uses, so a constructor call on any of them fails the test.
const DOM_GLOBALS = [
  "MessageEvent",
  "Event",
  "EventTarget",
  "DOMException",
  "CloseEvent",
  "ErrorEvent",
] as const;
const REPLACED_GLOBALS = [...DOM_GLOBALS, "WebSocket", "AudioContext"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();

/** An event source built without any DOM event global. */
class PlainEvents {
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  addEventListener(type: string, listener: (event: unknown) => void, options?: unknown) {
    const once = typeof options === "object" && options !== null && "once" in options;
    const wrapped = once
      ? (event: unknown) => {
          this.removeEventListener(type, wrapped);
          listener(event);
        }
      : listener;
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), wrapped]);
  }
  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry !== listener),
    );
  }
  fire(type: string, data?: unknown) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener({ type, data });
  }
}

class PlainSocket extends PlainEvents {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: PlainSocket[] = [];
  readyState = 0;
  sent: unknown[] = [];
  constructor(..._args: unknown[]) {
    super();
    PlainSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.fire("open");
    });
  }
  send(value: string) {
    this.sent.push(JSON.parse(value));
  }
  close() {
    this.readyState = 3;
  }
}

class PlainAudio {
  sampleRate = 24_000;
  state = "running";
  destination = {};
  currentTime = 0;
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    return { connect() {}, disconnect() {}, onaudioprocess: null };
  }
  async resume() {}
  async close() {
    this.state = "closed";
  }
}

/** An abort signal whose abort carries no reason, as React Native's polyfill reports. */
class ReasonlessSignal extends PlainEvents {
  aborted = false;
  reason: unknown = undefined;
  abort() {
    this.aborted = true;
    this.fire("abort");
  }
}

beforeEach(() => {
  for (const name of REPLACED_GLOBALS)
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  for (const name of DOM_GLOBALS) {
    Reflect.deleteProperty(globalThis, name);
    expect(name in globalThis).toBe(false);
  }
  PlainSocket.instances = [];
  for (const [name, value] of [
    ["WebSocket", PlainSocket],
    ["AudioContext", PlainAudio],
  ] as const)
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
});

afterEach(() => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  saved.clear();
});

type Input = Parameters<RealtimeControllerTransportStarter>[0];
const answer = {
  protocol: "openai" as const,
  protocols: ["realtime", "fixture-token"],
  sessionUpdate: null,
  token: "fixture-token",
  url: "wss://provider.invalid",
  upstreamModelId: "fixture",
  expiresAt: null,
  connectionId: "55555555-5555-4555-8555-555555555555",
  connectionEpoch: 1,
  startupFenceSequence: 0,
  modeVersion: 1,
  initialItems: [],
  instructions: "fixture",
  replay: false,
};

function websocketInput(signal: ReasonlessSignal, negotiate = async () => answer) {
  const tracks = [{ kind: "audio", readyState: "live", stop() {} }];
  const received: Array<{ type: string; data?: unknown }> = [];
  const input = {
    client: { negotiateRealtimeWebsocket: negotiate },
    workspaceId: "workspace",
    sessionId: "session",
    signal,
    media: { getTracks: () => tracks, getAudioTracks: () => tracks },
    onEventsCreated(channel: RTCDataChannel) {
      for (const type of ["open", "message", "close"])
        channel.addEventListener(type, (event) =>
          received.push({ type: event.type, data: (event as MessageEvent).data }),
        );
    },
    onConnectionHealth() {},
    onMicrophoneEnded() {},
    onAudibleOutputState() {},
  } as unknown as Input;
  return { input, received };
}

describe("realtime channels without DOM event globals", () => {
  test("the WebSocket transport delivers open, message and close", async () => {
    const { input, received } = websocketInput(new ReasonlessSignal());
    const connection = await createRealtimeWebsocketTransportStarter()(input);
    PlainSocket.instances[0]!.fire(
      "message",
      JSON.stringify({ type: "session.created", session: { id: "provider-session" } }),
    );
    connection.stop();

    expect(received.map((event) => event.type)).toEqual(["open", "message", "close"]);
    const message = received[1]!;
    expect(typeof message.data).toBe("string");
    expect(JSON.parse(message.data as string)).toMatchObject({
      type: "session.started",
      session: { id: "provider-session" },
    });
    expect(received[0]!.data).toBeUndefined();
  });

  test("an abort without a reason still rejects with an AbortError", async () => {
    const signal = new ReasonlessSignal();
    const { input } = websocketInput(signal, async () => {
      signal.abort();
      return answer;
    });
    const startup = createRealtimeWebsocketTransportStarter()(input);
    await expect(startup).rejects.toMatchObject({ name: "AbortError", message: "Aborted" });
  });

  test("the hosted Azure channel delivers open, message and close", () => {
    const raw = new PlainEvents() as PlainEvents & { readyState: string; send(): void };
    raw.readyState = "open";
    raw.send = () => {};
    const channel = new AzureLiveDataChannel(raw as unknown as RTCDataChannel);
    const received: Array<{ type: string; data?: unknown }> = [];
    for (const type of ["open", "message", "close", "error"])
      channel.addEventListener(type, (event) =>
        received.push({ type: event.type, data: (event as MessageEvent).data }),
      );

    raw.fire("open");
    raw.fire("message", JSON.stringify({ type: "session.started", session: { id: "azure" } }));
    raw.fire("error");
    channel.close();

    expect(received.map((event) => event.type)).toEqual(["open", "message", "error", "close"]);
    expect(JSON.parse(received[1]!.data as string)).toEqual({
      type: "session.started",
      session: { id: "azure" },
    });
  });
});

describe("ChannelEventTarget keeps the EventTarget contract", () => {
  class Channel extends ChannelEventTarget {
    fire(type: string, data?: string) {
      this.emit(type, data);
    }
  }

  test("once, duplicates, listener objects, removal during dispatch and the event shape", () => {
    const channel = new Channel();
    const calls: string[] = [];
    const repeated = () => calls.push("repeated");
    const removedLater = () => calls.push("removed");
    channel.addEventListener("message", repeated);
    channel.addEventListener("message", repeated);
    channel.addEventListener("message", () => calls.push("once"), { once: true });
    channel.addEventListener("message", {
      handleEvent(event) {
        calls.push(`object:${(event as MessageEvent).data}`);
        expect(event.target).toBe(channel);
        expect(event.currentTarget).toBe(channel);
        channel.removeEventListener("message", removedLater);
      },
    });
    channel.addEventListener("message", removedLater);

    channel.fire("message", "first");
    channel.fire("message", "second");

    expect(calls).toEqual(["repeated", "once", "object:first", "repeated", "object:second"]);
  });

  test("an aborted signal removes its listener", () => {
    const channel = new Channel();
    const controller = new AbortController();
    const calls: string[] = [];
    channel.addEventListener("close", () => calls.push("close"), { signal: controller.signal });
    controller.abort();
    channel.fire("close");
    expect(calls).toEqual([]);
  });

  test("a signal only removes the registration it came with", () => {
    const channel = new Channel();
    const old = new AbortController();
    const calls: string[] = [];
    const listener = () => calls.push("message");
    channel.addEventListener("message", listener, { signal: old.signal });
    channel.removeEventListener("message", listener);
    channel.addEventListener("message", listener);
    old.abort();
    channel.fire("message", "{}");
    expect(calls).toEqual(["message"]);
  });

  test("capture is part of a listener's identity", () => {
    const channel = new Channel();
    const calls: string[] = [];
    const listener = () => calls.push("message");
    channel.addEventListener("message", listener, true);
    channel.removeEventListener("message", listener);
    channel.fire("message", "{}");
    expect(calls).toEqual(["message"]);

    channel.addEventListener("message", listener, { capture: false });
    channel.fire("message", "{}");
    expect(calls).toHaveLength(3);

    channel.removeEventListener("message", listener, { capture: true });
    channel.removeEventListener("message", listener);
    channel.fire("message", "{}");
    expect(calls).toHaveLength(3);
  });

  test("dispatchEvent delivers the event it is given and reports cancellation", () => {
    const channel = new Channel();
    const event = new CustomEvent("ping", { detail: 42, cancelable: true });
    const seen: unknown[] = [];
    channel.addEventListener("ping", (received) => {
      seen.push(received === event, (received as CustomEvent).detail);
      received.preventDefault();
      received.stopImmediatePropagation();
    });
    channel.addEventListener("ping", () => seen.push("skipped listener ran"));

    expect(channel.dispatchEvent(event)).toBe(false);
    expect(seen).toEqual([true, 42]);
    expect(event.defaultPrevented).toBe(true);
    expect(Object.hasOwn(event, "stopImmediatePropagation")).toBe(false);

    const plain = { type: "message", data: "{}" } as unknown as Event;
    let delivered: unknown = null;
    channel.addEventListener("message", (received) => (delivered = received));
    expect(channel.dispatchEvent(plain)).toBe(true);
    expect(delivered).toBe(plain);
  });

  test("a throwing listener is reported and the others still run", () => {
    const channel = new Channel();
    const reported: unknown[] = [];
    const original = Object.getOwnPropertyDescriptor(globalThis, "reportError");
    Object.defineProperty(globalThis, "reportError", {
      configurable: true,
      writable: true,
      value: (error: unknown) => reported.push(error),
    });
    try {
      const failure = new Error("listener failure");
      const calls: string[] = [];
      channel.addEventListener("message", () => {
        throw failure;
      });
      channel.addEventListener("message", () => calls.push("second"));
      channel.fire("message", "{}");
      expect(reported).toEqual([failure]);
      expect(calls).toEqual(["second"]);
    } finally {
      if (original) Object.defineProperty(globalThis, "reportError", original);
      else Reflect.deleteProperty(globalThis, "reportError");
    }
  });
});
