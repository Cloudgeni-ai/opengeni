import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCodexRealtimeController } from "../src/codex-realtime-controller";
import type { CodexRealtimeWebrtcResponse, SessionRealtimeMode } from "../src/types";
import { SESSION_ID, WORKSPACE_ID } from "./helpers";

/*
 * A person who ends a voice call while it is still starting has cancelled it;
 * the start must end quietly, not reject as a failure the app then shows. These
 * run without the DOM globals React Native's Hermes runtime lacks, and with
 * an AbortController whose abort drops its reason, as React Native's does when
 * its environment shim is missing, so each startup phase is cancelled the way
 * it is on a phone.
 */
const DOM_GLOBALS = [
  "MessageEvent",
  "Event",
  "EventTarget",
  "DOMException",
  "CloseEvent",
  "ErrorEvent",
] as const;
const REPLACED_GLOBALS = [...DOM_GLOBALS, "AbortController"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();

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

/** React Native's signal shape: no reason on abort. */
class ReasonlessSignal extends PlainEvents {
  aborted = false;
  reason: unknown = undefined;
}
class ReasonlessAbortController {
  readonly signal = new ReasonlessSignal();
  abort(_reason?: unknown) {
    if (this.signal.aborted) return;
    this.signal.aborted = true;
    this.signal.fire("abort");
  }
}

beforeEach(() => {
  for (const name of REPLACED_GLOBALS)
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  for (const name of DOM_GLOBALS) {
    Reflect.deleteProperty(globalThis, name);
    expect(name in globalThis).toBe(false);
  }
  Object.defineProperty(globalThis, "AbortController", {
    configurable: true,
    writable: true,
    value: ReasonlessAbortController,
  });
});

afterEach(() => {
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  saved.clear();
});

const REALTIME_ID = "33333333-3333-4333-8333-333333333333";
const OFFER = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

function mode(overrides: Partial<SessionRealtimeMode> = {}): SessionRealtimeMode {
  return {
    id: REALTIME_ID,
    sessionId: SESSION_ID,
    operationId: "11111111-1111-4111-8111-111111111111",
    browserInstanceId: "22222222-2222-4222-8222-222222222222",
    model: "gpt-live-1-boulder-alpha",
    state: "active",
    version: 1,
    connectionEpoch: 1,
    leaseExpiresAt: "2026-07-29T07:00:30.000Z",
    lastHeartbeatAt: "2026-07-29T07:00:00.000Z",
    startedAt: "2026-07-29T07:00:00.000Z",
    endedAt: null,
    endReason: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function eventually(assertion: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (assertion()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(message);
}

type Phase = "admission" | "microphone" | "negotiation" | "data channel" | "activation";

/**
 * A call whose startup holds at `phase` until the test releases it, with the
 * media, peer connection and server requests it made recorded.
 */
function startingCall(phase: Phase) {
  const log: string[] = [];
  const gates = {
    admission: deferred<void>(),
    microphone: deferred<void>(),
    negotiation: deferred<void>(),
    activation: deferred<void>(),
  };
  const reached = new Set<Phase>();
  const track = {
    kind: "audio",
    enabled: true,
    readyState: "live",
    stop() {
      if (track.readyState === "ended") return;
      track.readyState = "ended";
      log.push("microphone.stop");
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const media = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  const events = new PlainEvents() as PlainEvents & {
    label: string;
    readyState: string;
    send(value: string): void;
    close(): void;
  };
  events.label = "oai-events";
  events.readyState = phase === "data channel" ? "connecting" : "open";
  events.send = () => undefined;
  events.close = () => {
    if (events.readyState === "closed") return;
    events.readyState = "closed";
    log.push("events.close");
  };
  let localDescription: { type: string; sdp: string } | null = null;
  const peer = Object.assign(new PlainEvents(), {
    connectionState: "new",
    iceConnectionState: "new",
    get localDescription() {
      return localDescription;
    },
    createDataChannel: () => events,
    addTrack: () => ({}),
    createOffer: async () => ({ type: "offer", sdp: OFFER }),
    setLocalDescription: async (description: { type: string; sdp: string }) => {
      localDescription = description;
    },
    setRemoteDescription: async () => {
      if (phase === "data channel") reached.add("data channel");
    },
    close: () => log.push("peer.close"),
  });
  let current = mode();
  const answer = (): CodexRealtimeWebrtcResponse => ({
    sdp: OFFER,
    version: "v3",
    model: "gpt-live-1-boulder-alpha",
    connectionId: "44444444-4444-4444-8444-444444444444",
    connectionEpoch: 1,
    startupFenceSequence: 0,
    modeVersion: current.version,
    replay: false,
  });
  let uuid = 0;
  const controller = createCodexRealtimeController({
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    randomUUID: () => `50000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
    remoteAudio: {
      autoplay: false,
      muted: false,
      srcObject: null,
      play: async () => undefined,
      pause: () => undefined,
    } as unknown as HTMLAudioElement,
    createPeerConnection: () => peer as unknown as RTCPeerConnection,
    getUserMedia: async () => {
      log.push("microphone.request");
      if (phase === "microphone") {
        reached.add("microphone");
        await gates.microphone.promise;
      }
      track.readyState = "live";
      return media;
    },
    setInterval: () => 1,
    clearInterval: () => undefined,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    client: {
      beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
        log.push("server.begin");
        if (phase === "admission") {
          reached.add("admission");
          await gates.admission.promise;
        }
        current = mode({
          operationId: request.operationId,
          browserInstanceId: request.browserInstanceId,
        });
        return { mode: current, replay: false };
      },
      negotiateCodexRealtimeWebrtc: async () => {
        log.push("server.negotiate");
        if (phase === "negotiation") {
          reached.add("negotiation");
          await gates.negotiation.promise;
        }
        return answer();
      },
      activateCodexRealtimeConnection: async () => {
        log.push("server.activate");
        if (phase === "activation") {
          reached.add("activation");
          await gates.activation.promise;
        }
        return { mode: current, replay: false };
      },
      heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
      syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
      endSessionRealtime: async (_workspaceId, _sessionId, _realtimeId, request) => {
        log.push(`server.end:${request.reason}`);
        current = mode({ ...current, state: "ended", version: current.version + 1 });
        return { mode: current, replay: false };
      },
    },
  });
  const statuses: string[] = [];
  controller.subscribe((snapshot) => statuses.push(snapshot.status));
  /** Let every held phase finish, as a slow network or prompt eventually would. */
  const releaseAll = () => {
    gates.admission.resolve();
    gates.microphone.resolve();
    gates.negotiation.resolve();
    gates.activation.resolve();
    events.fire("open");
  };
  return { controller, log, reached, statuses, releaseAll, track };
}

const PHASES: Phase[] = ["admission", "microphone", "negotiation", "data channel", "activation"];

describe("ending a call while it is starting", () => {
  test.each(PHASES)("during %s, the start ends quietly as cancelled", async (phase) => {
    const call = startingCall(phase);
    const starting = call.controller.start();
    const outcome: { settled: "resolved" | "rejected" | null; rejection: unknown } = {
      settled: null,
      rejection: undefined,
    };
    starting.then(
      () => (outcome.settled = "resolved"),
      (error: unknown) => {
        outcome.settled = "rejected";
        outcome.rejection = error;
      },
    );
    await eventually(() => call.reached.has(phase), `startup did not reach ${phase}`);

    await call.controller.stop();
    call.releaseAll();
    await eventually(() => outcome.settled !== null, "the start never settled");

    expect(outcome.rejection).toBeUndefined();
    expect(outcome.settled).toBe("resolved");
    const snapshot = call.controller.snapshot();
    expect(snapshot).toMatchObject({ status: "idle", error: null, failureCode: null });
    expect(snapshot.microphone).toBe("inactive");
    // Nothing went live after the cancel, and no failure was ever shown.
    expect(call.statuses).not.toContain("active");
    expect(call.statuses).not.toContain("error");
    // The server's call is released exactly once: by the stop, or, when the
    // stop came before the server admitted it, by the fenced admission.
    expect(call.log.filter((entry) => entry.startsWith("server.end"))).toEqual([
      phase === "admission" ? "server.end:browser_unload" : "server.end:user_stop",
    ]);
    // The microphone is closed, also when its grant arrives after the stop.
    await eventually(() => call.track.readyState === "ended", "the microphone stayed open");
    expect(call.controller.snapshot().microphone).toBe("inactive");
  });

  test("a real start failure still rejects and reads as a failure", async () => {
    const call = startingCall("admission");
    const starting = call.controller.start();
    await eventually(() => call.reached.has("admission"), "startup did not reach admission");
    call.releaseAll();
    await starting;
    // Control: an unrelated start that the server refuses still fails.
    const refused = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
      getUserMedia: async () => await new Promise<MediaStream>(() => undefined),
      setInterval: () => 1,
      clearInterval: () => undefined,
      client: {
        beginSessionRealtime: async () => {
          throw new Error("Voice is unavailable for this session");
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("must not negotiate");
        },
        activateCodexRealtimeConnection: async () => {
          throw new Error("must not activate");
        },
        heartbeatSessionRealtime: async () => ({ mode: mode(), replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({ mode: mode({ state: "ended" }), replay: false }),
      },
    });
    await expect(refused.start()).rejects.toThrow("Voice is unavailable for this session");
    expect(refused.snapshot()).toMatchObject({
      status: "error",
      error: "Voice is unavailable for this session",
    });
    await call.controller.stop();
  });
});
