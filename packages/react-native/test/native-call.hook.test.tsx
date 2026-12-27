import { describe, expect, test } from "bun:test";
import { act } from "react";
import type { SessionRealtimeControllerSnapshot } from "@opengeni/sdk/realtime";
import { registerDom, renderHook } from "../../react/test/render-hook";
import {
  nativeCallRecordingMark,
  nativeCallPhaseLive,
  nativeRealtimeModelSupported,
  useNativeRealtimeCall,
  type NativeCallAdapter,
  type NativeCallEvent,
  type NativeCallRealtime,
} from "../src/realtime/native-call";
import { parseNativeCallEvent } from "../src/realtime/call-events";

registerDom();

function snapshot(
  status: SessionRealtimeControllerSnapshot["status"],
  inputMuted = false,
): SessionRealtimeControllerSnapshot {
  return {
    status,
    realtimeId: null,
    mode: null,
    bridge: null,
    microphone: "inactive",
    inputMuted,
    audibleOutput: "inactive",
    outputMuted: false,
    connectionGeneration: 0,
    reconnectAttempt: 0,
    diagnostic: null,
    error: status === "error" ? "Voice failed" : null,
  };
}

function fakeRealtime() {
  const log: string[] = [];
  const realtime: NativeCallRealtime = {
    snapshot: snapshot("idle"),
    canStart: true,
    admissionBlocker: null,
    start: async () => void log.push("realtime.start"),
    stop: async () => void log.push("realtime.stop"),
    setInputMuted: (muted) => void log.push(`realtime.mute:${muted}`),
  };
  return { realtime, log };
}

function fakeCall() {
  const log: string[] = [];
  let lastCallId: string | null = null;
  let listener: ((event: NativeCallEvent) => void) | null = null;
  const call: NativeCallAdapter = {
    startCall: async ({ callId, title }) => {
      lastCallId = callId;
      log.push(`call.start:${title}`);
    },
    reportConnected: () => void log.push("call.connected"),
    endCall: async (_id, reason = "ended") => void log.push(`call.end:${reason}`),
    setMuted: async (_id, muted) => void log.push(`call.mute:${muted}`),
    setSpeaker: async (on) => void log.push(`call.speaker:${on}`),
    subscribe: (next) => {
      listener = next;
      return () => (listener = null);
    },
    takePendingStartRequest: async () => null,
  };
  return {
    call,
    log,
    callId: () => lastCallId!,
    emit: (event: NativeCallEvent) => listener?.(event),
  };
}

async function setup() {
  const voice = fakeRealtime();
  const system = fakeCall();
  const hook = await renderHook(
    (realtime: NativeCallRealtime) =>
      useNativeRealtimeCall({ realtime, call: system.call, title: "Release plan" }),
    voice.realtime,
  );
  const status = async (next: SessionRealtimeControllerSnapshot["status"], muted = false) =>
    await hook.rerender({ ...voice.realtime, snapshot: snapshot(next, muted) });
  return { voice, system, hook, status };
}

describe("native realtime call", () => {
  test("the call view shows the recording mark from the moment the recording starts", () => {
    // The caller's voice is already being kept while the server creates it.
    expect(nativeCallRecordingMark("starting")).toBe("recording");
    expect(nativeCallRecordingMark("recording")).toBe("recording");
    expect(nativeCallRecordingMark("interrupted")).toBe("interrupted");
    expect(nativeCallRecordingMark("stopped")).toBeNull();
    expect(nativeCallRecordingMark("failed")).toBeNull();
    expect(nativeCallRecordingMark(null)).toBeNull();
    expect(nativeCallRecordingMark(undefined)).toBeNull();
  });

  test.each([null, "explicit-session"])(
    "preserves the requested Phone-recents handle (%s)",
    async (target) => {
      const voice = fakeRealtime();
      const system = fakeCall();
      let recorded: string | null | undefined;
      const original = system.call.startCall;
      system.call.startCall = async (input) => {
        recorded = input.target;
        await original(input);
      };
      const hook = await renderHook(
        () =>
          useNativeRealtimeCall({
            realtime: voice.realtime,
            call: system.call,
            title: "Call",
            target,
          }),
        undefined,
      );
      await act(async () => {
        await hook.result.current.start();
      });
      expect(recorded).toBe(target);
      await hook.unmount();
    },
  );
  test("reports the system call, starts voice, and shows connected once voice is live", async () => {
    const { voice, system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    expect(system.log).toEqual(["call.start:Release plan"]);
    expect(voice.log).toEqual(["realtime.start"]);
    expect(hook.result.current.systemCall).toBe(true);
    expect(hook.result.current.phase).toBe("connecting");
    await status("starting");
    await status("active");
    await status("active");
    expect(hook.result.current.phase).toBe("active");
    expect(system.log.filter((entry) => entry === "call.connected")).toHaveLength(1);
  });

  test("an adapter that only sets up call audio (Android) is driven like a call without claiming a system call", async () => {
    const voice = fakeRealtime();
    const system = fakeCall();
    system.call.showsSystemCall = false;
    const hook = await renderHook(
      (realtime: NativeCallRealtime) =>
        useNativeRealtimeCall({ realtime, call: system.call, title: "Plan" }),
      voice.realtime,
    );
    await act(async () => await hook.result.current.start());
    expect(hook.result.current.systemCall).toBe(false);
    expect(hook.result.current.speaker).toBe(true);
    await hook.rerender({ ...voice.realtime, snapshot: snapshot("active") });
    await act(async () => await hook.result.current.end());
    expect(system.log).toEqual(["call.start:Plan", "call.connected", "call.end:ended"]);
    await hook.unmount();
  });

  test("a live call that is silent on one side says why, and stops once audio flows", async () => {
    const { voice, hook } = await setup();
    await act(async () => await hook.result.current.start());
    const silent = (kind: "no_input_audio" | "output_silent" | null, inputMuted = false) =>
      hook.rerender({
        ...voice.realtime,
        snapshot: {
          ...snapshot("active", inputMuted),
          diagnostic: kind
            ? { kind, message: kind, recoverable: true, connectionGeneration: 1, attempt: 0 }
            : null,
        },
      });
    await silent(null);
    expect(hook.result.current.notice).toBeNull();
    await silent("no_input_audio");
    expect(hook.result.current.notice).toBe(
      "Your microphone isn't picking up any sound. Check that no other app is using it.",
    );
    // Muting silences the microphone on purpose.
    await silent("no_input_audio", true);
    expect(hook.result.current.notice).toBeNull();
    await silent("output_silent");
    expect(hook.result.current.notice).toBe(
      "A reply arrived but couldn't be played. Check your volume.",
    );
    await silent(null);
    expect(hook.result.current.notice).toBeNull();
  });

  test("hanging up from the lock screen stops voice", async () => {
    const { voice, system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("active");
    await act(async () => {
      system.emit({ type: "ended", callId: "someone-else" });
    });
    expect(voice.log).not.toContain("realtime.stop");
    await act(async () => {
      system.emit({ type: "ended", callId: system.callId() });
    });
    expect(voice.log).toContain("realtime.stop");
    expect(hook.result.current.phase).toBe("idle");
    // The system already ended it; the app must not end it again.
    expect(system.log.filter((entry) => entry.startsWith("call.end"))).toEqual([]);
  });

  test("voice failing ends the system call and leaves a failed call with its error", async () => {
    const { system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("error");
    expect(system.log).toContain("call.end:failed");
    // Failed, not idle: the screen must not read as a call still connecting.
    expect(hook.result.current.phase).toBe("failed");
    // A controller that reports no codes words its own error.
    expect(hook.result.current.error).toBe("Voice failed");
    expect(hook.result.current.microphoneFailure).toBeNull();
  });

  test("a call counts as on (Stop hidden) only while live or reconnecting", async () => {
    const { hook, status } = await setup();
    expect(nativeCallPhaseLive(hook.result.current.phase)).toBe(false);
    await act(async () => await hook.result.current.start());
    await status("starting");
    expect(nativeCallPhaseLive(hook.result.current.phase)).toBe(false);
    await status("active");
    expect(hook.result.current.phase).toBe("active");
    expect(nativeCallPhaseLive(hook.result.current.phase)).toBe(true);
    await status("recovering");
    expect(hook.result.current.phase).toBe("reconnecting");
    expect(nativeCallPhaseLive(hook.result.current.phase)).toBe(true);
    // It fails: Stop comes back.
    await status("error");
    expect(hook.result.current.phase).toBe("failed");
    expect(nativeCallPhaseLive(hook.result.current.phase)).toBe(false);
    expect(nativeCallPhaseLive("ending")).toBe(false);
    expect(nativeCallPhaseLive("idle")).toBe(false);
  });

  test("a busy voice service keeps the call trying, says so, and End cancels it", async () => {
    const { voice, system, hook, status } = await setup();
    const busy = (reconnecting: boolean) =>
      hook.rerender({
        ...voice.realtime,
        snapshot: {
          ...snapshot("recovering"),
          error: "Hosted voice connection was rejected",
          failureCode: "rate_limited",
          busyRetry: { reconnecting, retryAt: 60_000 },
        },
      });
    await act(async () => await hook.result.current.start());
    await busy(false);
    expect(hook.result.current).toMatchObject({
      phase: "connecting",
      busy: { retryAt: 60_000 },
      error: null,
    });
    await status("active");
    expect(hook.result.current).toMatchObject({ phase: "active", busy: null });
    await busy(true);
    expect(hook.result.current).toMatchObject({
      phase: "reconnecting",
      busy: { retryAt: 60_000 },
      error: null,
    });
    await act(async () => await hook.result.current.end());
    expect(hook.result.current).toMatchObject({ phase: "idle", busy: null });
    expect(voice.log).toContain("realtime.stop");
    expect(system.log).toContain("call.end:ended");
  });

  test("a call that gives up on a busy service asks the person to try again", async () => {
    const { voice, hook } = await setup();
    await act(async () => await hook.result.current.start());
    await hook.rerender({
      ...voice.realtime,
      snapshot: { ...snapshot("error"), failureCode: "rate_limited" },
    });
    expect(hook.result.current).toMatchObject({
      phase: "failed",
      busy: null,
      error: "Voice calls are busy right now. Try again in a minute.",
    });
  });

  test("a coded failure reads in the host's words", async () => {
    const { voice, hook } = await setup();
    await act(async () => await hook.result.current.start());
    await hook.rerender({
      ...voice.realtime,
      snapshot: {
        ...snapshot("error"),
        error: "Connected Codex subscription is not compatible with realtime V3.",
        failureCode: "incompatible",
      },
    });
    expect(hook.result.current.phase).toBe("failed");
    expect(hook.result.current.error).toBe(
      "Your connected subscription doesn't include voice calls.",
    );
  });

  test("an uncoded server failure reads generically, not as server text", async () => {
    const { voice, hook } = await setup();
    await act(async () => await hook.result.current.start());
    await hook.rerender({
      ...voice.realtime,
      snapshot: {
        ...snapshot("error"),
        error: "Codex realtime request is invalid.",
        failureCode: null,
      },
    });
    expect(hook.result.current.error).toBe("The call couldn't start. Try again.");
  });

  test("starting again after a failure clears it", async () => {
    const { hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("error");
    expect(hook.result.current.phase).toBe("failed");
    await status("idle");
    await act(async () => await hook.result.current.start());
    expect(hook.result.current.phase).toBe("connecting");
    expect(hook.result.current.error).toBeNull();
  });

  test("a start that rejects on the microphone fails the call in the app's words", async () => {
    const { voice, system, hook } = await setup();
    const denied = Object.assign(new Error("Microphone access is blocked."), {
      name: "CodexRealtimeMicrophoneError",
      code: "permission_denied",
    });
    voice.realtime.start = async () => {
      throw denied;
    };
    await hook.rerender({ ...voice.realtime });
    await act(async () => {
      await expect(hook.result.current.start()).rejects.toBe(denied);
    });
    expect(system.log).toContain("call.end:failed");
    expect(hook.result.current.phase).toBe("failed");
    expect(hook.result.current.microphoneFailure).toBe("permission_denied");
    expect(hook.result.current.error).toBe(
      "Microphone access is off for this app. Allow it in Settings, then try again.",
    );
  });

  test("a microphone that can't start reads in the app's words, not the SDK's", async () => {
    const { voice, system, hook } = await setup();
    await act(async () => await hook.result.current.start());
    await hook.rerender({
      ...voice.realtime,
      snapshot: {
        ...snapshot("error"),
        microphone: "permission_denied",
        error: "Microphone access is blocked. Allow it in site settings, then try again.",
      },
    });
    expect(system.log).toContain("call.end:failed");
    expect(hook.result.current.phase).toBe("failed");
    expect(hook.result.current.microphoneFailure).toBe("permission_denied");
    expect(hook.result.current.error).toBe(
      "Microphone access is off for this app. Allow it in Settings, then try again.",
    );
  });

  test("ending in the app stops voice and hangs up normally", async () => {
    const { voice, system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("active");
    await act(async () => await hook.result.current.end());
    expect(voice.log).toContain("realtime.stop");
    expect(system.log).toContain("call.end:ended");
    expect(hook.result.current.phase).toBe("idle");
  });

  test("ending closes the call at once, however long the server takes to hear of it", async () => {
    const { voice, system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("active");
    voice.realtime.stop = () => new Promise<void>(() => void voice.log.push("realtime.stop"));
    await hook.rerender({ ...voice.realtime, snapshot: snapshot("active") });
    await act(async () => await hook.result.current.end());
    expect(voice.log).toContain("realtime.stop");
    expect(system.log).toContain("call.end:ended");
    expect(hook.result.current.phase).toBe("idle");
  });

  describe("ending a call while it is still starting", () => {
    // React Native has no DOMException: its abort errors are plain errors.
    const saved = Object.getOwnPropertyDescriptor(globalThis, "DOMException");
    const withoutDomException = async (run: () => Promise<void>) => {
      Reflect.deleteProperty(globalThis, "DOMException");
      try {
        await run();
      } finally {
        if (saved) Object.defineProperty(globalThis, "DOMException", saved);
      }
    };
    const abortError = () => Object.assign(new Error("Realtime stopped"), { name: "AbortError" });

    test("voice still connecting: the start ends quietly, not as a failed call", async () =>
      await withoutDomException(async () => {
        const { voice, system, hook } = await setup();
        let rejectStart!: (error: unknown) => void;
        voice.realtime.start = async () =>
          await new Promise<void>((_resolve, reject) => {
            rejectStart = reject;
          });
        // Whatever the stop leaves the start with, an abort included.
        voice.realtime.stop = async () => {
          voice.log.push("realtime.stop");
          rejectStart(abortError());
        };
        await hook.rerender({ ...voice.realtime });
        let starting!: Promise<void>;
        await act(async () => {
          starting = hook.result.current.start();
        });
        expect(hook.result.current.phase).toBe("connecting");
        await act(async () => await hook.result.current.end());
        await act(async () => await expect(starting).resolves.toBeUndefined());
        expect(voice.log).toContain("realtime.stop");
        expect(system.log.filter((entry) => entry.startsWith("call.end"))).toEqual([
          "call.end:ended",
        ]);
        expect(hook.result.current.error).toBeNull();
        expect(hook.result.current.phase).toBe("idle");
      }));

    test("hung up on the system call screen while voice connects: no failure either", async () =>
      await withoutDomException(async () => {
        const { voice, system, hook } = await setup();
        let rejectStart!: (error: unknown) => void;
        voice.realtime.start = async () =>
          await new Promise<void>((_resolve, reject) => {
            rejectStart = reject;
          });
        voice.realtime.stop = async () => {
          voice.log.push("realtime.stop");
          rejectStart(abortError());
        };
        await hook.rerender({ ...voice.realtime });
        let starting!: Promise<void>;
        await act(async () => {
          starting = hook.result.current.start();
        });
        await act(async () => system.emit({ type: "ended", callId: system.callId() }));
        await act(async () => await expect(starting).resolves.toBeUndefined());
        expect(voice.log).toContain("realtime.stop");
        expect(system.log).not.toContain("call.end:failed");
        expect(hook.result.current.error).toBeNull();
        expect(hook.result.current.phase).toBe("idle");
      }));

    test("the system still reporting the call: it is hung up, and voice never starts", async () => {
      const { voice, system, hook } = await setup();
      let reported!: () => void;
      const original = system.call.startCall;
      system.call.startCall = async (input) => {
        await original(input);
        await new Promise<void>((resolve) => {
          reported = resolve;
        });
      };
      await hook.rerender({ ...voice.realtime });
      let starting!: Promise<void>;
      await act(async () => {
        starting = hook.result.current.start();
      });
      await act(async () => await hook.result.current.end());
      await act(async () => {
        reported();
        await starting;
      });
      // The end came before the system showed the call; it is ended once shown.
      expect(system.log.filter((entry) => entry.startsWith("call.end"))).toEqual([
        "call.end:ended",
      ]);
      expect(voice.log).not.toContain("realtime.start");
      expect(hook.result.current.error).toBeNull();
      expect(hook.result.current.phase).toBe("idle");
    });

    test("a real failure while connecting still fails the call", async () => {
      const { voice, system, hook } = await setup();
      const failure = new Error("Voice is unavailable for this session");
      voice.realtime.start = async () => {
        throw failure;
      };
      await hook.rerender({ ...voice.realtime });
      await act(async () => {
        await expect(hook.result.current.start()).rejects.toBe(failure);
      });
      expect(system.log).toContain("call.end:failed");
      expect(hook.result.current.phase).toBe("failed");
    });
  });

  test("mute is mirrored between the app and the system call", async () => {
    const { voice, system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("active");
    await act(async () => hook.result.current.setMuted(true));
    expect(voice.log).toContain("realtime.mute:true");
    expect(system.log).toContain("call.mute:true");
  });

  test("an admission blocker refuses to start a call", async () => {
    const voice = fakeRealtime();
    const system = fakeCall();
    const hook = await renderHook(
      (realtime: NativeCallRealtime) =>
        useNativeRealtimeCall({ realtime, call: system.call, title: "Plan" }),
      { ...voice.realtime, canStart: false, admissionBlocker: "Resume this session first." },
    );
    await expect(hook.result.current.start()).rejects.toThrow("Resume this session first.");
    expect(system.log).toEqual([]);
  });

  test("works without a system call service", async () => {
    const voice = fakeRealtime();
    const hook = await renderHook(
      (realtime: NativeCallRealtime) => useNativeRealtimeCall({ realtime, title: "Plan" }),
      voice.realtime,
    );
    await act(async () => await hook.result.current.start());
    expect(voice.log).toEqual(["realtime.start"]);
    expect(hook.result.current.systemCall).toBe(false);
  });

  test("a refused system call still talks, as an in-app call", async () => {
    const voice = fakeRealtime();
    const system = fakeCall();
    system.call.startCall = async () => {
      throw new Error("CallKit refused the call");
    };
    const hook = await renderHook(
      (realtime: NativeCallRealtime) =>
        useNativeRealtimeCall({ realtime, call: system.call, title: "Plan" }),
      voice.realtime,
    );
    await act(async () => await hook.result.current.start());
    expect(voice.log).toEqual(["realtime.start"]);
    expect(hook.result.current.systemCall).toBe(false);
    expect(hook.result.current.error).toBeNull();
    await hook.rerender({ ...voice.realtime, snapshot: snapshot("active") });
    expect(hook.result.current.phase).toBe("active");
    await act(async () => hook.result.current.setMuted(true));
    await act(async () => await hook.result.current.end());
    // Nothing reaches the system for a call it never accepted.
    expect(system.log).toEqual([]);
    expect(voice.log).toContain("realtime.stop");
  });
});

describe("call audio route", () => {
  // The call adapter keeps the route stable while voice starts (on iOS, WebRTC
  // is given the call's own audio configuration), so the hook never moves the
  // route itself: it shows where audio plays and passes on the person's choice.
  const speakerCalls = (log: string[]) => log.filter((entry) => entry.startsWith("call.speaker"));

  test("a call starts on the loudspeaker and voice coming up does not touch the route", async () => {
    const { system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    expect(hook.result.current.speaker).toBe(true);
    await act(async () => {
      system.emit({ type: "routeChanged", route: "speaker", reason: "activated" });
    });
    await status("active");
    expect(speakerCalls(system.log)).toEqual([]);
    expect(hook.result.current.speaker).toBe(true);
    expect(hook.result.current.route).toBe("speaker");
  });

  test("the screen follows the route the person picks on the system call screen", async () => {
    const { system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("active");
    await act(async () => {
      system.emit({ type: "routeChanged", route: "receiver", reason: "override" });
    });
    expect(hook.result.current.speaker).toBe(false);
    expect(hook.result.current.route).toBe("receiver");
    expect(speakerCalls(system.log)).toEqual([]);
  });

  test("the person's choice in the app goes to the call adapter", async () => {
    const { system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("active");
    await act(async () => hook.result.current.setSpeaker(false));
    expect(speakerCalls(system.log)).toEqual(["call.speaker:false"]);
    expect(hook.result.current.speaker).toBe(false);
  });

  test("AirPods and headphones are shown as they are", async () => {
    const { system, hook, status } = await setup();
    await act(async () => await hook.result.current.start());
    await status("active");
    await act(async () => {
      system.emit({ type: "routeChanged", route: "bluetooth", reason: "newDevice" });
    });
    expect(speakerCalls(system.log)).toEqual([]);
    expect(hook.result.current.route).toBe("bluetooth");
    expect(hook.result.current.speaker).toBe(false);
  });
});

describe("native call events and models", () => {
  test("parses native events and drops unknown ones", () => {
    expect(parseNativeCallEvent({ type: "ended", callId: "a" })).toEqual({
      type: "ended",
      callId: "a",
    });
    expect(parseNativeCallEvent({ type: "routeChanged", route: "carplay" })).toEqual({
      type: "routeChanged",
      route: "other",
    });
    expect(
      parseNativeCallEvent({ type: "routeChanged", route: "receiver", reason: "categoryChange" }),
    ).toEqual({ type: "routeChanged", route: "receiver", reason: "categoryChange" });
    expect(
      parseNativeCallEvent({ type: "routeChanged", route: "speaker", reason: "wakeFromSleep" }),
    ).toEqual({ type: "routeChanged", route: "speaker", reason: "other" });
    expect(parseNativeCallEvent({ type: "startRequested" })).toEqual({
      type: "startRequested",
      target: null,
      workspaceId: null,
    });
    // A voice command names the chat's workspace with its session.
    expect(
      parseNativeCallEvent({ type: "startRequested", target: "s1", workspaceId: "w2" }),
    ).toEqual({ type: "startRequested", target: "s1", workspaceId: "w2" });
    // A workspace without a session is no target.
    expect(parseNativeCallEvent({ type: "startRequested", workspaceId: "w2" })).toEqual({
      type: "startRequested",
      target: null,
      workspaceId: null,
    });
    expect(parseNativeCallEvent({ type: "mystery" })).toBeNull();
  });

  test("only WebRTC voice models run natively", () => {
    expect(nativeRealtimeModelSupported("gpt-live-1-boulder-alpha")).toBe(true);
    expect(nativeRealtimeModelSupported("opengeni-azure/gpt-live-1")).toBe(true);
    expect(nativeRealtimeModelSupported("opengeni-azure/gpt-live-1.2")).toBe(true);
    expect(nativeRealtimeModelSupported("supergrok/grok-voice-think-fast-2.0")).toBe(false);
  });

  test("the camera starts on the back one, flips to the front, and a refused camera says so and leaves voice on", async () => {
    const voice = fakeRealtime();
    const system = fakeCall();
    const opened: string[] = [];
    const stopped: string[] = [];
    let refuse = false;
    let busy = false;
    const track = (name: string) =>
      ({
        id: name,
        kind: "video",
        stop: () => void stopped.push(name),
      }) as unknown as MediaStreamTrack;
    const shared: Array<string | null> = [];
    let current: NativeCallRealtime = {
      ...voice.realtime,
      snapshot: snapshot("active"),
      video: { available: true, source: null, track: null },
    };
    const hook = await renderHook(
      (realtime: NativeCallRealtime) =>
        useNativeRealtimeCall({
          realtime,
          call: system.call,
          title: "Camera",
          camera: async (facing = "back") => {
            if (refuse)
              throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
            if (busy && facing === "front" && !stopped.includes("back")) throw new Error("busy");
            opened.push(facing);
            return track(facing);
          },
        }),
      current,
    );
    current = {
      ...current,
      setVideoSource: async (source) => {
        shared.push(source ? source.track.id : null);
        current = {
          ...current,
          video: {
            available: true,
            source: source?.kind ?? null,
            track: source?.track ?? null,
          },
        };
      },
    };
    await hook.rerender(current);
    expect(hook.result.current.camera).toMatchObject({ on: false, facing: "back", denied: false });

    await act(async () => await hook.result.current.setCamera!(true));
    await hook.rerender(current);
    expect(opened).toEqual(["back"]);
    expect(hook.result.current.camera).toMatchObject({ on: true, facing: "back" });
    expect(hook.result.current.camera?.track).toMatchObject({ id: "back" });

    // A phone that can't open both cameras at once lets go of the back one first.
    busy = true;
    await act(async () => await hook.result.current.flipCamera!());
    await hook.rerender(current);
    expect(stopped).toEqual(["back"]);
    expect(opened).toEqual(["back", "front"]);
    expect(shared).toEqual(["back", "front"]);
    expect(hook.result.current.camera).toMatchObject({ on: true, facing: "front" });

    await act(async () => await hook.result.current.setCamera!(false));
    await hook.rerender(current);
    expect(shared.at(-1)).toBeNull();

    refuse = true;
    await act(async () => {
      await hook.result.current.setCamera!(true).catch(() => undefined);
    });
    await hook.rerender(current);
    expect(hook.result.current.camera).toMatchObject({ on: false, denied: true });
    expect(hook.result.current.phase).not.toBe("failed");
    await hook.unmount();
  });
});
