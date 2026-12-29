import { errorMessage } from "@opengeni/contracts/values";
import type { EffectiveSessionControl, SessionEvent, SessionStatus } from "@opengeni/sdk";
import {
  type RealtimeVoiceSettings,
  type SessionRealtimeControllerSnapshot,
  type SessionRealtimeModel,
  projectSessionRealtimeLifecycle,
} from "@opengeni/sdk/realtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOpenGeniText } from "../messages/runtime";
import { RealtimeVoiceControl } from "./realtime-control/voice-control";
import type { RealtimeVoiceMenuMode } from "./realtime-control/voice-menus";
import {
  type RealtimeControllerClient,
  type RealtimeLoadState,
  type RealtimeModelOption,
  type SessionRealtimeCallRecording,
  type SessionRealtimeControllerFactory,
  sessionRealtimeLifecycleIsActive,
  useRealtimeModelSelection,
  useSessionRealtime,
} from "./session-realtime";
import { acquireFlippedCameraTrack, acquireRealtimeVideoTrack } from "./video-share";

export {
  codexRealtimeAdmissionAllowed,
  codexRealtimeAdmissionBlocker,
  CODEX_LIVE_MODEL,
  prestartSessionRealtime,
  realtimeAppLanguage,
  realtimeConversationLanguage,
  sessionRealtimeLifecycleIsActive,
  useRealtimeLanguagePreference,
  useRealtimeModelSelection,
  useSessionRealtime,
} from "./session-realtime";
export type {
  RealtimeLoadState,
  RealtimeModelOption,
  SessionRealtimeCallRecording,
  SessionRealtimeControllerFactory,
} from "./session-realtime";
export type { MicrophoneAccess } from "./microphone-access";
export * from "./realtime-control/model-picker";
export * from "./realtime-control/voice-control";

export function SessionRealtimeControl(props: {
  client?: RealtimeControllerClient | undefined;
  workspaceId?: string | undefined;
  sessionId: string;
  sessionStatus: SessionStatus;
  effectiveControl: EffectiveSessionControl;
  events: SessionEvent[];
  eventsReady: boolean;
  codexConnected: boolean;
  /** Model-visible application context captured with each durable realtime message. */
  getModelContext?: (() => string | undefined) | undefined;
  realtimeAutostartModel?: SessionRealtimeModel | undefined;
  onRealtimeAutostartConsumed?: (() => void) | undefined;
  /** Host hides dictate (and can choreograph layout) while realtime voice is live. */
  onVoiceActiveChange?: ((active: boolean) => void) | undefined;
  /**
   * The call is live or reconnecting (not connecting, ending or failed). A
   * host hides Stop meanwhile; see ChatComposer `callActive`.
   */
  onCallLiveChange?: ((live: boolean) => void) | undefined;
  /**
   * `split` attaches the model chevron at every breakpoint (public default).
   * `split-desktop` hides it below `sm` when the host owns mobile selection.
   * Inside a container-responsive Composer.Root, `sm` follows that composer.
   * `settings-only` keeps language and call actions without naming models or providers.
   * `none` never attaches a model menu to the bar button.
   */
  modelMenu?: RealtimeVoiceMenuMode | undefined;
  /**
   * The composer's primary button: filled and round, like Send. `when-empty`:
   * filled only while the composer has nothing to send, so Send stays the one
   * filled button once there is.
   */
  primary?: boolean | "when-empty" | undefined;
  /** Expose controller diagnostics; disabled by default and ignored in `settings-only`. */
  showDiagnostics?: boolean | undefined;
  /**
   * Voice settings for this session's voice (voice, language, turn eagerness),
   * over the workspace's saved settings for the selected model. A language the
   * person picks in the voice menu takes precedence. Settings the selected
   * model does not offer are ignored.
   */
  voiceSettings?: RealtimeVoiceSettings | undefined;
  /**
   * Record the call for the chat's agent; off by default. See
   * `SessionRealtimeCallRecording` and docs/recordings.md.
   */
  callRecording?: SessionRealtimeCallRecording | undefined;
  /** Deterministic browser-test/demo seam. Production hosts should use the SDK default. */
  controllerFactory?: SessionRealtimeControllerFactory | undefined;
}) {
  const lifecycle = useMemo(() => projectSessionRealtimeLifecycle(props.events), [props.events]);
  const lifecycleActive = sessionRealtimeLifecycleIsActive(lifecycle);
  const selection = useRealtimeModelSelection({
    client: props.client,
    workspaceId: props.workspaceId,
    codexConnected: props.codexConnected,
    activeModel: lifecycleActive && lifecycle?.state === "active" ? lifecycle.model : null,
  });
  const selectedModel = selection.selectedModel;
  const realtime = useSessionRealtime({
    ...props,
    model: selectedModel.id,
    modelAvailable: selectedModel.available,
    modelUnavailableReason: selectedModel.unavailableReason,
    language: selection.languageFor(selectedModel.id),
    voiceSettings: selection.voiceSettingsFor(selectedModel.id, props.voiceSettings),
    video: selectedModel.capabilities?.videoInput === true,
    instantConnect: selectedModel.capabilities?.instantConnect === true,
    preNegotiatedDataChannel: selectedModel.capabilities?.preNegotiatedDataChannel === true,
    canShowVoiceQuiet: true,
  });
  const autostartModelRef = useRef(props.realtimeAutostartModel ?? null);
  const autostartStartedRef = useRef(false);

  const { models, selectedModel: selectedRealtimeModel, selectModel } = selection;
  const { canStart, start, prestarted } = realtime;
  const onRealtimeAutostartConsumed = props.onRealtimeAutostartConsumed;
  const onVoiceActiveChange = props.onVoiceActiveChange;
  const voiceActive = realtime.snapshot.mode?.state === "active";
  const onCallLiveChange = props.onCallLiveChange;
  const callLive = realtimeCallLive(realtime.snapshot);

  useEffect(() => {
    onVoiceActiveChange?.(voiceActive);
  }, [onVoiceActiveChange, voiceActive]);
  useEffect(() => () => onVoiceActiveChange?.(false), [onVoiceActiveChange]);
  useEffect(() => {
    onCallLiveChange?.(callLive);
  }, [onCallLiveChange, callLive]);
  useEffect(() => () => onCallLiveChange?.(false), [onCallLiveChange]);

  useEffect(() => {
    const pending = autostartModelRef.current;
    if (!pending || autostartStartedRef.current) return;
    const consume = () => {
      autostartModelRef.current = null;
      onRealtimeAutostartConsumed?.();
    };
    if (prestarted && selectedRealtimeModel.id === pending) {
      // The host started this call before the view mounted; it is the autostart.
      autostartStartedRef.current = true;
      consume();
      return;
    }
    if (lifecycleActive) return;
    const available = models.some((model) => model.id === pending && model.available);
    if (!available) return;
    if (selectedRealtimeModel.id !== pending) {
      selectModel(pending);
      return;
    }
    if (!canStart) return;
    autostartStartedRef.current = true;
    // One automatic attempt. A failed start stays visible with its reason and
    // the user retries explicitly; re-arming would loop on a definitive refusal.
    void start().then(consume, consume);
  }, [
    canStart,
    lifecycleActive,
    models,
    prestarted,
    props.sessionId,
    props.workspaceId,
    onRealtimeAutostartConsumed,
    selectModel,
    selectedRealtimeModel.id,
    start,
  ]);

  return (
    <RealtimeVoiceControl
      snapshot={realtime.snapshot}
      canStart={realtime.canStart}
      admissionBlocker={realtime.admissionBlocker}
      modelAvailable={selectedModel.available}
      loadState={selection.loadState}
      menuSide="top"
      modelMenu={props.modelMenu ?? "split"}
      primary={props.primary}
      showDiagnostics={props.showDiagnostics}
      selectedModel={selectedModel}
      models={selection.models}
      onSelectModel={realtime.lifecycleActive ? undefined : selection.selectModel}
      onStart={realtime.start}
      onPrepare={realtime.prepare}
      onStop={realtime.stop}
      onRetry={realtime.retry}
      onRetryAudibleOutput={realtime.retryAudibleOutput}
      onSetInputMuted={realtime.setInputMuted}
      onSetOutputMuted={realtime.setOutputMuted}
      onHearVoiceAgain={realtime.hearVoiceAgain}
      video={realtime.video}
      onShareVideo={async (kind) => {
        if (kind === null) {
          await realtime.setVideoSource(null);
          return;
        }
        const track = await acquireRealtimeVideoTrack(kind);
        await realtime.setVideoSource({ track, kind });
      }}
      onFlipCamera={async () => {
        const current = realtime.video.track;
        if (realtime.video.source !== "camera" || !current) return;
        let track: MediaStreamTrack;
        try {
          track = await acquireFlippedCameraTrack(current);
        } catch (error) {
          // The old camera was let go to open the other one: stop sharing.
          if (current.readyState === "ended") await realtime.setVideoSource(null);
          throw error;
        }
        await realtime.setVideoSource({ track, kind: "camera" });
      }}
    />
  );
}

/**
 * Whether a call is on in this tab: live, or reconnecting after a drop. Not
 * while it is still connecting (also when a busy service makes a first call
 * wait), ending, failed or owned by another tab.
 */
export function realtimeCallLive(snapshot: SessionRealtimeControllerSnapshot): boolean {
  if (snapshot.mode?.state !== "active") return false;
  if (snapshot.busyRetry && !snapshot.busyRetry.reconnecting) return false;
  return snapshot.status === "active" || snapshot.status === "recovering";
}

const IDLE_REALTIME_SNAPSHOT: SessionRealtimeControllerSnapshot = {
  status: "idle",
  realtimeId: null,
  mode: null,
  bridge: null,
  microphone: "inactive",
  inputMuted: false,
  audibleOutput: "inactive",
  outputMuted: false,
  connectionGeneration: 0,
  reconnectAttempt: 0,
  diagnostic: null,
  error: null,
};

type NewSessionRealtimeControlProps = {
  client?: RealtimeControllerClient | undefined;
  workspaceId?: string | undefined;
  codexConnected: boolean;
  disabled?: boolean | undefined;
  disabledReason?: string | null | undefined;
  onStart: (model: SessionRealtimeModel) => Promise<boolean>;
  /** Parent-owned selection (e.g. shared with the mobile “+” voice-model panel). */
  models?: readonly RealtimeModelOption[] | undefined;
  selectedModel?: RealtimeModelOption | undefined;
  onSelectModel?: ((modelId: string) => void) | undefined;
  /**
   * With parent-owned selection: whether what voice needs here has loaded, such
   * as that selection's `loadState`. A host can report `loading` while its own
   * start conditions are still loading, so a passing blocker is not shown.
   */
  loadState?: RealtimeLoadState | undefined;
  /**
   * `split` attaches the model chevron at every breakpoint (public default).
   * `split-desktop` hides it below `sm` when the host owns mobile selection (e.g. “+”).
   * Inside a container-responsive Composer.Root, `sm` follows that composer.
   * `settings-only` keeps language and call actions without naming models or providers.
   * `none` never attaches a model menu to the bar button.
   */
  modelMenu?: RealtimeVoiceMenuMode | undefined;
  /**
   * The composer's primary button: filled and round, like Send. `when-empty`:
   * filled only while the composer has nothing to send, so Send stays the one
   * filled button once there is.
   */
  primary?: boolean | "when-empty" | undefined;
};

type NewSessionRealtimeSelection = {
  models: readonly RealtimeModelOption[];
  selectedModel: RealtimeModelOption;
  selectModel: (modelId: string) => void;
  loadState?: RealtimeLoadState | undefined;
};

export function NewSessionRealtimeControl(props: NewSessionRealtimeControlProps) {
  if (props.models && props.selectedModel && props.onSelectModel) {
    return (
      <NewSessionRealtimeControlView
        {...props}
        selection={{
          models: props.models,
          selectedModel: props.selectedModel,
          selectModel: props.onSelectModel,
          loadState: props.loadState,
        }}
      />
    );
  }
  return <NewSessionRealtimeControlWithInternalSelection {...props} />;
}

function NewSessionRealtimeControlWithInternalSelection(props: NewSessionRealtimeControlProps) {
  const selection = useRealtimeModelSelection({
    client: props.client,
    workspaceId: props.workspaceId,
    codexConnected: props.codexConnected,
  });
  return <NewSessionRealtimeControlView {...props} selection={selection} />;
}

function NewSessionRealtimeControlView(
  props: NewSessionRealtimeControlProps & { selection: NewSessionRealtimeSelection },
) {
  const t = useOpenGeniText();
  const selection = props.selection;
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const snapshot = useMemo<SessionRealtimeControllerSnapshot>(
    () =>
      starting
        ? { ...IDLE_REALTIME_SNAPSHOT, status: "starting" }
        : error
          ? { ...IDLE_REALTIME_SNAPSHOT, status: "error", error }
          : IDLE_REALTIME_SNAPSHOT,
    [error, starting],
  );
  const canStart = selection.selectedModel.available && props.disabled !== true && !starting;
  const onStart = props.onStart;
  const selectedModelId = selection.selectedModel.id;
  const start = useCallback(async () => {
    if (!canStart) return;
    setStarting(true);
    setError(null);
    try {
      const started = await onStart(selectedModelId);
      if (!started) setError(t("realtime.realtimeControl.theVoiceSessionCouldNot"));
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setStarting(false);
    }
  }, [canStart, onStart, selectedModelId, t]);

  return (
    <RealtimeVoiceControl
      snapshot={snapshot}
      canStart={canStart}
      admissionBlocker={selection.selectedModel.unavailableReason ?? props.disabledReason ?? null}
      modelAvailable={selection.selectedModel.available}
      loadState={selection.loadState}
      selectionDisabled={starting}
      menuSide="bottom"
      modelMenu={props.modelMenu ?? "split"}
      primary={props.primary}
      showDiagnostics={false}
      selectedModel={selection.selectedModel}
      models={selection.models}
      onSelectModel={selection.selectModel}
      onStart={start}
      onStop={async () => undefined}
      onRetry={start}
      onRetryAudibleOutput={async () => undefined}
      onSetInputMuted={() => undefined}
      onSetOutputMuted={() => undefined}
    />
  );
}

/** @deprecated Use the provider-neutral realtime names. */
export const useSessionCodexRealtime = useSessionRealtime;

/** @deprecated Use the provider-neutral realtime names. */
export const useWorkspaceRealtimeModelSelection = useRealtimeModelSelection;

/** @deprecated Use the provider-neutral realtime names. */
export const SessionCodexRealtimeControl = SessionRealtimeControl;

/** @deprecated Use the provider-neutral realtime names. */
export const CodexRealtimeControl = RealtimeVoiceControl;
