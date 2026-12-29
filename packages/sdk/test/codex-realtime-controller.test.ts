import { describe, expect, test } from "bun:test";
import { SessionRealtimeInboundEntry as SessionRealtimeInboundEntrySchema } from "@opengeni/contracts";
import {
  codexRealtimeFailureCode,
  createCodexRealtimeController,
  projectSessionRealtimeLifecycle,
} from "../src/codex-realtime-controller";
import {
  createAzureLiveTransportStarter,
  createGptLiveTransportStarter,
} from "../src/azure-live-transport";
import { CODEX_REALTIME_V3_PENDING_MAX_BYTES } from "../src/codex-realtime-v3";
import type { SessionRealtimeLifecycleProjection } from "../src/codex-realtime-lifecycle";
import { OpenGeniAllowanceExhaustedError, OpenGeniApiError } from "../src/errors";
import type {
  CodexRealtimeWebrtcRequest,
  CodexRealtimeWebrtcResponse,
  SessionEvent,
  SessionRealtimeMode,
  SessionRealtimeStopInstruction,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
} from "../src/types";
import { SESSION_ID, WORKSPACE_ID } from "./helpers";

const REALTIME_ID = "33333333-3333-4333-8333-333333333333";
const CONNECTION_ID = "44444444-4444-4444-8444-444444444444";
const OFFER = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const ANSWER = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";

/**
 * The person's words starting to arrive on the current connection. A provider
 * conversation relays only what the person said in it, so a delegation needs
 * them first.
 */
function personSpeaking(text = "delegate once"): string {
  return JSON.stringify({ type: "input_transcript.added", item: { id: "input-item", text } });
}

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

function uuidSource() {
  const values = [
    "22222222-2222-4222-8222-222222222222",
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "11111111-1111-4111-8111-111111111111",
    "55555555-5555-4555-8555-555555555555",
    "66666666-6666-4666-8666-666666666666",
    "77777777-7777-4777-8777-777777777777",
    "88888888-8888-4888-8888-888888888888",
  ];
  return () => values.shift() ?? "99999999-9999-4999-8999-999999999999";
}

function browserFixture(
  options: {
    onSetRemoteDescription?: (() => void) | undefined;
    initialEventsReadyState?: RTCDataChannelState | undefined;
  } = {},
) {
  const calls: string[] = [];
  const sent: string[] = [];
  const track = { kind: "audio", enabled: true, stop: () => calls.push("track.stop") };
  const remoteTrack = { kind: "audio" };
  const media = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  const remoteMedia = { getTracks: () => [remoteTrack] } as unknown as MediaStream;
  let eventsReadyState = options.initialEventsReadyState ?? "open";
  const events = new EventTarget() as RTCDataChannel;
  Object.defineProperties(events, {
    label: { value: "oai-events" },
    readyState: { get: () => eventsReadyState },
    send: { value: (value: string) => sent.push(value) },
    close: {
      value: () => {
        eventsReadyState = "closed";
        calls.push("events.close");
      },
    },
  });
  let localDescription: RTCSessionDescription | null = null;
  const peer = new EventTarget() as RTCPeerConnection;
  Object.defineProperties(peer, {
    localDescription: { get: () => localDescription },
    createDataChannel: {
      value: (label: string) => {
        calls.push(`data:${label}`);
        return events;
      },
    },
    addTrack: { value: () => (calls.push("addTrack"), {} as RTCRtpSender) },
    createOffer: { value: async () => ({ type: "offer" as const, sdp: OFFER }) },
    setLocalDescription: {
      value: async (description: RTCSessionDescriptionInit) => {
        localDescription = description as RTCSessionDescription;
      },
    },
    setRemoteDescription: {
      value: async (description: RTCSessionDescriptionInit) => {
        calls.push(`setRemoteDescription:${description.type}`);
        expect(description).toEqual({ type: "answer", sdp: ANSWER });
        options.onSetRemoteDescription?.();
      },
    },
    close: { value: () => calls.push("peer.close") },
  });
  const remoteAudio = {
    autoplay: false,
    playsInline: false,
    srcObject: null,
    play: async () => {
      calls.push("audio.play");
    },
    pause: () => calls.push("audio.pause"),
  } as unknown as HTMLAudioElement;
  const dispatchRemoteTrack = () => {
    const event = new Event("track") as RTCTrackEvent;
    Object.defineProperties(event, {
      track: { value: remoteTrack },
      streams: { value: [remoteMedia] },
    });
    peer.dispatchEvent(event);
  };
  return {
    calls,
    sent,
    track,
    media,
    events,
    peer,
    remoteAudio,
    remoteMedia,
    dispatchRemoteTrack,
    openEvents: () => {
      eventsReadyState = "open";
      events.dispatchEvent(new Event("open"));
    },
  };
}

function storageFixture(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    values,
  };
}

function noIntervals() {
  return {
    setInterval: (_callback: () => void, _delay: number) => 1,
    clearInterval: (_handle: unknown) => undefined,
  };
}

function timerFixture() {
  let nextId = 1;
  const intervals = new Map<number, { callback: () => void; delay: number }>();
  const timeouts = new Map<number, { callback: () => void; delay: number }>();
  return {
    setInterval: (callback: () => void, delay: number) => {
      const id = nextId++;
      intervals.set(id, { callback, delay });
      return id;
    },
    clearInterval: (handle: unknown) => intervals.delete(Number(handle)),
    setTimeout: (callback: () => void, delay: number) => {
      const id = nextId++;
      timeouts.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (handle: unknown) => timeouts.delete(Number(handle)),
    runTimeout(delay: number) {
      const match = [...timeouts].find(([, timer]) => timer.delay === delay);
      if (!match) throw new Error(`No timeout scheduled for ${delay}ms`);
      const [id, timer] = match;
      timeouts.delete(id);
      timer.callback();
    },
    runInterval(delay: number) {
      const match = [...intervals].find(([, timer]) => timer.delay === delay);
      if (!match) throw new Error(`No interval scheduled for ${delay}ms`);
      match[1].callback();
    },
    timeoutDelays: () => [...timeouts.values()].map((timer) => timer.delay).sort((a, b) => a - b),
    intervalDelays: () => [...intervals.values()].map((timer) => timer.delay).sort((a, b) => a - b),
  };
}

function rotatingBrowserFixture() {
  const calls: string[] = [];
  const peers: Array<{
    peer: RTCPeerConnection;
    events: RTCDataChannel;
    sent: string[];
    setState(state: RTCPeerConnectionState, ice?: RTCIceConnectionState): void;
    dispatchRemoteTrack(): void;
  }> = [];
  const tracks: MediaStreamTrack[] = [];
  const endTracks: Array<() => void> = [];
  const media: MediaStream[] = [];
  let getUserMediaCalls = 0;
  let rejectPlay = false;
  const remoteAudio = {
    autoplay: false,
    srcObject: null,
    play: async () => {
      calls.push("audio.play");
      if (rejectPlay) throw new DOMException("gesture required", "NotAllowedError");
    },
    pause: () => calls.push("audio.pause"),
  } as unknown as HTMLAudioElement;

  const getUserMedia = async (): Promise<MediaStream> => {
    getUserMediaCalls += 1;
    let readyState: MediaStreamTrackState = "live";
    const track = new EventTarget() as MediaStreamTrack;
    Object.defineProperties(track, {
      kind: { value: "audio" },
      enabled: { value: true, writable: true },
      readyState: { get: () => readyState },
      stop: {
        value: () => {
          calls.push(`track.${tracks.indexOf(track)}.stop`);
          readyState = "ended";
        },
      },
    });
    const stream = {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream;
    tracks.push(track);
    endTracks.push(() => {
      if (readyState === "ended") return;
      readyState = "ended";
      track.dispatchEvent(new Event("ended"));
    });
    media.push(stream);
    return stream;
  };

  const createPeerConnection = (): RTCPeerConnection => {
    const index = peers.length;
    const sent: string[] = [];
    let localDescription: RTCSessionDescription | null = null;
    let connectionState: RTCPeerConnectionState = "connected";
    let iceConnectionState: RTCIceConnectionState = "connected";
    const events = new EventTarget() as RTCDataChannel;
    Object.defineProperties(events, {
      label: { value: "oai-events" },
      readyState: { value: "open" },
      send: { value: (payload: string) => sent.push(payload) },
      close: { value: () => calls.push(`events.${index}.close`) },
    });
    const remoteTrack = { kind: "audio" };
    const remoteMedia = { getTracks: () => [remoteTrack] } as unknown as MediaStream;
    const peer = new EventTarget() as RTCPeerConnection;
    Object.defineProperties(peer, {
      localDescription: { get: () => localDescription },
      connectionState: { get: () => connectionState },
      iceConnectionState: { get: () => iceConnectionState },
      createDataChannel: { value: () => events },
      addTrack: { value: () => (calls.push(`peer.${index}.addTrack`), {} as RTCRtpSender) },
      createOffer: { value: async () => ({ type: "offer" as const, sdp: OFFER }) },
      setLocalDescription: {
        value: async (description: RTCSessionDescriptionInit) => {
          localDescription = description as RTCSessionDescription;
        },
      },
      setRemoteDescription: { value: async () => undefined },
      close: { value: () => calls.push(`peer.${index}.close`) },
    });
    peers.push({
      peer,
      events,
      sent,
      setState: (state, ice = state === "failed" ? "failed" : "connected") => {
        connectionState = state;
        iceConnectionState = ice;
        peer.dispatchEvent(new Event("connectionstatechange"));
      },
      dispatchRemoteTrack: () => {
        const event = new Event("track") as RTCTrackEvent;
        Object.defineProperties(event, {
          track: { value: remoteTrack },
          streams: { value: [remoteMedia] },
        });
        peer.dispatchEvent(event);
      },
    });
    return peer;
  };

  return {
    calls,
    peers,
    tracks,
    media,
    remoteAudio,
    getUserMedia,
    createPeerConnection,
    getUserMediaCalls: () => getUserMediaCalls,
    rejectPlay: () => {
      rejectPlay = true;
    },
    allowPlay: () => {
      rejectPlay = false;
    },
    endTrack(index: number) {
      const endTrack = endTracks[index];
      if (!endTrack) throw new Error("Missing microphone track");
      endTrack();
    },
  };
}

async function eventually(assertion: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (assertion()) return;
    await Promise.resolve();
  }
  throw new Error(message);
}

function dispatchProviderMessage(events: RTCDataChannel, payload: string): void {
  events.dispatchEvent(new MessageEvent("message", { data: payload }));
}

describe("Codex realtime browser controller", () => {
  test("incoming provider preconnection uses gated audio but holds context and remote output until acceptance", async () => {
    const browser = browserFixture();
    const calls: string[] = [];
    Object.defineProperty(browser.peer, "addTransceiver", {
      value: () => ({
        sender: {
          replaceTrack: async (track: MediaStreamTrack) => {
            expect(track).toBe(browser.track as unknown as MediaStreamTrack);
            calls.push("attach");
          },
        },
      }),
    });
    let current = mode({
      state: "preparing",
      leaseExpiresAt: new Date(Date.now() + 40_000).toISOString(),
    });
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      remoteAudio: browser.remoteAudio,
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => {
        calls.push("microphone");
        return browser.media;
      },
      ...noIntervals(),
      client: {
        beginSessionRealtime: async (_w, _s, request) => {
          calls.push(request.incomingCall?.answered ? "accept" : "prepare");
          current = {
            ...current,
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
            ...(request.incomingCall?.answered ? { state: "active", version: 2 } : {}),
          };
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async () => {
          calls.push("provider");
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: CONNECTION_ID,
            connectionEpoch: 1,
            startupFenceSequence: 0,
            modeVersion: 1,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async () => {
          calls.push("activate");
          return { mode: current, replay: false };
        },
        syncSessionRealtimeLedger: async () => {
          calls.push("sync");
          return { accepted: [], outbound: [], lastSequence: 0 };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        endSessionRealtime: async () => ({ mode: { ...current, state: "ended" }, replay: false }),
      },
    });
    const preparing = controller.prepareIncoming!({
      callId: "11111111-1111-4111-8111-111111111111",
      device: "phone",
    });
    await eventually(
      () => browser.calls.includes("setRemoteDescription:answer"),
      "provider did not connect during ring",
    );
    expect(calls).toEqual(["prepare", "microphone", "attach", "provider"]);
    expect(browser.sent).toEqual([]);
    expect(controller.snapshot().mode?.state).toBe("preparing");
    browser.dispatchRemoteTrack();
    dispatchProviderMessage(
      browser.events,
      JSON.stringify({ type: "session.started", session: { id: "held-provider" } }),
    );
    await Promise.resolve();
    expect(calls).not.toContain("sync");
    expect(browser.sent).toEqual([]);
    expect(browser.remoteMedia.getTracks()[0]!.enabled).toBe(false);
    expect(browser.remoteAudio.muted).toBe(true);
    await controller.start();
    await preparing;
    expect(calls).toEqual(expect.arrayContaining(["accept", "microphone", "attach", "activate"]));
    expect(calls.indexOf("attach")).toBeLessThan(calls.indexOf("accept"));
    expect(calls.filter((call) => call === "microphone")).toHaveLength(1);
    expect(controller.snapshot().status).toBe("active");
    expect(browser.remoteMedia.getTracks()[0]!.enabled).toBe(true);
    await controller.stop();
    controller.close();
  });
  test.each(["begin", "provider", "accept"] as const)(
    "retiring incoming preparation during %s fences late completion and ends its mode",
    async (phase) => {
      const browser = browserFixture();
      const calls: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let current = mode({
        state: "preparing",
        leaseExpiresAt: new Date(Date.now() + 40_000).toISOString(),
      });
      const controller = createCodexRealtimeController({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        storage: storageFixture(),
        remoteAudio: browser.remoteAudio,
        createPeerConnection: () => browser.peer,
        getUserMedia: async () => browser.media,
        ...noIntervals(),
        client: {
          beginSessionRealtime: async (_w, _s, request) => {
            const step = request.incomingCall?.answered ? "accept" : "begin";
            calls.push(step);
            if (phase === step) await gate;
            current = {
              ...current,
              operationId: request.operationId,
              browserInstanceId: request.browserInstanceId,
              ...(request.incomingCall?.answered ? { state: "active", version: 2 } : {}),
            };
            return { mode: current, replay: false };
          },
          negotiateCodexRealtimeWebrtc: async () => {
            calls.push("provider");
            if (phase === "provider") await gate;
            return {
              sdp: ANSWER,
              version: "v3",
              model: "gpt-live-1-boulder-alpha",
              connectionId: CONNECTION_ID,
              connectionEpoch: 1,
              startupFenceSequence: 0,
              modeVersion: 1,
              replay: false,
            };
          },
          activateCodexRealtimeConnection: async () => {
            calls.push("activate");
            return { mode: current, replay: false };
          },
          syncSessionRealtimeLedger: async () => {
            calls.push("sync");
            return { accepted: [], outbound: [] };
          },
          heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
          endSessionRealtime: async (_w, _s, _id, request) => {
            calls.push(`end:${request.expectedVersion}`);
            return { mode: { ...current, state: "ended" }, replay: false };
          },
        },
      });
      const preparing = controller.prepareIncoming!({
        callId: "11111111-1111-4111-8111-111111111111",
        device: "phone",
      }).catch(() => undefined);
      let answering: Promise<void> | undefined;
      if (phase === "accept") {
        await eventually(
          () => browser.calls.includes("setRemoteDescription:answer"),
          "provider did not connect",
        );
        answering = controller.start().catch(() => undefined);
      }
      await eventually(() => calls.includes(phase), `did not reach ${phase}`);
      controller.close();
      release();
      await preparing;
      await answering;
      expect(calls.some((call) => call.startsWith("end:"))).toBe(true);
      if (phase === "accept") expect(calls).toContain("end:2");
      expect(calls).not.toContain("activate");
      expect(calls).not.toContain("sync");
      expect(browser.sent).toEqual([]);
      expect(browser.calls).toContain("peer.close");
      if (phase !== "begin") expect(browser.calls).toContain("track.stop");
    },
  );
  describe("a ring whose prepared connection fails", () => {
    const ring = { callId: "11111111-1111-4111-8111-111111111111", device: "phone" } as const;

    /** The first ring's connection fails when told to, and its end waits for `endAnswers`. */
    async function failingRing() {
      const begun: unknown[] = [];
      let microphones = 0;
      let connections = 0;
      let ending = false;
      let connectionFails!: () => void;
      const failure = new Promise<never>((_, reject) => {
        connectionFails = () => reject(new Error("provider failed"));
      });
      let endAnswers!: () => void;
      const ended = new Promise<void>((resolve) => {
        endAnswers = resolve;
      });
      let current = mode({ state: "preparing" });
      const browser = browserFixture();
      const controller = createCodexRealtimeController({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        storage: storageFixture(),
        remoteAudio: browser.remoteAudio,
        createPeerConnection: () => browserFixture().peer,
        getUserMedia: async () => {
          microphones += 1;
          const track = { kind: "audio", enabled: true, stop: () => (microphones -= 1) };
          return {
            getAudioTracks: () => [track],
            getTracks: () => [track],
          } as unknown as MediaStream;
        },
        ...noIntervals(),
        client: {
          beginSessionRealtime: async (_w, _s, request) => {
            begun.push(request.incomingCall);
            current = mode({
              state:
                request.incomingCall && !request.incomingCall.answered ? "preparing" : "active",
              operationId: request.operationId,
              browserInstanceId: request.browserInstanceId,
              leaseExpiresAt: new Date(Date.now() + 40_000).toISOString(),
            });
            return { mode: current, replay: false };
          },
          negotiateCodexRealtimeWebrtc: async () => {
            connections += 1;
            if (connections === 1) await failure;
            return {
              sdp: ANSWER,
              version: "v3",
              model: "gpt-live-1-boulder-alpha",
              connectionId: CONNECTION_ID,
              connectionEpoch: 1,
              startupFenceSequence: 0,
              modeVersion: 1,
              replay: false,
            };
          },
          activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
          syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
          heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
          endSessionRealtime: async () => {
            const call = current;
            ending = true;
            await ended;
            return { mode: { ...call, state: "ended" }, replay: false };
          },
        },
      });
      void controller.prepareIncoming!(ring).catch(() => undefined);
      await eventually(() => connections === 1, "the ring did not connect");
      return {
        controller,
        begun,
        fails: async () => {
          connectionFails();
          await eventually(() => ending, "the failed ring was not ended");
        },
        endAnswers: async () => {
          endAnswers();
          await new Promise((resolve) => setTimeout(resolve, 20));
        },
        microphones: () => microphones,
      };
    }

    test("starts nothing when the person hangs up after answering", async () => {
      const call = await failingRing();
      const answering = call.controller.start();
      await call.fails();
      const stopping = call.controller.stop();
      await call.endAnswers();
      await Promise.all([answering, stopping]);
      expect(call.controller.snapshot()).toMatchObject({ status: "idle", mode: null });
      expect(call.begun).toHaveLength(1);
      expect(call.microphones()).toBe(0);
    });

    test("still connects when the person has answered", async () => {
      const call = await failingRing();
      const answering = call.controller.start();
      await call.fails();
      await call.endAnswers();
      await answering;
      expect(call.controller.snapshot().status).toBe("active");
      expect(call.begun).toHaveLength(2);
      call.controller.close();
    });

    test("does not answer the next ring", async () => {
      const call = await failingRing();
      await call.fails();
      const next = { ...ring, callId: "22222222-2222-4222-8222-222222222222" };
      void call.controller.prepareIncoming!(next).catch(() => undefined);
      await call.endAnswers();
      expect(call.begun.at(-1)).toEqual(next);
      expect(call.controller.snapshot().mode?.state).toBe("preparing");
      call.controller.close();
    });
  });
  test("ring preparation owns only one local peer and survives an empty lifecycle until disposal", async () => {
    const browser = rotatingBrowserFixture();
    const controller = createCodexRealtimeController({
      client: {} as Parameters<typeof createCodexRealtimeController>[0]["client"],
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      ...noIntervals(),
    });
    await Promise.all([controller.prepare?.(), controller.prepare?.()]);
    expect(browser.peers).toHaveLength(1);
    expect(browser.media).toHaveLength(0);
    expect(controller.snapshot().status).toBe("idle");
    await controller.observeLifecycle(null);
    expect(browser.calls).not.toContain("peer.0.close");
    controller.close();
    expect(browser.calls).toContain("peer.0.close");
    expect(browser.calls).toContain("events.0.close");
    expect(browser.media).toHaveLength(0);
  });

  test("drives normal -> realtime -> normal with real WebRTC/V3 bridge semantics", async () => {
    const browser = browserFixture();
    const storage = storageFixture();
    const syncRequests: SyncSessionRealtimeLedgerRequest[] = [];
    const negotiations: CodexRealtimeWebrtcRequest[] = [];
    let current = mode();
    let firstSync = true;
    let pendingOutbound: SyncSessionRealtimeLedgerResponse["outbound"] = [];
    let heartbeatGate: Promise<void> | null = null;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage,
      remoteAudio: browser.remoteAudio,
      randomUUID: uuidSource(),
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      ...noIntervals(),
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          expect(request.ownerKey).toStartWith("opengeni-realtime-owner:");
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          negotiations.push(request);
          const response: CodexRealtimeWebrtcResponse = {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: CONNECTION_ID,
            connectionEpoch: request.expectedConnectionEpoch,
            startupFenceSequence: 9,
            modeVersion: current.version,
            replay: false,
          };
          return response;
        },
        activateCodexRealtimeConnection: async (
          _workspaceId,
          _sessionId,
          _realtimeId,
          connectionId,
          request,
        ) => {
          expect(connectionId).toBe(CONNECTION_ID);
          expect(request.operationId).toBe(negotiations.at(-1)!.operationId);
          const rotated = request.connectionEpoch !== current.connectionEpoch;
          current = mode({
            ...current,
            version: current.version + (rotated ? 1 : 0),
            connectionEpoch: request.connectionEpoch,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async (_workspaceId, _sessionId, _realtimeId, request) => {
          expect(request.expectedVersion).toBe(current.version);
          current = mode({
            ...current,
            version: current.version + 1,
            leaseExpiresAt: "2026-07-29T07:00:40.000Z",
          });
          await heartbeatGate;
          return { mode: current, replay: false };
        },
        syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
          syncRequests.push(request);
          if (firstSync) {
            firstSync = false;
            return {
              accepted: [],
              outbound: [
                {
                  id: "99999999-9999-4999-8999-999999999999",
                  realtimeId: REALTIME_ID,
                  operationId: "99999999-9999-4999-8999-999999999998",
                  connectionEpoch: 1,
                  sequence: 9,
                  direction: "provider_out",
                  kind: "session_update",
                  role: null,
                  providerEventId: null,
                  delegationItemId: null,
                  sourceUpdateId: "99999999-9999-4999-8999-999999999997",
                  historyItemId: null,
                  turnId: null,
                  text: "A different session finished its durable update.",
                  payload: {},
                  clientAckedAt: null,
                  providerAckedAt: null,
                  createdAt: "2026-07-29T07:00:00.000Z",
                  updatedAt: "2026-07-29T07:00:00.000Z",
                },
              ],
            } satisfies SyncSessionRealtimeLedgerResponse;
          }
          if (pendingOutbound.length > 0) {
            const outbound = pendingOutbound;
            pendingOutbound = [];
            return { accepted: [], outbound };
          }
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async (_workspaceId, _sessionId, _realtimeId, request) => {
          expect(request.expectedVersion).toBe(current.version);
          current = mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:00:20.000Z",
            endReason: "user_stop",
          });
          return { mode: current, replay: false };
        },
      },
    });

    await controller.start();
    expect(controller.snapshot().status).toBe("active");
    expect(negotiations).toEqual([
      expect.objectContaining({
        rotate: false,
        expectedVersion: 1,
        expectedConnectionEpoch: 1,
        version: "v3",
      }),
    ]);
    expect(storage.values.size).toBe(1);

    controller.setInputMuted(true);
    controller.setOutputMuted(true);
    expect(controller.snapshot()).toMatchObject({ inputMuted: true, outputMuted: true });
    expect(browser.track.enabled).toBe(false);
    expect(browser.remoteAudio.muted).toBe(true);
    controller.setInputMuted(false);
    controller.setOutputMuted(false);
    expect(browser.track.enabled).toBe(true);
    expect(browser.remoteAudio.muted).toBe(false);

    browser.dispatchRemoteTrack();
    await Promise.resolve();
    expect(browser.remoteAudio.srcObject).toBe(browser.remoteMedia);
    expect(browser.calls).toContain("audio.play");

    await controller.ingestProviderEvent(
      JSON.stringify({
        type: "session.started",
        event_id: "provider-started",
        session: { id: "provider-session" },
      }),
    );
    expect(JSON.parse(browser.sent[0]!)).toEqual({
      type: "session.context.append",
      channel: "commentary",
      content: [{ type: "input_text", text: "A different session finished its durable update." }],
    });
    expect(syncRequests.at(-1)).toMatchObject({
      clientAckThroughSequence: 9,
    });
    expect(syncRequests.at(-1)?.providerAckSequences).toBeUndefined();

    const beforeAudioDelta = syncRequests.length;
    await controller.ingestProviderEvent(
      JSON.stringify({ type: "output_audio.delta", delta: "base64-audio-is-ephemeral" }),
    );
    expect(syncRequests).toHaveLength(beforeAudioDelta);
    await controller.ingestProviderEvent(
      JSON.stringify({
        type: "turn.done",
        event_id: "transcript-final",
        turn: { id: "input-turn", role: "user", transcript: "finalized user text" },
      }),
    );
    expect(syncRequests.at(-1)?.entries).toEqual([
      expect.objectContaining({
        kind: "user_transcript",
        providerEventId: "transcript-final",
        text: "finalized user text",
      }),
    ]);
    await controller.ingestProviderEvent(
      JSON.stringify({
        type: "turn.done",
        event_id: "assistant-transcript-final",
        turn: {
          id: "output-turn",
          role: "assistant",
          transcript: "finalized assistant text",
        },
      }),
    );
    expect(syncRequests.at(-1)?.entries).toEqual([
      expect.objectContaining({
        kind: "assistant_transcript",
        providerEventId: "assistant-transcript-final",
        text: "finalized assistant text",
      }),
    ]);

    await controller.ingestProviderEvent(
      JSON.stringify({
        type: "delegation.created",
        event_id: "delegation-created-final",
        offset_ms: 250,
        item: {
          id: "delegation-item-1",
          type: "delegation",
          target: "client",
          content: [
            { type: "input_text", text: "Use the ordinary " },
            { type: "input_text", text: "same-session tool path" },
          ],
        },
      }),
    );
    expect(syncRequests.at(-1)?.entries).toEqual([
      expect.objectContaining({
        kind: "delegation_call",
        providerEventId: "delegation-created-final",
        delegationItemId: "delegation-item-1",
        text: expect.stringContaining("<input>Use the ordinary same-session tool path</input>"),
        payload: expect.objectContaining({
          inputTranscript: "Use the ordinary same-session tool path",
          transcriptFenceTurnIds: ["input-turn", "output-turn"],
        }),
      }),
    ]);
    expect(controller.snapshot().bridge?.activeDelegationId).toBe("delegation-item-1");
    pendingOutbound = [
      {
        id: "12121212-1212-4212-8212-121212121212",
        realtimeId: REALTIME_ID,
        operationId: "13131313-1313-4313-8313-131313131313",
        connectionEpoch: 1,
        sequence: 10,
        direction: "provider_out",
        kind: "delegation_result",
        role: null,
        providerEventId: null,
        delegationItemId: "delegation-item-1",
        sourceUpdateId: null,
        historyItemId: null,
        turnId: "14141414-1414-4414-8414-141414141414",
        text: "ordinary tool path completed",
        payload: {},
        clientAckedAt: null,
        providerAckedAt: null,
        createdAt: "2026-07-29T07:00:10.000Z",
        updatedAt: "2026-07-29T07:00:10.000Z",
      },
    ];
    await controller.flush();
    expect(JSON.parse(browser.sent.at(-1)!)).toEqual({
      type: "delegation.context.append",
      delegation_item_id: "delegation-item-1",
      channel: "speakable",
      content: [{ type: "input_text", text: "ordinary tool path completed" }],
    });
    expect(controller.snapshot().bridge?.activeDelegationId).toBeNull();
    expect(syncRequests.at(-1)).toMatchObject({
      clientAckThroughSequence: 10,
    });
    expect(syncRequests.at(-1)?.providerAckSequences).toBeUndefined();

    await controller.ingestProviderEvent(
      JSON.stringify({
        type: "error",
        event_id: "provider-error-final",
        error: { message: "bounded provider error" },
      }),
    );
    expect(syncRequests.at(-1)?.entries).toEqual([
      expect.objectContaining({
        kind: "error",
        providerEventId: "provider-error-final",
        text: "bounded provider error",
      }),
    ]);

    let releaseHeartbeat!: () => void;
    heartbeatGate = new Promise<void>((resolve) => {
      releaseHeartbeat = resolve;
    });
    const renewing = controller.heartbeat();
    await eventually(() => current.version === 2, "heartbeat did not reach the server");
    const flushingAfterRenewal = controller.flush();
    releaseHeartbeat();
    await Promise.all([renewing, flushingAfterRenewal]);
    expect(syncRequests.at(-1)?.expectedVersion).toBe(2);
    await controller.stop();
    expect(controller.snapshot().status).toBe("idle");
    expect(storage.values.size).toBe(0);
    expect(browser.calls).toEqual(
      expect.arrayContaining(["events.close", "track.stop", "peer.close", "audio.pause"]),
    );
  });

  test("projects durable lifecycle and never invents ownership after browser proof loss", async () => {
    const started: SessionEvent = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      sequence: 10,
      type: "session.realtime.started",
      payload: {
        realtimeId: REALTIME_ID,
        operationId: "11111111-1111-4111-8111-111111111111",
        model: "gpt-live-1-boulder-alpha",
        version: 4,
        connectionEpoch: 2,
        leaseExpiresAt: "2026-07-29T07:00:30.000Z",
      },
      occurredAt: "2026-07-29T07:00:00.000Z",
    };
    const lifecycle = projectSessionRealtimeLifecycle([started]);
    expect(lifecycle).toMatchObject({ state: "active", realtimeId: REALTIME_ID });

    let beginCalls = 0;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      now: () => new Date("2026-07-29T07:00:00.000Z"),
      randomUUID: uuidSource(),
      ...noIntervals(),
      client: {
        beginSessionRealtime: async () => {
          beginCalls += 1;
          return { mode: mode(), replay: true };
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("must not negotiate without same-browser owner proof");
        },
        activateCodexRealtimeConnection: async () => {
          throw new Error("must not activate without same-browser owner proof");
        },
        heartbeatSessionRealtime: async () => ({ mode: mode(), replay: true }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({ mode: mode({ state: "ended" }), replay: true }),
      },
    });
    await controller.observeLifecycle(lifecycle);
    expect(controller.snapshot()).toMatchObject({
      status: "lost_owner",
      realtimeId: REALTIME_ID,
    });
    expect(beginCalls).toBe(0);
    await expect(controller.start()).rejects.toThrow("another browser owner");

    const ended = projectSessionRealtimeLifecycle([
      started,
      {
        ...started,
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sequence: 11,
        type: "session.realtime.ended",
        payload: {
          realtimeId: REALTIME_ID,
          operationId: "11111111-1111-4111-8111-111111111111",
          reason: "lease_expired",
          version: 5,
          connectionEpoch: 2,
        },
      },
    ]);
    await controller.observeLifecycle(ended);
    expect(controller.snapshot().status).toBe("idle");
  });

  test("releases a foreign browser owner exactly when its lease expires", async () => {
    const timers = timerFixture();
    let beginCalls = 0;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      now: () => new Date("2026-07-29T07:00:00.000Z"),
      randomUUID: uuidSource(),
      ...timers,
      client: {
        beginSessionRealtime: async () => {
          beginCalls += 1;
          throw new Error("new owner began");
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("must not negotiate");
        },
        activateCodexRealtimeConnection: async () => {
          throw new Error("must not activate");
        },
        heartbeatSessionRealtime: async () => ({ mode: mode(), replay: true }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({ mode: mode({ state: "ended" }), replay: true }),
      },
    });
    const lifecycle: SessionRealtimeLifecycleProjection = {
      state: "active",
      realtimeId: REALTIME_ID,
      operationId: "11111111-1111-4111-8111-111111111111",
      model: "gpt-live-1-boulder-alpha",
      version: 4,
      connectionEpoch: 2,
      leaseExpiresAt: "2026-07-29T07:00:30.000Z",
    };

    await controller.observeLifecycle(lifecycle);
    expect(controller.snapshot().status).toBe("lost_owner");
    expect(timers.timeoutDelays()).toContain(30_000);
    timers.runTimeout(30_000);
    expect(controller.snapshot()).toMatchObject({ status: "idle", realtimeId: null });
    await expect(controller.start()).rejects.toThrow("new owner began");
    expect(beginCalls).toBe(1);

    await controller.observeLifecycle({
      ...lifecycle,
      leaseExpiresAt: "2026-07-29T06:59:59.000Z",
    });
    expect(controller.snapshot()).toMatchObject({ status: "idle", realtimeId: null });
  });

  test("replays persisted same-browser ownership and rotates the dead browser connection", async () => {
    const browser = browserFixture();
    const operationId = "11111111-1111-4111-8111-111111111111";
    const browserInstanceId = "22222222-2222-4222-8222-222222222222";
    const ownerKey = "opengeni-realtime-owner:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const key = `opengeni:codex-realtime-owner:${WORKSPACE_ID}:${SESSION_ID}`;
    const storage = storageFixture({
      [key]: JSON.stringify({
        version: 1,
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        operationId,
        browserInstanceId,
        ownerKey,
      }),
    });
    const negotiations: CodexRealtimeWebrtcRequest[] = [];
    let beginCalls = 0;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage,
      remoteAudio: browser.remoteAudio,
      randomUUID: uuidSource(),
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      ...noIntervals(),
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          beginCalls += 1;
          expect(request).toMatchObject({ operationId, browserInstanceId, ownerKey });
          return {
            mode: mode({ operationId, browserInstanceId, version: 4, connectionEpoch: 2 }),
            replay: true,
          };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          negotiations.push(request);
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: CONNECTION_ID,
            connectionEpoch: 3,
            startupFenceSequence: 0,
            modeVersion: 4,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async (
          _workspaceId,
          _sessionId,
          _realtimeId,
          connectionId,
          request,
        ) => {
          expect(connectionId).toBe(CONNECTION_ID);
          expect(request).toMatchObject({
            expectedVersion: 5,
            expectedConnectionEpoch: 2,
            connectionEpoch: 3,
          });
          return {
            mode: mode({ operationId, browserInstanceId, version: 6, connectionEpoch: 3 }),
            replay: false,
          };
        },
        heartbeatSessionRealtime: async () => ({
          mode: mode({ operationId, browserInstanceId, version: 5, connectionEpoch: 2 }),
          replay: false,
        }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({
          mode: mode({ state: "ended", version: 6, connectionEpoch: 3 }),
          replay: false,
        }),
      },
    });

    expect(controller.snapshot().status).toBe("recovering");
    // A bounded tail may omit this mode's start while still containing a prior
    // mode's end. Persisted proof replays the newer exact operation instead of
    // clearing it or briefly enabling ordinary controls.
    await controller.observeLifecycle({
      state: "ended",
      realtimeId: "abababab-abab-4bab-8bab-abababababab",
      operationId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
      version: 8,
      connectionEpoch: 2,
      reason: "user_stop",
    });
    expect(beginCalls).toBe(1);
    expect(negotiations).toEqual([
      expect.objectContaining({
        rotate: true,
        expectedVersion: 5,
        expectedConnectionEpoch: 2,
        browserInstanceId,
        ownerKey,
      }),
    ]);
    expect(controller.snapshot()).toMatchObject({
      status: "active",
      realtimeId: REALTIME_ID,
      mode: { version: 6, connectionEpoch: 3 },
    });
    controller.close();
    expect(storage.values.has(key)).toBe(true);
  });

  test("rejects persisted delegation replay entries outside the exact mirrored wire contract", () => {
    const key = `opengeni:codex-realtime-owner:${WORKSPACE_ID}:${SESSION_ID}`;
    const operationId = "11111111-1111-4111-8111-111111111111";
    const baseEntry = {
      operationId,
      kind: "delegation_call",
      role: "user",
      providerEventId: "persisted-provider-event",
      delegationItemId: "persisted-delegation",
      text: "delegate across reload",
      payload: {},
      modelContext: "exact persisted context",
    };
    const cases: Array<{
      entry: Record<string, unknown>;
      canonicalAccepted: boolean;
    }> = [
      { entry: { ...baseEntry, unexpected: true }, canonicalAccepted: false },
      { entry: { ...baseEntry, operationId: "not-a-uuid" }, canonicalAccepted: false },
      { entry: { ...baseEntry, role: "system" }, canonicalAccepted: false },
      { entry: { ...baseEntry, providerEventId: "x".repeat(1_025) }, canonicalAccepted: false },
      { entry: { ...baseEntry, payload: [] }, canonicalAccepted: false },
      {
        entry: { ...baseEntry, modelContext: "\texact persisted context\t" },
        canonicalAccepted: true,
      },
    ];

    for (const { entry, canonicalAccepted } of cases) {
      expect(SessionRealtimeInboundEntrySchema.safeParse(entry).success).toBe(canonicalAccepted);
      const storage = storageFixture({
        [key]: JSON.stringify({
          version: 1,
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          operationId,
          browserInstanceId: "22222222-2222-4222-8222-222222222222",
          ownerKey: "opengeni-realtime-owner:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          delegationReplay: {
            version: 1,
            acceptedDelegationItemIds: [],
            pendingDelegations: [entry],
          },
        }),
      });
      const controller = createCodexRealtimeController({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        storage,
        randomUUID: uuidSource(),
        ...noIntervals(),
        client: {
          beginSessionRealtime: async () => ({ mode: mode(), replay: false }),
          negotiateCodexRealtimeWebrtc: async () => {
            throw new Error("invalid owner proof must not negotiate");
          },
          activateCodexRealtimeConnection: async () => ({ mode: mode(), replay: false }),
          heartbeatSessionRealtime: async () => ({ mode: mode(), replay: false }),
          syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
          endSessionRealtime: async () => ({ mode: mode({ state: "ended" }), replay: false }),
        },
      });

      expect(controller.snapshot().status).toBe("idle");
      expect(storage.values.has(key)).toBe(false);
      controller.close();
    }
  });

  test("rotates at Opengeni's proactive-rotation interval, reuses media, and retires the old generation only after activation", async () => {
    const browser = rotatingBrowserFixture();
    const timers = timerFixture();
    const storage = storageFixture();
    const negotiations: CodexRealtimeWebrtcRequest[] = [];
    const activations: Array<{ connectionId: string; request: { connectionEpoch: number } }> = [];
    let pendingUpdate = false;
    let current = mode();
    let releaseSecondActivation!: () => void;
    const secondActivation = new Promise<void>((resolve) => {
      releaseSecondActivation = resolve;
    });
    let uuid = 0;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage,
      remoteAudio: browser.remoteAudio,
      randomUUID: () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      connectionRotationIntervalMs: 900,
      reconnectBackoffMs: [10, 20],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          negotiations.push(request);
          const connectionEpoch = request.rotate
            ? current.connectionEpoch + 1
            : current.connectionEpoch;
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: `10000000-0000-4000-8000-${String(negotiations.length).padStart(12, "0")}`,
            connectionEpoch,
            startupFenceSequence: 0,
            modeVersion: current.version,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async (
          _workspaceId,
          _sessionId,
          _realtimeId,
          connectionId,
          request,
        ) => {
          activations.push({ connectionId, request });
          if (activations.length === 2) await secondActivation;
          const rotated = request.connectionEpoch !== current.connectionEpoch;
          current = mode({
            ...current,
            version: current.version + (rotated ? 1 : 0),
            connectionEpoch: request.connectionEpoch,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => {
          if (!pendingUpdate) return { accepted: [], outbound: [] };
          pendingUpdate = false;
          return {
            accepted: [],
            outbound: [
              {
                id: "12000000-0000-4000-8000-000000000001",
                realtimeId: REALTIME_ID,
                operationId: "12000000-0000-4000-8000-000000000002",
                connectionEpoch: 1,
                sequence: 1,
                direction: "provider_out",
                kind: "session_update",
                role: null,
                providerEventId: null,
                delegationItemId: null,
                sourceUpdateId: "12000000-0000-4000-8000-000000000003",
                historyItemId: null,
                turnId: null,
                text: "Update delivered while the replacement is pending",
                payload: {},
                clientAckedAt: null,
                providerAckedAt: null,
                createdAt: "2026-07-29T07:00:00.000Z",
                updatedAt: "2026-07-29T07:00:00.000Z",
              },
            ],
          };
        },
        endSessionRealtime: async () => ({
          mode: mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          }),
          replay: false,
        }),
      },
    });

    await controller.start();
    expect(controller.snapshot()).toMatchObject({ status: "active", connectionGeneration: 1 });
    expect(browser.getUserMediaCalls()).toBe(1);
    expect(timers.timeoutDelays()).toContain(900);
    browser.rejectPlay();
    browser.peers[0]!.dispatchRemoteTrack();
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.snapshot().audibleOutput).toBe("blocked");
    browser.allowPlay();
    expect(await controller.retryAudibleOutput()).toBe(true);
    expect(controller.snapshot().audibleOutput).toBe("audible");
    expect(negotiations).toHaveLength(1);
    expect(browser.tracks[0]?.enabled).toBe(true);

    timers.runTimeout(900);
    timers.runTimeout(0);
    await eventually(() => activations.length === 2, "rotation did not reach browser activation");
    expect(controller.snapshot()).toMatchObject({ status: "recovering", connectionGeneration: 2 });
    expect(browser.calls).not.toContain("peer.0.close");
    expect(browser.getUserMediaCalls()).toBe(1);
    expect(negotiations[1]).toMatchObject({ rotate: true, expectedConnectionEpoch: 1 });
    pendingUpdate = true;
    timers.runInterval(1_000);
    await eventually(
      () => browser.peers[0]!.sent.length > 0,
      "old active connection did not receive an update during rotation",
    );
    expect(JSON.parse(browser.peers[0]!.sent[0]!)).toMatchObject({
      type: "session.context.append",
    });
    expect(browser.peers[1]!.sent).toEqual([]);

    releaseSecondActivation();
    await eventually(
      () =>
        controller.snapshot().status === "active" &&
        controller.snapshot().connectionGeneration === 2,
      "rotation did not promote the replacement",
    );
    expect(controller.snapshot().mode).toMatchObject({ version: 2, connectionEpoch: 2 });
    expect(browser.calls).toContain("peer.0.close");
    expect(browser.calls).not.toContain("track.0.stop");

    const callsBeforeStaleFailure = negotiations.length;
    browser.peers[0]!.setState("failed");
    await Promise.resolve();
    expect(negotiations).toHaveLength(callsBeforeStaleFailure);
    expect(controller.snapshot()).toMatchObject({ status: "active", connectionGeneration: 2 });

    await controller.stop();
    expect(controller.snapshot().status).toBe("idle");
    expect(browser.calls.filter((call) => call === "track.0.stop")).toHaveLength(1);
    expect(browser.calls).toEqual(expect.arrayContaining(["peer.1.close", "events.1.close"]));
  });

  test("replays one unsynced delegation after rotation with its first frozen context", async () => {
    const browser = rotatingBrowserFixture();
    const timers = timerFixture();
    const syncRequests: SyncSessionRealtimeLedgerRequest[] = [];
    let current = mode();
    let context = "first route context";
    let contextReads = 0;
    let uuid = 200;
    let clock = Date.parse("2026-07-29T07:00:00.000Z");
    const delegation = (providerEventId: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: providerEventId,
        item: {
          id: "rotation-unsynced-delegation",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate once" }],
        },
      });
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      remoteAudio: browser.remoteAudio,
      randomUUID: () => `21000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      connectionRotationIntervalMs: 900,
      now: () => new Date(clock),
      reconnectBackoffMs: [10, 20],
      getModelContext: () => {
        contextReads += 1;
        return context;
      },
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          const connectionEpoch = request.rotate
            ? current.connectionEpoch + 1
            : current.connectionEpoch;
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: `22000000-0000-4000-8000-${String(connectionEpoch).padStart(12, "0")}`,
            connectionEpoch,
            startupFenceSequence: 0,
            modeVersion: current.version,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async (
          _workspaceId,
          _sessionId,
          _realtimeId,
          _connectionId,
          request,
        ) => {
          const rotated = request.connectionEpoch !== current.connectionEpoch;
          current = mode({
            ...current,
            version: current.version + (rotated ? 1 : 0),
            connectionEpoch: request.connectionEpoch,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
          syncRequests.push(request);
          if (request.connectionEpoch === 1) {
            throw new Error("first connection lost before durable sync");
          }
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async () => ({
          mode: mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          }),
          replay: false,
        }),
      },
    });

    await controller.start();
    await controller.ingestProviderEvent(personSpeaking());
    await expect(controller.ingestProviderEvent(delegation("delegation-original"))).rejects.toThrow(
      "first connection lost before durable sync",
    );
    const original = syncRequests[0]?.entries?.[0];
    if (!original) throw new Error("Expected the first generation to freeze one delegation");
    expect(original).toMatchObject({
      kind: "delegation_call",
      providerEventId: "delegation-original",
      delegationItemId: "rotation-unsynced-delegation",
      modelContext: "first route context",
    });
    expect(controller.snapshot().bridge?.pendingInbound).toBe(1);

    // The due rotation waits for the conversation to settle after the delegation.
    clock += 3_000;
    timers.runTimeout(900);
    timers.runTimeout(0);
    await eventually(
      () =>
        controller.snapshot().status === "active" &&
        controller.snapshot().connectionGeneration === 2,
      "rotation did not promote the replacement",
    );
    context = "changed route context";
    await controller.ingestProviderEvent(delegation("delegation-duplicate"));

    // The old connection could not record it before the rotation either.
    const replayed = syncRequests.find((request) => request.connectionEpoch === 2);
    expect(replayed?.entries).toEqual([original]);
    expect(contextReads).toBe(1);
    expect(controller.snapshot().bridge).toMatchObject({ pendingInbound: 0, ignoredEventCount: 1 });
    await controller.stop();
  });

  test("a due rotation waits out a delegation held for the person's words, and the replacement relays nothing of it", async () => {
    const browser = rotatingBrowserFixture();
    const timers = timerFixture();
    const syncRequests: SyncSessionRealtimeLedgerRequest[] = [];
    let current = mode();
    let uuid = 300;
    let clock = Date.parse("2026-07-29T07:00:00.000Z");
    const delegation = (id: string, text: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: `event-${id}`,
        item: { id, type: "delegation", target: "client", content: [{ type: "input_text", text }] },
      });
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      remoteAudio: browser.remoteAudio,
      randomUUID: () => `23000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      connectionRotationIntervalMs: 900,
      now: () => new Date(clock),
      reconnectBackoffMs: [10, 20],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          const connectionEpoch = request.rotate
            ? current.connectionEpoch + 1
            : current.connectionEpoch;
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: `24000000-0000-4000-8000-${String(connectionEpoch).padStart(12, "0")}`,
            connectionEpoch,
            startupFenceSequence: 0,
            modeVersion: current.version,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async (
          _workspaceId,
          _sessionId,
          _realtimeId,
          _connectionId,
          request,
        ) => {
          const rotated = request.connectionEpoch !== current.connectionEpoch;
          current = mode({
            ...current,
            version: current.version + (rotated ? 1 : 0),
            connectionEpoch: request.connectionEpoch,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
          syncRequests.push(request);
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async () => ({
          mode: mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          }),
          replay: false,
        }),
      },
    });
    const delegationCalls = () =>
      syncRequests
        .flatMap((request) => request.entries ?? [])
        .filter((entry) => entry.kind === "delegation_call");

    await controller.start();
    // The first connection relays its starting conversation before the person
    // says anything.
    await controller.ingestProviderEvent(delegation("held-delegation", "Ship the release"));
    expect(controller.snapshot().bridge?.unheardDelegationRefusals).toBe(0);

    // The rotation falls due while it is held: not a quiet moment.
    clock += 3_000;
    timers.runTimeout(900);
    expect(controller.snapshot().connectionGeneration).toBe(1);
    timers.runTimeout(500);
    expect(controller.snapshot().connectionGeneration).toBe(1);

    // Nothing the person said covered it: refused, and the voice is told.
    timers.runTimeout(3_000);
    expect(controller.snapshot().bridge).toMatchObject({
      unheardDelegationRefusals: 1,
      lastIgnoredEventType: "delegation.created.unheard",
    });
    expect(browser.peers[0]!.sent.map((payload) => JSON.parse(payload))).toContainEqual(
      expect.objectContaining({
        type: "delegation.context.append",
        delegation_item_id: "held-delegation",
      }),
    );

    // Once the conversation settles, the rotation goes ahead.
    clock += 3_000;
    timers.runTimeout(500);
    timers.runTimeout(0);
    await eventually(
      () =>
        controller.snapshot().status === "active" &&
        controller.snapshot().connectionGeneration === 2,
      "rotation did not promote the replacement",
    );
    expect(delegationCalls()).toEqual([]);

    // The replacement relays what the person says in it.
    await controller.ingestProviderEvent(personSpeaking("What is the status?"));
    await controller.ingestProviderEvent(delegation("spoken-delegation", "What is the status?"));
    expect(delegationCalls().map((entry) => entry.delegationItemId)).toEqual(["spoken-delegation"]);
    await controller.stop();
  });

  test("replays one unsynced delegation after close and same-browser owner recovery", async () => {
    const browser = rotatingBrowserFixture();
    const storage = storageFixture();
    const syncRequests: SyncSessionRealtimeLedgerRequest[] = [];
    let current = mode();
    let context = "first route context";
    let contextReads = 0;
    let uuid = 300;
    let rejectFirstDelegation = true;
    const delegation = (providerEventId: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: providerEventId,
        item: {
          id: "reload-unsynced-delegation",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate across reload" }],
        },
      });
    const providerStarted = (providerEventId: string) =>
      JSON.stringify({
        type: "session.started",
        event_id: providerEventId,
        session: { id: `provider-${providerEventId}` },
      });
    const client = {
      beginSessionRealtime: async (
        _workspaceId: string,
        _sessionId: string,
        request: { operationId: string; browserInstanceId: string },
      ) => {
        const replay = current.operationId === request.operationId;
        if (!replay) {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
        }
        return { mode: current, replay };
      },
      negotiateCodexRealtimeWebrtc: async (
        _workspaceId: string,
        _sessionId: string,
        request: CodexRealtimeWebrtcRequest,
      ) => {
        const connectionEpoch = request.rotate
          ? current.connectionEpoch + 1
          : current.connectionEpoch;
        return {
          sdp: ANSWER,
          version: "v3" as const,
          model: "gpt-live-1-boulder-alpha" as const,
          connectionId: `32000000-0000-4000-8000-${String(connectionEpoch).padStart(12, "0")}`,
          connectionEpoch,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        };
      },
      activateCodexRealtimeConnection: async (
        _workspaceId: string,
        _sessionId: string,
        _realtimeId: string,
        _connectionId: string,
        request: { connectionEpoch: number },
      ) => {
        const rotated = request.connectionEpoch !== current.connectionEpoch;
        current = mode({
          ...current,
          version: current.version + (rotated ? 1 : 0),
          connectionEpoch: request.connectionEpoch,
        });
        return { mode: current, replay: false };
      },
      heartbeatSessionRealtime: async () => {
        current = mode({ ...current, version: current.version + 1 });
        return { mode: current, replay: false };
      },
      syncSessionRealtimeLedger: async (
        _workspaceId: string,
        _sessionId: string,
        _realtimeId: string,
        request: SyncSessionRealtimeLedgerRequest,
      ) => {
        if (request.entries?.some((entry) => entry.kind === "delegation_call")) {
          syncRequests.push(request);
          if (rejectFirstDelegation) {
            rejectFirstDelegation = false;
            throw new Error("first browser closed before durable sync");
          }
        }
        return { accepted: [], outbound: [] };
      },
      endSessionRealtime: async () => ({
        mode: mode({
          ...current,
          state: "ended",
          version: current.version + 1,
          endedAt: "2026-07-29T07:01:00.000Z",
          endReason: "user_stop",
        }),
        replay: false,
      }),
    };
    const createController = () =>
      createCodexRealtimeController({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        storage,
        remoteAudio: browser.remoteAudio,
        randomUUID: () => `31000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
        createPeerConnection: browser.createPeerConnection,
        getUserMedia: browser.getUserMedia,
        getModelContext: () => {
          contextReads += 1;
          return context;
        },
        ...noIntervals(),
        client,
      });

    const first = createController();
    await first.start();
    await first.ingestProviderEvent(providerStarted("startup-first"));
    await first.ingestProviderEvent(personSpeaking());
    await expect(first.ingestProviderEvent(delegation("delegation-original"))).rejects.toThrow(
      "first browser closed before durable sync",
    );
    const original = syncRequests[0]?.entries?.[0];
    if (!original) throw new Error("Expected the first browser to freeze one delegation");
    first.close();

    context = "changed route context";
    const recovered = createController();
    await recovered.observeLifecycle(null);
    await recovered.ingestProviderEvent(providerStarted("startup-recovered"));
    await recovered.ingestProviderEvent(delegation("delegation-duplicate"));

    expect(syncRequests[1]?.entries).toEqual([original]);
    expect(syncRequests[1]?.connectionEpoch).toBe(2);
    expect(contextReads).toBe(1);
    expect(recovered.snapshot().bridge).toMatchObject({ pendingInbound: 0 });
    const owner = JSON.parse([...storage.values.values()][0] ?? "null") as {
      delegationReplay?: {
        version?: number;
        acceptedDelegationItemIds?: string[];
        pendingDelegations?: unknown[];
      };
    };
    expect(owner.delegationReplay).toEqual({
      version: 1,
      acceptedDelegationItemIds: ["reload-unsynced-delegation"],
      pendingDelegations: [],
    });
    await recovered.stop();
  });

  test("a reload keeps what was said since the last delegation for the next one", async () => {
    const browser = rotatingBrowserFixture();
    const storage = storageFixture();
    const syncRequests: SyncSessionRealtimeLedgerRequest[] = [];
    let current = mode();
    let context = "first route context";
    let contextReads = 0;
    let uuid = 300;
    const delegation = (providerEventId: string) =>
      JSON.stringify({
        type: "delegation.created",
        event_id: providerEventId,
        item: {
          id: "reload-unsynced-delegation",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate across reload" }],
        },
      });
    const providerStarted = (providerEventId: string) =>
      JSON.stringify({
        type: "session.started",
        event_id: providerEventId,
        session: { id: `provider-${providerEventId}` },
      });
    const client = {
      beginSessionRealtime: async (
        _workspaceId: string,
        _sessionId: string,
        request: { operationId: string; browserInstanceId: string },
      ) => {
        const replay = current.operationId === request.operationId;
        if (!replay) {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
        }
        return { mode: current, replay };
      },
      negotiateCodexRealtimeWebrtc: async (
        _workspaceId: string,
        _sessionId: string,
        request: CodexRealtimeWebrtcRequest,
      ) => {
        const connectionEpoch = request.rotate
          ? current.connectionEpoch + 1
          : current.connectionEpoch;
        return {
          sdp: ANSWER,
          version: "v3" as const,
          model: "gpt-live-1-boulder-alpha" as const,
          connectionId: `32000000-0000-4000-8000-${String(connectionEpoch).padStart(12, "0")}`,
          connectionEpoch,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        };
      },
      activateCodexRealtimeConnection: async (
        _workspaceId: string,
        _sessionId: string,
        _realtimeId: string,
        _connectionId: string,
        request: { connectionEpoch: number },
      ) => {
        const rotated = request.connectionEpoch !== current.connectionEpoch;
        current = mode({
          ...current,
          version: current.version + (rotated ? 1 : 0),
          connectionEpoch: request.connectionEpoch,
        });
        return { mode: current, replay: false };
      },
      heartbeatSessionRealtime: async () => {
        current = mode({ ...current, version: current.version + 1 });
        return { mode: current, replay: false };
      },
      syncSessionRealtimeLedger: async (
        _workspaceId: string,
        _sessionId: string,
        _realtimeId: string,
        request: SyncSessionRealtimeLedgerRequest,
      ) => {
        if (request.entries?.some((entry) => entry.kind === "delegation_call")) {
          syncRequests.push(request);
        }
        return { accepted: [], outbound: [] };
      },
      endSessionRealtime: async () => ({
        mode: mode({
          ...current,
          state: "ended",
          version: current.version + 1,
          endedAt: "2026-07-29T07:01:00.000Z",
          endReason: "user_stop",
        }),
        replay: false,
      }),
    };
    const createController = () =>
      createCodexRealtimeController({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        storage,
        remoteAudio: browser.remoteAudio,
        randomUUID: () => `31000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
        createPeerConnection: browser.createPeerConnection,
        getUserMedia: browser.getUserMedia,
        getModelContext: () => {
          contextReads += 1;
          return context;
        },
        ...noIntervals(),
        client,
      });

    const first = createController();
    await first.start();
    await first.ingestProviderEvent(providerStarted("startup-first"));
    await first.ingestProviderEvent(
      JSON.stringify({
        type: "turn.done",
        event_id: "said-before-reload",
        turn: { id: "turn-before-reload", role: "user", transcript: "Do it yourself" },
      }),
    );
    first.close();

    const recovered = createController();
    await recovered.observeLifecycle(null);
    await recovered.ingestProviderEvent(providerStarted("startup-recovered"));
    await recovered.ingestProviderEvent(personSpeaking("delegate across reload"));
    await recovered.ingestProviderEvent(delegation("delegation-after-reload"));

    const call = syncRequests.at(-1)?.entries?.find((entry) => entry.kind === "delegation_call");
    expect(call?.text).toContain("user: Do it yourself");
    expect(contextReads).toBeGreaterThan(0);
    await recovered.stop();
  });

  test("coalesces duplicate peer failures and retries with capped backoff until one replacement succeeds", async () => {
    const browser = rotatingBrowserFixture();
    const timers = timerFixture();
    let current = mode();
    let negotiationCalls = 0;
    let activationCalls = 0;
    let uuid = 100;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      remoteAudio: browser.remoteAudio,
      randomUUID: () => `20000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      connectionRotationIntervalMs: 900,
      reconnectBackoffMs: [10, 20],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          negotiationCalls += 1;
          if (negotiationCalls === 2) {
            throw new OpenGeniApiError(
              502,
              JSON.stringify({
                error: { message: "temporary negotiation failure", retryable: true },
              }),
            );
          }
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: `30000000-0000-4000-8000-${String(negotiationCalls).padStart(12, "0")}`,
            connectionEpoch: request.rotate ? current.connectionEpoch + 1 : current.connectionEpoch,
            startupFenceSequence: 0,
            modeVersion: current.version,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async (
          _workspaceId,
          _sessionId,
          _realtimeId,
          _connectionId,
          request,
        ) => {
          activationCalls += 1;
          const rotated = request.connectionEpoch !== current.connectionEpoch;
          current = mode({
            ...current,
            version: current.version + (rotated ? 1 : 0),
            connectionEpoch: request.connectionEpoch,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({
          mode: mode({
            ...current,
            state: "ended",
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          }),
          replay: false,
        }),
      },
    });

    await controller.start();
    browser.peers[0]!.setState("failed");
    browser.peers[0]!.setState("failed");
    expect(timers.timeoutDelays().filter((delay) => delay === 10)).toHaveLength(1);
    timers.runTimeout(10);
    await eventually(() => negotiationCalls === 2, "first reconnect was not attempted");
    await eventually(() => timers.timeoutDelays().includes(20), "bounded retry was not scheduled");
    expect(browser.calls).not.toContain("peer.0.close");
    expect(controller.snapshot()).toMatchObject({ status: "recovering", reconnectAttempt: 1 });

    timers.runTimeout(20);
    await eventually(
      () =>
        controller.snapshot().status === "active" &&
        controller.snapshot().connectionGeneration === 3,
      "second reconnect did not recover",
    );
    expect(negotiationCalls).toBe(3);
    expect(activationCalls).toBe(2);
    expect(browser.getUserMediaCalls()).toBe(1);
    expect(browser.calls).toContain("peer.0.close");
    expect(controller.snapshot()).toMatchObject({
      reconnectAttempt: 0,
      mode: { connectionEpoch: 2 },
    });
    await controller.stop();
  });

  test("reacquires a lost microphone and retains the old generation until replacement activation", async () => {
    const browser = rotatingBrowserFixture();
    const timers = timerFixture();
    let current = mode();
    let negotiationCalls = 0;
    let activationCalls = 0;
    let releaseReplacement!: () => void;
    const replacementReady = new Promise<void>((resolve) => {
      releaseReplacement = resolve;
    });
    let uuid = 300;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      remoteAudio: browser.remoteAudio,
      randomUUID: () => `60000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      connectionRotationIntervalMs: 900,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            ...current,
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          negotiationCalls += 1;
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: `61000000-0000-4000-8000-${String(negotiationCalls).padStart(12, "0")}`,
            connectionEpoch: request.rotate ? current.connectionEpoch + 1 : current.connectionEpoch,
            startupFenceSequence: 0,
            modeVersion: current.version,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async (
          _workspaceId,
          _sessionId,
          _realtimeId,
          _connectionId,
          request,
        ) => {
          activationCalls += 1;
          if (activationCalls === 2) await replacementReady;
          const rotated = request.connectionEpoch !== current.connectionEpoch;
          current = mode({
            ...current,
            version: current.version + (rotated ? 1 : 0),
            connectionEpoch: request.connectionEpoch,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({
          mode: mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          }),
          replay: false,
        }),
      },
    });

    await controller.start();
    browser.endTrack(0);
    expect(controller.snapshot()).toMatchObject({
      status: "recovering",
      microphone: "track_ended",
      diagnostic: { kind: "device_failure", recoverable: true },
    });
    expect(timers.timeoutDelays()).toContain(0);
    timers.runTimeout(0);
    await eventually(() => activationCalls === 2, "device recovery did not reach activation");
    expect(browser.getUserMediaCalls()).toBe(2);
    expect(browser.calls).not.toContain("peer.0.close");
    expect(browser.calls.filter((call) => call === "track.0.stop")).toHaveLength(1);

    releaseReplacement();
    await eventually(
      () =>
        controller.snapshot().status === "active" &&
        controller.snapshot().connectionGeneration === 2,
      "device recovery did not promote the healthy microphone",
    );
    expect(controller.snapshot()).toMatchObject({
      microphone: "active",
      mode: { version: 2, connectionEpoch: 2 },
    });
    expect(browser.calls).toContain("peer.0.close");
    await controller.stop();
    expect(browser.calls.filter((call) => call === "track.0.stop")).toHaveLength(1);
    expect(browser.calls.filter((call) => call === "track.1.stop")).toHaveLength(1);
  });

  test("a terminal 409 fences duplicate callbacks and leaves the owned mode stoppable", async () => {
    const browser = rotatingBrowserFixture();
    const timers = timerFixture();
    let current = mode();
    let negotiationCalls = 0;
    let uuid = 400;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      remoteAudio: browser.remoteAudio,
      randomUUID: () => `70000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      connectionRotationIntervalMs: 900,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            ...current,
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          negotiationCalls += 1;
          if (negotiationCalls === 2) {
            throw new OpenGeniApiError(
              409,
              JSON.stringify({
                error: {
                  code: "REALTIME_CONNECTION_TERMINAL",
                  message: "Realtime connection cannot be replaced",
                  retryable: false,
                },
              }),
            );
          }
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: "71000000-0000-4000-8000-000000000001",
            connectionEpoch: request.expectedConnectionEpoch,
            startupFenceSequence: 0,
            modeVersion: current.version,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => {
          current = mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          });
          return { mode: current, replay: false };
        },
      },
    });

    await controller.start();
    browser.peers[0]!.setState("failed");
    timers.runTimeout(10);
    await eventually(
      () => controller.snapshot().status === "error",
      "terminal 409 was not exposed",
    );
    expect(controller.snapshot()).toMatchObject({
      mode: { state: "active", connectionEpoch: 1 },
      diagnostic: { kind: "negotiation_failure", recoverable: false },
    });
    expect(browser.calls).not.toContain("peer.0.close");
    expect(timers.timeoutDelays()).toEqual([]);

    browser.peers[0]!.setState("failed");
    await Promise.resolve();
    expect(negotiationCalls).toBe(2);
    expect(timers.timeoutDelays()).toEqual([]);
    await expect(controller.retry()).rejects.toThrow("recovery is terminal");
    await controller.observeLifecycle({
      state: "active",
      realtimeId: current.id,
      operationId: current.operationId,
      model: current.model,
      version: current.version,
      connectionEpoch: current.connectionEpoch,
      leaseExpiresAt: current.leaseExpiresAt,
    });
    expect(negotiationCalls).toBe(2);

    await controller.stop();
    expect(controller.snapshot().status).toBe("idle");
    expect(browser.calls).toEqual(
      expect.arrayContaining(["peer.0.close", "track.0.stop", "events.0.close"]),
    );
  });

  function refusalController(options: {
    heartbeatStop?: boolean | SessionRealtimeStopInstruction;
    beginRefusal?: Error;
    negotiateRefusal?: boolean;
    negotiateTerminal?: boolean;
    negotiateIncompatible?: boolean;
    /** Every connection after the first is refused for what it says. */
    replacementRefused?: { retryable: boolean };
    beginConflict?: boolean;
  }) {
    const browser = rotatingBrowserFixture();
    const timers = timerFixture();
    let current = mode();
    const ends: string[] = [];
    let negotiations = 0;
    let uuid = 500;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      remoteAudio: browser.remoteAudio,
      randomUUID: () => `72000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          if (options.beginRefusal) throw options.beginRefusal;
          if (options.beginConflict) {
            throw new OpenGeniApiError(
              409,
              JSON.stringify({
                error: {
                  code: "conflict",
                  message:
                    "Voice is already on for this session in another tab or window. End it there, or try again in a minute.",
                  retryable: false,
                  details: { reason: "realtime_active" },
                },
              }),
            );
          }
          current = mode({
            ...current,
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          negotiations += 1;
          if (options.replacementRefused && negotiations > 1) {
            throw new OpenGeniApiError(
              422,
              JSON.stringify({
                error: {
                  status: 422,
                  code: "validation_failed",
                  message: "Voice calls don't work in this chat right now.",
                  retryable: options.replacementRefused.retryable,
                  details: { reason: "invalid_request" },
                },
              }),
            );
          }
          if (options.negotiateIncompatible) {
            throw new OpenGeniApiError(
              422,
              JSON.stringify({
                error: {
                  status: 422,
                  code: "validation_failed",
                  message: "Connected Codex subscription is not compatible with realtime V3",
                  retryable: false,
                  details: { reason: "incompatible" },
                },
              }),
            );
          }
          if (options.negotiateTerminal) {
            throw new OpenGeniApiError(
              409,
              JSON.stringify({
                error: {
                  code: "GATEWAY_REALTIME_CREDENTIAL_UNAVAILABLE",
                  message: "Opengeni voice is temporarily unavailable. Try another voice model.",
                  retryable: false,
                },
              }),
            );
          }
          if (options.negotiateRefusal) {
            throw new OpenGeniApiError(
              402,
              JSON.stringify({
                code: "insufficient_credits",
                message: "Live voice needs credits. Add credits to continue.",
              }),
            );
          }
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: "73000000-0000-4000-8000-000000000001",
            connectionEpoch: request.expectedConnectionEpoch,
            startupFenceSequence: 0,
            modeVersion: current.version,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        heartbeatSessionRealtime: async () =>
          options.heartbeatStop
            ? {
                mode: current,
                replay: false,
                stop:
                  options.heartbeatStop === true
                    ? {
                        code: "insufficient_credits",
                        message: "Live voice needs credits. Add credits to continue.",
                      }
                    : options.heartbeatStop,
              }
            : { mode: current, replay: false },
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async (_workspaceId, _sessionId, _realtimeId, request) => {
          ends.push(request.reason);
          current = mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          });
          return { mode: current, replay: false };
        },
      },
    });
    return { controller, browser, ends, timers };
  }

  test("a heartbeat stop instruction ends the call gracefully with a credit refusal", async () => {
    const { controller, browser, ends } = refusalController({ heartbeatStop: true });
    await controller.start();
    expect(controller.snapshot().status).toBe("active");
    await controller.heartbeat();
    expect(ends).toEqual(["user_stop"]);
    expect(controller.snapshot()).toMatchObject({
      status: "error",
      mode: null,
      error: "Live voice needs credits. Add credits to continue.",
      refusal: { code: "insufficient_credits" },
      failureCode: "insufficient_credits",
      diagnostic: { kind: "terminal_stop", recoverable: false },
    });
    expect(browser.calls).toEqual(expect.arrayContaining(["peer.0.close", "track.0.stop"]));
  });

  test("a definitive failure before any connection ends the mode with the server's message", async () => {
    const { controller, ends } = refusalController({ negotiateTerminal: true });
    await expect(controller.start()).rejects.toThrow();
    expect(ends).toEqual(["user_stop"]);
    expect(controller.snapshot()).toMatchObject({
      status: "error",
      mode: null,
      refusal: null,
      // An error code outside the shared reasons, and no details: uncoded.
      failureCode: null,
      error: "Opengeni voice is temporarily unavailable. Try another voice model.",
    });
    // The server's later end projection must not wipe the explanation.
    await controller.observeLifecycle(null);
    expect(controller.snapshot().error).toBe(
      "Opengeni voice is temporarily unavailable. Try another voice model.",
    );
    // Nor may the ended lifecycle event for the mode that failed to start.
    await controller.observeLifecycle({
      state: "ended",
      realtimeId: "abababab-abab-4bab-8bab-abababababab",
      operationId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
      version: 2,
      connectionEpoch: 1,
      reason: "user_stop",
    });
    expect(controller.snapshot()).toMatchObject({
      status: "error",
      error: "Opengeni voice is temporarily unavailable. Try another voice model.",
    });
  });

  test("a credit refusal at negotiation ends the owned mode instead of retrying", async () => {
    const { controller, ends } = refusalController({ negotiateRefusal: true });
    await controller.start();
    expect(ends).toEqual(["user_stop"]);
    expect(controller.snapshot()).toMatchObject({
      status: "error",
      mode: null,
      refusal: { code: "insufficient_credits" },
      failureCode: "insufficient_credits",
      error: "Live voice needs credits. Add credits to continue.",
    });
  });

  test("a subscription that can't do voice ends the call with its coded reason", async () => {
    const { controller, ends } = refusalController({ negotiateIncompatible: true });
    const rejection = await controller.start().then(
      () => null,
      (error: unknown) => error,
    );
    expect(codexRealtimeFailureCode(rejection)).toBe("incompatible");
    expect(ends).toEqual(["user_stop"]);
    expect(controller.snapshot()).toMatchObject({
      status: "error",
      mode: null,
      failureCode: "incompatible",
      // The server's text stays for logs.
      error: "Connected Codex subscription is not compatible with realtime V3.",
    });
  });

  // The server says retryable, for older SDKs; the reason alone decides here.
  test.each([true, false])(
    "a lost call whose new connection is refused for what it says ends at once (retryable: %p)",
    async (retryable) => {
      const { controller, ends, browser, timers } = refusalController({
        replacementRefused: { retryable },
      });
      await controller.start();
      browser.peers[0]!.setState("failed");
      timers.runTimeout(10);
      await eventually(() => controller.snapshot().status === "error", "the call went on");
      expect(controller.snapshot()).toMatchObject({
        status: "error",
        mode: null,
        failureCode: "invalid_request",
      });
      // The server hears it in the background.
      await eventually(() => ends.length > 0, "the server was never told");
      expect(ends).toEqual(["user_stop"]);
      expect(browser.calls).toContain("track.0.stop");
      // No further reconnect (10 ms here) is planned.
      expect(timers.timeoutDelays()).not.toContain(10);
    },
  );

  test("a used-up allowance keeps its code, scope and reset on every try", async () => {
    const resetsAt = "2027-01-01T00:00:00.000Z";
    const message = "The member usage allowance is exhausted.";
    const refused = new OpenGeniAllowanceExhaustedError(
      402,
      JSON.stringify({ code: "allowance_exhausted", message, scope: "member", resetsAt }),
    );
    expect(codexRealtimeFailureCode(refused)).toBe("allowance_exhausted");
    const expected = {
      status: "error",
      mode: null,
      error: message,
      failureCode: "allowance_exhausted",
      refusal: { code: "allowance_exhausted", message, scope: "member", resetsAt },
    };
    // First the running call is ended, then the next try is refused at once.
    const options: Parameters<typeof refusalController>[0] = {
      heartbeatStop: { code: "allowance_exhausted", message, scope: "member", resetsAt },
    };
    const { controller } = refusalController(options);
    await controller.start();
    await controller.heartbeat();
    expect(controller.snapshot()).toMatchObject(expected);
    options.beginRefusal = refused;
    await controller.start();
    expect(controller.snapshot()).toMatchObject(expected);
  });

  test("a refused start records the session's coded reason, and the next start clears it", async () => {
    const options = { beginConflict: true };
    const { controller } = refusalController(options);
    await expect(controller.start()).rejects.toThrow();
    expect(controller.snapshot()).toMatchObject({
      status: "error",
      failureCode: "realtime_active",
    });
    options.beginConflict = false;
    await controller.start();
    expect(controller.snapshot()).toMatchObject({ status: "active", failureCode: null });
  });

  test("codexRealtimeFailureCode reads refusal codes and known reasons only", () => {
    const apiError = (body: unknown) => new OpenGeniApiError(409, JSON.stringify(body));
    expect(
      codexRealtimeFailureCode(
        apiError({ error: { code: "realtime_voice_unavailable", message: "x" } }),
      ),
    ).toBe("realtime_voice_unavailable");
    expect(
      codexRealtimeFailureCode(
        apiError({
          error: { code: "conflict", message: "x", details: { reason: "rate_limited" } },
        }),
      ),
    ).toBe("rate_limited");
    expect(
      codexRealtimeFailureCode(
        apiError({ error: { code: "conflict", message: "x", details: { reason: "new_reason" } } }),
      ),
    ).toBeNull();
    expect(codexRealtimeFailureCode(new Error("plain"))).toBeNull();
    expect(codexRealtimeFailureCode("incompatible")).toBeNull();
  });

  test("stop during replacement negotiation fences a late answer and leaves no reconnect timers", async () => {
    const browser = rotatingBrowserFixture();
    const timers = timerFixture();
    let current = mode();
    let negotiationCalls = 0;
    let activationCalls = 0;
    let releaseLateAnswer!: (answer: CodexRealtimeWebrtcResponse) => void;
    const lateAnswer = new Promise<CodexRealtimeWebrtcResponse>((resolve) => {
      releaseLateAnswer = resolve;
    });
    let uuid = 200;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      remoteAudio: browser.remoteAudio,
      randomUUID: () => `40000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      connectionRotationIntervalMs: 900,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
          negotiationCalls += 1;
          if (negotiationCalls === 2) return await lateAnswer;
          return {
            sdp: ANSWER,
            version: "v3",
            model: "gpt-live-1-boulder-alpha",
            connectionId: "50000000-0000-4000-8000-000000000001",
            connectionEpoch: request.expectedConnectionEpoch,
            startupFenceSequence: 0,
            modeVersion: current.version,
            replay: false,
          };
        },
        activateCodexRealtimeConnection: async (
          _workspaceId,
          _sessionId,
          _realtimeId,
          _connectionId,
          request,
        ) => {
          activationCalls += 1;
          current = mode({ ...current, connectionEpoch: request.connectionEpoch });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({
          mode: mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          }),
          replay: false,
        }),
      },
    });

    await controller.start();
    timers.runTimeout(900);
    timers.runTimeout(0);
    await eventually(() => negotiationCalls === 2, "replacement negotiation did not start");
    const stopping = controller.stop();
    releaseLateAnswer({
      sdp: ANSWER,
      version: "v3",
      model: "gpt-live-1-boulder-alpha",
      connectionId: "50000000-0000-4000-8000-000000000002",
      connectionEpoch: 2,
      startupFenceSequence: 0,
      modeVersion: current.version,
      replay: false,
    });
    await stopping;
    expect(activationCalls).toBe(1);
    expect(controller.snapshot().status).toBe("idle");
    expect(timers.timeoutDelays()).toEqual([]);
    expect(browser.calls).toEqual(
      expect.arrayContaining(["peer.0.close", "peer.1.close", "track.0.stop"]),
    );
  });

  test("persists an event emitted synchronously by setRemoteDescription exactly once", async () => {
    const payload = JSON.stringify({
      type: "turn.done",
      event_id: "early-transcript-1",
      turn: {
        id: "early-turn-1",
        role: "user",
        transcript: "captured before transport return",
      },
    });
    let browser!: ReturnType<typeof browserFixture>;
    browser = browserFixture({
      onSetRemoteDescription: () => dispatchProviderMessage(browser.events, payload),
    });
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    let current = mode();
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: uuidSource(),
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      ...noIntervals(),
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        negotiateCodexRealtimeWebrtc: async () => ({
          sdp: ANSWER,
          version: "v3",
          model: "gpt-live-1-boulder-alpha",
          connectionId: CONNECTION_ID,
          connectionEpoch: 1,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        }),
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended", endReason: "user_stop" }),
          replay: false,
        }),
      },
    });

    await controller.start();
    await controller.flush();

    expect(requests.flatMap((request) => request.entries ?? [])).toEqual([
      expect.objectContaining({
        kind: "user_transcript",
        providerEventId: "early-transcript-1",
        text: "captured before transport return",
      }),
    ]);
    await controller.stop();
  });

  test("ends a call whose microphone prompt never resolves and says how to retry", async () => {
    const timers = timerFixture();
    let current = mode();
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: uuidSource(),
      negotiationTimeoutMs: 20,
      reconnectBackoffMs: [10],
      getUserMedia: async () => await new Promise<MediaStream>(() => undefined),
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("provider negotiation must not start without a microphone");
        },
        activateCodexRealtimeConnection: async () => {
          throw new Error("activation must not start without a microphone");
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({
          mode: mode({
            ...current,
            state: "ended",
            version: current.version + 1,
            endedAt: "2026-07-29T07:01:00.000Z",
            endReason: "user_stop",
          }),
          replay: false,
        }),
      },
    });

    const starting = controller.start();
    await eventually(() => timers.timeoutDelays().includes(20), "startup timeout was not armed");
    timers.runTimeout(20);
    await expect(starting).rejects.toThrow(
      "Microphone did not become available before voice startup timed out",
    );
    // No conversation started: the empty call ends instead of waiting on a
    // "reconnecting" spinner, and the user learns what to do.
    expect(controller.snapshot()).toMatchObject({
      status: "error",
      mode: null,
      reconnectAttempt: 0,
      diagnostic: { kind: "terminal_stop", recoverable: false },
      error:
        "Microphone access wasn't granted in time. Allow it when your browser asks, then try again.",
    });
    expect(timers.timeoutDelays()).not.toContain(10);
    await controller.stop();
  });

  test("an earlier call's end does not re-begin a call waiting on the microphone prompt", async () => {
    let current = mode();
    let begins = 0;
    let micRequested = false;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: uuidSource(),
      ...timerFixture(),
      getUserMedia: async () => {
        micRequested = true;
        return await new Promise<MediaStream>(() => undefined);
      },
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          begins += 1;
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
            version: current.version + (begins > 1 ? 1 : 0),
          });
          return { mode: current, replay: begins > 1 };
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("provider negotiation must not start without a microphone");
        },
        activateCodexRealtimeConnection: async () => {
          throw new Error("activation must not start without a microphone");
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => {
          current = mode({ ...current, state: "ended", version: current.version + 1 });
          return { mode: current, replay: false };
        },
      },
    });

    void controller.start().catch(() => undefined);
    await eventually(() => micRequested, "microphone was not requested");
    // The session's events still project the previous call's end.
    await controller.observeLifecycle({
      state: "ended",
      realtimeId: "abababab-abab-4bab-8bab-abababababab",
      operationId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
      version: 2,
      connectionEpoch: 1,
      reason: "user_stop",
    });
    expect(begins).toBe(1);
    expect(controller.snapshot()).toMatchObject({ status: "starting", error: null });
    await controller.stop();
  });

  test("an earlier call whose lease ran out does not fail a call that is starting", async () => {
    let current = mode();
    let micRequested = false;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      now: () => new Date("2026-07-29T07:05:00.000Z"),
      randomUUID: uuidSource(),
      ...timerFixture(),
      getUserMedia: async () => {
        micRequested = true;
        return await new Promise<MediaStream>(() => undefined);
      },
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("provider negotiation must not start without a microphone");
        },
        activateCodexRealtimeConnection: async () => {
          throw new Error("activation must not start without a microphone");
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => {
          current = mode({ ...current, state: "ended", version: current.version + 1 });
          return { mode: current, replay: false };
        },
      },
    });

    void controller.start().catch(() => undefined);
    await eventually(() => micRequested, "microphone was not requested");
    // The session's events still project an earlier call as active: it was
    // abandoned, and its lease ran out before the server recorded its end.
    await controller.observeLifecycle({
      state: "active",
      realtimeId: "abababab-abab-4bab-8bab-abababababab",
      operationId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd",
      model: "gpt-live-1-boulder-alpha",
      version: 1,
      connectionEpoch: 1,
      leaseExpiresAt: "2026-07-29T07:00:30.000Z",
    });
    expect(controller.snapshot()).toMatchObject({ status: "starting", error: null });
    await controller.stop();
  });

  for (const [shape, denial] of [
    ["a browser", () => new DOMException("Permission denied", "NotAllowedError")],
    // React Native WebRTC rejects with a plain MediaStreamError object, not an Error.
    ["a React Native", () => ({ name: "SecurityError", message: "Permission denied." })],
  ] as const)
    test(`ends a call when ${shape} microphone permission is denied before it connects`, async () => {
      let current = mode();
      const ends: string[] = [];
      const controller = createCodexRealtimeController({
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        storage: storageFixture(),
        randomUUID: uuidSource(),
        ...timerFixture(),
        getUserMedia: async () => {
          throw denial();
        },
        client: {
          beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
            current = mode({
              operationId: request.operationId,
              browserInstanceId: request.browserInstanceId,
            });
            return { mode: current, replay: false };
          },
          negotiateCodexRealtimeWebrtc: async () => {
            throw new Error("provider negotiation must not start without a microphone");
          },
          activateCodexRealtimeConnection: async () => {
            throw new Error("activation must not start without a microphone");
          },
          heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
          syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
          endSessionRealtime: async (_workspaceId, _sessionId, _realtimeId, request) => {
            ends.push(request.reason);
            current = mode({ ...current, state: "ended", version: current.version + 1 });
            return { mode: current, replay: false };
          },
        },
      });

      await expect(controller.start()).rejects.toThrow();
      expect(ends).toEqual(["user_stop"]);
      expect(controller.snapshot()).toMatchObject({
        status: "error",
        mode: null,
        // The code survives the stop that released the microphone.
        microphone: "permission_denied",
        error: "Microphone access is blocked. Allow it in site settings, then try again.",
      });
    });

  test("acquires the microphone while begin is in flight and releases it when begin is refused", async () => {
    const stopped: string[] = [];
    let resolveBegin: (() => void) | null = null;
    let getUserMediaCalls = 0;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: uuidSource(),
      ...timerFixture(),
      getUserMedia: async () => {
        getUserMediaCalls += 1;
        const track = {
          kind: "audio",
          enabled: true,
          readyState: "live",
          stop: () => stopped.push("track"),
        } as unknown as MediaStreamTrack;
        return {
          getAudioTracks: () => [track],
          getTracks: () => [track],
        } as unknown as MediaStream;
      },
      client: {
        beginSessionRealtime: async () => {
          await new Promise<void>((resolve) => {
            resolveBegin = resolve;
          });
          throw new Error("Voice is unavailable for this session");
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("negotiation must not start after a refused begin");
        },
        activateCodexRealtimeConnection: async () => {
          throw new Error("activation must not start after a refused begin");
        },
        heartbeatSessionRealtime: async () => ({ mode: mode(), replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({ mode: mode({ state: "ended" }), replay: false }),
      },
    });

    const starting = controller.start();
    await Promise.resolve();
    await Promise.resolve();
    // The permission prompt overlaps the begin request instead of following it.
    expect(getUserMediaCalls).toBe(1);
    expect(resolveBegin).not.toBeNull();
    resolveBegin!();
    await expect(starting).rejects.toThrow("Voice is unavailable for this session");
    expect(stopped).toEqual(["track"]);
    expect(controller.snapshot()).toMatchObject({
      status: "error",
      microphone: "inactive",
      error: "Voice is unavailable for this session",
    });
  });

  test("aborts a data channel that misses the 20-second open deadline and fences late open", async () => {
    const browser = browserFixture({ initialEventsReadyState: "connecting" });
    const timers = timerFixture();
    let current = mode();
    let activationCalls = 0;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: uuidSource(),
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        negotiateCodexRealtimeWebrtc: async () => ({
          sdp: ANSWER,
          version: "v3",
          model: "gpt-live-1-boulder-alpha",
          connectionId: CONNECTION_ID,
          connectionEpoch: 1,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        }),
        activateCodexRealtimeConnection: async () => {
          activationCalls += 1;
          return { mode: current, replay: false };
        },
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended", endReason: "user_stop" }),
          replay: false,
        }),
      },
    });

    const starting = controller.start();
    await eventually(
      () => timers.timeoutDelays().includes(20_000),
      "negotiation deadline was not installed",
    );
    await eventually(
      () => browser.calls.includes("setRemoteDescription:answer"),
      "data channel did not reach the open wait",
    );
    timers.runTimeout(20_000);
    await expect(starting).rejects.toThrow("did not open within 20 seconds");
    browser.openEvents();
    await Promise.resolve();

    expect(activationCalls).toBe(0);
    expect(controller.snapshot()).toMatchObject({
      status: "recovering",
      diagnostic: { kind: "reconnect", recoverable: true },
    });
    expect(browser.calls).toEqual(expect.arrayContaining(["events.close", "peer.close"]));
    await controller.stop();
    expect(timers.timeoutDelays()).toEqual([]);
  });

  test("turns early activation FIFO overflow into one fenced recovery without persistence", async () => {
    let browser!: ReturnType<typeof browserFixture>;
    browser = browserFixture({
      onSetRemoteDescription: () => {
        for (let index = 0; index < 257; index += 1) {
          dispatchProviderMessage(
            browser.events,
            JSON.stringify({
              type: "input_transcript.added",
              event_id: `early-${index}`,
              item: { id: `item-${index}`, text: `early-${index}` },
            }),
          );
        }
      },
    });
    const timers = timerFixture();
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    let current = mode();
    let activationCalls = 0;
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: uuidSource(),
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        negotiateCodexRealtimeWebrtc: async () => ({
          sdp: ANSWER,
          version: "v3",
          model: "gpt-live-1-boulder-alpha",
          connectionId: CONNECTION_ID,
          connectionEpoch: 1,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        }),
        activateCodexRealtimeConnection: async () => {
          activationCalls += 1;
          return { mode: current, replay: false };
        },
        syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended", endReason: "user_stop" }),
          replay: false,
        }),
      },
    });

    await expect(controller.start()).rejects.toThrow(
      "activation event buffer exceeded its hard limit",
    );

    expect(activationCalls).toBe(0);
    expect(requests).toEqual([]);
    expect(controller.snapshot()).toMatchObject({
      status: "recovering",
      diagnostic: { kind: "reconnect", recoverable: true },
    });
    await controller.stop();
  });

  test("fences bridge metadata overflow during early handoff and schedules recovery", async () => {
    const encoder = new TextEncoder();
    const emptyPayloads = Array.from({ length: 128 }, (_, index) =>
      JSON.stringify({
        type: "turn.done",
        event_id: `handoff-${index}`,
        turn: {
          id: `turn-${index}`,
          role: "user",
          transcript: "",
        },
      }),
    );
    const emptyBytes = emptyPayloads.reduce(
      (total, payload) => total + encoder.encode(payload).byteLength,
      0,
    );
    const textBudget = CODEX_REALTIME_V3_PENDING_MAX_BYTES - emptyBytes;
    const textBytes = Math.floor(textBudget / emptyPayloads.length);
    const remainder = textBudget % emptyPayloads.length;
    const payloads = emptyPayloads.map((_payload, index) =>
      JSON.stringify({
        type: "turn.done",
        event_id: `handoff-${index}`,
        turn: {
          id: `turn-${index}`,
          role: "user",
          transcript: "x".repeat(textBytes + (index < remainder ? 1 : 0)),
        },
      }),
    );
    expect(payloads.reduce((total, payload) => total + encoder.encode(payload).byteLength, 0)).toBe(
      CODEX_REALTIME_V3_PENDING_MAX_BYTES,
    );

    let browser!: ReturnType<typeof browserFixture>;
    browser = browserFixture({
      onSetRemoteDescription: () => {
        for (const payload of payloads) dispatchProviderMessage(browser.events, payload);
      },
    });
    const timers = timerFixture();
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    let uuid = 0;
    let current = mode();
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: () => `61000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        negotiateCodexRealtimeWebrtc: async () => ({
          sdp: ANSWER,
          version: "v3",
          model: "gpt-live-1-boulder-alpha",
          connectionId: CONNECTION_ID,
          connectionEpoch: 1,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        }),
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended", endReason: "user_stop" }),
          replay: false,
        }),
      },
    });

    await expect(controller.start()).rejects.toThrow(
      "durable event buffer exceeded its hard limit",
    );
    expect(requests).toEqual([]);
    expect(controller.snapshot()).toMatchObject({
      status: "recovering",
      diagnostic: { kind: "reconnect", recoverable: true },
    });
    // The next try, and the end of a call that stays without a session.
    expect(timers.timeoutDelays()).toEqual([10, 180_000]);
    await controller.stop();
  });

  test("invalidates stale owner proof when a delegation replay journal write fails", async () => {
    const browser = browserFixture();
    const timers = timerFixture();
    const storage = storageFixture();
    const originalSetItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (value.includes('"delegationReplay"')) {
        throw new Error("session storage quota exceeded");
      }
      return originalSetItem(key, value);
    };
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    let uuid = 0;
    let current = mode();
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage,
      randomUUID: () => `62000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        negotiateCodexRealtimeWebrtc: async () => ({
          sdp: ANSWER,
          version: "v3",
          model: "gpt-live-1-boulder-alpha",
          connectionId: CONNECTION_ID,
          connectionEpoch: 1,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        }),
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended", endReason: "user_stop" }),
          replay: false,
        }),
      },
    });

    await controller.start();
    await controller.ingestProviderEvent(personSpeaking());
    await controller.ingestProviderEvent(
      JSON.stringify({
        type: "delegation.created",
        event_id: "journal-write-failure-event",
        item: {
          id: "journal-write-failure",
          type: "delegation",
          target: "client",
          content: [{ type: "input_text", text: "delegate once" }],
        },
      }),
    );

    expect(requests).toEqual([]);
    expect(storage.values.size).toBe(0);
    expect(controller.snapshot()).toMatchObject({
      status: "recovering",
      bridge: { fatal: { code: "replay_journal_failed" }, pendingInbound: 0 },
    });
    // The next try, and the end of a call that stays without a session.
    expect(timers.timeoutDelays()).toEqual([0, 180_000]);
    await controller.stop();
  });

  test("closes an active bridge generation on hard pending overflow without a durable row", async () => {
    const browser = browserFixture();
    const timers = timerFixture();
    const requests: SyncSessionRealtimeLedgerRequest[] = [];
    let uuid = 0;
    let current = mode();
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: () => `60000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
          current = mode({
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        negotiateCodexRealtimeWebrtc: async () => ({
          sdp: ANSWER,
          version: "v3",
          model: "gpt-live-1-boulder-alpha",
          connectionId: CONNECTION_ID,
          connectionEpoch: 1,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        }),
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
          requests.push(request);
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended", endReason: "user_stop" }),
          replay: false,
        }),
      },
    });

    await controller.start();
    for (let index = 0; index < 257; index += 1) {
      dispatchProviderMessage(
        browser.events,
        JSON.stringify({
          type: "turn.done",
          event_id: `active-${index}`,
          turn: {
            id: `turn-${index}`,
            role: "user",
            transcript: `active-${index}`,
          },
        }),
      );
    }
    await Promise.resolve();

    expect(requests).toEqual([]);
    expect(controller.snapshot()).toMatchObject({
      status: "recovering",
      bridge: { fatal: { code: "pending_overflow" }, pendingInbound: 256 },
    });
    expect(browser.calls).toEqual(expect.arrayContaining(["events.close", "peer.close"]));
    await controller.stop();
  });
});

test("Azure rotation persists final speech before the replacement reads startup context", async () => {
  const browser = rotatingBrowserFixture();
  const timers = timerFixture();
  let current = mode({ model: "opengeni-azure/gpt-live-1" });
  const persisted: string[] = [];
  const startupSnapshots: string[][] = [];
  const emit = (index: number, value: unknown) =>
    browser.peers[index]!.events.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(value) }),
    );
  const controller = createCodexRealtimeController({
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    model: "opengeni-azure/gpt-live-1",
    storage: storageFixture(),
    getUserMedia: browser.getUserMedia,
    startTransport: createAzureLiveTransportStarter({
      createPeerConnection: browser.createPeerConnection,
      remoteAudio: browser.remoteAudio,
    }),
    connectionRotationIntervalMs: 900,
    reconnectBackoffMs: [10],
    ...timers,
    client: {
      beginSessionRealtime: async (_w, _s, request) => {
        current = mode({
          ...current,
          operationId: request.operationId,
          browserInstanceId: request.browserInstanceId,
        });
        return { mode: current, replay: false };
      },
      negotiateCodexRealtimeWebrtc: async (_w, _s, request) => {
        startupSnapshots.push([...persisted]);
        return {
          sdp: ANSWER,
          version: "v3",
          model: "opengeni-azure/gpt-live-1",
          connectionId: crypto.randomUUID(),
          connectionEpoch: current.connectionEpoch + (request.rotate ? 1 : 0),
          startupFenceSequence: persisted.length,
          modeVersion: current.version,
          replay: false,
        };
      },
      activateCodexRealtimeConnection: async (_w, _s, _r, _c, request) => {
        current = mode({
          ...current,
          version: current.version + 1,
          connectionEpoch: request.connectionEpoch,
        });
        return { mode: current, replay: false };
      },
      heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
      syncSessionRealtimeLedger: async (_w, _s, _r, request) => {
        for (const entry of request.entries ?? [])
          if (
            (entry.kind === "user_transcript" || entry.kind === "assistant_transcript") &&
            entry.text
          )
            persisted.push(entry.text);
        return { accepted: [], outbound: [] };
      },
      endSessionRealtime: async () => ({
        mode: mode({ ...current, state: "ended" }),
        replay: false,
      }),
    },
  });
  try {
    await controller.start();
    expect(startupSnapshots).toEqual([[]]);
    timers.runTimeout(900);
    timers.runTimeout(0);
    await eventually(
      () => browser.peers[0]!.sent.some((x) => JSON.parse(x).type === "session.close"),
      "close not requested",
    );
    expect(startupSnapshots).toHaveLength(1);
    emit(0, {
      type: "session.input_transcript.delta",
      delta: "Last user request",
      start_ms: 1,
      end_ms: 2,
    });
    emit(0, { type: "session.closed" });
    await eventually(
      () =>
        controller.snapshot().status === "active" &&
        controller.snapshot().connectionGeneration === 2,
      "rotation not active",
    );
    expect(startupSnapshots[1]).toEqual(["Last user request"]);
    const stop = controller.stop();
    emit(1, {
      type: "session.output_transcript.delta",
      delta: "Final response",
      start_ms: 3,
      end_ms: 4,
    });
    emit(1, { type: "session.closed" });
    await stop;
    expect(persisted).toEqual(["Last user request", "Final response"]);
    expect(controller.snapshot().status).toBe("idle");
  } finally {
    controller.close();
  }
});

test("each provider connection carries the host's current conversation language and voice settings", async () => {
  const browser = browserFixture();
  const timers = timerFixture();
  let language = "nb-NO";
  const languages: Array<string | undefined> = [];
  let voiceSettings: { voice?: string; turnEagerness?: "low" | "medium" | "high" } = {
    voice: "library-voice-id",
  };
  const voices: unknown[] = [];
  let current = mode({ model: "workspace-elevenlabs/eleven_realtime_v1_max" });
  const controller = createCodexRealtimeController({
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    model: "workspace-elevenlabs/eleven_realtime_v1_max",
    storage: storageFixture(),
    getUserMedia: async () => browser.media,
    getLanguage: () => language,
    getVoiceSettings: () => voiceSettings,
    startTransport: async (input) => {
      languages.push(input.language);
      voices.push(input.voiceSettings);
      throw new Error("transport unavailable in this test");
    },
    reconnectBackoffMs: [10],
    ...timers,
    client: {
      beginSessionRealtime: async (_w, _s, request) => {
        current = mode({
          ...current,
          operationId: request.operationId,
          browserInstanceId: request.browserInstanceId,
        });
        return { mode: current, replay: false };
      },
      negotiateCodexRealtimeWebrtc: async () => {
        throw new Error("WebSocket models do not negotiate WebRTC");
      },
      activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
      heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
      syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
      endSessionRealtime: async () => ({
        mode: mode({ ...current, state: "ended" }),
        replay: false,
      }),
    },
  });
  try {
    await controller.start().catch(() => undefined);
    await eventually(() => languages.length === 1, "transport not started");
    language = "sv";
    voiceSettings = { turnEagerness: "low" };
    timers.runTimeout(10);
    await eventually(() => languages.length === 2, "transport not retried");
    expect(languages).toEqual(["nb-NO", "sv"]);
    expect(voices).toEqual([{ voice: "library-voice-id" }, { turnEagerness: "low" }]);
  } finally {
    controller.close();
  }
});

describe("reply audio without a host audio element", () => {
  // A host that supplies no element must still hear the replies whose
  // transcript arrives: silence beside a transcript is the failure.
  function fakeAudioElements() {
    const elements: Array<{ srcObject: unknown; muted: boolean; plays: number }> = [];
    let rejectNext = 0;
    class FakeAudio {
      autoplay = false;
      muted = false;
      srcObject: unknown = null;
      plays = 0;
      constructor() {
        elements.push(this);
      }
      async play(): Promise<void> {
        this.plays += 1;
        if (rejectNext > 0) {
          rejectNext -= 1;
          throw new DOMException("play() needs a user gesture", "NotAllowedError");
        }
      }
      pause(): void {}
    }
    return { FakeAudio, elements, rejectNextPlay: () => (rejectNext += 1) };
  }

  function replyController(model: SessionRealtimeMode["model"]) {
    const browser = rotatingBrowserFixture();
    let current = mode({ model });
    let uuid = 900;
    const synced: SyncSessionRealtimeLedgerRequest[] = [];
    const options = {
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      storage: storageFixture(),
      randomUUID: () => `74000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
      createPeerConnection: browser.createPeerConnection,
      getUserMedia: browser.getUserMedia,
      ...timerFixture(),
      client: {
        beginSessionRealtime: async (
          _workspaceId: string,
          _sessionId: string,
          request: { operationId: string; browserInstanceId: string },
        ) => {
          current = mode({
            ...current,
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (
          _workspaceId: string,
          _sessionId: string,
          request: CodexRealtimeWebrtcRequest,
        ): Promise<CodexRealtimeWebrtcResponse> => ({
          sdp: ANSWER,
          version: "v3",
          model: model as CodexRealtimeWebrtcResponse["model"],
          connectionId: "75000000-0000-4000-8000-000000000001",
          connectionEpoch: request.expectedConnectionEpoch,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        }),
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async (
          _workspaceId: string,
          _sessionId: string,
          _realtimeId: string,
          request: SyncSessionRealtimeLedgerRequest,
        ) => {
          synced.push(request);
          return { accepted: [], outbound: [] };
        },
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended" }),
          replay: false,
        }),
      },
    };
    return { browser, options, synced };
  }

  async function speakReply(
    controller: ReturnType<typeof createCodexRealtimeController>,
    browser: ReturnType<typeof rotatingBrowserFixture>,
  ): Promise<void> {
    // A browser fires the provider's reply track while it applies the answer.
    browser.peers[0]!.dispatchRemoteTrack();
    await controller.ingestProviderEvent(
      JSON.stringify({ type: "session.started", session: { id: "provider-session" } }),
    );
    await controller.ingestProviderEvent(
      JSON.stringify({
        type: "turn.done",
        event_id: "reply-final",
        turn: { id: "reply", role: "assistant", transcript: "Loud and clear." },
      }),
    );
  }

  for (const model of ["gpt-live-1-boulder-alpha", "opengeni-azure/gpt-live-1"] as const) {
    test(`${model}: a reply with a transcript is also played`, async () => {
      const audio = fakeAudioElements();
      const previousAudio = globalThis.Audio;
      globalThis.Audio = audio.FakeAudio as unknown as typeof Audio;
      const { browser, options, synced } = replyController(model);
      const { createSessionRealtimeController } = await import("../src/realtime");
      const controller = createSessionRealtimeController({ ...options, model });
      try {
        await controller.start();
        expect(controller.snapshot().status).toBe("active");
        await speakReply(controller, browser);
        await eventually(() => controller.snapshot().audibleOutput === "audible", "no audio");

        expect(synced.flatMap((request) => request.entries ?? [])).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind: "assistant_transcript", text: "Loud and clear." }),
          ]),
        );
        expect(audio.elements).toHaveLength(1);
        expect(audio.elements[0]).toMatchObject({ muted: false, plays: 1 });
        expect(audio.elements[0]!.srcObject).not.toBeNull();
      } finally {
        controller.close();
        globalThis.Audio = previousAudio;
      }
    });
  }

  test("a blocked reply says so and plays once the person asks", async () => {
    const audio = fakeAudioElements();
    const previousAudio = globalThis.Audio;
    globalThis.Audio = audio.FakeAudio as unknown as typeof Audio;
    audio.rejectNextPlay();
    const { browser, options } = replyController("gpt-live-1-boulder-alpha");
    const controller = createCodexRealtimeController(options);
    try {
      await controller.start();
      await speakReply(controller, browser);
      await eventually(() => controller.snapshot().audibleOutput === "blocked", "not blocked");
      expect(controller.snapshot().diagnostic).toMatchObject({ kind: "autoplay_blocked" });

      expect(await controller.retryAudibleOutput()).toBe(true);
      expect(controller.snapshot().audibleOutput).toBe("audible");
      expect(audio.elements[0]).toMatchObject({ plays: 2 });
    } finally {
      controller.close();
      globalThis.Audio = previousAudio;
    }
  });

  // A connected call can still be silent on one side: the phone's microphone
  // hands WebRTC nothing but silence, or replies arrive and never play.
  function audioFlowController() {
    const { browser, options } = replyController("gpt-live-1-boulder-alpha");
    let clock = Date.parse("2026-07-29T07:00:00.000Z");
    const energy = { input: 0, output: 0 };
    const intervals = new Map<number, { callback: () => void; delay: number }>();
    let nextInterval = 1;
    const controller = createCodexRealtimeController({
      ...options,
      now: () => new Date(clock),
      setInterval: (callback: () => void, delay: number) => {
        intervals.set(nextInterval, { callback, delay });
        return nextInterval++;
      },
      clearInterval: (handle: unknown) => intervals.delete(Number(handle)),
      createPeerConnection: () => {
        const peer = browser.createPeerConnection();
        Object.defineProperty(peer, "getStats", {
          value: async () =>
            new Map<string, unknown>([
              ["source", { type: "media-source", kind: "audio", totalAudioEnergy: energy.input }],
              ["inbound", { type: "inbound-rtp", kind: "audio", totalAudioEnergy: energy.output }],
            ]),
        });
        return peer;
      },
    });
    const settle = async () => {
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
    };
    return {
      browser,
      controller,
      energy,
      intervalDelays: () => [...intervals.values()].map((timer) => timer.delay),
      async seconds(count: number, add: { input?: number; output?: number } = {}) {
        for (let index = 0; index < count; index += 1) {
          await settle();
          clock += 1_000;
          energy.input += add.input ?? 0;
          energy.output += add.output ?? 0;
          for (const timer of [...intervals.values()]) {
            if (timer.delay === 1_000) timer.callback();
          }
          await settle();
        }
      },
    };
  }

  test("a live call whose microphone hands over only silence says so, and clears once sound arrives", async () => {
    const call = audioFlowController();
    try {
      await call.controller.start();
      expect(call.controller.snapshot().status).toBe("active");
      await call.seconds(9);
      expect(call.controller.snapshot()).toMatchObject({
        status: "active",
        diagnostic: { kind: "no_input_audio", recoverable: true },
        error: expect.stringContaining("microphone isn't picking up any sound"),
      });

      await call.seconds(1, { input: 1e-3 });
      expect(call.controller.snapshot()).toMatchObject({
        status: "active",
        diagnostic: null,
        error: null,
      });
    } finally {
      call.controller.close();
    }
    // Closing the call stops reading its statistics.
    expect(call.intervalDelays()).not.toContain(1_000);
  });

  test("a muted microphone is never reported as silent", async () => {
    const call = audioFlowController();
    try {
      await call.controller.start();
      call.controller.setInputMuted(true);
      await call.seconds(20);
      expect(call.controller.snapshot().diagnostic?.kind).not.toBe("no_input_audio");
    } finally {
      call.controller.close();
    }
  });

  test("a reply that played no audio says so", async () => {
    const audio = fakeAudioElements();
    const previousAudio = globalThis.Audio;
    globalThis.Audio = audio.FakeAudio as unknown as typeof Audio;
    const call = audioFlowController();
    try {
      await call.controller.start();
      await call.seconds(1, { input: 1e-3 });
      await speakReply(call.controller, call.browser);
      await call.seconds(4, { input: 1e-3 });
      expect(call.controller.snapshot()).toMatchObject({
        status: "active",
        diagnostic: { kind: "output_silent", recoverable: true },
        error: expect.stringContaining("couldn't be played"),
      });

      await call.seconds(1, { input: 1e-3, output: 1e-3 });
      expect(call.controller.snapshot()).toMatchObject({ diagnostic: null, error: null });
    } finally {
      call.controller.close();
      globalThis.Audio = previousAudio;
    }
  });

  test("a reply that played is not flagged", async () => {
    const audio = fakeAudioElements();
    const previousAudio = globalThis.Audio;
    globalThis.Audio = audio.FakeAudio as unknown as typeof Audio;
    const call = audioFlowController();
    try {
      await call.controller.start();
      await call.seconds(2, { input: 1e-3, output: 2e-3 });
      await speakReply(call.controller, call.browser);
      await call.seconds(5, { input: 1e-3 });
      expect(call.controller.snapshot().diagnostic?.kind).not.toBe("output_silent");
      expect(call.controller.snapshot().error).toBeNull();
    } finally {
      call.controller.close();
      globalThis.Audio = previousAudio;
    }
  });
});

/**
 * One call whose ledger behaves like the server's: browser receipt and
 * provider delivery are recorded from sync requests, and every outbound row no
 * connection has delivered is returned.
 */
function quietRotationCall(
  options: {
    rotationMaxDeferralMs?: number;
    callRecording?: Parameters<typeof createCodexRealtimeController>[0]["callRecording"];
  } = {},
) {
  const browser = rotatingBrowserFixture();
  const timers = timerFixture();
  let clock = Date.parse("2026-07-29T07:00:00.000Z");
  let current = mode();
  let uuid = 300;
  const negotiations: CodexRealtimeWebrtcRequest[] = [];
  const syncRequests: SyncSessionRealtimeLedgerRequest[] = [];
  const rows: SyncSessionRealtimeLedgerResponse["outbound"] = [];
  const controller = createCodexRealtimeController({
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    storage: storageFixture(),
    remoteAudio: browser.remoteAudio,
    randomUUID: () => `31000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
    createPeerConnection: browser.createPeerConnection,
    getUserMedia: browser.getUserMedia,
    connectionRotationIntervalMs: 900,
    ...(options.rotationMaxDeferralMs === undefined
      ? {}
      : { connectionRotationMaxDeferralMs: options.rotationMaxDeferralMs }),
    ...(options.callRecording ? { callRecording: options.callRecording } : {}),
    now: () => new Date(clock),
    reconnectBackoffMs: [10, 20],
    ...timers,
    client: {
      beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
        current = mode({
          operationId: request.operationId,
          browserInstanceId: request.browserInstanceId,
        });
        return { mode: current, replay: false };
      },
      negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
        negotiations.push(request);
        const connectionEpoch = request.rotate
          ? current.connectionEpoch + 1
          : current.connectionEpoch;
        return {
          sdp: ANSWER,
          version: "v3",
          model: "gpt-live-1-boulder-alpha",
          connectionId: `32000000-0000-4000-8000-${String(connectionEpoch).padStart(12, "0")}`,
          connectionEpoch,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        };
      },
      activateCodexRealtimeConnection: async (
        _workspaceId,
        _sessionId,
        _realtimeId,
        _connectionId,
        request,
      ) => {
        const rotated = request.connectionEpoch !== current.connectionEpoch;
        current = mode({
          ...current,
          version: current.version + (rotated ? 1 : 0),
          connectionEpoch: request.connectionEpoch,
        });
        return { mode: current, replay: false };
      },
      heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
      syncSessionRealtimeLedger: async (_workspaceId, _sessionId, _realtimeId, request) => {
        syncRequests.push(request);
        const at = new Date(clock).toISOString();
        const clientAck = request.clientAckThroughSequence;
        for (const row of rows) {
          if (clientAck !== undefined && clientAck !== null && row.sequence <= clientAck) {
            row.clientAckedAt ??= at;
          }
        }
        for (const sequence of request.providerAckSequences ?? []) {
          const row = rows.find((candidate) => candidate.sequence === sequence);
          if (!row || row.clientAckedAt === null) throw new Error("REALTIME_ACK_INVALID");
          row.providerAckedAt ??= at;
        }
        return {
          accepted: [],
          outbound: rows.filter((row) => row.providerAckedAt === null).map((row) => ({ ...row })),
        };
      },
      endSessionRealtime: async () => ({
        mode: mode({ ...current, state: "ended", version: current.version + 1 }),
        replay: false,
      }),
    },
  });
  return {
    browser,
    timers,
    controller,
    negotiations,
    syncRequests,
    advance(ms: number) {
      clock += ms;
    },
    addUpdate(sequence: number, text: string) {
      rows.push({
        id: `33000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
        realtimeId: REALTIME_ID,
        operationId: `34000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
        connectionEpoch: current.connectionEpoch,
        sequence,
        direction: "provider_out",
        kind: "session_update",
        role: null,
        providerEventId: null,
        delegationItemId: null,
        sourceUpdateId: `35000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
        historyItemId: null,
        turnId: null,
        text,
        payload: { channel: "speakable" },
        clientAckedAt: null,
        providerAckedAt: null,
        createdAt: "2026-07-29T07:00:00.000Z",
        updatedAt: "2026-07-29T07:00:00.000Z",
      });
    },
    async rotated() {
      await eventually(
        () =>
          controller.snapshot().status === "active" &&
          controller.snapshot().connectionGeneration === 2,
        "rotation did not promote the replacement",
      );
    },
  };
}

const ASSISTANT_AUDIO = JSON.stringify({ type: "output_audio.delta", audio: "AAAA" });
const assistantTurnDone = (id: string) =>
  JSON.stringify({
    type: "turn.done",
    event_id: `provider-${id}`,
    turn: { id, role: "assistant", transcript: "a finished reply" },
  });

describe("call recording state", () => {
  test("the snapshot says the call records, then interrupted while uploads fail, and clears at the end", async () => {
    let failCompletes = false;
    let audioSink: {
      audio(chunk: { bytes: Uint8Array; startMs: number; durationMs: number }): void;
    } | null = null;
    const call = quietRotationCall({
      callRecording: {
        client: {
          createCallRecording: async (_workspaceId, _sessionId, _realtimeId, request) => ({
            recording: { id: request.recordingId, tracks: [] } as never,
            elapsedMilliseconds: request.startedMillisecondsAgo ?? 0,
            created: true,
          }),
          createRecordingUploads: async (_workspaceId, _recordingId, request) => ({
            uploads: request.chunks.map((chunk) => ({
              chunkNumber: chunk.chunkNumber,
              uploaded: false,
              url: null,
              headers: {},
            })) as never,
          }),
          completeRecordingChunks: async (_workspaceId, _recordingId, request) =>
            failCompletes
              ? { uploaded: [], missing: request.chunkNumbers, refused: [] }
              : { uploaded: request.chunkNumbers, missing: [], refused: [] },
        },
        sources: {
          audio: (_microphone, sink) => {
            audioSink = sink;
            return { mimeType: "audio/webm", stop: async () => undefined };
          },
        },
      },
    });
    expect(call.controller.snapshot().recording ?? null).toBeNull();
    await call.controller.start();
    await eventually(
      () => call.controller.snapshot().recording === "recording",
      "the call never showed as recording",
    );
    failCompletes = true;
    for (let chunk = 0; chunk < 4; chunk += 1) {
      audioSink!.audio({ bytes: new Uint8Array(8), startMs: chunk * 5_000, durationMs: 5_000 });
    }
    // The recorder backs off for real between attempts (1 s, then 2 s).
    for (
      let waited = 0;
      waited < 6_000 && call.controller.snapshot().recording !== "interrupted";
      waited += 25
    ) {
      await new Promise((done) => setTimeout(done, 25));
    }
    expect(call.controller.snapshot().recording).toBe("interrupted");
    await call.controller.stop();
    expect(call.controller.snapshot().recording ?? null).toBeNull();
  });

  test("uploads that go through publish nothing: listeners hear only a new recording state", async () => {
    let audioSink: {
      audio(chunk: { bytes: Uint8Array; startMs: number; durationMs: number }): void;
    } | null = null;
    let confirmed = 0;
    const call = quietRotationCall({
      callRecording: {
        client: {
          createCallRecording: async (_workspaceId, _sessionId, _realtimeId, request) => ({
            recording: { id: request.recordingId, tracks: [] } as never,
            elapsedMilliseconds: request.startedMillisecondsAgo ?? 0,
            created: true,
          }),
          createRecordingUploads: async (_workspaceId, _recordingId, request) => ({
            uploads: request.chunks.map((chunk) => ({
              chunkNumber: chunk.chunkNumber,
              uploaded: false,
              url: null,
              headers: {},
            })) as never,
          }),
          completeRecordingChunks: async (_workspaceId, _recordingId, request) => {
            confirmed += request.chunkNumbers.length;
            return { uploaded: request.chunkNumbers, missing: [], refused: [] };
          },
        },
        sources: {
          audio: (_microphone, sink) => {
            audioSink = sink;
            return { mimeType: "audio/webm", stop: async () => undefined };
          },
        },
      },
    });
    await call.controller.start();
    await eventually(
      () => call.controller.snapshot().recording === "recording",
      "the call never showed as recording",
    );
    let heard = 0;
    const unsubscribe = call.controller.subscribe(() => {
      heard += 1;
    });
    const baseline = heard;
    for (let chunk = 0; chunk < 4; chunk += 1) {
      audioSink!.audio({ bytes: new Uint8Array(8), startMs: chunk * 5_000, durationMs: 5_000 });
      const expected = chunk + 1;
      // The recorder's upload pump runs on real timers.
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (confirmed === expected) break;
        await new Promise((done) => setTimeout(done, 25));
      }
      expect(confirmed).toBe(expected);
    }
    expect(heard).toBe(baseline);
    expect(call.controller.snapshot().recording).toBe("recording");
    unsubscribe();
    await call.controller.stop();
  });
});

describe("planned connection rotation", () => {
  test("waits while the voice is speaking and rotates once the conversation settles", async () => {
    const call = quietRotationCall();
    await call.controller.start();
    await call.controller.ingestProviderEvent(ASSISTANT_AUDIO);

    call.timers.runTimeout(900);
    expect(call.timers.timeoutDelays()).not.toContain(0);
    call.advance(60_000);
    call.timers.runTimeout(500);
    expect(call.timers.timeoutDelays()).not.toContain(0);
    expect(call.negotiations).toHaveLength(1);

    await call.controller.ingestProviderEvent(assistantTurnDone("reply-1"));
    call.advance(2_999);
    call.timers.runTimeout(500);
    expect(call.timers.timeoutDelays()).not.toContain(0);

    call.advance(1);
    call.timers.runTimeout(500);
    call.timers.runTimeout(0);
    await call.rotated();
    expect(call.negotiations[1]).toMatchObject({ rotate: true });
    await call.controller.stop();
  });

  test("rotates at the deadline when no quiet moment comes", async () => {
    const call = quietRotationCall({ rotationMaxDeferralMs: 120_000 });
    await call.controller.start();
    await call.controller.ingestProviderEvent(ASSISTANT_AUDIO);

    call.timers.runTimeout(900);
    call.advance(119_999);
    call.timers.runTimeout(500);
    expect(call.timers.timeoutDelays()).not.toContain(0);

    call.advance(1);
    call.timers.runTimeout(500);
    call.timers.runTimeout(0);
    await call.rotated();
    await call.controller.stop();
  });

  test("does not send the new connection what the old one delivered", async () => {
    const call = quietRotationCall();
    await call.controller.start();
    call.addUpdate(1, "first update of the call");
    call.timers.runInterval(1_000);
    await eventually(
      () => call.browser.peers[0]!.sent.length === 1,
      "first connection did not receive the update",
    );

    // Not yet confirmed delivered, so the rotation waits for it.
    call.timers.runTimeout(900);
    expect(call.timers.timeoutDelays()).not.toContain(0);

    call.advance(5_000);
    call.timers.runTimeout(500);
    call.timers.runTimeout(0);
    await call.rotated();
    expect(
      call.syncRequests.some((request) => request.providerAckSequences?.includes(1) === true),
    ).toBe(true);

    call.addUpdate(2, "update after the rotation");
    call.timers.runInterval(1_000);
    await eventually(
      () => call.browser.peers[1]!.sent.length === 1,
      "replacement did not receive the new update",
    );
    expect(call.browser.peers[1]!.sent[0]).toContain("update after the rotation");
    expect(call.browser.peers[1]!.sent.join("\n")).not.toContain("first update of the call");
    expect(call.browser.peers[0]!.sent).toHaveLength(1);
    await call.controller.stop();
  });
});

describe("live video on a GPT-Live call", () => {
  function videoTrack() {
    const calls: string[] = [];
    const track = new EventTarget() as MediaStreamTrack;
    Object.defineProperties(track, {
      kind: { value: "video" },
      stop: { value: () => calls.push("stop") },
    });
    return { track, calls, end: () => track.dispatchEvent(new Event("ended")) };
  }

  function videoCall(model: SessionRealtimeMode["model"], video: boolean) {
    const browser = rotatingBrowserFixture();
    const replaced: Array<MediaStreamTrack | null> = [];
    const createPeerConnection = () => {
      const peer = browser.createPeerConnection();
      Object.defineProperty(peer, "addTransceiver", {
        value: () => ({
          sender: {
            replaceTrack: async (track: MediaStreamTrack | null) => {
              replaced.push(track);
            },
          },
        }),
      });
      return peer;
    };
    let current = mode({ model });
    const heartbeats: Array<boolean | undefined> = [];
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      model,
      storage: storageFixture(),
      getUserMedia: browser.getUserMedia,
      video,
      startTransport: createGptLiveTransportStarter({
        model: model as CodexRealtimeWebrtcResponse["model"],
        video,
        createPeerConnection,
        remoteAudio: browser.remoteAudio,
      }),
      ...timerFixture(),
      client: {
        beginSessionRealtime: async (_w, _s, request) => {
          current = mode({
            ...current,
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async (_w, _s, request) => ({
          sdp: ANSWER,
          version: "v3",
          model: model as CodexRealtimeWebrtcResponse["model"],
          connectionId: "76000000-0000-4000-8000-000000000001",
          connectionEpoch: request.expectedConnectionEpoch,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        }),
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        heartbeatSessionRealtime: async (_w, _s, _r, request) => {
          heartbeats.push(request.videoActive);
          return { mode: current, replay: false };
        },
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended" }),
          replay: false,
        }),
      },
    });
    const instructions = () =>
      (browser.peers[0]?.sent ?? [])
        .map((payload) => JSON.parse(payload) as { type: string; content?: string })
        .filter((event) => event.type === "session.instructions.append");
    // Ending a call waits for the provider to confirm it closed.
    const stop = async () => {
      const stopping = controller.stop();
      browser.peers[0]?.events.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ type: "session.closed" }) }),
      );
      await stopping;
    };
    return { controller, browser, replaced, heartbeats, instructions, stop };
  }

  test("the caller shares a camera, the model is told, and the server hears it for billing", async () => {
    const call = videoCall("opengeni-openai/gpt-live-1.2", true);
    await call.controller.start();
    expect(call.controller.snapshot().video).toEqual({
      available: true,
      source: null,
      track: null,
    });
    // Nothing about video reaches the model before the caller shares.
    expect(call.instructions()).toEqual([]);

    const camera = videoTrack();
    await call.controller.setVideoSource!({ track: camera.track, kind: "camera" });
    expect(call.replaced).toEqual([camera.track]);
    expect(call.controller.snapshot().video).toEqual({
      available: true,
      source: "camera",
      track: camera.track,
    });
    await eventually(() => call.heartbeats.includes(true), "sharing was not reported");
    expect(call.instructions().map((event) => event.content)).toEqual([
      expect.stringContaining("sharing their camera"),
    ]);

    // The browser's own stop button ends the track: sharing stops everywhere.
    camera.end();
    await eventually(() => call.replaced.length === 2, "sharing did not stop");
    expect(call.replaced[1]).toBeNull();
    expect(camera.calls).toContain("stop");
    await eventually(() => call.heartbeats.at(-1) === false, "stop was not reported");
    expect(call.controller.snapshot().video).toEqual({
      available: true,
      source: null,
      track: null,
    });
    expect(call.instructions().at(-1)?.content).toContain("stopped sharing video");
    await call.stop();
  });

  test("switching cameras replaces the track and stops the one it replaces", async () => {
    const call = videoCall("opengeni-openai/gpt-live-1.2", true);
    await call.controller.start();
    const back = videoTrack();
    const front = videoTrack();
    await call.controller.setVideoSource!({ track: back.track, kind: "camera" });
    await call.controller.setVideoSource!({ track: front.track, kind: "camera" });
    expect(back.calls).toContain("stop");
    expect(front.calls).not.toContain("stop");
    expect(call.replaced).toEqual([back.track, front.track]);
    expect(call.controller.snapshot().video?.track).toBe(front.track);
    await call.stop();
  });

  test("ending the call releases a shared camera", async () => {
    const call = videoCall("opengeni-openai/gpt-live-1.2", true);
    await call.controller.start();
    const camera = videoTrack();
    await call.controller.setVideoSource!({ track: camera.track, kind: "camera" });
    await call.stop();
    expect(camera.calls).toContain("stop");
    expect(call.controller.snapshot().video).toEqual({
      available: false,
      source: null,
      track: null,
    });
  });

  test("a voice-only model refuses video and never reports it", async () => {
    const call = videoCall("opengeni-openai/gpt-live-1.1", false);
    await call.controller.start();
    expect(call.controller.snapshot().video).toEqual({
      available: false,
      source: null,
      track: null,
    });
    const camera = videoTrack();
    await expect(
      call.controller.setVideoSource!({ track: camera.track, kind: "camera" }),
    ).rejects.toThrow("does not take live video");
    // The refused track is not left running.
    expect(camera.calls).toContain("stop");
    expect(call.replaced).toEqual([]);
    expect(call.heartbeats.every((value) => value === undefined)).toBe(true);
    await call.stop();
  });
});

describe("Instant Connect in the controller", () => {
  async function startWith(options: { instantConnect: boolean; startTransport: boolean }) {
    const browser = browserFixture();
    Object.defineProperties(browser.peer, {
      addTransceiver: { value: () => ({ sender: { replaceTrack: async () => undefined } }) },
      iceGatheringState: { value: "complete" },
    });
    const timers = timerFixture();
    const prepares: unknown[] = [];
    const transports: Array<{ connectionTicket?: unknown; dataChannelId?: unknown }> = [];
    let current = mode({ model: "opengeni-openai/gpt-live-1.2" });
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      model: "opengeni-openai/gpt-live-1.2",
      storage: storageFixture(),
      createPeerConnection: () => browser.peer,
      getUserMedia: async () => browser.media,
      prepareWebrtc: true,
      instantConnect: options.instantConnect,
      preNegotiatedDataChannel: true,
      ...(options.startTransport
        ? {
            startTransport: async (input: {
              connectionTicket?: unknown;
              dataChannelId?: unknown;
            }) => {
              transports.push({
                connectionTicket: input.connectionTicket,
                dataChannelId: input.dataChannelId,
              });
              throw new Error("transport unavailable in this test");
            },
          }
        : {}),
      reconnectBackoffMs: [10],
      ...timers,
      client: {
        prepareSessionRealtimeWebrtcConnection: async (_w, _s, request) => {
          prepares.push(request);
          return { ticket: "sealed", expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
        },
        beginSessionRealtime: async (_w, _s, request) => {
          current = mode({
            ...current,
            operationId: request.operationId,
            browserInstanceId: request.browserInstanceId,
          });
          return { mode: current, replay: false };
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("negotiation unavailable in this test");
        },
        activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
        heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => ({
          mode: mode({ ...current, state: "ended" }),
          replay: false,
        }),
      },
    });
    try {
      await controller.prepare?.();
      if (options.instantConnect && options.startTransport) {
        await eventually(() => prepares.length === 1, "not prepared");
      }
      await controller.start().catch(() => undefined);
      if (options.startTransport) {
        await eventually(() => transports.length === 1, "transport not started");
      }
      return { prepares, transports, browser };
    } finally {
      controller.close();
    }
  }

  test("prepares the offer's connection and starts the transport with its ticket", async () => {
    const { prepares, transports } = await startWith({
      instantConnect: true,
      startTransport: true,
    });
    expect(prepares).toEqual([
      { model: "opengeni-openai/gpt-live-1.2", sdp: OFFER, dataChannelId: 4 },
    ]);
    expect(transports).toEqual([
      { connectionTicket: { ticket: "sealed", sdp: OFFER }, dataChannelId: 4 },
    ]);
  });

  test("without Instant Connect it prepares nothing and starts without a ticket", async () => {
    const { prepares, transports } = await startWith({
      instantConnect: false,
      startTransport: true,
    });
    expect(prepares).toEqual([]);
    expect(transports).toEqual([{ connectionTicket: undefined, dataChannelId: 4 }]);
  });

  test("the connected-Codex transport never prepares a connection or pre-negotiates", async () => {
    const { prepares } = await startWith({ instantConnect: true, startTransport: false });
    expect(prepares).toEqual([]);
  });

  test("refreshes the prepared connection when asked, and a release lets the next prepare start over", async () => {
    const browsers: Array<ReturnType<typeof browserFixture>> = [];
    const prepares: Array<{ ticket?: string | undefined }> = [];
    const controller = createCodexRealtimeController({
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      model: "opengeni-openai/gpt-live-1.2",
      storage: storageFixture(),
      createPeerConnection: () => {
        const browser = browserFixture();
        Object.defineProperties(browser.peer, {
          addTransceiver: { value: () => ({ sender: { replaceTrack: async () => undefined } }) },
          iceGatheringState: { value: "complete" },
        });
        browsers.push(browser);
        return browser.peer;
      },
      getUserMedia: async () => browserFixture().media,
      startTransport: async () => {
        throw new Error("no call in this test");
      },
      prepareWebrtc: true,
      instantConnect: true,
      preNegotiatedDataChannel: true,
      reconnectBackoffMs: [10],
      ...timerFixture(),
      client: {
        prepareSessionRealtimeWebrtcConnection: async (_w, _s, request) => {
          prepares.push(request);
          return {
            ticket: `sealed-${prepares.length}`,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          };
        },
        beginSessionRealtime: async () => {
          throw new Error("no call in this test");
        },
        negotiateCodexRealtimeWebrtc: async () => {
          throw new Error("no call in this test");
        },
        activateCodexRealtimeConnection: async () => {
          throw new Error("no call in this test");
        },
        heartbeatSessionRealtime: async () => {
          throw new Error("no call in this test");
        },
        syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
        endSessionRealtime: async () => {
          throw new Error("no call in this test");
        },
      },
    });
    try {
      await controller.prepare?.();
      await eventually(() => prepares.length === 1, "not prepared");
      controller.refreshPreparation?.();
      await eventually(() => prepares.length === 2, "not refreshed");
      expect(prepares[1]?.ticket).toBe("sealed-1");
      controller.releasePreparation?.();
      expect(browsers[0]?.calls).toContain("peer.close");
      await controller.prepare?.();
      await eventually(() => prepares.length === 3, "not prepared again");
      expect(browsers).toHaveLength(2);
      expect(browsers[1]?.calls).not.toContain("peer.close");
      expect(prepares[2]?.ticket).toBeUndefined();
    } finally {
      controller.close();
    }
  });
});
