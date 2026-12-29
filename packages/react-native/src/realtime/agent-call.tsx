import { useSession, useSessionEvents, useTurnQueue } from "@opengeni/react/session";
import type { ChatClient } from "@opengeni/sdk";
import {
  realtimeStartFailureText,
  useRealtimeModelSelection,
} from "@opengeni/react/session-realtime";
import { OpenGeniApiError, type EffectiveSessionControl, type OpenGeniClient } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { BAR_MAX_FONT_SCALE, useNativeTimelineTheme } from "../timeline/theme";
import {
  NativeAgentCallContext,
  useNativeAgentCall,
  type NativeAgentCallContextValue,
} from "./agent-call-context";
import { nativeCallTitle } from "./call-title";
import { CallSurfaceLayer } from "./call-surface-layer";
import {
  DEFAULT_OPENGENI_NATIVE_CALL_LABELS,
  OpenGeniNativeCallView,
  formatNativeCallDuration,
  useNativeCallBusyText,
  useNativeCallDuration,
  type OpenGeniNativeCallLabels,
} from "./call-view";
import {
  nativeCallHandle,
  nativeCallPhaseLive,
  nativeRealtimeModelSupported,
  useNativeRealtimeCall,
  type NativeCallAdapter,
  type NativeCallPhase,
} from "./native-call";
import { acquireNativeCameraTrack, type NativeWebRtcAdapter } from "./native-realtime";
import { useNativeSessionRealtime } from "./use-native-session-realtime";
import { useIncomingAgentCalls } from "./incoming-agent-calls";
import { useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";

export { useNativeAgentCall, type NativeAgentCallContextValue };

/** Copy the call surfaces draw outside the call screen itself. */
export type NativeAgentCallMessages = {
  untitledSession: string;
  couldNotStart: string;
  cannotCallSession: string;
  onCall: string;
  muted: string;
  connecting: string;
  /** The pill's status for a call that failed while minimized. */
  failed: string;
  returnToCall(status: string, title: string): string;
  call: Partial<OpenGeniNativeCallLabels>;
};

export const DEFAULT_NATIVE_AGENT_CALL_MESSAGES = (t: OpenGeniText): NativeAgentCallMessages => ({
  untitledSession: t("native.realtime.agentCall.newSession"),
  couldNotStart: t("native.realtime.agentCall.couldnTStartTheCall"),
  cannotCallSession: t("native.realtime.agentCall.canTCallThisSession"),
  onCall: t("native.realtime.agentCall.onCall"),
  muted: t("native.realtime.agentCall.muted"),
  connecting: t("native.realtime.agentCall.connecting"),
  failed: t("native.realtime.agentCall.callFailed"),
  returnToCall: (status, title) =>
    t("native.realtime.agentCall.statusTitleReturnToCall", { status, title }),
  call: DEFAULT_OPENGENI_NATIVE_CALL_LABELS(t),
});

export type NativeOutsideCallContext = {
  client: ChatClient<OpenGeniClient>;
  /** The workspace the call runs in: the one the request named, else the current one. */
  workspaceId: string;
  /** The session the request named (Phone recents, a voice command), or null (Siri, a control, a shortcut). */
  requested: string | null;
  /**
   * The workspace the request named with its session (a voice command, a
   * recent call, a link), or null when it named none and the current one applies.
   */
  requestedWorkspaceId?: string | null;
  /** Whether a session still exists in `workspaceId` (deleted sessions answer false). */
  sessionExists(sessionId: string): Promise<boolean>;
  /** Optional host policy: the newest top-level session, or a new voice-first session. */
  latestOrNew(): Promise<string>;
};

export type NativeAgentCallProviderProps = {
  client: ChatClient<OpenGeniClient>;
  /**
   * The workspace calls start in. No calls start until the host has one, so
   * pass null until `client` can make requests (for example while the saved
   * sign-in is still being read at launch): start requests wait until then.
   */
  workspaceId: string | null;
  /** Only accept incoming calls for this person. Null when signed out; omit while loading. */
  incomingSubjectId?: string | null | undefined;
  /** Whether the user's workspace can use Codex voice models. */
  codexConnected: boolean;
  /** The system call integration (CallKit), or null where there is none. */
  callAdapter: NativeCallAdapter | null;
  webrtc: NativeWebRtcAdapter;
  /** Where a call from outside the app goes; defaults to the requested or a fresh session. */
  resolveOutsideCall?(context: NativeOutsideCallContext): Promise<string>;
  /**
   * Asked before a call starts: from a session, from outside the app, or by
   * answering an agent's call. For example the person's permission to send
   * their voice to AI providers. Resolving false starts nothing (an answered
   * agent call ends); bringing back the call already running asks nothing.
   */
  beforeCall?(): Promise<boolean>;
  /**
   * Prepare a call while a screen shows its session's call button (see
   * `prepareCall`). Preparing shares the conversation with the voice
   * provider before the person presses call, so with `beforeCall` it is off
   * unless the host passes true, for example once the person has already
   * allowed AI processing. Defaults to true without `beforeCall`.
   */
  prepareCalls?: boolean | undefined;
  /**
   * Record calls for the chat's agent (docs/recordings.md): the caller's
   * microphone and frames of what they share. Off by default; on Android it
   * also needs the config plugin's `call.recordCalls`.
   */
  recordCalls?: boolean | undefined;
  /** Runs as a call starts (for example a haptic). */
  onCallStarting?(): void;
  /** Shows a failure; defaults to an alert. */
  onError?(title: string, message?: string): void;
  /** Wraps the call screen and on-call pill (for example in the host's theme). */
  renderSurface?(surface: ReactNode): ReactNode;
  /**
   * Distance of the on-call pill below the top safe area. The default (56)
   * keeps it under a standard navigation bar, clear of its buttons.
   */
  pillTopOffset?: number;
  messages?: Partial<NativeAgentCallMessages>;
  children?: ReactNode;
};

// Starting is blocked until the session's real control state has loaded.
const LOADING_CONTROL = {
  state: "paused",
  controlVersion: 0,
  controlEtag: "",
  directState: "active",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
} as unknown as EffectiveSessionControl;

function defaultError(title: string, message?: string): void {
  Alert.alert(title, message);
}

type CallTarget = {
  workspaceId: string;
  sessionId: string;
  systemTarget: string | null;
  /** An agent's call the person answered: voice runs on that system call. */
  answeredCallId?: string | undefined;
  /** Mounted silently; provider preconnection additionally requires the native audio gate. */
  ringing?: boolean | undefined;
  /** Mounted silently to prepare a call its session's screen may start (`prepareCall`). */
  standby?: boolean | undefined;
  incomingDevice?: string | undefined;
};

/**
 * One call with an agent at a time, above navigation: it keeps talking while the
 * user reads the chat, leaves the app or locks the phone. Calls start from a
 * session (`useNativeAgentCall().callSession`) or from outside the app (Phone
 * recents, Siri, App Shortcuts, a Control Center control, a home-screen
 * action), which the system call adapter reports here.
 */
export function NativeAgentCallProvider(props: NativeAgentCallProviderProps) {
  const t = useOpenGeniText();
  const { client, workspaceId, callAdapter, resolveOutsideCall } = props;
  const messages = useMemo(
    () => ({ ...DEFAULT_NATIVE_AGENT_CALL_MESSAGES(t), ...props.messages }),
    [props.messages, t],
  );
  const onError = props.onError ?? defaultError;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const [target, setTarget] = useState<CallTarget | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [phase, setPhase] = useState<NativeCallPhase>("idle");
  const targetRef = useRef(target);
  targetRef.current = target;
  const beforeCallRef = useRef(props.beforeCall);
  beforeCallRef.current = props.beforeCall;
  /** The host's permission for a new call; true without one. */
  const mayCall = useCallback(async (): Promise<boolean> => {
    const ask = beforeCallRef.current;
    if (!ask) return true;
    try {
      return await ask();
    } catch {
      return false;
    }
  }, []);

  const callSession = useCallback(
    (sessionId: string, sessionWorkspaceId?: string) => {
      const callWorkspaceId = sessionWorkspaceId || workspaceId;
      if (!callWorkspaceId) return;
      const running = targetRef.current;
      const start = () => {
        setTarget((current) =>
          current?.sessionId === sessionId && current.workspaceId === callWorkspaceId
            ? current
            : {
                workspaceId: callWorkspaceId,
                sessionId,
                systemTarget: nativeCallHandle(callWorkspaceId, sessionId),
              },
        );
        setExpanded(true);
      };
      // The call already running comes back to the front without asking again.
      if (
        (running?.sessionId === sessionId && running.workspaceId === callWorkspaceId) ||
        !beforeCallRef.current
      ) {
        start();
        return;
      }
      void mayCall().then((allowed) => {
        if (allowed) start();
      });
    },
    [mayCall, workspaceId],
  );

  const callFromOutside = useCallback(
    async (requested: string | null, requestedWorkspace?: string | null) => {
      if (!workspaceId) return;
      // Before anything is made for the call (a fresh session included).
      if (!(await mayCall())) return;
      // A workspace means nothing without the session it holds.
      const requestedWorkspaceId = (requested && requestedWorkspace) || null;
      const callWorkspaceId = requestedWorkspaceId ?? workspaceId;
      try {
        const sessionExists = (sessionId: string) =>
          client.getSession(callWorkspaceId, sessionId).then(
            () => true,
            (error: unknown) => {
              if (error instanceof OpenGeniApiError && error.status === 404) return false;
              throw error;
            },
          );
        const latestOrNew = async () => {
          // Sub-agent sessions are not conversations.
          const [latest] = await client.listSessions(callWorkspaceId, {
            limit: 1,
            parentSessionId: null,
          });
          if (latest) return latest.id;
          // An idle session shell: voice is its first interaction.
          const created = await client.createSession(callWorkspaceId, {
            startMode: "realtime",
          });
          return created.id;
        };
        const context: NativeOutsideCallContext = {
          client,
          workspaceId: callWorkspaceId,
          requested,
          requestedWorkspaceId,
          sessionExists,
          latestOrNew,
        };
        const sessionId = resolveOutsideCall
          ? await resolveOutsideCall(context)
          : (requested ??
            (await client.createSession(callWorkspaceId, { startMode: "realtime" })).id);
        // Generic Phone recents must remain generic on the next call. Only
        // explicit session calls record a session handle with CallKit.
        setTarget((current) =>
          current?.sessionId === sessionId && current.workspaceId === callWorkspaceId
            ? current
            : {
                workspaceId: callWorkspaceId,
                sessionId,
                systemTarget: requested ? nativeCallHandle(callWorkspaceId, sessionId) : null,
              },
        );
        setExpanded(true);
      } catch (error) {
        onErrorRef.current(
          messages.couldNotStart,
          error instanceof Error ? error.message : undefined,
        );
      }
    },
    [client, mayCall, messages.couldNotStart, resolveOutsideCall, workspaceId],
  );

  // An agent calling this phone: answering on the ring screen opens its chat's call.
  useIncomingAgentCalls({
    client,
    ready: Boolean(workspaceId),
    subjectId: props.incomingSubjectId,
    callAdapter,
    onRinging: (call, device) => {
      setTarget(
        (current) =>
          current ?? {
            workspaceId: call.workspaceId,
            sessionId: call.sessionId,
            systemTarget: call.sessionId,
            answeredCallId: call.callId,
            ringing: true,
            incomingDevice: device,
          },
      );
    },
    onEnded: (callId) => {
      setTarget((current) => (current?.answeredCallId === callId ? null : current));
    },
    onAnswered: (call, device) => {
      const answer = () => {
        setTarget({
          workspaceId: call.workspaceId,
          sessionId: call.sessionId,
          systemTarget: call.sessionId,
          answeredCallId: call.callId,
          incomingDevice: device,
        });
        setExpanded(true);
      };
      if (!beforeCallRef.current) {
        answer();
        return;
      }
      void mayCall().then((allowed) => {
        if (allowed) {
          answer();
          return;
        }
        // Nothing goes to the agent: the answered system call ends here.
        setTarget((current) => (current?.answeredCallId === call.callId ? null : current));
        void callAdapter?.endCall(call.callId, "ended").catch(() => undefined);
      });
    },
    onError: (error) =>
      onErrorRef.current(messages.couldNotStart, realtimeStartFailureText(t, error, "app")),
  });

  const outsideRef = useRef(callFromOutside);
  outsideRef.current = callFromOutside;
  useEffect(() => {
    if (!callAdapter || !workspaceId) return;
    const take = () =>
      void callAdapter.takePendingStartRequest().then((pending) => {
        if (pending) void outsideRef.current(pending.target, pending.workspaceId);
      });
    const unsubscribe = callAdapter.subscribe((event) => {
      if (event.type !== "startRequested") return;
      // A request that waits natively is taken, so it starts exactly once:
      // whichever of this event and the take below comes first gets it.
      if (event.requestId) take();
      else void outsideRef.current(event.target, event.workspaceId);
    });
    take();
    return unsubscribe;
  }, [callAdapter, workspaceId]);

  const [pillHiddenFor, setPillHiddenFor] = useState<readonly string[]>([]);
  const hidePillFor = useCallback((sessionId: string) => {
    setPillHiddenFor((current) => [...current, sessionId]);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setPillHiddenFor((current) => {
        const index = current.indexOf(sessionId);
        return index < 0 ? current : [...current.slice(0, index), ...current.slice(index + 1)];
      });
    };
  }, []);
  const [standby, setStandby] = useState<{ workspaceId: string; sessionId: string } | null>(null);
  const prepareCall = useCallback(
    (sessionId: string, sessionWorkspaceId?: string) => {
      const callWorkspaceId = sessionWorkspaceId || workspaceId;
      if (!callWorkspaceId) return () => undefined;
      const entry = { workspaceId: callWorkspaceId, sessionId };
      setStandby(entry);
      return () => setStandby((current) => (current === entry ? null : current));
    },
    [workspaceId],
  );
  const prepareCalls = props.prepareCalls ?? !props.beforeCall;
  const value = useMemo(
    () => ({
      // A failed call is over, so its chat is not on a call: the call button
      // is the ordinary one and the pill says why (a chat on a call hides it).
      sessionId: target?.ringing || phase === "failed" ? null : (target?.sessionId ?? null),
      live: Boolean(target && !target.ringing && nativeCallPhaseLive(phase)),
      callSession,
      callFromOutside,
      hidePillFor,
      prepareCall,
    }),
    [callFromOutside, callSession, hidePillFor, prepareCall, phase, target],
  );
  const finish = useCallback(() => {
    setTarget(null);
    setExpanded(false);
  }, []);

  return (
    <NativeAgentCallContext.Provider value={value}>
      {props.children}
      {target?.workspaceId || workspaceId ? (
        <AgentCallHost
          key={target?.workspaceId ?? workspaceId}
          {...props}
          workspaceId={(target?.workspaceId ?? workspaceId)!}
          target={target}
          standby={
            prepareCalls && standby?.workspaceId === (target?.workspaceId ?? workspaceId)
              ? standby
              : null
          }
          messages={messages}
          onError={onError}
          expanded={expanded}
          pillHidden={target ? pillHiddenFor.includes(target.sessionId) : false}
          onExpand={() => setExpanded(true)}
          onMinimize={() => setExpanded(false)}
          onFinished={finish}
          onPhaseChange={setPhase}
        />
      ) : null}
    </NativeAgentCallContext.Provider>
  );
}

type AgentCallSurfaceProps = NativeAgentCallProviderProps & {
  messages: NativeAgentCallMessages;
  onError(title: string, message?: string): void;
  expanded: boolean;
  pillHidden: boolean;
  onExpand(): void;
  onMinimize(): void;
  onFinished(): void;
  onPhaseChange(phase: NativeCallPhase): void;
};

/** Resolve the workspace's voice choice before a call, retaining the loaded catalog. */
function AgentCallHost(
  props: AgentCallSurfaceProps & {
    workspaceId: string;
    target: CallTarget | null;
    standby: { workspaceId: string; sessionId: string } | null;
  },
) {
  const selection = useRealtimeModelSelection({
    client: props.client,
    workspaceId: props.workspaceId,
    codexConnected: props.codexConnected,
  });
  // A call is prepared in advance only on a voice whose route can, and only
  // while no call runs. Pressing call then keeps the same mounted call (the
  // key matches), so its prepared connection is used.
  const standbyVoice = nativeCallVoice(selection);
  const target: CallTarget | null =
    props.target ??
    (props.standby &&
    selection.catalogReady &&
    standbyVoice.available &&
    standbyVoice.capabilities?.instantConnect === true
      ? {
          workspaceId: props.standby.workspaceId,
          sessionId: props.standby.sessionId,
          systemTarget: nativeCallHandle(props.standby.workspaceId, props.standby.sessionId),
          standby: true,
        }
      : null);
  return target ? (
    <ActiveAgentCall
      key={`${target.sessionId}:${target.answeredCallId ?? ""}`}
      {...props}
      target={target}
      selection={selection}
    />
  ) : null;
}

/** The voice a native call uses: the selected one, or the first native-capable one. */
function nativeCallVoice(selection: ReturnType<typeof useRealtimeModelSelection>) {
  return nativeRealtimeModelSupported(selection.selectedModel.id)
    ? selection.selectedModel
    : (selection.models.find(
        (model) => model.available && nativeRealtimeModelSupported(model.id),
      ) ?? selection.selectedModel);
}

function ActiveAgentCall(
  props: AgentCallSurfaceProps & {
    target: CallTarget;
    selection: ReturnType<typeof useRealtimeModelSelection>;
  },
) {
  const { client, codexConnected, messages, onError, onFinished } = props;
  const t = useOpenGeniText();
  const { workspaceId, sessionId } = props.target;
  // Always live, also in the background: a call keeps running with the phone locked.
  const feed = useSessionEvents(sessionId, { client, workspaceId, enabled: true });
  const session = useSession(sessionId, {
    client,
    workspaceId,
    enabled: true,
    events: feed.events,
  });
  const queue = useTurnQueue(sessionId, {
    client,
    workspaceId,
    enabled: true,
    events: feed.events,
  });
  const selection = props.selection;
  // Native voice streams over WebRTC; fall back from a browser-only voice model.
  const voice = nativeCallVoice(selection);
  // Prepared in advance for a session on screen: silent until the call starts.
  const silent = props.target.ringing === true || props.target.standby === true;
  const realtime = useNativeSessionRealtime({
    client,
    workspaceId,
    sessionId,
    sessionStatus: session.session?.status ?? feed.sessionStatus ?? "idle",
    effectiveControl: queue.effectiveControl ?? LOADING_CONTROL,
    events: feed.events,
    // Observing lifecycle can recover a stored owner. Ring preparation must
    // not recover/start another provider call before this phone wins Answer.
    eventsReady: !silent && !feed.initialLoading,
    codexConnected,
    model: voice.id,
    modelAvailable: voice.available,
    modelUnavailableReason: voice.unavailableReason,
    // Live video only where the model takes it; the caller turns it on.
    video: voice.capabilities?.videoInput === true,
    // Where the route has them: prepare the connection while the call screen
    // opens or rings, and pre-negotiate the events channel.
    instantConnect: voice.capabilities?.instantConnect === true,
    preNegotiatedDataChannel: voice.capabilities?.preNegotiatedDataChannel === true,
    callRecording: props.recordCalls === true,
    // The call screen and the pill say that the voice is muted and turn it on.
    canShowVoiceQuiet: true,
    webrtc: props.webrtc,
  });
  const title = nativeCallTitle(session.session, messages.untitledSession);
  const { webrtc } = props;
  const openCamera = useCallback(
    (facing?: "back" | "front") => acquireNativeCameraTrack(webrtc, facing),
    [webrtc],
  );
  const call = useNativeRealtimeCall({
    realtime,
    call: props.callAdapter,
    title,
    target: props.target.systemTarget,
    answeredCallId: props.target.answeredCallId,
    camera: openCamera,
  });

  // Start once, as soon as the session and voice model are ready. The voice
  // catalog must have loaded: a model chosen from the placeholder catalog would
  // be replaced right after the start, which aborts the connection.
  const startedRef = useRef(false);
  const { canStart, start } = call;
  const ready = canStart && selection.catalogReady && !silent;
  const { prepare, prepareIncoming } = realtime;
  const incomingPreparationAttempted = useRef(false);
  useEffect(() => {
    if (!canStart || !selection.catalogReady) return;
    if (
      props.callAdapter?.incoming?.connectsBeforeAnswer === true &&
      voice.incomingPreparation &&
      props.target.ringing &&
      props.target.answeredCallId &&
      props.target.incomingDevice
    ) {
      if (incomingPreparationAttempted.current) return;
      incomingPreparationAttempted.current = true;
      void prepareIncoming({
        callId: props.target.answeredCallId,
        device: props.target.incomingDevice,
      }).catch(() => undefined);
    } else void prepare().catch(() => undefined);
  }, [
    canStart,
    prepare,
    prepareIncoming,
    selection.catalogReady,
    props.target.ringing,
    props.target.answeredCallId,
    props.target.incomingDevice,
    voice.incomingPreparation,
    props.callAdapter?.incoming?.connectsBeforeAnswer,
  ]);
  const onCallStartingRef = useRef(props.onCallStarting);
  onCallStartingRef.current = props.onCallStarting;
  useEffect(() => {
    if (startedRef.current || !ready) return;
    startedRef.current = true;
    onCallStartingRef.current?.();
    void start().catch((error: unknown) => {
      // Every failure reads in the host's words (microphone, coded or generic);
      // the server's own text stays on the error for logs.
      onError(messages.couldNotStart, realtimeStartFailureText(t, error, "app"));
      onFinished();
    });
  }, [messages.couldNotStart, onError, onFinished, ready, start, t]);
  // A call that ran and ended (here, on the lock screen or by the agent) closes.
  const observedStartedCall = useRef(false);
  // The provider tells chats whether this call is on, so they hide Stop.
  const onPhaseChange = props.onPhaseChange;
  useEffect(() => {
    onPhaseChange(call.phase);
  }, [call.phase, onPhaseChange]);
  useEffect(() => () => onPhaseChange("idle"), [onPhaseChange]);
  useEffect(() => {
    if (call.phase !== "idle") observedStartedCall.current = true;
    else if (startedRef.current && observedStartedCall.current && !call.error) onFinished();
  }, [call.error, call.phase, onFinished]);
  // Surface a blocker that will never clear (for example voice not connected).
  const blocker = realtime.admissionBlocker;
  useEffect(() => {
    if (silent || startedRef.current || !blocker || feed.initialLoading || !queue.effectiveControl)
      return;
    const timer = setTimeout(() => {
      if (startedRef.current) return;
      onError(messages.cannotCallSession, blocker);
      onFinished();
    }, 4000);
    return () => clearTimeout(timer);
  }, [
    blocker,
    feed.initialLoading,
    messages.cannotCallSession,
    onError,
    onFinished,
    queue.effectiveControl,
    silent,
  ]);

  const surface = (node: ReactNode) => (props.renderSurface ? props.renderSurface(node) : node);
  if (silent) return null;
  return (
    <>
      <CallSurfaceLayer visible={props.expanded} onRequestClose={props.onMinimize}>
        {surface(
          <CallScreen
            call={call}
            title={title}
            labels={messages.call}
            onMinimize={call.error ? onFinished : props.onMinimize}
            onClose={onFinished}
            VideoView={webrtc.VideoView}
          />,
        )}
      </CallSurfaceLayer>
      {/* A muted voice is always explained, also where a chat hides the pill. */}
      {!props.expanded && (!props.pillHidden || call.voiceQuiet)
        ? surface(
            <OnCallPill
              call={call}
              title={title}
              labels={messages.call}
              topOffset={props.pillTopOffset ?? 56}
              status={
                call.phase === "active"
                  ? call.muted
                    ? messages.muted
                    : messages.onCall
                  : call.phase === "failed"
                    ? messages.failed
                    : messages.connecting
              }
              failed={call.phase === "failed"}
              accessibilityLabel={messages.returnToCall}
              onPress={props.onExpand}
            />,
          )
        : null}
    </>
  );
}

function CallScreen(props: {
  call: ReturnType<typeof useNativeRealtimeCall>;
  title: string;
  labels: Partial<OpenGeniNativeCallLabels>;
  onMinimize(): void;
  onClose(): void;
  VideoView?: NativeWebRtcAdapter["VideoView"];
}) {
  const insets = useSafeAreaInsets();
  const theme = useNativeTimelineTheme();
  return (
    <View
      style={{
        flex: 1,
        paddingTop: insets.top,
        paddingBottom: insets.bottom,
        backgroundColor: theme.colors.canvas,
      }}
    >
      <OpenGeniNativeCallView
        call={props.call}
        title={props.title}
        labels={props.labels}
        onMinimize={props.onMinimize}
        onClose={props.onClose}
        VideoView={props.VideoView}
      />
    </View>
  );
}

/** While minimized: a pill above the content that returns to the call. */
function OnCallPill(props: {
  call: ReturnType<typeof useNativeRealtimeCall>;
  title: string;
  labels: Partial<OpenGeniNativeCallLabels>;
  status: string;
  failed: boolean;
  topOffset: number;
  accessibilityLabel(status: string, title: string): string;
  onPress(): void;
}) {
  const insets = useSafeAreaInsets();
  const theme = useNativeTimelineTheme();
  // The same elapsed time as the call screen, from the call's own start.
  const duration = useNativeCallDuration(props.call);
  const status = useNativeCallBusyText(props.call)?.shown ?? props.status;
  const t = useOpenGeniText();
  const quiet = props.call.voiceQuiet === true;
  const quietText = props.labels.voiceQuiet ?? t("realtime.realtimeControl.voiceQuiet");
  const turnOn = props.labels.voiceQuietTurnOn ?? t("realtime.realtimeControl.voiceQuietTurnOn");
  useEffect(() => {
    if (quiet) AccessibilityInfo.announceForAccessibility(quietText);
  }, [quiet, quietText]);
  const time =
    duration !== null && !props.call.muted ? ` · ${formatNativeCallDuration(duration)}` : "";
  return (
    <View
      pointerEvents="box-none"
      style={[styles.pillLayer, { top: insets.top + props.topOffset }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel(quiet ? quietText : status, props.title)}
        onPress={props.onPress}
        style={({ pressed }) => [
          styles.pill,
          quiet && styles.pillBesideTurnOn,
          { backgroundColor: theme.colors.fg, opacity: pressed ? 0.85 : 1 },
        ]}
      >
        {/* Green while the call runs; the system red once it failed. */}
        <View
          style={[
            styles.pillDot,
            {
              backgroundColor: props.failed
                ? theme.scheme === "dark"
                  ? "#FF453A"
                  : "#FF3B30"
                : "#34C759",
            },
          ]}
        />
        <Text
          numberOfLines={quiet ? 3 : 1}
          maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
          style={[styles.pillText, { color: theme.colors.bg }]}
        >
          {quiet ? quietText : `${status}${time} · ${props.title}`}
        </Text>
      </Pressable>
      {quiet ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={turnOn}
          hitSlop={6}
          onPress={() => props.call.hearVoiceAgain?.()}
          style={({ pressed }) => [
            styles.pill,
            styles.pillTurnOn,
            { backgroundColor: theme.colors.fg, opacity: pressed ? 0.85 : 1 },
          ]}
        >
          <Text
            numberOfLines={1}
            maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
            style={[styles.pillText, { color: theme.colors.bg }]}
          >
            {turnOn}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  pillLayer: {
    position: "absolute",
    left: 0,
    right: 0,
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: 6,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    maxWidth: "80%",
    paddingHorizontal: 14,
    minHeight: 34,
    paddingVertical: 4,
    borderRadius: 17,
  },
  pillBesideTurnOn: { maxWidth: undefined, flexShrink: 1, marginLeft: 12 },
  pillTurnOn: { flexShrink: 0, marginRight: 12 },
  pillDot: { width: 8, height: 8, borderRadius: 4 },
  pillText: { flexShrink: 1, fontSize: 14, fontWeight: "600" },
});
