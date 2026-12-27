import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createAzureLiveTransportStarter } from "../src/azure-live-transport";
import { createCodexRealtimeController } from "../src/codex-realtime-controller";
import {
  BUSY_RETRY_LIMIT_MS,
  BUSY_RETRY_SERVER_WAIT_LIMIT_MS,
  BUSY_RETRY_SPREAD_MS,
  BUSY_RETRY_WAITS_MS,
  busyRetryDelayMs,
} from "../src/codex-realtime-controller/timing";
import { OpenGeniApiError } from "../src/errors";
import type { SessionRealtimeMode } from "../src/types";
import { SESSION_ID, WORKSPACE_ID } from "./helpers";

const SDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const REALTIME_ID = "33333333-3333-4333-8333-333333333333";

/** The API's answer when the voice provider refuses a call start as busy. */
function busyError(retryAfterSeconds?: number): OpenGeniApiError {
  return apiError(429, "rate_limited", retryAfterSeconds);
}

function apiError(status: number, reason: string, retryAfterSeconds?: number): OpenGeniApiError {
  return new OpenGeniApiError(
    status,
    JSON.stringify({
      error: {
        status,
        code: status === 429 ? "limit_exceeded" : "upstream_unavailable",
        message: "Hosted voice connection was rejected",
        retryable: true,
        details: { reason, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) },
      },
    }),
  );
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 60; turn += 1) await new Promise((done) => setImmediate(done));
}

/** A clock whose timers run only when the test advances it. */
function clockFixture() {
  let time = Date.parse("2026-07-29T07:00:00.000Z");
  let nextId = 1;
  const timers = new Map<number, { at: number; every: number | null; callback: () => void }>();
  const add = (callback: () => void, delay: number, every: number | null) => {
    const id = nextId++;
    timers.set(id, { at: time + delay, every, callback });
    return id;
  };
  return {
    start: time,
    now: () => new Date(time),
    setTimeout: (callback: () => void, delay: number) => add(callback, delay, null),
    clearTimeout: (id: unknown) => void timers.delete(id as number),
    setInterval: (callback: () => void, delay: number) => add(callback, delay, delay),
    clearInterval: (id: unknown) => void timers.delete(id as number),
    async advance(ms: number) {
      const end = time + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end);
        if (due.length === 0) break;
        const [id, timer] = due.reduce((first, next) => (next[1].at < first[1].at ? next : first));
        time = Math.max(time, timer.at);
        if (timer.every === null) timers.delete(id);
        else timer.at += timer.every;
        timer.callback();
        await settle();
      }
      time = end;
      await settle();
    },
  };
}

type Answer = "connect" | "hold" | Error;

/** A call whose connection attempts get `answers` in order; the last one repeats. */
function call(...answers: Answer[]) {
  const clock = clockFixture();
  const attempts: number[] = [];
  const ended: string[] = [];
  const peers: Array<{ peer: RTCPeerConnection; fail(): void; heal(): void }> = [];
  const tracks: Array<{ readyState: string }> = [];
  const held: Array<(error: Error) => void> = [];
  const script = { answers, failEnd: false };
  let current: SessionRealtimeMode;
  let uuid = 0;
  const stored = new Map<string, string>();
  const options: Parameters<typeof createCodexRealtimeController>[0] = {
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    storage: {
      getItem: (key) => stored.get(key) ?? null,
      setItem: (key, value) => void stored.set(key, value),
      removeItem: (key) => void stored.delete(key),
    },
    randomUUID: () => `50000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`,
    remoteAudio: {
      play: async () => undefined,
      pause: () => undefined,
    } as unknown as HTMLAudioElement,
    ...clock,
    getUserMedia: async () => {
      const track = Object.assign(new EventTarget(), {
        kind: "audio",
        enabled: true,
        readyState: "live",
        stop: () => (track.readyState = "ended"),
      });
      tracks.push(track);
      return {
        getAudioTracks: () => [track],
        getTracks: () => [track],
      } as unknown as MediaStream;
    },
    createPeerConnection: () => {
      const events = Object.assign(new EventTarget(), {
        label: "oai-events",
        readyState: "open",
        // GPT-Live confirms a close and may leave the channel itself open.
        send: (data: string) => {
          if (JSON.parse(data).type !== "session.close") return;
          queueMicrotask(() =>
            events.dispatchEvent(
              new MessageEvent("message", { data: JSON.stringify({ type: "session.closed" }) }),
            ),
          );
        },
        close: () => undefined,
      });
      const peer = Object.assign(new EventTarget(), {
        connectionState: "connected",
        iceConnectionState: "connected",
        localDescription: null as unknown,
        createDataChannel: () => events,
        addTrack: () => ({}),
        createOffer: async () => ({ type: "offer", sdp: SDP }),
        setLocalDescription: async (description: unknown) => {
          peer.localDescription = description;
        },
        setRemoteDescription: async () => undefined,
        close: () => undefined,
      });
      const change = (state: string) => {
        peer.connectionState = state;
        peer.iceConnectionState = state;
        peer.dispatchEvent(new Event("connectionstatechange"));
      };
      peers.push({
        peer: peer as unknown as RTCPeerConnection,
        fail: () => change("failed"),
        heal: () => change("connected"),
      });
      return peer as unknown as RTCPeerConnection;
    },
    client: {
      beginSessionRealtime: async (_workspaceId, _sessionId, request) => {
        current = {
          id: REALTIME_ID,
          sessionId: SESSION_ID,
          operationId: request.operationId,
          browserInstanceId: request.browserInstanceId,
          model: (options.model ?? "gpt-live-1-boulder-alpha") as "gpt-live-1-boulder-alpha",
          state: "active",
          version: 1,
          connectionEpoch: 1,
          leaseExpiresAt: "2026-07-29T09:00:00.000Z",
          lastHeartbeatAt: "2026-07-29T07:00:00.000Z",
          startedAt: "2026-07-29T07:00:00.000Z",
          endedAt: null,
          endReason: null,
        };
        return { mode: current, replay: false };
      },
      negotiateCodexRealtimeWebrtc: async (_workspaceId, _sessionId, request) => {
        attempts.push((clock.now().getTime() - clock.start) / 1_000);
        const answer = script.answers.length > 1 ? script.answers.shift()! : script.answers[0]!;
        if (answer === "hold") {
          // Ignores its abort, as an answer already on its way does.
          return await new Promise((_resolve, reject) => held.push(reject));
        }
        if (answer instanceof Error) throw answer;
        return {
          sdp: SDP,
          version: "v3",
          model: (options.model ?? "gpt-live-1-boulder-alpha") as "gpt-live-1-boulder-alpha",
          connectionId: `30000000-0000-4000-8000-${String(attempts.length).padStart(12, "0")}`,
          connectionEpoch: request.rotate ? current.connectionEpoch + 1 : current.connectionEpoch,
          startupFenceSequence: 0,
          modeVersion: current.version,
          replay: false,
        };
      },
      activateCodexRealtimeConnection: async (_w, _s, _r, _c, request) => {
        current = {
          ...current,
          version: current.version + 1,
          connectionEpoch: request.connectionEpoch,
        };
        return { mode: current, replay: false };
      },
      heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
      syncSessionRealtimeLedger: async () => ({ accepted: [], outbound: [] }),
      endSessionRealtime: async (_w, _s, _r, request) => {
        if (script.failEnd) throw new TypeError("Failed to fetch");
        ended.push(request.reason);
        current = { ...current, state: "ended", version: current.version + 1 };
        return { mode: current, replay: false };
      },
    },
  };
  const controller = createCodexRealtimeController(options);
  const statuses: string[] = [];
  controller.subscribe((snapshot) => {
    if (statuses.at(-1) !== snapshot.status) statuses.push(snapshot.status);
  });
  return {
    controller,
    options,
    clock,
    attempts,
    ended,
    peers,
    held,
    script,
    statuses,
    snapshot: () => controller.snapshot(),
    microphoneLive: () => tracks.some((track) => track.readyState === "live"),
    microphones: tracks,
  };
}

let random: ReturnType<typeof spyOn<Math, "random">>;
beforeEach(() => void (random = spyOn(Math, "random")));
afterEach(() => random.mockRestore());

describe("the waits of a busy call", () => {
  test("follow the server's wait, else the table, and stop at the limit", () => {
    const [first, second, last] = BUSY_RETRY_WAITS_MS;
    const wait = (refusals: number, elapsedMs: number, retryAfterMs: number | null = null) =>
      busyRetryDelayMs({ refusals, elapsedMs, retryAfterMs });
    expect([wait(1, 0), wait(2, 0), wait(3, 0), wait(9, 0)]).toEqual([first, second, last, last]);
    expect(wait(1, 0, 42_000)).toBe(42_000);
    // Never sooner than the server said: give up when that is past its limit.
    expect(wait(1, 0, BUSY_RETRY_SERVER_WAIT_LIMIT_MS)).toBe(BUSY_RETRY_SERVER_WAIT_LIMIT_MS);
    expect(wait(1, 1, BUSY_RETRY_SERVER_WAIT_LIMIT_MS)).toBeNull();
    // Without one, the last try lands on the limit.
    expect(wait(4, BUSY_RETRY_LIMIT_MS - 5_000)).toBe(5_000);
    expect(wait(5, BUSY_RETRY_LIMIT_MS)).toBeNull();
  });
});

describe("a call the voice service is too busy for", () => {
  test("keeps trying with longer waits, says so throughout, then ends as busy", async () => {
    const busy = call(busyError());
    // The start goes on by itself, so it is no failure to report.
    await busy.controller.start();
    expect(busy.snapshot()).toMatchObject({
      status: "recovering",
      failureCode: "rate_limited",
      busyRetry: { reconnecting: false, retryAt: null },
    });
    const seen = new Set<string>();
    busy.controller.subscribe((snapshot) => {
      if (snapshot.status === "recovering") seen.add(JSON.stringify(snapshot.busyRetry));
    });
    await busy.clock.advance(89_000);
    expect(busy.attempts).toEqual([0, 10, 30, 60]);
    // The reason holds steady through every wait and try.
    expect([...seen]).toEqual(['{"reconnecting":false,"retryAt":null}']);
    expect(busy.microphones).toHaveLength(1);

    await busy.clock.advance(1_000);
    expect(busy.attempts).toEqual([0, 10, 30, 60, 90]);
    expect(busy.snapshot()).toMatchObject({
      status: "error",
      mode: null,
      failureCode: "rate_limited",
      busyRetry: null,
      microphone: "inactive",
    });
    expect(busy.microphoneLive()).toBe(false);
    expect(busy.ended).toEqual(["user_stop"]);
    await busy.clock.advance(600_000);
    expect(busy.attempts).toHaveLength(5);
  });

  test("waits as long as the server asks, and says until when", async () => {
    random.mockReturnValue(0);
    const busy = call(busyError(59), busyError(12), "connect");
    await busy.controller.start();
    expect(busy.snapshot().busyRetry).toEqual({
      reconnecting: false,
      retryAt: busy.clock.start + 59_000,
    });
    await busy.clock.advance(58_000);
    expect(busy.attempts).toEqual([0]);
    // One try when the time is up; its refusal brings the new time.
    await busy.clock.advance(1_000);
    expect(busy.attempts).toEqual([0, 59]);
    expect(busy.snapshot().busyRetry?.retryAt).toBe(busy.clock.start + 71_000);
    await busy.clock.advance(12_000);
    expect(busy.attempts).toEqual([0, 59, 71]);
    expect(busy.snapshot()).toMatchObject({ status: "active", failureCode: null, busyRetry: null });
    await busy.controller.stop();
  });

  test("people waiting for the same place spread out after the time is up", async () => {
    random.mockReturnValue(0.5);
    const busy = call(busyError(10), "connect");
    await busy.controller.start();
    // The time shown is the server's own.
    expect(busy.snapshot().busyRetry?.retryAt).toBe(busy.clock.start + 10_000);
    await busy.clock.advance(20_000);
    expect(busy.attempts).toEqual([0, 10 + BUSY_RETRY_SPREAD_MS / 2_000]);
    await busy.controller.stop();
  });

  test("ends when others keep taking the place, minute after minute", async () => {
    random.mockReturnValue(0);
    const busy = call(busyError(60));
    await busy.controller.start();
    await busy.clock.advance(600_000);
    expect(busy.attempts).toEqual([0, 60, 120, 180]);
    expect(busy.snapshot()).toMatchObject({ status: "error", failureCode: "rate_limited" });
    expect(busy.microphoneLive()).toBe(false);
  });

  test("a wait longer than the limit ends the call at once, and the start fails as busy", async () => {
    const busy = call(busyError(600));
    await expect(busy.controller.start()).rejects.toMatchObject({ status: 429 });
    expect(busy.snapshot()).toMatchObject({ status: "error", failureCode: "rate_limited" });
    expect(busy.microphoneLive()).toBe(false);
    await busy.clock.advance(700_000);
    expect(busy.attempts).toEqual([0]);
  });

  test("another failure keeps its quick retries and drops the busy state", async () => {
    const busy = call(busyError(), apiError(502, "provider_error"));
    await busy.controller.start();
    await busy.clock.advance(10_000);
    expect(busy.snapshot()).toMatchObject({
      status: "recovering",
      failureCode: "provider_error",
      busyRetry: null,
    });
    await busy.clock.advance(12_000);
    expect(busy.attempts).toEqual([0, 10, 12, 17, 22]);
    await busy.controller.stop();
  });

  test("the call's own events don't start a try early", async () => {
    const busy = call(busyError());
    await busy.controller.start();
    const { mode } = busy.snapshot();
    await busy.controller.observeLifecycle(null);
    await busy.controller.observeLifecycle({
      state: "active",
      realtimeId: REALTIME_ID,
      operationId: mode!.operationId,
      leaseExpiresAt: mode!.leaseExpiresAt,
    } as Parameters<typeof busy.controller.observeLifecycle>[0]);
    expect(busy.attempts).toEqual([0]);
    await busy.controller.stop();
  });
});

describe("cancelling a busy call", () => {
  test("during a wait: no more tries, and the microphone is let go at once", async () => {
    const busy = call(busyError());
    await busy.controller.start();
    expect(busy.microphoneLive()).toBe(true);
    const stopping = busy.controller.stop();
    // Before the server has answered anything.
    expect(busy.microphoneLive()).toBe(false);
    await stopping;
    expect(busy.snapshot()).toMatchObject({
      status: "idle",
      mode: null,
      error: null,
      failureCode: null,
      busyRetry: null,
    });
    expect(busy.ended).toEqual(["user_stop"]);
    await busy.clock.advance(600_000);
    expect(busy.attempts).toEqual([0]);
  });

  test("during the wait the server asked for: no call starts when it is up", async () => {
    const busy = call(busyError(59), "connect");
    await busy.controller.start();
    await busy.clock.advance(58_000);
    await busy.controller.stop();
    expect(busy.snapshot()).toMatchObject({ status: "idle", busyRetry: null });
    await busy.clock.advance(600_000);
    expect(busy.attempts).toEqual([0]);
  });

  test("during a try: its late refusal starts nothing", async () => {
    const busy = call(busyError(), "hold");
    await busy.controller.start();
    await busy.clock.advance(10_000);
    expect(busy.attempts).toEqual([0, 10]);
    const stopping = busy.controller.stop();
    expect(busy.microphoneLive()).toBe(false);
    await stopping;
    busy.held[0]!(busyError());
    await busy.clock.advance(600_000);
    expect(busy.attempts).toEqual([0, 10]);
    expect(busy.snapshot()).toMatchObject({ status: "idle", busyRetry: null, error: null });
    expect(busy.microphoneLive()).toBe(false);
    expect(busy.statuses).toEqual(["idle", "starting", "recovering", "stopping", "idle"]);
  });

  test("holds when the server can't be told", async () => {
    const busy = call(busyError());
    await busy.controller.start();
    busy.script.failEnd = true;
    await busy.controller.stop();
    expect(busy.snapshot().status).toBe("idle");
    await busy.clock.advance(600_000);
    expect(busy.attempts).toEqual([0]);
    expect(busy.microphoneLive()).toBe(false);
  });

  test("leaves the next call free to start", async () => {
    const busy = call(busyError(), "connect");
    await busy.controller.start();
    await busy.controller.stop();
    await busy.controller.start();
    expect(busy.snapshot().status).toBe("active");
    await busy.controller.stop();
  });
});

describe("a call that was already under way", () => {
  test("says it is reconnecting when it dropped, and can be cancelled", async () => {
    const dropped = call("connect", busyError());
    await dropped.controller.start();
    dropped.peers[0]!.fail();
    await dropped.clock.advance(250);
    expect(dropped.attempts).toEqual([0, 0.25]);
    expect(dropped.snapshot()).toMatchObject({
      status: "recovering",
      busyRetry: { reconnecting: true, retryAt: null },
    });
    const stopping = dropped.controller.stop();
    expect(dropped.microphoneLive()).toBe(false);
    await stopping;
    expect(dropped.snapshot().status).toBe("idle");
  });

  test("ends as busy after the same time", async () => {
    const dropped = call("connect", busyError());
    await dropped.controller.start();
    dropped.peers[0]!.fail();
    await dropped.clock.advance(90_250);
    expect(dropped.attempts).toEqual([0, 0.25, 10.25, 30.25, 60.25, 90.25]);
    expect(dropped.snapshot()).toMatchObject({ status: "error", failureCode: "rate_limited" });
    expect(dropped.microphoneLive()).toBe(false);
  });

  test("a planned replacement refused as busy leaves the working call alone", async () => {
    const live = call("connect", busyError(), busyError(), "connect");
    await live.controller.start();
    await live.clock.advance(20 * 60_000);
    expect(live.attempts[0]).toBe(0);
    expect(live.attempts[1]).toBeGreaterThanOrEqual(900);
    // Not a dropped call: it never says so, and never ends.
    expect(live.attempts).toHaveLength(4);
    expect(live.attempts[2]! - live.attempts[1]!).toBeGreaterThanOrEqual(30);
    expect(live.snapshot()).toMatchObject({ status: "active", busyRetry: null });
    expect(live.statuses).not.toContain("error");
    expect(live.ended).toEqual([]);
    await live.controller.stop();
  });

  test("a planned GPT-Live replacement on a host that must end the old session first reconnects", async () => {
    random.mockReturnValue(0);
    const live = call("connect", busyError(59), "connect");
    const model = (live.options.model = "opengeni-azure/gpt-live-1");
    const controller = createCodexRealtimeController({
      ...live.options,
      model,
      startTransport: createAzureLiveTransportStarter({
        createPeerConnection: live.options.createPeerConnection!,
        remoteAudio: live.options.remoteAudio!,
      }),
    });
    await controller.start();
    await live.clock.advance(920_000);
    expect(live.attempts).toHaveLength(2);
    // This peer can't exchange tracks. The session is over, so the call must not look alive meanwhile.
    expect(controller.snapshot()).toMatchObject({
      status: "recovering",
      busyRetry: {
        reconnecting: true,
        retryAt: live.clock.start + live.attempts[1]! * 1_000 + 59_000,
      },
    });
    await live.clock.advance(59_000);
    expect(live.attempts).toHaveLength(3);
    expect(controller.snapshot()).toMatchObject({ status: "active", busyRetry: null });
    await controller.stop();
  });

  test("a short drop that heals during the wait goes on, and is replaced later", async () => {
    random.mockReturnValue(0);
    const live = call("connect", busyError(59), "connect");
    await live.controller.start();
    live.peers[0]!.fail();
    await live.clock.advance(1_000);
    expect(live.snapshot().busyRetry).toMatchObject({ reconnecting: true });
    live.peers[0]!.heal();
    await settle();
    expect(live.snapshot()).toMatchObject({ status: "active", error: null, busyRetry: null });
    expect(live.microphoneLive()).toBe(true);
    await live.clock.advance(50_000);
    expect(live.attempts).toHaveLength(2);
    await live.clock.advance(30_000);
    expect(live.attempts).toHaveLength(3);
    expect(live.snapshot().status).toBe("active");
    await live.controller.stop();
  });

  test("a reload that is refused also reads as reconnecting", async () => {
    const first = call("connect", busyError());
    await first.controller.start();
    const { mode } = first.snapshot();
    first.controller.close();
    const reloaded = createCodexRealtimeController(first.options);
    await reloaded.observeLifecycle({
      state: "active",
      realtimeId: REALTIME_ID,
      operationId: mode!.operationId,
      leaseExpiresAt: mode!.leaseExpiresAt,
    } as Parameters<typeof reloaded.observeLifecycle>[0]);
    expect(reloaded.snapshot()).toMatchObject({
      status: "recovering",
      busyRetry: { reconnecting: true, retryAt: null },
    });
    await reloaded.stop();
  });
});
