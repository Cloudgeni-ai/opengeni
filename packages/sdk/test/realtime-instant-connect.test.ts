import { describe, expect, test } from "bun:test";
import { startCodexRealtimeWebrtc } from "../src/codex-realtime";
import { holdRealtimeConnectionTicket } from "../src/realtime-connection-ticket";
import { prepareRealtimeWebrtc } from "../src/realtime-webrtc-preparation";
import type {
  CodexRealtimeWebrtcRequest,
  CodexRealtimeWebrtcResponse,
  PrepareSessionRealtimeConnectionRequest,
} from "../src/types";

const OFFER = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const GATHERED = `${OFFER}a=candidate:1 1 udp 1 192.0.2.1 9 typ host\r\n`;
const ANSWER = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=answer\r\n";
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

function peerFixture(options: { gathered?: boolean } = {}) {
  const channels: Array<{ label: string; init: RTCDataChannelInit | undefined }> = [];
  const remote: string[] = [];
  let localDescription: RTCSessionDescriptionInit | null = null;
  let iceGatheringState: RTCIceGatheringState =
    options.gathered === false ? "gathering" : "complete";
  const events = new EventTarget() as RTCDataChannel;
  Object.defineProperties(events, {
    label: { value: "oai-events" },
    readyState: { value: "open" },
    close: { value: () => undefined },
  });
  const peer = new EventTarget() as RTCPeerConnection;
  Object.defineProperties(peer, {
    localDescription: { get: () => localDescription },
    iceGatheringState: { get: () => iceGatheringState },
    connectionState: { value: "connected" },
    iceConnectionState: { value: "connected" },
    createDataChannel: {
      value: (label: string, init?: RTCDataChannelInit) => {
        channels.push({ label, init });
        return events;
      },
    },
    addTransceiver: {
      value: () => ({ sender: { replaceTrack: async () => undefined } }),
    },
    addTrack: { value: () => ({}) as RTCRtpSender },
    createOffer: { value: async () => ({ type: "offer" as const, sdp: OFFER }) },
    setLocalDescription: {
      value: async (description: RTCSessionDescriptionInit) => {
        localDescription = description;
      },
    },
    setRemoteDescription: {
      value: async (description: RTCSessionDescriptionInit) => {
        remote.push(description.sdp ?? "");
      },
    },
    close: { value: () => undefined },
  });
  const track = new EventTarget() as MediaStreamTrack;
  Object.defineProperties(track, {
    kind: { value: "audio" },
    enabled: { value: true, writable: true },
    readyState: { value: "live" },
    stop: { value: () => undefined },
  });
  const media = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  return {
    peer,
    channels,
    remote,
    media,
    finishGathering() {
      localDescription = { type: "offer", sdp: GATHERED };
      iceGatheringState = "complete";
      peer.dispatchEvent(new Event("icegatheringstatechange"));
    },
  };
}

function timers() {
  let nextId = 1;
  let clock = NOW;
  const pending = new Map<number, { callback: () => void; delay: number }>();
  return {
    now: () => clock,
    advance(ms: number) {
      clock += ms;
    },
    setTimeout: (callback: () => void, delay: number) => {
      const id = nextId++;
      pending.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (handle: unknown) => {
      pending.delete(Number(handle));
    },
    delays: () => [...pending.values()].map((entry) => entry.delay).sort((a, b) => a - b),
    run(delay: number) {
      const match = [...pending].find(([, entry]) => entry.delay === delay);
      if (!match) throw new Error(`No timeout for ${delay}ms`);
      pending.delete(match[0]);
      match[1].callback();
    },
  };
}

const settle = async () => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

const lifecycleProof = {
  realtimeId: "33333333-3333-4333-8333-333333333333",
  operationId: "22222222-2222-4222-8222-222222222222",
  browserInstanceId: "browser-test",
  ownerKey: "owner-key-11111111-1111-4111-8111-111111111111",
  expectedVersion: 1,
  expectedConnectionEpoch: 1,
  rotate: false,
} as const;

const negotiated: CodexRealtimeWebrtcResponse = {
  sdp: ANSWER,
  version: "v3",
  model: "opengeni-openai/gpt-live-1.2",
  connectionId: "55555555-5555-4555-8555-555555555555",
  connectionEpoch: 1,
  startupFenceSequence: 0,
  modeVersion: 1,
  replay: false,
};

describe("pre-negotiated events channel", () => {
  test("a prepared offer pre-negotiates the channel with the id, and says so", async () => {
    const fixture = peerFixture();
    const prepared = await prepareRealtimeWebrtc({
      createPeerConnection: () => fixture.peer,
      signal: new AbortController().signal,
      dataChannelId: 4,
    });
    expect(fixture.channels).toEqual([{ label: "oai-events", init: { negotiated: true, id: 4 } }]);
    expect(prepared.offer()).toEqual({ sdp: OFFER, dataChannelId: 4 });
    expect(prepared.claim().dataChannelId).toBe(4);
    expect(prepared.offer()).toBeNull();
  });

  test("without an id the channel opens in band, as before", async () => {
    const fixture = peerFixture();
    const prepared = await prepareRealtimeWebrtc({
      createPeerConnection: () => fixture.peer,
      signal: new AbortController().signal,
    });
    expect(fixture.channels).toEqual([{ label: "oai-events", init: undefined }]);
    expect(prepared.offer()).toEqual({ sdp: OFFER });
    expect(prepared.claim().dataChannelId).toBeUndefined();
  });
});

describe("starting with a prepared connection", () => {
  test("sends the ticket, the channel id and the exact SDP the connection was prepared for", async () => {
    const fixture = peerFixture();
    const prepared = await prepareRealtimeWebrtc({
      createPeerConnection: () => fixture.peer,
      signal: new AbortController().signal,
      dataChannelId: 4,
    });
    const requests: CodexRealtimeWebrtcRequest[] = [];
    const session = await startCodexRealtimeWebrtc({
      ...lifecycleProof,
      expectedModel: "opengeni-openai/gpt-live-1.2",
      prepared,
      connectionTicket: { ticket: "sealed-ticket", sdp: GATHERED },
      getUserMedia: async () => fixture.media,
      negotiate: async (request) => {
        requests.push(request);
        return negotiated;
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      sdp: GATHERED,
      dataChannelId: 4,
      connectionTicket: "sealed-ticket",
    });
    expect(fixture.remote).toEqual([ANSWER]);
    session.stop();
  });

  test("a new offer for a rotation pre-negotiates its channel and sends no ticket", async () => {
    const fixture = peerFixture();
    const requests: CodexRealtimeWebrtcRequest[] = [];
    const session = await startCodexRealtimeWebrtc({
      ...lifecycleProof,
      expectedModel: "opengeni-openai/gpt-live-1.2",
      dataChannelId: 4,
      createPeerConnection: () => fixture.peer,
      getUserMedia: async () => fixture.media,
      negotiate: async (request) => {
        requests.push(request);
        return negotiated;
      },
    });
    expect(fixture.channels).toEqual([{ label: "oai-events", init: { negotiated: true, id: 4 } }]);
    expect(requests[0]?.dataChannelId).toBe(4);
    expect(requests[0]?.connectionTicket).toBeUndefined();
    session.stop();
  });
});

describe("holding a connection ticket", () => {
  const expiresIn = (ms: number) => new Date(NOW + ms).toISOString();

  test("prepares the gathered offer, refreshes before expiry and hands the ticket over once", async () => {
    const fixture = peerFixture({ gathered: false });
    const clock = timers();
    const requests: PrepareSessionRealtimeConnectionRequest[] = [];
    let issued = 0;
    const holder = holdRealtimeConnectionTicket({
      peerConnection: fixture.peer,
      offer: { sdp: OFFER, dataChannelId: 4 },
      model: "opengeni-openai/gpt-live-1.2",
      prepare: async (request) => {
        requests.push(request);
        issued += 1;
        return { ticket: `ticket-${issued}`, expiresAt: expiresIn(18_000_000) };
      },
      ...clock,
    });
    // It waits (bounded) for ICE gathering before preparing.
    await settle();
    expect(requests).toHaveLength(0);
    expect(clock.delays()).toEqual([2_000]);
    fixture.finishGathering();
    await settle();
    expect(requests).toEqual([
      { model: "opengeni-openai/gpt-live-1.2", sdp: GATHERED, dataChannelId: 4 },
    ]);
    expect(clock.delays()).toEqual([18_000_000 - 60_000]);
    clock.advance(18_000_000 - 60_000);
    clock.run(18_000_000 - 60_000);
    await settle();
    expect(requests[1]).toEqual({
      model: "opengeni-openai/gpt-live-1.2",
      sdp: GATHERED,
      dataChannelId: 4,
      ticket: "ticket-1",
    });
    expect(await holder.take(1_500)).toEqual({ ticket: "ticket-2", sdp: GATHERED });
    holder.stop();
    expect(clock.delays()).toEqual([]);
    expect(await holder.take(1_500)).toBeNull();
  });

  test("a ticket close to expiry, a failed preparation or a stopped holder gives no ticket", async () => {
    const fixture = peerFixture();
    const clock = timers();
    const holder = holdRealtimeConnectionTicket({
      peerConnection: fixture.peer,
      offer: { sdp: OFFER },
      model: "opengeni-openai/gpt-live-1.2",
      prepare: async () => ({ ticket: "t", expiresAt: expiresIn(40_000) }),
      ...clock,
    });
    await settle();
    expect(await holder.take(0)).toEqual({ ticket: "t", sdp: OFFER });
    clock.advance(15_000);
    expect(await holder.take(0)).toBeNull();
    holder.stop();

    const failing = holdRealtimeConnectionTicket({
      peerConnection: fixture.peer,
      offer: { sdp: OFFER },
      model: "opengeni-openai/gpt-live-1.2",
      prepare: async () => {
        throw new Error("route has no Instant Connect");
      },
      ...timers(),
    });
    expect(await failing.take(1_500)).toBeNull();
    failing.stop();
  });

  test("a start waits briefly for a preparation in flight, then goes on without it", async () => {
    const fixture = peerFixture();
    const clock = timers();
    let resolve!: () => void;
    let aborted = false;
    const holder = holdRealtimeConnectionTicket({
      peerConnection: fixture.peer,
      offer: { sdp: OFFER },
      model: "opengeni-openai/gpt-live-1.2",
      prepare: (_request, { signal }) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise((done) => {
          resolve = () => done({ ticket: "late", expiresAt: expiresIn(18_000_000) });
        });
      },
      ...clock,
    });
    await settle();
    const waiting = holder.take(1_500);
    await settle();
    expect(clock.delays()).toEqual([1_500]);
    clock.run(1_500);
    expect(await waiting).toBeNull();
    holder.stop();
    expect(aborted).toBe(true);
    resolve();
    await settle();
    expect(await holder.take(0)).toBeNull();
  });

  test("a context refresh prepares again with the last ticket, and one asked for in flight follows it", async () => {
    const fixture = peerFixture();
    const clock = timers();
    const requests: PrepareSessionRealtimeConnectionRequest[] = [];
    const pending: Array<() => void> = [];
    let issued = 0;
    const holder = holdRealtimeConnectionTicket({
      peerConnection: fixture.peer,
      offer: { sdp: OFFER },
      model: "opengeni-openai/gpt-live-1.2",
      prepare: (request) => {
        requests.push(request);
        issued += 1;
        const ticket = `ticket-${issued}`;
        return new Promise((done) => {
          pending.push(() => done({ ticket, expiresAt: expiresIn(18_000_000) }));
        });
      },
      ...clock,
    });
    await settle();
    expect(requests).toHaveLength(1);
    // Asked for twice while the first preparation is in flight: one more follows.
    holder.refresh();
    holder.refresh();
    pending.shift()?.();
    await settle();
    expect(requests).toHaveLength(2);
    expect(requests[1]?.ticket).toBe("ticket-1");
    pending.shift()?.();
    await settle();
    expect(requests).toHaveLength(2);
    // Only the latest expiry refresh stays scheduled.
    expect(clock.delays()).toEqual([18_000_000 - 60_000]);
    // A refresh while idle replaces the scheduled one.
    holder.refresh();
    await settle();
    expect(requests).toHaveLength(3);
    expect(requests[2]?.ticket).toBe("ticket-2");
    expect(clock.delays()).toEqual([]);
    pending.shift()?.();
    await settle();
    expect(await holder.take(0)).toEqual({ ticket: "ticket-3", sdp: OFFER });
    holder.stop();
    holder.refresh();
    await settle();
    expect(requests).toHaveLength(3);
  });
});
