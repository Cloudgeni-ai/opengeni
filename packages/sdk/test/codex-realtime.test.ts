import {
  createAzureLiveTransportStarter,
  createGptLiveTransportStarter,
} from "../src/azure-live-transport";
import { describe, expect, test } from "bun:test";
import { OpenGeniClient } from "../src/client";
import { CodexRealtimeMicrophoneError, startCodexRealtimeWebrtc } from "../src/codex-realtime";
import { prepareRealtimeWebrtc } from "../src/realtime-webrtc-preparation";
import type { CodexRealtimeWebrtcResponse } from "../src/types";
import { SESSION_ID, WORKSPACE_ID } from "./helpers";

const offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const answer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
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
  sdp: answer,
  version: "v3",
  model: "gpt-live-1-boulder-alpha",
  connectionId: "55555555-5555-4555-8555-555555555555",
  connectionEpoch: 1,
  startupFenceSequence: 0,
  modeVersion: 1,
  replay: false,
};

function browserFixture() {
  const calls: string[] = [];
  let trackReadyState: MediaStreamTrackState = "live";
  const track = new EventTarget() as MediaStreamTrack;
  Object.defineProperties(track, {
    kind: { value: "audio" },
    enabled: { value: true, writable: true },
    readyState: { get: () => trackReadyState },
    stop: {
      value: () => {
        calls.push("track.stop");
        trackReadyState = "ended";
      },
    },
  });
  const media = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  const events = new EventTarget() as RTCDataChannel;
  Object.defineProperties(events, {
    label: { value: "oai-events" },
    readyState: { value: "open" },
    close: { value: () => calls.push("events.close") },
  });
  let localDescription: RTCSessionDescription | null = null;
  const peer = new EventTarget() as RTCPeerConnection;
  let connectionState: RTCPeerConnectionState = "connected";
  let iceConnectionState: RTCIceConnectionState = "connected";
  Object.defineProperties(peer, {
    localDescription: { get: () => localDescription },
    connectionState: { get: () => connectionState },
    iceConnectionState: { get: () => iceConnectionState },
    createDataChannel: {
      value: (label: string) => {
        calls.push(`data:${label}`);
        return events;
      },
    },
    addTrack: {
      value: () => {
        calls.push("addTrack");
        return {} as RTCRtpSender;
      },
    },
    createOffer: {
      value: async () => {
        calls.push("createOffer");
        return { type: "offer" as const, sdp: offer };
      },
    },
    setLocalDescription: {
      value: async (description: RTCSessionDescriptionInit) => {
        calls.push("setLocalDescription");
        localDescription = description as RTCSessionDescription;
      },
    },
    setRemoteDescription: {
      value: async (description: RTCSessionDescriptionInit) => {
        calls.push(`setRemoteDescription:${description.type}`);
        expect(description.sdp).toBe(answer);
      },
    },
    close: { value: () => calls.push("peer.close") },
  });
  const remoteTrack = { kind: "audio" };
  const remoteMedia = { getTracks: () => [remoteTrack] } as unknown as MediaStream;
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
  return {
    calls,
    track,
    media,
    events,
    peer,
    remoteAudio,
    remoteMedia,
    rejectNextPlay: () => {
      rejectPlay = true;
    },
    allowPlay: () => {
      rejectPlay = false;
    },
    dispatchRemoteTrack: () => {
      const event = new Event("track") as RTCTrackEvent;
      Object.defineProperties(event, {
        track: { value: remoteTrack },
        streams: { value: [remoteMedia] },
      });
      peer.dispatchEvent(event);
    },
    endMicrophone: () => {
      trackReadyState = "ended";
      track.dispatchEvent(new Event("ended"));
    },
    setConnectionState: (
      next: RTCPeerConnectionState,
      ice: RTCIceConnectionState = next === "connected" ? "connected" : "disconnected",
    ) => {
      connectionState = next;
      iceConnectionState = ice;
      peer.dispatchEvent(new Event("connectionstatechange"));
    },
  };
}

describe("Codex realtime browser negotiation", () => {
  test.each([false, true])(
    "primes an empty muted sink but never takes a live call's sink (occupied=%s)",
    async (occupied) => {
      const fixture = browserFixture();
      const previous = {} as MediaStream;
      fixture.remoteAudio.srcObject = occupied ? previous : null;
      fixture.remoteAudio.muted = false;
      const session = await startCodexRealtimeWebrtc({
        ...lifecycleProof,
        createPeerConnection: () => fixture.peer,
        getUserMedia: async () => fixture.media,
        negotiate: async () => negotiated,
        remoteAudio: fixture.remoteAudio,
        activateRemoteAudio: false,
        primeRemoteAudio: true,
      });
      fixture.dispatchRemoteTrack();
      expect(fixture.remoteMedia.getTracks()[0]!.enabled).toBe(false);
      expect(fixture.remoteAudio.srcObject).toBe(occupied ? previous : fixture.remoteMedia);
      expect(fixture.remoteAudio.muted).toBe(!occupied);
      expect(fixture.calls.filter((call) => call === "audio.play")).toHaveLength(occupied ? 0 : 1);
      session.activateRemoteAudio();
      expect(fixture.remoteAudio.srcObject).toBe(fixture.remoteMedia);
      expect(fixture.remoteMedia.getTracks()[0]!.enabled).toBe(true);
      expect(fixture.remoteAudio.muted).toBe(false);
      session.stop();
    },
  );
  test("prepares without a microphone, then consumes the same offer once on Answer", async () => {
    const fixture = browserFixture();
    const tracks: (MediaStreamTrack | null)[] = [];
    Object.defineProperty(fixture.peer, "addTransceiver", {
      value: (kind: string, init: RTCRtpTransceiverInit) => {
        expect(kind).toBe("audio");
        expect(init.direction).toBe("sendrecv");
        return {
          sender: {
            replaceTrack: async (track: MediaStreamTrack | null) => {
              tracks.push(track);
            },
          },
        };
      },
    });
    const abort = new AbortController();
    const prepared = await prepareRealtimeWebrtc({
      createPeerConnection: () => fixture.peer,
      signal: abort.signal,
    });
    expect(fixture.calls).toEqual(["data:oai-events", "createOffer", "setLocalDescription"]);
    expect(tracks).toEqual([]);
    const session = await startCodexRealtimeWebrtc({
      ...lifecycleProof,
      prepared,
      getUserMedia: async () => fixture.media,
      negotiate: async (request) => {
        expect(request.sdp).toBe(offer);
        return negotiated;
      },
    });
    expect(tracks).toEqual([fixture.track]);
    expect(fixture.calls.filter((call) => call === "createOffer")).toHaveLength(1);
    expect(fixture.calls).not.toContain("addTrack");
    expect(() => prepared.claim()).toThrow("retired");
    abort.abort(); // Preparation no longer owns the live transport.
    expect(fixture.calls).not.toContain("peer.close");
    session.stop();
    expect(fixture.calls.filter((call) => call === "peer.close")).toHaveLength(1);
  });

  test("declining closes the prepared peer/channel without ever acquiring audio", async () => {
    const fixture = browserFixture();
    const abort = new AbortController();
    const prepared = await prepareRealtimeWebrtc({
      createPeerConnection: () => fixture.peer,
      signal: abort.signal,
    });
    abort.abort();
    prepared.stop();
    expect(fixture.calls).toEqual(["data:oai-events", "events.close", "peer.close"]);
    expect(() => prepared.claim()).toThrow("retired");
  });

  test("retiring preparation while createOffer is pending closes it and never sets SDP", async () => {
    const fixture = browserFixture();
    let finish!: (offer: RTCSessionDescriptionInit) => void;
    const delayedPeer = Object.create(fixture.peer) as RTCPeerConnection;
    Object.defineProperties(delayedPeer, {
      addTransceiver: { value: () => ({ sender: { replaceTrack: async () => undefined } }) },
      createOffer: {
        value: () =>
          new Promise<RTCSessionDescriptionInit>((resolve) => {
            finish = resolve;
          }),
      },
    });
    const abort = new AbortController();
    const task = prepareRealtimeWebrtc({
      createPeerConnection: () => delayedPeer,
      signal: abort.signal,
    });
    abort.abort();
    finish({ type: "offer", sdp: offer });
    await expect(task).rejects.toThrow();
    expect(fixture.calls).toEqual(["data:oai-events", "events.close", "peer.close"]);
  });

  test("adds microphone audio and oai-events, applies the server answer, and stops cleanly", async () => {
    const fixture = browserFixture();
    let capturedSignal: AbortSignal | undefined;
    const session = await startCodexRealtimeWebrtc({
      ...lifecycleProof,
      createPeerConnection: () => fixture.peer,
      getUserMedia: async (constraints) => {
        expect(constraints).toEqual({ audio: true });
        return fixture.media;
      },
      // Deprecated: accepted for compatibility, never sent.
      instructions: "Current session context",
      voice: "cove",
      negotiate: async (request, options) => {
        capturedSignal = options.signal;
        expect(request).toEqual({
          ...lifecycleProof,
          browserActivation: "required",
          sdp: offer,
          version: "v3",
          voice: "cove",
        });
        expect(JSON.stringify(request)).not.toContain("Authorization");
        return negotiated;
      },
    });

    expect(capturedSignal).toBeUndefined();
    expect(session.peerConnection).toBe(fixture.peer);
    expect(session.events).toBe(fixture.events);
    expect(session.media).toBe(fixture.media);
    expect(session.connectionId).toBe(negotiated.connectionId);
    expect(session.connectionEpoch).toBe(1);
    expect(session.startupFenceSequence).toBe(0);
    expect(session.modeVersion).toBe(1);
    expect(fixture.calls).toEqual([
      "data:oai-events",
      "addTrack",
      "createOffer",
      "setLocalDescription",
      "setRemoteDescription:answer",
    ]);
    session.stop();
    session.stop();
    expect(fixture.calls.slice(-3)).toEqual(["events.close", "track.stop", "peer.close"]);
  });

  test("exposes oai-events synchronously before any asynchronous negotiation work", async () => {
    const fixture = browserFixture();
    let resolveMedia!: (media: MediaStream) => void;
    const pendingMedia = new Promise<MediaStream>((resolve) => {
      resolveMedia = resolve;
    });
    const pending = startCodexRealtimeWebrtc({
      ...lifecycleProof,
      createPeerConnection: () => fixture.peer,
      getUserMedia: async () => await pendingMedia,
      onEventsCreated: (events) => {
        expect(events).toBe(fixture.events);
        expect(fixture.calls).toEqual(["data:oai-events"]);
        fixture.calls.push("events.created");
      },
      negotiate: async () => negotiated,
    });

    expect(fixture.calls).toEqual(["data:oai-events", "events.created"]);
    resolveMedia(fixture.media);
    const session = await pending;
    expect(fixture.calls).toEqual([
      "data:oai-events",
      "events.created",
      "addTrack",
      "createOffer",
      "setLocalDescription",
      "setRemoteDescription:answer",
    ]);
    session.stop();
  });

  test("cancellation aborts negotiation and closes every browser resource", async () => {
    const fixture = browserFixture();
    const abort = new AbortController();
    let negotiationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      negotiationStarted = resolve;
    });
    const pending = startCodexRealtimeWebrtc({
      ...lifecycleProof,
      signal: abort.signal,
      createPeerConnection: () => fixture.peer,
      getUserMedia: async () => fixture.media,
      negotiate: async (_request, options) => {
        negotiationStarted();
        return await new Promise<CodexRealtimeWebrtcResponse>((_resolve, reject) => {
          options.signal?.addEventListener(
            "abort",
            () => reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    });
    await started;
    abort.abort(new DOMException("Stopped", "AbortError"));
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(fixture.calls.slice(-3)).toEqual(["events.close", "track.stop", "peer.close"]);
  });

  test("borrows caller-owned microphone media across connection rotation", async () => {
    const fixture = browserFixture();
    const session = await startCodexRealtimeWebrtc({
      ...lifecycleProof,
      media: fixture.media,
      createPeerConnection: () => fixture.peer,
      getUserMedia: async () => {
        throw new Error("borrowed media must skip getUserMedia");
      },
      negotiate: async () => negotiated,
    });
    session.stop();
    expect(fixture.calls).toContain("events.close");
    expect(fixture.calls).toContain("peer.close");
    expect(fixture.calls).not.toContain("track.stop");
  });

  test("an incompatible server version fails closed and cleans up", async () => {
    const fixture = browserFixture();
    await expect(
      startCodexRealtimeWebrtc({
        ...lifecycleProof,
        createPeerConnection: () => fixture.peer,
        getUserMedia: async () => fixture.media,
        negotiate: async () => ({ ...negotiated, version: "v2" as "v3" }),
      }),
    ).rejects.toThrow("incompatible Codex realtime answer");
    expect(fixture.calls.slice(-3)).toEqual(["events.close", "track.stop", "peer.close"]);
  });

  for (const [name, code] of [
    ["NotAllowedError", "permission_denied"],
    ["NotFoundError", "device_not_found"],
    ["NotReadableError", "device_unavailable"],
    ["UnknownError", "acquisition_failed"],
  ] as const) {
    test(`maps ${name} microphone acquisition failures without browser details`, async () => {
      const fixture = browserFixture();
      let negotiationCalls = 0;
      try {
        await startCodexRealtimeWebrtc({
          ...lifecycleProof,
          createPeerConnection: () => fixture.peer,
          getUserMedia: async () => {
            throw new DOMException("untrusted browser detail", name);
          },
          negotiate: async () => {
            negotiationCalls += 1;
            return negotiated;
          },
        });
        throw new Error("Expected microphone acquisition to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(CodexRealtimeMicrophoneError);
        expect((error as CodexRealtimeMicrophoneError).code).toBe(code);
        expect((error as Error).message).not.toContain("untrusted browser detail");
      }
      expect(negotiationCalls).toBe(0);
      expect(fixture.calls).toEqual(expect.arrayContaining(["events.close", "peer.close"]));
    });
  }

  // React Native WebRTC rejects with a plain `MediaStreamError` object, not an
  // Error: `SecurityError` when the person denied microphone permission.
  for (const [name, code] of [
    ["SecurityError", "permission_denied"],
    ["NotAllowedError", "permission_denied"],
    ["PermissionDeniedError", "permission_denied"],
    ["NotFoundError", "device_not_found"],
  ] as const) {
    test(`maps a React Native ${name} rejection object to ${code}`, async () => {
      const fixture = browserFixture();
      const rejection = await startCodexRealtimeWebrtc({
        ...lifecycleProof,
        createPeerConnection: () => fixture.peer,
        getUserMedia: async () => {
          throw { name, message: "Permission denied." };
        },
        negotiate: async () => negotiated,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(rejection).toBeInstanceOf(CodexRealtimeMicrophoneError);
      expect((rejection as CodexRealtimeMicrophoneError).code).toBe(code);
    });
  }

  test("reports an ended borrowed microphone and never negotiates it", async () => {
    const fixture = browserFixture();
    fixture.endMicrophone();
    let negotiationCalls = 0;
    await expect(
      startCodexRealtimeWebrtc({
        ...lifecycleProof,
        media: fixture.media,
        createPeerConnection: () => fixture.peer,
        negotiate: async () => {
          negotiationCalls += 1;
          return negotiated;
        },
      }),
    ).rejects.toMatchObject({ code: "track_ended" });
    expect(negotiationCalls).toBe(0);
    expect(fixture.calls).not.toContain("track.stop");
  });

  test("keeps microphone input enabled during remote playback and retries blocked autoplay", async () => {
    const fixture = browserFixture();
    fixture.rejectNextPlay();
    const audibleStates: string[] = [];
    let microphoneEnded = 0;
    let negotiationCalls = 0;
    const session = await startCodexRealtimeWebrtc({
      ...lifecycleProof,
      media: fixture.media,
      remoteAudio: fixture.remoteAudio,
      createPeerConnection: () => fixture.peer,
      onAudibleOutputState: (state) => audibleStates.push(state),
      onMicrophoneEnded: () => {
        microphoneEnded += 1;
      },
      negotiate: async () => {
        negotiationCalls += 1;
        return negotiated;
      },
    });
    fixture.dispatchRemoteTrack();
    await Promise.resolve();
    await Promise.resolve();
    expect(audibleStates).toEqual(["pending", "blocked"]);
    expect(fixture.track.enabled).toBe(true);
    expect(session.microphoneHealthy()).toBe(true);
    session.setOutputMuted(true);
    expect(fixture.remoteAudio.muted).toBe(true);
    session.setOutputMuted(false);
    expect(fixture.remoteAudio.muted).toBe(false);
    fixture.allowPlay();
    expect(await session.retryAudibleOutput()).toBe(true);
    expect(audibleStates).toEqual(["pending", "blocked", "pending", "audible"]);
    expect(negotiationCalls).toBe(1);
    expect(fixture.remoteAudio.srcObject).toBe(fixture.remoteMedia);

    fixture.endMicrophone();
    expect(microphoneEnded).toBe(1);
    expect(session.microphoneHealthy()).toBe(false);
    session.stop();
    fixture.endMicrophone();
    fixture.setConnectionState("failed");
    expect(microphoneEnded).toBe(1);
    expect(fixture.remoteAudio.srcObject).toBeNull();
  });
});

describe("OpenGeniClient Codex realtime negotiation", () => {
  test("posts lifecycle proof and SDP configuration to the session route and forwards cancellation", async () => {
    const requests: Request[] = [];
    let capturedSignal: AbortSignal | undefined;
    const abort = new AbortController();
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (input, init) => {
        capturedSignal = init?.signal ?? undefined;
        requests.push(new Request(input, init));
        return new Response(JSON.stringify(negotiated), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const result = await client.negotiateCodexRealtimeWebrtc(
      WORKSPACE_ID,
      SESSION_ID,
      { ...lifecycleProof, sdp: offer, version: "v3", voice: "cove" },
      { signal: abort.signal },
    );
    const captured = requests[0]!;
    expect(result).toEqual(negotiated);
    expect(captured.method).toBe("POST");
    expect(captured.url).toBe(
      `https://api.example.test/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/realtime/webrtc`,
    );
    expect(capturedSignal).toBe(abort.signal);
    expect(await captured.json()).toEqual({
      ...lifecycleProof,
      sdp: offer,
      version: "v3",
      voice: "cove",
    });
  });

  test("exposes begin, heartbeat, ledger sync, and end mutations on the ordinary session", async () => {
    const requests: Request[] = [];
    const client = new OpenGeniClient({
      baseUrl: "https://api.example.test",
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(JSON.stringify({ mode: {}, replay: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const owner = {
      browserInstanceId: lifecycleProof.browserInstanceId,
      ownerKey: lifecycleProof.ownerKey,
    };
    await client.beginSessionRealtime(WORKSPACE_ID, SESSION_ID, {
      ...owner,
      operationId: "44444444-4444-4444-8444-444444444444",
      model: "gpt-live-1-boulder-alpha",
    });
    await client.heartbeatSessionRealtime(WORKSPACE_ID, SESSION_ID, lifecycleProof.realtimeId, {
      ...owner,
      expectedVersion: 1,
    });
    await client.syncSessionRealtimeLedger(WORKSPACE_ID, SESSION_ID, lifecycleProof.realtimeId, {
      ...owner,
      expectedVersion: 2,
      connectionId: negotiated.connectionId,
      connectionEpoch: 1,
      entries: [
        {
          operationId: "66666666-6666-4666-8666-666666666666",
          kind: "user_transcript",
          text: "final voice input",
        },
      ],
    });
    await client.endSessionRealtime(WORKSPACE_ID, SESSION_ID, lifecycleProof.realtimeId, {
      ...owner,
      expectedVersion: 2,
      reason: "user_stop",
    });

    expect(
      await Promise.all(
        requests.map(async (request) => ({
          method: request.method,
          path: new URL(request.url).pathname,
          body: await request.json(),
        })),
      ),
    ).toEqual([
      {
        method: "POST",
        path: `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/realtime`,
        body: {
          ...owner,
          operationId: "44444444-4444-4444-8444-444444444444",
          model: "gpt-live-1-boulder-alpha",
        },
      },
      {
        method: "PATCH",
        path: `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/realtime/${lifecycleProof.realtimeId}/heartbeat`,
        body: { ...owner, expectedVersion: 1 },
      },
      {
        method: "POST",
        path: `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/realtime/${lifecycleProof.realtimeId}/sync`,
        body: {
          ...owner,
          expectedVersion: 2,
          connectionId: negotiated.connectionId,
          connectionEpoch: 1,
          entries: [
            {
              operationId: "66666666-6666-4666-8666-666666666666",
              kind: "user_transcript",
              text: "final voice input",
            },
          ],
        },
      },
      {
        method: "DELETE",
        path: `/v1/workspaces/${WORKSPACE_ID}/sessions/${SESSION_ID}/realtime/${lifecycleProof.realtimeId}`,
        body: { ...owner, expectedVersion: 2, reason: "user_stop" },
      },
    ]);
  });
});

test("Azure starter negotiates its exact model and preserves the native media lifecycle", async () => {
  const fixture = browserFixture();
  const starter = createAzureLiveTransportStarter({
    remoteAudio: fixture.remoteAudio,
    createPeerConnection: () => fixture.peer,
  });
  let early: RTCDataChannel | null = null;
  const transport = await starter({
    ...lifecycleProof,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    client: {
      negotiateCodexRealtimeWebrtc: async () => ({
        ...negotiated,
        model: "opengeni-azure/gpt-live-1",
      }),
    } as never,
    media: fixture.media,
    signal: new AbortController().signal,
    onEventsCreated: (events) => {
      early = events;
    },
    onAudibleOutputState: () => {},
    onMicrophoneEnded: () => {},
    onConnectionHealth: () => {},
  });
  expect(transport.events).toBe(early!);
  expect(transport.connectionId).toBe(negotiated.connectionId);
  expect(fixture.calls).toContain("setRemoteDescription:answer");
  expect(transport.microphoneHealthy()).toBe(true);
  transport.stop();
  expect(fixture.calls).toContain("peer.close");
});

describe("GPT-Live live video", () => {
  function videoFixture() {
    const fixture = browserFixture();
    const replaced: (MediaStreamTrack | null)[] = [];
    Object.defineProperty(fixture.peer, "addTransceiver", {
      value: (kind: string, init: RTCRtpTransceiverInit) => {
        fixture.calls.push(`addTransceiver:${kind}:${init.direction}`);
        return {
          sender: {
            replaceTrack: async (track: MediaStreamTrack | null) => {
              replaced.push(track);
            },
          },
        };
      },
    });
    return { fixture, replaced };
  }

  const startGptLive = (
    fixture: ReturnType<typeof browserFixture>,
    options: { video: boolean; model?: CodexRealtimeWebrtcResponse["model"] },
  ) => {
    const model = options.model ?? "opengeni-openai/gpt-live-1.2";
    return createGptLiveTransportStarter({
      model,
      video: options.video,
      remoteAudio: fixture.remoteAudio,
      createPeerConnection: () => fixture.peer,
    })({
      ...lifecycleProof,
      workspaceId: WORKSPACE_ID,
      sessionId: SESSION_ID,
      client: {
        negotiateCodexRealtimeWebrtc: async () => ({ ...negotiated, model }),
      } as never,
      media: fixture.media,
      signal: new AbortController().signal,
      onEventsCreated: () => {},
      onAudibleOutputState: () => {},
      onMicrophoneEnded: () => {},
      onConnectionHealth: () => {},
    });
  };

  test("a video model negotiates a send-only video section before the offer", async () => {
    const { fixture, replaced } = videoFixture();
    const transport = await startGptLive(fixture, { video: true });
    expect(fixture.calls.indexOf("addTransceiver:video:sendonly")).toBeGreaterThanOrEqual(0);
    expect(fixture.calls.indexOf("addTransceiver:video:sendonly")).toBeLessThan(
      fixture.calls.indexOf("createOffer"),
    );
    // Nothing is sent until the caller shares; then the track goes on the
    // negotiated section without renegotiating, and null stops it.
    expect(replaced).toEqual([]);
    const camera = { kind: "video" } as MediaStreamTrack;
    expect(await transport.setVideoTrack!(camera)).toBe(true);
    expect(await transport.setVideoTrack!(null)).toBe(true);
    expect(replaced).toEqual([camera, null]);
    expect(fixture.calls.filter((call) => call === "createOffer")).toHaveLength(1);
    expect(typeof transport.announceVideo).toBe("function");
    transport.stop();
    expect(await transport.setVideoTrack!(camera)).toBe(false);
  });

  test("a voice-only call offers no video section and no video controls", async () => {
    const { fixture } = videoFixture();
    const transport = await startGptLive(fixture, {
      video: false,
      model: "opengeni-openai/gpt-live-1.1",
    });
    expect(fixture.calls.some((call) => call.startsWith("addTransceiver:video"))).toBe(false);
    expect(transport.setVideoTrack).toBeUndefined();
    expect(transport.announceVideo).toBeUndefined();
    transport.stop();
  });

  test("a prepared offer carries the video section when prepared with video", async () => {
    const { fixture } = videoFixture();
    const prepared = await prepareRealtimeWebrtc({
      createPeerConnection: () => fixture.peer,
      signal: new AbortController().signal,
      video: true,
    });
    expect(fixture.calls).toEqual([
      "data:oai-events",
      "addTransceiver:audio:sendrecv",
      "addTransceiver:video:sendonly",
      "createOffer",
      "setLocalDescription",
    ]);
    const consumed = prepared.claim();
    expect(consumed.videoSender).not.toBeNull();
    consumed.peerConnection.close();
  });
});
