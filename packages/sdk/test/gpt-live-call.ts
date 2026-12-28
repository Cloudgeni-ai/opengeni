import { expect, jest } from "bun:test";
import { createAzureLiveTransportStarter } from "../src/azure-live-transport";
import { createCodexRealtimeController } from "../src/codex-realtime-controller";
import { OpenGeniApiError } from "../src/errors";
import type {
  SessionRealtimeInboundEntry,
  SessionRealtimeLedgerEntry,
  SessionRealtimeMode,
} from "../src/types";
import { SESSION_ID, WORKSPACE_ID } from "./helpers";

// A GPT-Live call with stand-ins for the provider, the server and the browser.
// Tests use fake timers, and end with `controller.stop()`.

const SDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const REALTIME_ID = "33333333-3333-4333-8333-333333333333";
const MODEL = "opengeni-azure/gpt-live-1";
export const MINUTE = 60_000;

export function refused(
  status: number,
  reason: string,
  retryAfterSeconds?: number,
): OpenGeniApiError {
  return new OpenGeniApiError(
    status,
    JSON.stringify({
      error: {
        status,
        code: status === 429 ? "limit_exceeded" : "upstream_unavailable",
        message: "Hosted voice connection was rejected",
        retryable: status !== 400,
        details: { reason, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
      },
    }),
  );
}

export async function settle(): Promise<void> {
  for (let turn = 0; turn < 150; turn += 1) await Promise.resolve();
}

/** Let `ms` pass, a quarter of a second at a time. */
export async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 250) {
    jest.advanceTimersByTime(Math.min(250, left));
    await settle();
  }
}

export type Track = EventTarget & { readyState: string; enabled: boolean };
type Sent = { type: string; content?: string; event_id?: string };

/** The provider's end of one GPT-Live session, and what the browser gives it. */
export class Live {
  readonly sent: Sent[] = [];
  /** The microphone track it is being sent, if any. */
  microphone: Track | null = null;
  closed = false;
  /** Nothing gets through any more, in either direction. */
  dead = false;
  /** Said between the request to close and its confirmation. */
  lastWords: Array<["user" | "assistant", string]> = [];
  confirmsClose = true;
  attachFails = false;
  /** Nothing is played from it. */
  muted = true;
  /** Its sound, as the browser hands it over, and how loud that is now (0..1). */
  readonly track = { kind: "audio", enabled: true };
  readonly stream = { live: this };
  level = 0;
  private streaming = true;
  private packets = 0;
  private countedAt = Date.now();
  readonly events: EventTarget & { readyState: string };
  readonly peer: RTCPeerConnection;
  private at = 0;
  private readonly target: EventTarget & { connectionState: string; iceConnectionState: string };

  constructor() {
    this.events = Object.assign(new EventTarget(), {
      label: "oai-events",
      readyState: "open",
      send: (data: string) => {
        const event = JSON.parse(data) as Sent;
        if (this.dead) return;
        this.sent.push(event);
        if (event.type === "session.close") {
          if (this.confirmsClose) queueMicrotask(() => this.end());
        } else if (event.type.endsWith(".append")) {
          queueMicrotask(() =>
            this.emit({ type: `${event.type}ed`, client_event_id: event.event_id }),
          );
        }
      },
      close: () => undefined,
    });
    const sender = {
      replaceTrack: async (track: Track | null) => {
        if (track && this.attachFails) throw new Error("no");
        this.microphone = track;
      },
    };
    this.target = Object.assign(new EventTarget(), {
      connectionState: "connected",
      iceConnectionState: "connected",
      localDescription: null as unknown,
      createDataChannel: () => this.events,
      addTrack: (track: Track) => {
        this.microphone = track;
        return sender;
      },
      addTransceiver: () => ({ sender }),
      createOffer: async () => ({ type: "offer", sdp: SDP }),
      setLocalDescription: async (description: unknown) => {
        (this.target as unknown as { localDescription: unknown }).localDescription = description;
      },
      setRemoteDescription: async () => {
        const event = Object.assign(new Event("track"), {
          track: this.track,
          streams: [this.stream],
        });
        this.target.dispatchEvent(event);
      },
      close: () => (this.closed = true),
      getStats: async () => {
        this.streams = this.streaming;
        return new Map([
          ["in", { type: "inbound-rtp", kind: "audio", packetsReceived: this.packets }],
        ]);
      },
    });
    this.peer = this.target as unknown as RTCPeerConnection;
  }

  /** Whether its sound arrives, 50 packets a second, silence included. */
  set streams(on: boolean) {
    const at = Date.now();
    if (this.streaming) this.packets += Math.floor((at - this.countedAt) / 20);
    this.countedAt = at;
    this.streaming = on;
  }
  emit(value: unknown): void {
    this.events.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
  hears(text: string): void {
    this.say("input", text);
  }
  says(text: string): void {
    this.say("output", text);
  }
  private say(side: "input" | "output", delta: string): void {
    this.at += 100;
    this.emit({
      type: `session.${side}_transcript.delta`,
      delta,
      start_ms: this.at,
      end_ms: this.at + 50,
    });
  }
  heals(): void {
    this.target.connectionState = this.target.iceConnectionState = "connected";
    this.target.dispatchEvent(new Event("connectionstatechange"));
  }
  end(): void {
    for (const [role, text] of this.lastWords) this.say(role === "user" ? "input" : "output", text);
    this.streams = false;
    this.emit({ type: "session.closed" });
  }
  /** The network path is lost for good; the browser leaves the channel open. */
  dies(): void {
    this.dead = true;
    this.breaks();
  }
  /** The session behind the path is gone, which the browser doesn't notice. */
  fallsSilent(): void {
    this.dead = true;
    this.streams = false;
  }
  breaks(): void {
    this.target.connectionState = this.target.iceConnectionState = "failed";
    this.target.dispatchEvent(new Event("connectionstatechange"));
  }
  /** What it was asked to say aloud, and what it was only told. */
  told(type: "session.commentary.append" | "session.thinking.append"): string[] {
    return this.sent.filter((event) => event.type === type).map((event) => event.content!);
  }
  get askedToClose(): boolean {
    return this.sent.some((event) => event.type === "session.close");
  }
}

type Answer = "accept" | "hold" | Error;

/** A GPT-Live call whose connection requests get `answers`; the last repeats. */
export function call(...answers: Answer[]) {
  const started = Date.now();
  const lives: Live[] = [];
  const requests: number[] = [];
  const held: Array<() => void> = [];
  const tracks: Track[] = [];
  const ended: string[] = [];
  /** Which connections the server was told are not used, by request. */
  const released: number[] = [];
  const stored: SessionRealtimeInboundEntry[] = [];
  const rows: SessionRealtimeLedgerEntry[] = [];
  /** The server ends a call whose owner hasn't renewed it for this long. */
  const LEASE_MS = 30_000;
  let renewedAt = 0;
  const hooks: Record<"activate" | "heartbeat", (() => Promise<void>) | null> = {
    activate: null,
    heartbeat: null,
  };
  let heartbeats = 0;
  let mode = null as unknown as SessionRealtimeMode;
  let calls = 0;
  /** Our server: reached, refusing connections, or never answering. */
  const voice: {
    drains: boolean;
    heedsAbort: boolean;
    after: { ms: number; happens(live: Live): void } | null;
  } = { drains: true, heedsAbort: true, after: null };
  /** The spoken stop: whether the server offers it, what it answers, what it was asked. */
  const spokenStop = {
    offered: false,
    /** The host shows a voice that is muted this way. */
    shown: true,
    judge: (_said: string): boolean | Promise<boolean> => false,
    checks: [] as Array<{ said: string; saying: string }>,
    ended: [] as Array<{ durationMs: number; endedBy: string }>,
  };
  /** What replies are played through: one element for the whole call. */
  const speaker = { muted: true, srcObject: null as unknown, sinkId: "", volume: 1 };
  Object.assign(speaker, { play: async () => undefined, pause: () => undefined });
  const network: { api: "up" | "down" | "silent" } = { api: "up" };
  const reach = async (): Promise<void> => {
    if (network.api === "down") throw new TypeError("Failed to fetch");
    if (network.api === "silent") await new Promise<never>(() => undefined);
  };
  const expire = (): void => {
    if (mode?.state !== "active" || Date.now() - renewedAt < LEASE_MS) return;
    ended.push("lease_expired");
    mode = { ...mode, state: "ended" };
  };
  const owners = new Map<string, string>();
  const controller = createCodexRealtimeController({
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    model: MODEL,
    get canShowVoiceQuiet() {
      return spokenStop.shown;
    },
    storage: {
      getItem: (key) => owners.get(key) ?? null,
      setItem: (key, value) => void owners.set(key, value),
      removeItem: (key) => void owners.delete(key),
    },
    getUserMedia: async () => {
      const track = Object.assign(new EventTarget(), {
        kind: "audio",
        enabled: true,
        readyState: "live",
        stop: () => (track.readyState = "ended"),
      });
      tracks.push(track);
      return { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
    },
    startTransport: async (input) => {
      const live = new Live();
      lives.push(live);
      const after = voice.after;
      if (after) setTimeout(() => after.happens(live), after.ms);
      const session = await createAzureLiveTransportStarter({
        createPeerConnection: () => live.peer,
        remoteAudio: speaker as unknown as HTMLAudioElement,
      })(voice.heedsAbort ? input : { ...input, signal: new AbortController().signal });
      const mute = session.setOutputMuted;
      if (!voice.drains) delete session.drain;
      return {
        ...session,
        setOutputMuted: (muted: boolean) => {
          live.muted = muted;
          mute(muted);
        },
      };
    },
    client: {
      beginSessionRealtime: async (_w, _s, request) => {
        await reach();
        expire();
        // Asked again after a refusal, it answers with the call as it is.
        if (mode?.operationId === request.operationId) return { mode, replay: true };
        if (mode?.state === "active") throw refused(409, "realtime_active");
        renewedAt = Date.now();
        calls += 1;
        mode = {
          id: REALTIME_ID.replace(/.$/, String(calls)),
          sessionId: SESSION_ID,
          operationId: request.operationId,
          browserInstanceId: request.browserInstanceId,
          model: MODEL,
          state: "active",
          version: 1,
          connectionEpoch: 1,
          leaseExpiresAt: "2026-07-29T09:00:00.000Z",
          lastHeartbeatAt: "2026-07-29T07:00:00.000Z",
          startedAt: "2026-07-29T07:00:00.000Z",
          endedAt: null,
          endReason: null,
        };
        return { mode, replay: false };
      },
      negotiateCodexRealtimeWebrtc: async (_w, _s, request) => {
        await reach();
        requests.push(Date.now() - started);
        const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
        if (answer instanceof Error) throw answer;
        const connection = requests.length;
        // Ignores its abort, as an answer already on its way does.
        if (answer === "hold") await new Promise<void>((resolve) => held.push(resolve));
        return {
          sdp: SDP,
          version: "v3",
          model: MODEL,
          connectionId: `30000000-0000-4000-8000-${String(connection).padStart(12, "0")}`,
          connectionEpoch: request.rotate ? mode.connectionEpoch + 1 : mode.connectionEpoch,
          startupFenceSequence: 0,
          modeVersion: mode.version,
          replay: false,
          ...(spokenStop.offered ? { spokenStop: true } : {}),
        };
      },
      checkSessionRealtimeSpokenStop: async (_w, _s, _r, words) => {
        spokenStop.checks.push(words);
        return { stop: await spokenStop.judge(words.said) };
      },
      reportSessionRealtimeSpokenStop: async (_w, _s, _r, mute) => {
        spokenStop.ended.push(mute);
      },
      activateCodexRealtimeConnection: async (_w, _s, _r, _c, request) => {
        await reach();
        await hooks.activate?.();
        if (Date.now() - renewedAt >= LEASE_MS) throw refused(409, "lease_expired");
        if (request.expectedVersion !== mode.version) throw refused(409, "stale_version");
        mode = { ...mode, version: mode.version + 1, connectionEpoch: request.connectionEpoch };
        return { mode, replay: false };
      },
      releaseSessionRealtimeConnection: async (_w, _s, _r, connectionId) => {
        await reach();
        released.push(Number(connectionId.slice(-12)));
        return { mode, replay: false };
      },
      heartbeatSessionRealtime: async (_w, _s, _r, request) => {
        await reach();
        await hooks.heartbeat?.();
        heartbeats += 1;
        expire();
        if (mode.state === "ended") return { mode, replay: false };
        if (request.expectedVersion !== mode.version) throw refused(409, "stale_version");
        renewedAt = Date.now();
        mode = { ...mode, version: mode.version + 1 };
        return { mode, replay: false };
      },
      syncSessionRealtimeLedger: async (_w, _s, _r, request) => {
        await reach();
        expire();
        if (mode.state === "ended") throw refused(409, "realtime_not_active");
        // Only the connection in use may write.
        if (request.connectionEpoch !== mode.connectionEpoch) throw refused(409, "stale_epoch");
        for (const entry of request.entries ?? [])
          if (!stored.some((known) => known.operationId === entry.operationId)) stored.push(entry);
        for (const row of rows)
          if (request.providerAckSequences?.includes(row.sequence)) row.providerAckedAt = "now";
        return {
          accepted: [],
          outbound: rows.filter((row) => row.providerAckedAt === null).map((row) => ({ ...row })),
        };
      },
      endSessionRealtime: async (_w, _s, realtimeId, request) => {
        await reach();
        expire();
        if (realtimeId !== mode.id) throw refused(400, "unknown_call");
        if (mode.state === "ended") return { mode, replay: true };
        if (request.expectedVersion !== mode.version) throw refused(409, "stale_version");
        ended.push(request.reason);
        mode = { ...mode, state: "ended", version: mode.version + 1 };
        return { mode, replay: false };
      },
    },
  });
  const statuses: string[] = [];
  controller.subscribe(({ status }) => {
    if (statuses.at(-1) !== status) statuses.push(status);
  });
  return {
    controller,
    lives,
    requests,
    held,
    tracks,
    ended,
    released,
    rows,
    hooks,
    network,
    spokenStop,
    speaker,
    /** Whether the person hears this session. */
    hears: (index: number) =>
      !speaker.muted && speaker.srcObject === lives[index]!.stream && lives[index]!.track.enabled,
    /**
     * Whether the voice is asked to close and confirms it, as only GPT-Live is,
     * whether it closes when its connection is aborted, as ours do, and what
     * happens to every new session after a while.
     */
    voice,
    statuses,
    /** The server's side of the latest call. */
    mode: () => mode,
    /** How many calls the server has begun. */
    calls: () => calls,
    heartbeats: () => heartbeats,
    status: () => controller.snapshot().status,
    /** The stored transcript, in order. */
    transcript: () =>
      stored
        .filter((entry) => entry.kind.endsWith("_transcript"))
        .map((entry) => `${entry.kind.replace("_transcript", "")}: ${entry.text}`),
    /** The agent's work gives the call something to say, or only to know. */
    update(text: string, channel: "speakable" | "commentary") {
      const sequence = rows.length + 1;
      rows.push({
        id: `11111111-1111-4111-8111-${String(sequence).padStart(12, "0")}`,
        operationId: `33333333-3333-4333-8333-${String(sequence).padStart(12, "0")}`,
        sequence,
        direction: "outbound",
        kind: "session_update",
        delegationItemId: null,
        text,
        payload: { channel },
        clientAckedAt: null,
        providerAckedAt: null,
      } as unknown as SessionRealtimeLedgerEntry);
    },
    /** The person hears and is heard by this session, and by no other. */
    expectOnlyIn(index: number) {
      lives.forEach((live, at) => {
        expect({ at, microphone: !live.closed && live.microphone === tracks.at(-1) }).toEqual({
          at,
          microphone: at === index,
        });
        expect({ at, muted: live.closed || live.muted }).toEqual({ at, muted: at !== index });
      });
    },
    expectReleased() {
      expect(lives.map((live) => live.closed)).toEqual(lives.map(() => true));
      expect(tracks.map((track) => track.readyState)).toEqual(tracks.map(() => "ended"));
    },
    /** Until the replacement is requested, with the call quiet or not. */
    async untilDue() {
      await controller.start();
      await pass(15 * MINUTE + 250);
    },
  };
}
