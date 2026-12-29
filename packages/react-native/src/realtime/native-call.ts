import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CodexRealtimeMicrophoneErrorCode,
  RealtimeVideoSource,
  SessionRealtimeControllerSnapshot,
} from "@opengeni/sdk/realtime";
import { sessionRealtimeUsesWebrtc } from "@opengeni/sdk/realtime";
import type { SessionRealtimeModel } from "@opengeni/sdk";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  realtimeErrorText,
  realtimeMicrophoneFailureCode,
  realtimeStartFailureText,
} from "@opengeni/react/session-realtime";

/** System events from the platform call service (CallKit on iOS). */
export type NativeCallEvent =
  /** The person ended the call from the system UI, lock screen or headset. */
  | { type: "ended"; callId: string }
  /** The person muted or unmuted from the system UI. */
  | { type: "muteChanged"; callId: string; muted: boolean }
  /**
   * The audio route changed (speaker, receiver, AirPods, CarPlay). `reason`
   * says why; builds that predate it send none.
   */
  | { type: "routeChanged"; route: NativeCallAudioRoute; reason?: NativeCallRouteChangeReason }
  /** The system activated or released the call audio session (forwarded to WebRTC). */
  | { type: "audioSessionActivated" }
  | { type: "audioSessionDeactivated" }
  /**
   * The system asked the app to start a call from outside it (Siri, the Phone
   * app's recents, an App Intent, a voice command or a shortcut). `target` is
   * the host's own call target, for example a session id, or absent for the
   * default. `workspaceId` names the target's workspace when the request knows
   * it (a voice command, or a recent call that recorded it).
   */
  | {
      type: "startRequested";
      target: string | null;
      workspaceId?: string | null;
      /**
       * Set when the request also waits natively until taken: the listener
       * then takes it with `takePendingStartRequest`, so it starts exactly once
       * even when this event and the launch-time take race.
       */
      requestId?: string | undefined;
    }
  /** The PushKit token agent calls ring changed (iOS). */
  | { type: "voipToken"; token: string | null }
  /** An agent's call is ringing this phone. */
  | { type: "incoming"; call: NativeIncomingCall }
  /** The person answered it on the ring screen. */
  | { type: "incomingAnswered"; call: NativeIncomingCall }
  /** The person declined it on the ring screen. */
  | { type: "incomingDeclined"; call: NativeIncomingCall }
  /** It stopped ringing on its own (its ring time ran out). */
  | { type: "incomingEnded"; callId: string; reason: "unanswered" };

/**
 * An agent's call ringing this phone (a VoIP push). `callId` is the call's id
 * on the server and the system call's id.
 */
export type NativeIncomingCall = {
  callId: string;
  sessionId: string;
  workspaceId: string;
  /** The person called, to pick the right account. */
  subjectId: string | null;
  /** Who calls: the chat, or the member the agent works for. */
  title: string | null;
  /** Why the agent calls. */
  reason: string | null;
  ringUntil: string | null;
  /** What the person did on this phone so far. */
  state: "ringing" | "answered" | "declined";
};

/** Why a ringing call ends without being answered here. */
export type NativeIncomingCallEndReason =
  | "answeredElsewhere"
  | "declinedElsewhere"
  | "unanswered"
  | "remoteEnded"
  | "failed";

export type NativeCallAudioRoute = "receiver" | "speaker" | "bluetooth" | "headphones" | "other";

/**
 * Why the call audio route changed. `categoryChange` is the audio session being
 * reconfigured, not the person; `activated` is the route the call starts on.
 */
export type NativeCallRouteChangeReason =
  | "activated"
  | "categoryChange"
  | "override"
  | "newDevice"
  | "oldDeviceUnavailable"
  | "configurationChange"
  | "other";

/**
 * The platform call service seam. The Opengeni Expo module implements it with
 * CallKit on iOS and with the phone's call audio setup on Android; hosts on
 * other platforms can implement it or omit it, in which case the realtime
 * session runs without a system call.
 */
export interface NativeCallAdapter {
  /**
   * Whether the system shows a started call (CallKit's call screen and
   * Recents, or Android's call notification). False where the adapter only
   * sets up call audio (Android without system calls). Absent means true.
   */
  showsSystemCall?: boolean | undefined;
  /** Report an outgoing call to the system and activate the call audio session. */
  startCall(call: { callId: string; title: string; target: string | null }): Promise<void>;
  /** The voice connection is live: the system call shows as connected. */
  reportConnected(callId: string): void;
  /** End the system call. `failed` reports a failure rather than a normal hang-up. */
  endCall(callId: string, reason?: "ended" | "failed"): Promise<void>;
  setMuted(callId: string, muted: boolean): Promise<void>;
  /** Route call audio to the loudspeaker, or back to the default route. */
  setSpeaker(on: boolean): Promise<void>;
  subscribe(listener: (event: NativeCallEvent) => void): () => void;
  /** A start request that launched the app before JavaScript subscribed. */
  takePendingStartRequest(): Promise<NativeCallStartRequest | null>;
  /**
   * Voice commands: replace the chats the system offers by name (Siri and the
   * Shortcuts app on iOS, launcher shortcuts on Android). Pass only the
   * signed-in account's commands, and none while signed out. Absent where the
   * platform or build has no voice commands.
   */
  setCallCommands?(commands: readonly NativeCallCommand[]): Promise<void>;
  /**
   * Ask the launcher to put a voice command on the home screen (Android).
   * Resolves false when the launcher cannot pin shortcuts. Absent elsewhere.
   */
  pinCallCommand?(command: NativeCallCommand): Promise<boolean>;
  /**
   * Agent calls (PushKit and CallKit on iOS). Absent where the platform cannot
   * ring the app: agents can then not call this phone.
   */
  incoming?: NativeIncomingCallAdapter | undefined;
}

/** A start request from outside the app, as `startRequested` carries it. */
export type NativeCallStartRequest = {
  target: string | null;
  workspaceId?: string | null;
  requestId?: string | undefined;
};

/**
 * A spoken command for one chat: saying its name ("Call Research in <app>")
 * starts a call straight into that chat. `id` stays the same across renames,
 * so shortcuts the person built on it keep working.
 */
export type NativeCallCommand = {
  id: string;
  workspaceId: string;
  sessionId: string;
  /** What the person says. */
  name: string;
  /** Other names Siri accepts for it. */
  synonyms?: readonly string[] | undefined;
};

/**
 * The system call handle of a session call: Phone recents call it back, so it
 * names the workspace as well as the session.
 */
export function nativeCallHandle(workspaceId: string, sessionId: string): string {
  return `${workspaceId}/${sessionId}`;
}

export interface NativeIncomingCallAdapter {
  /** The token the server rings this phone with, or null until iOS issues one. */
  getVoipToken(): Promise<string | null>;
  /** Calls that rang, or were answered or declined, before JavaScript listened. */
  takeIncomingCalls(): Promise<NativeIncomingCall[]>;
  /** Stop a ring that was settled elsewhere or rang out. */
  endIncomingCall(callId: string, reason: NativeIncomingCallEndReason): void;
  /**
   * Whether a ringing call may connect its voice session before the person
   * answers: the phone then sends silence and plays nothing, and opens the
   * microphone only on answer. Absent or false means connect on answer.
   */
  connectsBeforeAnswer?: boolean | undefined;
  /**
   * Whether a ring shows full screen over the lock screen, like a phone call.
   * From Android 14, Play lets only calling and alarm apps do that without
   * asking; in other apps the person allows it in system settings
   * ({@link openFullScreenRingSettings}), and until then a ring is only a
   * heads-up notification. Read it again when the app returns to the
   * foreground. Absent means rings always show full screen (iOS, older
   * Android). `useFullScreenRings` wraps both.
   */
  canRingFullScreen?(): boolean;
  /** Open the system setting that lets rings show full screen; false when none opened. */
  openFullScreenRingSettings?(): Promise<boolean>;
}

/** Native hosts can stream voice over WebRTC; WebSocket audio transports need a browser. */
export function nativeRealtimeModelSupported(model: SessionRealtimeModel): boolean {
  return sessionRealtimeUsesWebrtc(model);
}

/** The slice of `useSessionRealtime` a call drives. */
export type NativeCallRealtime = {
  snapshot: SessionRealtimeControllerSnapshot;
  canStart: boolean;
  admissionBlocker: string | null;
  start(): Promise<void>;
  stop(): Promise<void>;
  setInputMuted(muted: boolean): void;
  /** Hear a voice that was asked to be quiet (`snapshot.voiceQuiet`) again. */
  hearVoiceAgain?(): void;
  /** Live video on the call (models that take it), with the shared track for a preview. */
  video?:
    | {
        available: boolean;
        source: "camera" | "screen" | null;
        track?: MediaStreamTrack | null | undefined;
      }
    | undefined;
  setVideoSource?(source: RealtimeVideoSource | null): Promise<void>;
};

/** Which camera is shared: the back one (what is in front of you) or the front one (you). */
export type NativeCameraFacing = "back" | "front";

/**
 * Where the call is. `failed` is a call that ended because voice failed (the
 * microphone, the connection): it stays until the person closes it or starts
 * again, with `error` saying why. `idle` is no call at all.
 */
export type NativeCallPhase =
  | "idle"
  | "connecting"
  | "active"
  | "reconnecting"
  | "ending"
  | "failed";

/** A call that is on: live, or reconnecting after a drop. */
export function nativeCallPhaseLive(phase: NativeCallPhase): boolean {
  return phase === "active" || phase === "reconnecting";
}

/**
 * The call view's recording mark for a recorder state: recording while the
 * recording starts (the caller's voice is already being kept) and while it
 * keeps up, interrupted while uploads keep failing, nothing otherwise.
 */
export function nativeCallRecordingMark(
  state: string | null | undefined,
): "recording" | "interrupted" | null {
  if (state === "starting" || state === "recording") return "recording";
  return state === "interrupted" ? "interrupted" : null;
}

export type NativeRealtimeCall = {
  phase: NativeCallPhase;
  /**
   * The voice service is busy and the call keeps trying by itself: say so
   * instead of only that it connects (`phase` is `connecting`) or reconnects
   * (`reconnecting`). `retryAt` is when the service said it has room again
   * (epoch milliseconds), or null. `end()` cancels it. Null or absent otherwise.
   */
  busy?: { retryAt: number | null } | null | undefined;
  muted: boolean;
  speaker: boolean;
  route: NativeCallAudioRoute | null;
  error: string | null;
  /**
   * The microphone's failure code when a failed call failed on it, for
   * example `permission_denied`, where the way out is the app's settings.
   */
  microphoneFailure?: CodexRealtimeMicrophoneErrorCode | null | undefined;
  /**
   * When voice first went live on this call (epoch milliseconds), null before
   * that and after it ends. The call's elapsed time counts from here, so every
   * view of the call (the full screen, a minimized pill) shows the same time
   * however often it mounts, and a reconnect does not restart it.
   */
  connectedAt?: number | null | undefined;
  /**
   * Why the live call is silent on one side, when it is: the microphone picks
   * up no sound, or a reply arrived but did not play. Null while audio flows.
   */
  notice?: string | null | undefined;
  /**
   * The person asked the voice to be quiet, so it is muted. Show that, with a
   * button that calls `hearVoiceAgain`, as `OpenGeniNativeCallView` does.
   * Happens only when `useNativeSessionRealtime` got `canShowVoiceQuiet`.
   */
  voiceQuiet?: boolean | undefined;
  hearVoiceAgain?(): void;
  /**
   * The call is recorded for the chat's agent: `recording` while it keeps
   * up (and while the recording is starting, since the caller's voice is
   * already being kept), `interrupted` while its uploads keep failing. Null
   * when this call is not recorded.
   */
  recording?: "recording" | "interrupted" | null | undefined;
  /**
   * Whether the system shows this call (CallKit). False when the platform has
   * no call screen (Android, where only call audio is set up), no call
   * service, or refused the call; voice then runs as an in-app call.
   */
  systemCall: boolean;
  canStart: boolean;
  start(): Promise<void>;
  end(): Promise<void>;
  setMuted(muted: boolean): void;
  setSpeaker(on: boolean): void;
  /**
   * The caller's camera on the call: whether it can be shared now and
   * whether it is. Only the voice model sees it, live; the session agent
   * does not receive it. Absent without a camera source.
   */
  camera?:
    | {
        available: boolean;
        on: boolean;
        /** Which camera is shared (calls start with the back one). */
        facing: NativeCameraFacing;
        /** The shared camera's track while on, for the call view's live self-view. */
        track: MediaStreamTrack | null;
        /** The last attempt to share was refused: camera not allowed. Cleared on the next attempt. */
        denied: boolean;
      }
    | undefined;
  /** Share the camera or stop sharing it; a denied camera leaves the call on voice. */
  setCamera?(on: boolean): Promise<void>;
  /** Switch the shared camera between back and front. */
  flipCamera?(): Promise<void>;
};

function randomCallId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  // RFC 4122 v4 layout; CallKit only needs a unique UUID string.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const value = Math.floor(Math.random() * 16);
    return (char === "x" ? value : (value & 0x3) | 0x8).toString(16);
  });
}

/**
 * Keep one system call and one shared realtime session in lockstep: starting
 * reports an outgoing call and starts voice; the call shows connected once
 * voice is live; hanging up anywhere (app, lock screen, headset) stops voice,
 * and voice ending or failing ends the call. Mute is mirrored both ways.
 * If the system refuses the call (no call service, a region without CallKit,
 * the simulator), voice still starts as an in-app call.
 */
export function useNativeRealtimeCall(options: {
  realtime: NativeCallRealtime;
  call?: NativeCallAdapter | null | undefined;
  title: string;
  target?: string | null | undefined;
  /**
   * The system call the person already answered (an agent's incoming call):
   * voice runs on it instead of reporting a new outgoing call.
   */
  answeredCallId?: string | null | undefined;
  /**
   * Opens the camera to share, for example `acquireNativeCameraTrack(webrtc,
   * facing)`; `facing` defaults to the back camera.
   */
  camera?: ((facing?: NativeCameraFacing) => Promise<MediaStreamTrack>) | undefined;
}): NativeRealtimeCall {
  const t = useOpenGeniText();
  const { realtime, call } = options;
  const [callId, setCallId] = useState<string | null>(null);
  const [speaker, setSpeakerState] = useState(false);
  const [route, setRoute] = useState<NativeCallAudioRoute | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [microphoneFailure, setMicrophoneFailure] =
    useState<CodexRealtimeMicrophoneErrorCode | null>(null);
  const [systemCall, setSystemCall] = useState(false);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  const callIdRef = useRef<string | null>(null);
  /** The call the person ended (in the app or on the system call screen). */
  const endedRef = useRef<string | null>(null);
  /** The call the system itself ended (lock screen, headset, call screen). */
  const systemEndedRef = useRef<string | null>(null);
  /** The call id the system knows about; null for an in-app call. */
  const systemCallRef = useRef<string | null>(null);
  const connectedRef = useRef<string | null>(null);
  const realtimeRef = useRef(realtime);
  realtimeRef.current = realtime;
  const status = realtime.snapshot.status;
  const muted = realtime.snapshot.inputMuted;
  const audioIssue = status === "active" ? realtime.snapshot.diagnostic?.kind : undefined;
  const notice =
    audioIssue === "no_input_audio" && !muted
      ? t("native.realtime.nativeCall.noInputAudio")
      : audioIssue === "output_silent"
        ? t("native.realtime.nativeCall.replyNotPlayed")
        : null;
  const recordingState = realtime.snapshot.recording;
  const recording = nativeCallRecordingMark(recordingState);

  const finish = useCallback(
    async (reason: "ended" | "failed") => {
      const id = callIdRef.current;
      if (!id) return;
      const reported = systemCallRef.current === id;
      callIdRef.current = null;
      systemCallRef.current = null;
      connectedRef.current = null;
      setCallId(null);
      setConnectedAt(null);
      setSpeakerState(false);
      setSystemCall(false);
      if (reported) await call?.endCall(id, reason).catch(() => undefined);
    },
    [call],
  );

  useEffect(() => {
    if (!call) return;
    return call.subscribe((event) => {
      if (event.type === "routeChanged") {
        // The call adapter keeps the route where the call put it while voice
        // starts; changes are the person's (call screen, Control Center) or a
        // headset's, so the screen shows where audio actually plays.
        setRoute(event.route);
        setSpeakerState(event.route === "speaker");
        return;
      }
      if (event.type !== "ended" && event.type !== "muteChanged") return;
      if (event.callId !== callIdRef.current) return;
      if (event.type === "ended") {
        endedRef.current = event.callId;
        systemEndedRef.current = event.callId;
        callIdRef.current = null;
        systemCallRef.current = null;
        connectedRef.current = null;
        setCallId(null);
        setConnectedAt(null);
        setSystemCall(false);
        void realtimeRef.current.stop().catch(() => undefined);
      } else if (event.type === "muteChanged") {
        realtimeRef.current.setInputMuted(event.muted);
      }
    });
  }, [call]);

  // The system call shows connected exactly once, when voice first goes live.
  // The call's elapsed time starts at that same moment.
  useEffect(() => {
    const id = callIdRef.current;
    if (id && status === "active" && connectedRef.current !== id) {
      connectedRef.current = id;
      setConnectedAt(Date.now());
      if (systemCallRef.current === id) call?.reportConnected(id);
    }
  }, [call, status, callId]);

  // Voice ending or failing ends the call; a reconnect keeps it.
  const {
    error: snapshotError,
    microphone: snapshotMicrophone,
    failureCode: snapshotFailureCode,
  } = realtime.snapshot;
  useEffect(() => {
    if (!callIdRef.current) return;
    if (status === "error" || status === "lost_owner") {
      setError(
        realtimeErrorText(
          t,
          {
            error: snapshotError,
            microphone: snapshotMicrophone,
            failureCode: snapshotFailureCode,
            status,
          },
          "app",
        ) ?? t("native.realtime.nativeCall.voiceDisconnected"),
      );
      setMicrophoneFailure(realtimeMicrophoneFailureCode(snapshotMicrophone));
      void finish("failed");
    } else if (status === "idle" && connectedRef.current === callIdRef.current) {
      void finish("ended");
    }
  }, [finish, snapshotError, snapshotFailureCode, snapshotMicrophone, status, t]);

  const start = useCallback(async () => {
    if (callIdRef.current) return;
    const current = realtimeRef.current;
    if (!current.canStart) {
      throw new Error(
        current.admissionBlocker ?? t("native.realtime.nativeCall.voiceIsNotReadyYet"),
      );
    }
    const answered = options.answeredCallId?.toLowerCase() ?? null;
    const id = answered ?? randomCallId();
    callIdRef.current = id;
    endedRef.current = null;
    systemEndedRef.current = null;
    setCallId(id);
    setError(null);
    setMicrophoneFailure(null);
    if (call) {
      // Every call starts on the loudspeaker (the system call configures it so).
      setSpeakerState(true);
    }
    if (answered) {
      // The system already shows this call: it was answered on the ring screen.
      systemCallRef.current = id;
      setSystemCall(Boolean(call) && call?.showsSystemCall !== false);
    } else if (call) {
      try {
        await call.startCall({ callId: id, title: options.title, target: options.target ?? null });
        if (callIdRef.current === id) {
          systemCallRef.current = id;
          setSystemCall(call.showsSystemCall !== false);
        } else if (systemEndedRef.current !== id) {
          // Ended in the app while the system was still reporting the call:
          // the end could not hang up a call the system did not show yet.
          await call.endCall(id, "ended").catch(() => undefined);
        }
      } catch (cause) {
        // The system refused the call; talk anyway, without the system call UI.
        // Say why: a missing `voip` background mode fails silently otherwise.
        console.warn("System call unavailable; continuing without it.", cause);
      }
    }
    if (callIdRef.current !== id) return;
    try {
      await current.start();
    } catch (cause) {
      // Ended while it was still starting: that is the person's cancel, and
      // the end already stopped voice and closed the call. No failure to show.
      if (endedRef.current === id) return;
      setError(
        realtimeStartFailureText(t, cause, "app") ??
          t("native.realtime.nativeCall.couldNotStartTheCall"),
      );
      setMicrophoneFailure(realtimeMicrophoneFailureCode(cause));
      await finish("failed");
      throw cause;
    }
  }, [call, finish, options.answeredCallId, options.target, options.title, t]);

  const end = useCallback(async () => {
    const id = callIdRef.current;
    if (!id) return;
    endedRef.current = id;
    // Voice is off by the time `stop` returns. Telling the server may take
    // longer, or fail without a network, and the call screen doesn't wait for it.
    void realtimeRef.current.stop().catch(() => undefined);
    await finish("ended");
  }, [finish]);

  const setMuted = useCallback(
    (next: boolean) => {
      realtimeRef.current.setInputMuted(next);
      const id = callIdRef.current;
      if (id && systemCallRef.current === id) void call?.setMuted(id, next).catch(() => undefined);
    },
    [call],
  );

  const setSpeaker = useCallback(
    (on: boolean) => {
      setSpeakerState(on);
      void call?.setSpeaker(on).catch(() => setSpeakerState(!on));
    },
    [call],
  );

  const hearVoiceAgain = useCallback(() => realtimeRef.current.hearVoiceAgain?.(), []);

  const openCamera = options.camera;
  const [facing, setFacing] = useState<NativeCameraFacing>("back");
  const [cameraDenied, setCameraDenied] = useState(false);
  const facingRef = useRef(facing);
  facingRef.current = facing;
  const setCamera = useCallback(
    async (on: boolean) => {
      const current = realtimeRef.current;
      if (!current.setVideoSource) return;
      setCameraDenied(false);
      if (!on) {
        await current.setVideoSource(null);
        return;
      }
      if (!openCamera) return;
      let track: MediaStreamTrack;
      try {
        track = await openCamera(facingRef.current);
      } catch (cause) {
        if (cameraPermissionDenied(cause)) setCameraDenied(true);
        throw cause;
      }
      await current.setVideoSource({ track, kind: "camera" });
    },
    [openCamera],
  );
  const flipCamera = useCallback(async () => {
    const current = realtimeRef.current;
    const shared = current.video?.source === "camera" ? current.video.track : null;
    if (!openCamera || !current.setVideoSource || !shared) return;
    const next: NativeCameraFacing = facingRef.current === "back" ? "front" : "back";
    let track: MediaStreamTrack;
    try {
      track = await openCamera(next);
    } catch {
      // Phones that can't open both cameras at once: let go of this one first.
      shared.stop();
      try {
        track = await openCamera(next);
      } catch (cause) {
        await current.setVideoSource(null);
        throw cause;
      }
    }
    await current.setVideoSource({ track, kind: "camera" });
    setFacing(next);
  }, [openCamera]);
  const video = realtime.video;
  // A new call starts on the back camera again.
  useEffect(() => {
    if (!callId) setFacing("back");
  }, [callId]);

  // A call that ended on a failure is a failed call, not a new one about to
  // connect: it keeps its reason on screen until the person closes it.
  const phase: NativeCallPhase = !callId
    ? error
      ? "failed"
      : "idle"
    : status === "stopping"
      ? "ending"
      : status === "active"
        ? "active"
        : status === "recovering" && connectedRef.current === callId
          ? "reconnecting"
          : "connecting";

  return {
    phase,
    busy:
      realtime.snapshot.busyRetry && (phase === "connecting" || phase === "reconnecting")
        ? { retryAt: realtime.snapshot.busyRetry.retryAt }
        : null,
    muted,
    speaker,
    route,
    error,
    microphoneFailure,
    connectedAt,
    notice,
    // While the connection is lost, "Reconnecting" matters more.
    voiceQuiet: phase === "active" && realtime.snapshot.voiceQuiet === true,
    hearVoiceAgain,
    recording,
    systemCall,
    canStart: !callId && realtime.canStart,
    start,
    end,
    setMuted,
    setSpeaker,
    ...(openCamera && realtime.setVideoSource
      ? {
          camera: {
            available: video?.available === true,
            on: video?.source === "camera",
            facing,
            track: video?.source === "camera" ? (video.track ?? null) : null,
            denied: cameraDenied,
          },
          setCamera,
          flipCamera,
        }
      : {}),
  };
}

/** The person (or the system's settings) refused the camera. */
function cameraPermissionDenied(error: unknown): boolean {
  const name = typeof error === "object" && error !== null && "name" in error ? error.name : null;
  if (name === "NotAllowedError" || name === "SecurityError") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /permission|not allowed|denied/i.test(message);
}
