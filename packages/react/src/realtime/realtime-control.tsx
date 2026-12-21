import {
  COMPOSER_VOICE_INPUT_START_EVENT,
  composerVoiceEventScope,
} from "../composer-voice-events";
import { type EffectiveSessionControl, type SessionEvent, type SessionStatus } from "@opengeni/sdk";
import {
  projectSessionRealtimeLifecycle,
  type SessionRealtimeControllerSnapshot,
  type RealtimeVoiceSettings,
  type SessionRealtimeModel,
} from "@opengeni/sdk/realtime";
import {
  AudioLinesIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  LanguagesIcon,
  LoaderCircleIcon,
  MicIcon,
  MicOffIcon,
  MonitorUpIcon,
  PhoneOffIcon,
  RotateCcwIcon,
  VideoIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  BillingClassMark,
  PickerAnimatedPage,
  PickerBackHeader,
  PickerNavRow,
} from "../components/model-policy-picker";
import { cn } from "../lib/cn";
import { useComposerFooterSignal } from "../lib/composer-footer-signals";
import type { PickerBillingClass as BillingClass } from "../model-policy";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown-menu";
import { MENU_CHECK_CLASS } from "../lib/menu-styles";
import {
  CODEX_LIVE_MODEL,
  realtimeAppLanguage,
  type RealtimeControllerClient,
  type RealtimeLoadState,
  type RealtimeModelOption,
  type SessionRealtimeCallRecording,
  type SessionRealtimeControllerFactory,
  sessionRealtimeLifecycleIsActive,
  useRealtimeLanguagePreference,
  useRealtimeModelSelection,
  useSessionRealtime,
} from "./session-realtime";
import { type MicrophoneAccess, useMicrophoneAccess } from "./microphone-access";
import {
  acquireFlippedCameraTrack,
  acquireRealtimeVideoTrack,
  cameraShareSupported,
  screenShareSupported,
} from "./video-share";
import { RealtimeVideoTile } from "./video-tile";
import {
  realtimeErrorText,
  realtimeFailureText,
  realtimeMicrophoneFailureCode,
  realtimeMicrophoneFailureText,
} from "./microphone-failure-text";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip";
import { errorMessage } from "@opengeni/contracts/values";
import { isRegionRestricted, regionRestrictedText } from "../inference-region";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";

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

type RealtimeVoiceMenuMode = "split" | "split-desktop" | "context" | "settings-only" | "none";

/** Short status label for a credit/availability refusal (shared with the model menu). */
function realtimeRefusalLabel(
  t: OpenGeniText,
  code: string | null | undefined,
  showPurchasePrompts: boolean,
): string | null {
  switch (code) {
    case "insufficient_credits":
      return t(
        showPurchasePrompts
          ? "realtime.realtimeControl.creditsNeeded"
          : "realtime.realtimeControl.voiceUnavailable",
      );
    case "allowance_exhausted":
    case "monthly_model_cost_limit":
      return t("realtime.realtimeControl.usageLimitReached");
    case "realtime_voice_unavailable":
      return t("realtime.realtimeControl.voiceUnavailable");
    case "credits_disabled":
      return t("realtime.realtimeControl.creditsOff");
    default:
      return regionRestrictedText(t, code);
  }
}

// Wire identifiers of the realtime catalog provider field; display names come from REALTIME_PROVIDER_META.
const REALTIME_MODEL_PROVIDERS = [
  "OpenGeni",
  "Connected Codex",
  "Connected SuperGrok",
  "Your Gateway",
  "Your ElevenLabs",
  "Your OpenAI",
] as const;
type RealtimeModelProvider = (typeof REALTIME_MODEL_PROVIDERS)[number];

const REALTIME_PROVIDER_META = (
  t: OpenGeniText,
): Record<
  RealtimeModelProvider,
  // `key` is unique per provider; several providers can share a billing class.
  { key: string; billingClass: BillingClass; label: string; hint: string }
> => ({
  // The wire value keeps its historical spelling; the product name is Opengeni.
  OpenGeni: {
    key: "opengeni",
    billingClass: "opengeni_credits",
    label: t("realtime.realtimeControl.opengeni"),
    hint: t("realtime.realtimeControl.usesOpengeniCredits"),
  },
  "Connected Codex": {
    key: "codex",
    billingClass: "codex_subscription",
    label: t("realtime.realtimeControl.connectedCodex"),
    hint: t("realtime.realtimeControl.chatgptCodexPlan"),
  },
  "Connected SuperGrok": {
    key: "supergrok",
    billingClass: "supergrok_subscription",
    label: t("realtime.realtimeControl.connectedSupergrok"),
    hint: t("realtime.realtimeControl.supergrokXaiPlan"),
  },
  "Your Gateway": {
    key: "gateway",
    billingClass: "byok",
    label: t("realtime.realtimeControl.yourGateway"),
    hint: t("realtime.realtimeControl.billedToYourAiGateway"),
  },
  "Your ElevenLabs": {
    key: "elevenlabs",
    billingClass: "byok",
    label: t("realtime.realtimeControl.yourElevenlabs"),
    hint: t("realtime.realtimeControl.billedToYourElevenlabs"),
  },
  "Your OpenAI": {
    key: "openai",
    billingClass: "byok",
    label: t("realtime.realtimeControl.yourOpenai"),
    hint: t("realtime.realtimeControl.billedToYourOpenai"),
  },
});
/** Display name; the catalog's `provider` value stays the wire identifier. */
function realtimeProviderLabel(t: OpenGeniText, provider: RealtimeModelProvider): string {
  return REALTIME_PROVIDER_META(t)[provider].label;
}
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
 * while it is still connecting, ending, failed or owned by another tab.
 */
export function realtimeCallLive(snapshot: SessionRealtimeControllerSnapshot): boolean {
  if (snapshot.mode?.state !== "active") return false;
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

export function RealtimeVoiceControl(props: {
  snapshot: SessionRealtimeControllerSnapshot;
  canStart: boolean;
  admissionBlocker?: string | null | undefined;
  modelAvailable: boolean;
  /**
   * Whether what voice needs here has loaded (`ready` by default). While
   * `loading`, a blocker reads as "Checking voice" instead of a setup step;
   * `failed` says voice couldn't load.
   */
  loadState?: RealtimeLoadState | undefined;
  selectionDisabled?: boolean | undefined;
  /** Prefer `bottom` on home/new-session; `top` for the docked session composer. */
  menuSide?: "top" | "bottom" | undefined;
  /**
   * `split` = start + model chevron at every breakpoint (public SDK default).
   * `split-desktop` = chevron from `sm` up; below that the host owns selection.
   * Inside a container-responsive Composer.Root, `sm` follows that composer.
   * `settings-only` = language (when supported) and call actions, without
   * provider or model names in the control, its menu, or its failure feedback.
   * `none` = start button only.
   */
  modelMenu?: RealtimeVoiceMenuMode | undefined;
  /**
   * The composer's primary button: filled and round, like Send. `when-empty`:
   * filled only while the composer has nothing to send, so Send stays the one
   * filled button once there is.
   */
  primary?: boolean | "when-empty" | undefined;
  /** Ignored in `settings-only` because diagnostics can include provider details. */
  showDiagnostics?: boolean | undefined;
  /** Extra classes on the in-bar mute cluster (e.g. `max-sm:hidden` when mutes live in “+”). */
  muteControlsClassName?: string | undefined;
  /**
   * @deprecated Replies play through the realtime controller's own audio
   * element; this control no longer renders one.
   */
  audioRef?: RefObject<HTMLAudioElement | null> | undefined;
  selectedModel?: RealtimeModelOption | undefined;
  models?: readonly RealtimeModelOption[] | undefined;
  onSelectModel?: ((modelId: string) => void) | undefined;
  onStart: () => Promise<void>;
  /**
   * The caller is likely to start (pointer over or focus on the start button,
   * or the voice menu opened): prepare the connection so starting is faster.
   */
  onPrepare?: (() => Promise<void>) | undefined;
  onStop: () => Promise<void>;
  onRetry: () => Promise<void>;
  onRetryAudibleOutput: () => Promise<void>;
  onSetInputMuted: (muted: boolean) => void;
  onSetOutputMuted: (muted: boolean) => void;
  /**
   * Live video on the call; the camera and screen buttons show while it is
   * available, and what is shared (`track`) shows live in a floating tile.
   */
  video?:
    | {
        available: boolean;
        source: "camera" | "screen" | null;
        track?: MediaStreamTrack | null | undefined;
      }
    | undefined;
  /** Start sharing the camera or screen, or stop with null. */
  onShareVideo?: ((kind: "camera" | "screen" | null) => Promise<void>) | undefined;
  /** Switch the shared camera between front and back (the tile's switch button). */
  onFlipCamera?: (() => Promise<void>) | undefined;
}) {
  const t = useOpenGeniText();
  const reduceMotion = useReducedMotion();
  const [videoFailed, setVideoFailed] = useState(false);
  const [cameraDenied, setCameraDenied] = useState(false);
  const shareVideo = props.onShareVideo;
  const videoSource = props.video?.source ?? null;
  const toggleVideo = useCallback(
    (kind: "camera" | "screen") => {
      if (!shareVideo) return;
      setVideoFailed(false);
      setCameraDenied(false);
      // A denied camera or a cancelled screen picker leaves the call on voice;
      // a camera that was not allowed says so (a cancelled picker needs not).
      void shareVideo(videoSource === kind ? null : kind).catch((error: unknown) => {
        setVideoFailed(true);
        if (kind === "camera" && videoPermissionDenied(error)) setCameraDenied(true);
      });
    },
    [shareVideo, videoSource],
  );
  useEffect(() => {
    if (!cameraDenied) return;
    const timer = setTimeout(() => setCameraDenied(false), CAMERA_DENIED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [cameraDenied]);
  const flipCamera = props.onFlipCamera;
  const videoTrack = props.video?.track ?? null;
  const showVideo = props.video?.available === true && shareVideo !== undefined;
  const showPurchasePrompts = useShowPurchasePrompts();
  const modelMenu = props.modelMenu ?? "split";
  const settingsOnly = modelMenu === "settings-only";
  const selectedModel = props.selectedModel ?? {
    ...CODEX_LIVE_MODEL(t),
    available: props.modelAvailable,
    unavailableReason: props.modelAvailable ? null : CODEX_LIVE_MODEL(t).unavailableReason,
  };
  const models = props.models ?? [selectedModel];
  // A page that can't use the microphone can't start voice; say so up front
  // rather than after a start that would fail.
  const microphone = useMicrophoneAccess();
  const startable = props.canStart && microphone === "unknown";
  // Until the catalog is known, the list holds only a placeholder Codex Live;
  // list it only once it is real or usable.
  const modelsKnown = (props.loadState ?? "ready") === "ready" || props.modelAvailable;
  const errorText = settingsOnly
    ? voiceSettingsErrorText(t, props.snapshot, showPurchasePrompts)
    : realtimeErrorText(t, props.snapshot, "browser");
  const status = statusContent(
    t,
    props.snapshot,
    props.modelAvailable,
    props.canStart,
    props.admissionBlocker ?? null,
    selectedModel.unavailableCode ?? null,
    props.loadState ?? "ready",
    microphone,
    showPurchasePrompts,
    settingsOnly,
    errorText,
  );
  const modeOwned = props.snapshot.mode?.state === "active";
  const retryConnection =
    modeOwned &&
    props.snapshot.status !== "stopping" &&
    props.snapshot.status !== "active" &&
    props.snapshot.diagnostic?.recoverable === true;
  const audioBlocked = props.snapshot.audibleOutput === "blocked" && !props.snapshot.outputMuted;
  // A call that ended in a failure keeps its reason on screen, not only in a
  // tooltip or the model menu, until the user starts again or changes model.
  const startFailed = props.snapshot.status === "error" && !modeOwned;
  const failureText =
    status.label === t("realtime.realtimeControl.voiceUnavailable")
      ? status.detail
      : !status.detail
        ? status.label
        : t("realtime.realtimeControl.labelDetail", { label: status.label, detail: status.detail });
  const mainDisabled =
    props.snapshot.status === "stopping" ||
    props.snapshot.status === "lost_owner" ||
    (!modeOwned && !startable) ||
    (props.snapshot.status === "starting" && !modeOwned);
  const mainLabel = audioBlocked
    ? t("realtime.realtimeControl.resumeVoiceAudio")
    : retryConnection
      ? t("realtime.realtimeControl.retryVoiceConnection")
      : modeOwned
        ? t("realtime.realtimeControl.endVoiceConversation")
        : !startable && (status.phase === "unavailable" || status.phase === "checking")
          ? status.detail
            ? `${status.label}: ${status.detail}`
            : status.label
          : startFailed
            ? t("realtime.realtimeControl.tryVoiceAgain")
            : t("realtime.realtimeControl.startVoice");
  const runMainAction = audioBlocked
    ? props.onRetryAudibleOutput
    : retryConnection
      ? props.onRetry
      : modeOwned
        ? props.onStop
        : props.onStart;
  const onPrepare = props.onPrepare;
  const prepareStart = useCallback(() => {
    if (runMainAction !== props.onStart || !startable) return;
    void onPrepare?.().catch(() => undefined);
  }, [runMainAction, props.onStart, startable, onPrepare]);
  // While a call is open the main action hangs up. It reads as hanging up (a
  // red, labelled phone), never as a square beside the agent's Stop: ending
  // a call must not look like stopping the work.
  const endsCall = modeOwned && !audioBlocked && !retryConnection;
  const diagnosticsVisible = !settingsOnly && props.showDiagnostics;
  // `context`: no caret. Right-click (or Shift+F10) and a long press on the
  // button open the same voice menu, so the bar keeps one round button.
  const contextModelMenu = modelMenu === "context";
  const showAttachedModelMenu = modelMenu !== "none" && !contextModelMenu;
  const desktopOnlyModelMenu = modelMenu === "split-desktop";
  const menuLabel = t(
    settingsOnly
      ? "realtime.realtimeControl.voiceSettings"
      : "realtime.realtimeControl.chooseVoiceModelAndOptions",
  );
  const languages = modelsKnown ? selectedModel.languages : undefined;
  const showLanguage = settingsOnly && !!languages?.length;
  const longPressRef = useRef<{ timer: number | null; fired: boolean }>({
    timer: null,
    fired: false,
  });
  const cancelLongPress = () => {
    if (longPressRef.current.timer !== null) window.clearTimeout(longPressRef.current.timer);
    longPressRef.current.timer = null;
  };
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerProvider, setPickerProvider] = useState<RealtimeModelProvider | null>(
    selectedModel.provider,
  );
  const [pickerDirection, setPickerDirection] = useState<1 | -1>(1);
  const [failureDismissed, setFailureDismissed] = useState(false);
  useEffect(() => {
    if (!startFailed) setFailureDismissed(false);
  }, [startFailed]);
  useComposerFooterSignal("realtime-attention", startFailed && !failureDismissed);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!startFailed) return;
    // Starting dictation in this composer supersedes a stale start failure.
    const scope = composerVoiceEventScope(rootRef.current);
    if (!scope) return;
    const dismiss = () => setFailureDismissed(true);
    scope.addEventListener(COMPOSER_VOICE_INPUT_START_EVENT, dismiss);
    return () => scope.removeEventListener(COMPOSER_VOICE_INPUT_START_EVENT, dismiss);
  }, [startFailed]);

  useEffect(() => {
    if (!pickerOpen) setPickerProvider(selectedModel.provider);
  }, [pickerOpen, selectedModel.provider]);

  // No voice model can run here yet (none is connected): show no control
  // rather than a disabled one that explains a setup step to someone who
  // never asked for voice. It appears once a voice model is available, and
  // never hides a conversation or a failure that is still on screen, nor a
  // catalog that failed to load. EU-only with every voice model switched off
  // for its region: shown, switched off, saying "Not supported in EU".
  const allRegionRestricted =
    modelsKnown &&
    models.length > 0 &&
    models.every((model) => isRegionRestricted(model.unavailableCode ?? null));
  if (
    !models.some((model) => model.available) &&
    !allRegionRestricted &&
    (props.loadState ?? "ready") !== "failed" &&
    props.snapshot.status === "idle" &&
    !modeOwned
  )
    return null;

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={t("realtime.realtimeControl.realtimeVoice")}
      data-picker-side={props.menuSide ?? "top"}
      data-model-menu={modelMenu}
      data-call-open={modeOwned ? "" : undefined}
      className={cn(
        "og-realtime-control inline-flex shrink-0 items-center",
        // The call's own controls (mutes and End call) sit together in one
        // capsule, set apart from Send when there is a draft. Its border and
        // padding overhang the row so the composer keeps its height.
        modeOwned &&
          "og-realtime-call -my-[3px] rounded-full border border-og-border bg-og-surface-2/70 p-0.5 [&:not(:last-child)]:mr-1.5 pointer-coarse:[&:not(:last-child)]:mr-2",
      )}
    >
      <RealtimeComposerGlow phase={status.phase} reduceMotion={reduceMotion === true} />
      {modeOwned &&
      (props.snapshot.recording === "starting" ||
        props.snapshot.recording === "recording" ||
        props.snapshot.recording === "interrupted") ? (
        <RealtimeRecordingMark state={props.snapshot.recording} />
      ) : null}
      <AnimatePresence initial={false}>
        {modeOwned ? (
          <motion.div
            key="realtime-mute-controls"
            data-testid="realtime-mute-controls"
            // After dictate collapses and the model slides left, bloom mutes
            // out from the primary voice control. Exit is immediate (no delay).
            initial={reduceMotion ? false : { opacity: 0, width: 0 }}
            animate={{
              opacity: 1,
              width: "auto",
              transition: reduceMotion
                ? { duration: 0 }
                : { delay: 0.3, duration: 0.48, ease: [0.22, 1, 0.36, 1] },
            }}
            {...(reduceMotion
              ? {}
              : {
                  exit: {
                    opacity: 0,
                    width: 0,
                    transition: { duration: 0.28, ease: [0.4, 0, 1, 1] },
                  },
                })}
            className={cn(
              "inline-flex shrink-0 items-center overflow-hidden",
              props.muteControlsClassName,
            )}
          >
            <motion.div
              className="inline-flex items-center gap-0.5 pr-1"
              initial={reduceMotion ? false : { x: 18, opacity: 0 }}
              animate={{
                x: 0,
                opacity: 1,
                transition: reduceMotion
                  ? { duration: 0 }
                  : {
                      delay: 0.32,
                      type: "spring",
                      stiffness: 320,
                      damping: 30,
                      mass: 0.8,
                    },
              }}
              {...(reduceMotion
                ? {}
                : {
                    exit: {
                      x: 14,
                      opacity: 0,
                      transition: { duration: 0.22, ease: [0.4, 0, 1, 1] },
                    },
                  })}
            >
              <RealtimeMuteButton
                muted={props.snapshot.inputMuted}
                kind="microphone"
                reduceMotion={reduceMotion === true}
                enterDelay={reduceMotion ? 0 : 0.34}
                onToggle={() => props.onSetInputMuted(!props.snapshot.inputMuted)}
              />
              <RealtimeMuteButton
                muted={props.snapshot.outputMuted}
                kind="output"
                reduceMotion={reduceMotion === true}
                enterDelay={reduceMotion ? 0 : 0.4}
                onToggle={() => props.onSetOutputMuted(!props.snapshot.outputMuted)}
              />
              {showVideo && cameraShareSupported() ? (
                <RealtimeVideoButton
                  kind="camera"
                  sharing={videoSource === "camera"}
                  failed={videoFailed}
                  reduceMotion={reduceMotion === true}
                  enterDelay={reduceMotion ? 0 : 0.46}
                  onToggle={() => toggleVideo("camera")}
                />
              ) : null}
              {showVideo && screenShareSupported() ? (
                <RealtimeVideoButton
                  kind="screen"
                  sharing={videoSource === "screen"}
                  failed={videoFailed}
                  reduceMotion={reduceMotion === true}
                  enterDelay={reduceMotion ? 0 : 0.52}
                  onToggle={() => toggleVideo("screen")}
                />
              ) : null}
            </motion.div>
          </motion.div>
        ) : null}
      </AnimatePresence>
      {modeOwned && showVideo && videoSource && videoTrack ? (
        <RealtimeVideoTile
          key={videoTrack.id}
          track={videoTrack}
          kind={videoSource}
          onStop={() => toggleVideo(videoSource)}
          onFlip={
            videoSource === "camera" && flipCamera && cameraCanFlip(videoTrack)
              ? () => void flipCamera().catch(() => setVideoFailed(true))
              : undefined
          }
        />
      ) : null}
      {cameraDenied && modeOwned ? (
        // The call goes on with voice; say why the camera didn't start.
        <span
          role="status"
          data-realtime-attention=""
          data-testid="realtime-camera-denied"
          className="og-realtime-camera-denied mr-1.5 inline-flex min-w-0 items-center px-1 text-og-xs font-medium leading-tight text-og-status-waiting"
        >
          <span className="line-clamp-2 max-w-48 text-right">
            {t("realtime.realtimeControl.cameraNotAllowed")}
          </span>
        </span>
      ) : null}
      {startFailed && !failureDismissed ? (
        <button
          type="button"
          data-realtime-attention=""
          data-testid="realtime-failure-reason"
          title={t("realtime.realtimeControl.dismiss")}
          aria-label={t("realtime.realtimeControl.dismissFailuretext", { failureText })}
          onClick={() => setFailureDismissed(true)}
          className="og-realtime-failure mr-1.5 inline-flex min-w-0 items-center gap-1 rounded-og-sm text-right text-og-xs leading-tight text-og-status-failed outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/45"
        >
          <span className="og-realtime-failure-label line-clamp-2 max-w-56">{failureText}</span>
          <XIcon className="size-3 shrink-0 opacity-70" aria-hidden />
        </button>
      ) : null}
      {audioBlocked ? (
        // The browser refused to play the voice's replies until the person
        // acts. Say so where they look, and let the same tap turn sound on.
        <button
          type="button"
          data-realtime-attention=""
          data-testid="realtime-audio-blocked"
          onClick={() => void props.onRetryAudibleOutput().catch(() => undefined)}
          className="og-realtime-audio-blocked mr-1.5 inline-flex min-w-0 items-center rounded-og-sm px-1 text-og-xs font-medium leading-tight text-og-status-waiting outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-og-accent/45"
        >
          <span className="line-clamp-2 max-w-40 text-right">
            {t("realtime.realtimeControl.tapToHearReplies")}
          </span>
        </button>
      ) : null}
      {!audioBlocked && props.snapshot.status === "active" && status.phase === "blocked" ? (
        // Connected but silent on one side (no microphone sound, or a reply
        // that never played): say so where the person looks.
        <span
          data-realtime-attention=""
          data-testid="realtime-audio-flow-issue"
          title={status.detail}
          className="og-realtime-audio-flow mr-1.5 inline-flex min-w-0 items-center px-1 text-og-xs font-medium leading-tight text-og-status-waiting"
        >
          <span className="line-clamp-2 max-w-40 text-right">{status.label}</span>
        </span>
      ) : null}
      <div className="relative inline-flex shrink-0 items-center">
        <VoiceSettingsTip
          enabled={contextModelMenu && modelsKnown && status.phase === "idle" && !mainDisabled}
          label={mainLabel}
          hint={t("realtime.realtimeControl.voiceSettingsHint")}
          model={selectedModel.label}
        >
          <motion.button
            type="button"
            data-testid="realtime-primary-action"
            data-phase={status.phase}
            data-ends-call={endsCall ? "" : undefined}
            aria-label={mainLabel}
            aria-pressed={modeOwned}
            // The context-menu variant explains itself in a tooltip instead.
            title={
              contextModelMenu && modelsKnown && status.phase === "idle" && !mainDisabled
                ? undefined
                : mainLabel
            }
            disabled={mainDisabled}
            {...(reduceMotion ? {} : { whileTap: { scale: 0.92 } })}
            transition={{ type: "spring", stiffness: 520, damping: 30 }}
            onClick={() => {
              if (longPressRef.current.fired) {
                longPressRef.current.fired = false;
                return;
              }
              void runMainAction().catch(() => undefined);
            }}
            onPointerEnter={prepareStart}
            onFocus={prepareStart}
            {...(contextModelMenu
              ? {
                  // The settings are a menu of this button: say so, and open
                  // them from the keyboard too (Shift+F10 or the Menu key).
                  "aria-haspopup": "menu" as const,
                  "aria-expanded": pickerOpen,
                  "aria-keyshortcuts": "Shift+F10",
                  onKeyDown: (event: {
                    key: string;
                    shiftKey: boolean;
                    preventDefault: () => void;
                  }) => {
                    const opensMenu =
                      event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
                    if (!opensMenu || props.selectionDisabled) return;
                    event.preventDefault();
                    setPickerOpen(true);
                  },
                  onContextMenu: (event: { preventDefault: () => void }) => {
                    event.preventDefault();
                    if (!props.selectionDisabled) setPickerOpen(true);
                  },
                  onPointerDown: (event: { pointerType: string }) => {
                    if (event.pointerType !== "touch" || props.selectionDisabled) return;
                    cancelLongPress();
                    longPressRef.current.fired = false;
                    longPressRef.current.timer = window.setTimeout(() => {
                      longPressRef.current.fired = true;
                      setPickerOpen(true);
                    }, 500);
                  },
                  onPointerUp: cancelLongPress,
                  onPointerLeave: cancelLongPress,
                  onPointerCancel: cancelLongPress,
                }
              : {})}
            className={cn(
              // Match transcription mic: ghost icon when idle; filled only when live.
              // Public contract: coarse pointers keep a 44px target; split menu uses
              // left-only rounding at `sm+` where the chevron attaches.
              "og-realtime-primary relative inline-flex items-center justify-center outline-hidden",
              endsCall
                ? "h-8 gap-1.5 px-3 text-og-sm font-medium pointer-coarse:h-11 pointer-coarse:px-4"
                : "size-8 pointer-coarse:size-11",
              showAttachedModelMenu ? "rounded-og-md" : "rounded-full",
              "transition-[background-color,border-color,color,box-shadow] duration-200 ease-og-out",
              "focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-og-accent/45",
              "disabled:cursor-not-allowed disabled:opacity-45",
              showAttachedModelMenu &&
                (desktopOnlyModelMenu
                  ? "sm:rounded-l-og-md sm:rounded-r-none"
                  : "rounded-l-og-md rounded-r-none"),
              endsCall
                ? END_CALL_TONE
                : props.primary === true && status.phase === "idle"
                  ? "border border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover"
                  : voiceButtonTone(status.phase),
              props.primary === "when-empty" &&
                status.phase === "idle" &&
                "group-data-[og-composer-empty]/og-composer:border group-data-[og-composer-empty]/og-composer:border-og-primary-border group-data-[og-composer-empty]/og-composer:bg-og-primary group-data-[og-composer-empty]/og-composer:text-og-primary-fg group-data-[og-composer-empty]/og-composer:hover:bg-og-primary-hover",
            )}
          >
            <RealtimeActionGlyph
              phase={status.phase}
              audioBlocked={audioBlocked}
              endsCall={endsCall}
              reduceMotion={reduceMotion === true}
            />
            {/* The narrowest rows keep the red hang-up and its accessible name
                but drop the visible word, so the call never pushes Send out. */}
            {endsCall ? (
              <span aria-hidden className="og-realtime-end-label max-[359.98px]:hidden">
                {mainLabel}
              </span>
            ) : null}
          </motion.button>
        </VoiceSettingsTip>

        {showAttachedModelMenu || contextModelMenu ? (
          <DropdownMenu open={pickerOpen} onOpenChange={setPickerOpen}>
            <DropdownMenuTrigger asChild>
              {contextModelMenu ? (
                // Anchor only: the button above opens this menu.
                <span aria-hidden tabIndex={-1} className="pointer-events-none absolute inset-0" />
              ) : (
                <button
                  type="button"
                  aria-label={menuLabel}
                  title={
                    !settingsOnly && modelsKnown
                      ? t("realtime.realtimeControl.voiceModelLabel", {
                          label: selectedModel.label,
                        })
                      : menuLabel
                  }
                  disabled={props.selectionDisabled}
                  className={cn(
                    // Keep the split trigger compact on desktop while preserving a
                    // full 44px mobile target independent of pointer-media support.
                    "og-realtime-model-trigger inline-flex h-11 w-11 items-center justify-center rounded-r-og-md outline-hidden sm:h-8 sm:w-6",
                    "transition-[background-color,border-color,color] duration-200 ease-og-out",
                    "focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-og-accent/45",
                    desktopOnlyModelMenu && "hidden sm:inline-flex",
                    endsCall ? END_CALL_CHEVRON_TONE : voiceChevronTone(status.phase),
                  )}
                >
                  <ChevronDownIcon className="size-3" aria-hidden />
                </button>
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent
              // The context menu belongs to the voice button: it always grows
              // up from it, its right edge on the button's.
              side={contextModelMenu ? "top" : (props.menuSide ?? "top")}
              align="end"
              sideOffset={8}
              collisionPadding={12}
              className={cn(
                "og-realtime-menu flex max-h-[min(20rem,var(--radix-dropdown-menu-content-available-height))] flex-col overflow-hidden",
                settingsOnly ? "w-60" : "w-72",
              )}
              style={
                settingsOnly
                  ? { maxWidth: "var(--radix-dropdown-menu-content-available-width)" }
                  : undefined
              }
              onCloseAutoFocus={settingsOnly ? undefined : (event) => event.preventDefault()}
            >
              {showLanguage ? (
                <RealtimeVoiceLanguageMenu model={selectedModel} codes={languages} />
              ) : null}
              {!settingsOnly && modelsKnown ? (
                <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  <RealtimeModelPickerMenu
                    models={models}
                    selectedModel={selectedModel}
                    provider={pickerProvider}
                    rootProvider={contextModelMenu ? selectedModel.provider : undefined}
                    direction={pickerDirection}
                    disabled={
                      props.selectionDisabled === true || props.snapshot.mode?.state === "active"
                    }
                    onProviderChange={(provider, direction) => {
                      setPickerDirection(direction);
                      setPickerProvider(provider);
                    }}
                    onSelect={(modelId) => {
                      props.onSelectModel?.(modelId);
                      setPickerOpen(false);
                    }}
                  />
                </div>
              ) : null}

              {(settingsOnly || status.phase !== "idle") &&
              // Say it once: the selected model's row already carries its reason.
              (settingsOnly ||
                !(
                  status.phase === "unavailable" &&
                  pickerProvider === selectedModel.provider &&
                  (selectedModel.unavailableReason === status.detail || !status.detail)
                )) ? (
                <>
                  {(settingsOnly ? showLanguage : modelsKnown) ? <DropdownMenuSeparator /> : null}
                  <div className="px-2.5 py-2" role="status" aria-live="polite">
                    <div className="flex items-center gap-2 text-og-sm font-medium text-og-fg">
                      <RealtimeStatusDot
                        phase={status.phase}
                        reduceMotion={reduceMotion === true}
                      />
                      {status.label}
                    </div>
                    {status.detail ? (
                      <p className="mt-1 text-og-xs leading-5 text-og-fg-subtle">{status.detail}</p>
                    ) : null}
                  </div>
                </>
              ) : null}

              {audioBlocked ? (
                <DropdownMenuItem
                  onSelect={() => void props.onRetryAudibleOutput().catch(() => undefined)}
                >
                  <Volume2Icon />
                  {t("realtime.realtimeControl.resumeAudio")}
                </DropdownMenuItem>
              ) : null}
              {retryConnection ? (
                <DropdownMenuItem onSelect={() => void props.onRetry().catch(() => undefined)}>
                  <RotateCcwIcon />
                  {t("realtime.realtimeControl.retryConnection")}
                </DropdownMenuItem>
              ) : null}
              {modeOwned && props.snapshot.status !== "lost_owner" ? (
                <DropdownMenuItem
                  variant="destructive"
                  disabled={props.snapshot.status === "stopping"}
                  onSelect={() => void props.onStop().catch(() => undefined)}
                >
                  <PhoneOffIcon />
                  {t("realtime.realtimeControl.endVoiceConversation")}
                </DropdownMenuItem>
              ) : null}

              {diagnosticsVisible ? <RealtimeDiagnosticsMenu snapshot={props.snapshot} /> : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>

      <span className="sr-only" role="status" aria-live="polite">
        {status.detail ? `${status.label}. ${status.detail}` : status.label}
      </span>
      {errorText ? (
        <span className="sr-only" role="alert">
          {errorText}
        </span>
      ) : null}
    </div>
  );
}

function RealtimeVoiceLanguageMenu({
  model,
  codes,
}: {
  model: RealtimeModelOption;
  codes: readonly string[];
}) {
  const t = useOpenGeniText();
  const [expanded, setExpanded] = useState(false);
  const { language, setLanguage } = useRealtimeLanguagePreference();
  const automatic = model.workspaceVoiceSettings?.language ?? realtimeAppLanguage(t.locale);
  const automaticLabel = automatic
    ? t("realtime.realtimeControl.voiceLanguageAutomaticValue", {
        language: languageDisplayName(baseLanguage(automatic), t.locale),
      })
    : t("realtime.realtimeControl.voiceLanguageAutomatic");
  const options = [{ code: null, name: automaticLabel }, ...sortedLanguages(codes, t.locale)];

  return (
    <>
      <DropdownMenuItem
        aria-expanded={expanded}
        onSelect={(event) => {
          event.preventDefault();
          setExpanded((value) => !value);
        }}
      >
        <LanguagesIcon aria-hidden />
        {t("realtime.realtimeControl.voiceLanguage")}
        <ChevronDownIcon aria-hidden className={cn("ml-auto", expanded && "rotate-180")} />
      </DropdownMenuItem>
      {expanded ? (
        <div
          role="group"
          aria-label={t("realtime.realtimeControl.voiceLanguage")}
          className="min-h-0 max-h-48 overflow-y-auto overscroll-contain"
        >
          <p className="px-2.5 py-1 text-og-xs text-og-fg-muted">
            {t("realtime.realtimeControl.usedWhenYouStartA")}
          </p>
          {options.map(({ code, name }) => (
            <DropdownMenuItem
              key={code ?? "automatic"}
              role="menuitemradio"
              aria-checked={language === code}
              onSelect={() => setLanguage(code)}
            >
              <CheckIcon
                aria-hidden
                className={cn(MENU_CHECK_CLASS, language !== code && "invisible")}
              />
              {name}
            </DropdownMenuItem>
          ))}
        </div>
      ) : null}
    </>
  );
}

/**
 * Without a caret, the voice button says where its settings are: a tooltip
 * with the action, the voice model and "Right-click for voice settings" (a
 * long press on touch opens the same menu).
 */
function VoiceSettingsTip(props: {
  enabled: boolean;
  label: string;
  hint: string;
  model: string;
  children: ReactElement;
}) {
  if (!props.enabled) return props.children;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{props.children}</TooltipTrigger>
      <TooltipContent side="top" className="text-left">
        <span className="block font-medium">{props.label}</span>
        <span className="block opacity-75">
          {props.model} · {props.hint}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

/** Drill-in body for the mobile composer “+” menu — same catalog as the desktop chevron. */
export function RealtimeVoiceModelPanel(props: {
  models: readonly RealtimeModelOption[];
  selectedModel: RealtimeModelOption;
  disabled?: boolean | undefined;
  leading?: ReactNode | undefined;
  onSelect: (modelId: SessionRealtimeModel) => void;
}) {
  const t = useOpenGeniText();
  const [provider, setProvider] = useState<RealtimeModelProvider | null>(null);
  const [direction, setDirection] = useState<1 | -1>(1);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="realtime-voice-model-panel">
      <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-og-border px-2 pb-2">
        {props.leading}
        <div className="min-w-0 flex-1 text-og-menu font-medium text-og-fg">
          {t("realtime.realtimeControl.voiceModel")}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
        <p className="mb-3 text-og-control text-og-fg-muted">
          {t("realtime.realtimeControl.usedWhenYouStartA")}
        </p>
        <RealtimeModelPickerMenu
          models={props.models}
          selectedModel={props.selectedModel}
          provider={provider}
          direction={direction}
          disabled={props.disabled === true}
          onProviderChange={(next, nextDirection) => {
            setDirection(nextDirection);
            setProvider(next);
          }}
          onSelect={props.onSelect}
        />
      </div>
    </div>
  );
}

function RealtimeMuteButton(props: {
  muted: boolean;
  kind: "microphone" | "output";
  reduceMotion: boolean;
  enterDelay?: number | undefined;
  onToggle(): void;
}) {
  const t = useOpenGeniText();
  const microphone = props.kind === "microphone";
  const label = microphone
    ? props.muted
      ? t("realtime.realtimeControl.unmuteMicrophone")
      : t("realtime.realtimeControl.muteMicrophone")
    : props.muted
      ? t("realtime.realtimeControl.unmuteVoiceAudio")
      : t("realtime.realtimeControl.muteVoiceAudio");
  const Icon = microphone
    ? props.muted
      ? MicOffIcon
      : MicIcon
    : props.muted
      ? VolumeXIcon
      : Volume2Icon;

  return (
    <motion.button
      type="button"
      aria-label={label}
      aria-pressed={props.muted}
      title={label}
      initial={props.reduceMotion ? false : { scale: 0.72, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={{
        delay: props.enterDelay ?? 0,
        type: "spring",
        stiffness: 420,
        damping: 26,
        mass: 0.7,
      }}
      {...(props.reduceMotion ? {} : { whileTap: { scale: 0.92 } })}
      onClick={props.onToggle}
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center rounded-og-md outline-hidden",
        "transition-[background-color,border-color,color] duration-150 ease-og-out",
        "focus-visible:ring-2 focus-visible:ring-og-accent/45 pointer-coarse:size-11",
        props.muted
          ? "border border-og-accent/35 bg-og-accent-soft text-og-accent"
          : "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg",
      )}
    >
      <Icon className="size-3.5" aria-hidden />
    </motion.button>
  );
}

/** Share the camera or screen with the voice model during a call. */
/** How long the "camera not allowed" notice stays. */
const CAMERA_DENIED_NOTICE_MS = 8_000;

/** The person (or the browser's settings) refused the camera. */
function videoPermissionDenied(error: unknown): boolean {
  const name = typeof error === "object" && error !== null && "name" in error ? error.name : null;
  return name === "NotAllowedError" || name === "SecurityError";
}

/** A camera that reports which way it faces can usually be switched (phones, tablets). */
function cameraCanFlip(track: MediaStreamTrack): boolean {
  const facing = track.getSettings?.().facingMode;
  return facing === "user" || facing === "environment";
}

function RealtimeVideoButton(props: {
  kind: "camera" | "screen";
  sharing: boolean;
  failed: boolean;
  reduceMotion: boolean;
  enterDelay?: number | undefined;
  onToggle(): void;
}) {
  const t = useOpenGeniText();
  const camera = props.kind === "camera";
  const label = camera
    ? props.sharing
      ? t("realtime.realtimeControl.stopSharingCamera")
      : t("realtime.realtimeControl.shareCamera")
    : props.sharing
      ? t("realtime.realtimeControl.stopSharingScreen")
      : t("realtime.realtimeControl.shareScreen");
  const title =
    props.failed && !props.sharing ? t("realtime.realtimeControl.videoCouldNotStart") : label;
  const Icon = camera ? VideoIcon : MonitorUpIcon;
  return (
    <motion.button
      type="button"
      aria-label={label}
      aria-pressed={props.sharing}
      title={title}
      data-realtime-video={props.kind}
      initial={props.reduceMotion ? false : { scale: 0.72, opacity: 0 }}
      animate={{ scale: 1, opacity: 1 }}
      transition={{
        delay: props.enterDelay ?? 0,
        type: "spring",
        stiffness: 420,
        damping: 26,
        mass: 0.7,
      }}
      {...(props.reduceMotion ? {} : { whileTap: { scale: 0.92 } })}
      onClick={props.onToggle}
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center rounded-og-md outline-hidden",
        "transition-[background-color,border-color,color] duration-150 ease-og-out",
        "focus-visible:ring-2 focus-visible:ring-og-accent/45 pointer-coarse:size-11",
        props.sharing
          ? "border border-og-accent/35 bg-og-accent-soft text-og-accent"
          : "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg",
      )}
    >
      <Icon className="size-3.5" aria-hidden />
    </motion.button>
  );
}

export function RealtimeModelPickerMenu(props: {
  models: readonly RealtimeModelOption[];
  selectedModel: RealtimeModelOption;
  provider: RealtimeModelProvider | null;
  /**
   * Opens on this provider's voices as the menu's root: no back arrow, and
   * the other providers one row away under "Other voices".
   */
  rootProvider?: RealtimeModelProvider | undefined;
  direction: 1 | -1;
  disabled: boolean;
  onProviderChange: (provider: RealtimeModelProvider | null, direction: 1 | -1) => void;
  onSelect: (modelId: SessionRealtimeModel) => void;
}) {
  const t = useOpenGeniText();
  const { language: languagePreference, setLanguage } = useRealtimeLanguagePreference();
  // The language page is local to the menu; leaving a provider closes it.
  const [languagePage, setLanguagePage] = useState<{
    provider: RealtimeModelProvider;
    open: boolean;
  } | null>(null);
  const changeProvider = (provider: RealtimeModelProvider | null, direction: 1 | -1) => {
    setLanguagePage(null);
    props.onProviderChange(provider, direction);
  };
  const providers = REALTIME_MODEL_PROVIDERS.filter((provider) =>
    props.models.some((model) => model.provider === provider),
  );
  const atRoot = props.rootProvider !== undefined && props.provider === props.rootProvider;
  const providerLanguages = props.provider
    ? props.models.find((model) => model.provider === props.provider && model.languages?.length)
        ?.languages
    : undefined;
  const languagePageOpen =
    providerLanguages !== undefined &&
    languagePage?.provider === props.provider &&
    languagePage.open;
  const direction =
    languagePage?.provider === props.provider ? (languagePage.open ? 1 : -1) : props.direction;
  const pageKey = languagePageOpen
    ? `voice-languages:${props.provider}`
    : props.provider
      ? `voice-models:${props.provider}`
      : "voice-providers";
  const appLanguage = realtimeAppLanguage(t.locale);
  const appLanguageName = appLanguage
    ? languageDisplayName(baseLanguage(appLanguage), t.locale)
    : null;
  // Without a pick of their own, the person talks in the workspace's language
  // for this provider's voice, else their app language.
  const workspaceLanguage = props.provider
    ? props.models.find(
        (model) => model.provider === props.provider && model.workspaceVoiceSettings?.language,
      )?.workspaceVoiceSettings?.language
    : undefined;
  const workspaceLanguageName = workspaceLanguage
    ? languageDisplayName(baseLanguage(workspaceLanguage), t.locale)
    : null;
  const automaticLanguageName = workspaceLanguageName ?? appLanguageName;
  const body =
    languagePageOpen && props.provider ? (
      <div data-testid="realtime-language-picker">
        <PickerBackHeader
          label={t("realtime.realtimeControl.voiceLanguage")}
          icon={<LanguagesIcon className="size-4 text-og-fg-muted" aria-hidden />}
          onBack={() => setLanguagePage({ provider: props.provider!, open: false })}
        />
        <p className="px-2.5 pb-1.5 text-og-sm text-og-fg-muted">
          {t("realtime.realtimeControl.voiceLanguageDescription")}
        </p>
        <div className="flex flex-col gap-0.5">
          <PickerNavRow
            label={t("realtime.realtimeControl.voiceLanguageAutomatic")}
            hint={
              workspaceLanguageName
                ? t("realtime.realtimeControl.voiceLanguageWorkspaceLanguage", {
                    language: workspaceLanguageName,
                  })
                : appLanguageName
                  ? t("realtime.realtimeControl.voiceLanguageAppLanguage", {
                      language: appLanguageName,
                    })
                  : undefined
            }
            disabled={props.disabled}
            active={languagePreference === null}
            showChevron={false}
            trailing={
              languagePreference === null ? (
                <CheckIcon className={MENU_CHECK_CLASS} aria-hidden />
              ) : undefined
            }
            testId="realtime-language-choice-automatic"
            onClick={() => setLanguage(null)}
          />
          {sortedLanguages(providerLanguages ?? [], t.locale).map(({ code, name, nativeName }) => {
            const selected = languagePreference === code;
            return (
              <PickerNavRow
                key={code}
                label={name}
                hint={nativeName !== name ? nativeName : undefined}
                disabled={props.disabled}
                active={selected}
                showChevron={false}
                trailing={
                  selected ? <CheckIcon className={MENU_CHECK_CLASS} aria-hidden /> : undefined
                }
                testId={`realtime-language-choice-${code}`}
                onClick={() => setLanguage(code)}
              />
            );
          })}
        </div>
      </div>
    ) : props.provider ? (
      <div data-testid="realtime-model-picker-models">
        {atRoot ? (
          <div className="flex min-h-8 items-center gap-2 px-2.5 pb-1 text-og-sm text-og-fg-muted">
            <BillingClassMark
              billingClass={REALTIME_PROVIDER_META(t)[props.provider].billingClass}
              aria-label=""
            />
            <span className="min-w-0 truncate">{realtimeProviderLabel(t, props.provider)}</span>
          </div>
        ) : (
          <PickerBackHeader
            label={realtimeProviderLabel(t, props.provider)}
            icon={
              <BillingClassMark
                billingClass={REALTIME_PROVIDER_META(t)[props.provider].billingClass}
                aria-label=""
              />
            }
            onBack={() => changeProvider(null, -1)}
          />
        )}
        <div className="flex flex-col gap-0.5">
          {props.models
            .filter((model) => model.provider === props.provider)
            .map((model) => {
              const selected = model.id === props.selectedModel.id;
              return (
                <PickerNavRow
                  key={model.id}
                  label={model.label}
                  hint={
                    regionRestrictedText(t, model.unavailableCode) ??
                    model.unavailableReason ??
                    (model.recommended
                      ? t("realtime.realtimeControl.recommendedDescription", {
                          description: model.description,
                        })
                      : model.description)
                  }
                  disabled={props.disabled || !model.available}
                  title={
                    regionRestrictedText(t, model.unavailableCode) ??
                    model.unavailableReason ??
                    model.description
                  }
                  active={selected}
                  showChevron={false}
                  trailing={
                    selected ? <CheckIcon className={MENU_CHECK_CLASS} aria-hidden /> : undefined
                  }
                  testId={`realtime-model-choice-${model.id}`}
                  onClick={() => props.onSelect(model.id)}
                />
              );
            })}
        </div>
        {providerLanguages ? (
          <div className="mt-1.5 border-t border-og-border pt-1.5">
            <PickerNavRow
              label={t("realtime.realtimeControl.voiceLanguage")}
              hint={
                languagePreference !== null
                  ? languageDisplayName(languagePreference, t.locale)
                  : automaticLanguageName
                    ? t("realtime.realtimeControl.voiceLanguageAutomaticValue", {
                        language: automaticLanguageName,
                      })
                    : t("realtime.realtimeControl.voiceLanguageAutomatic")
              }
              icon={<LanguagesIcon className="size-4 shrink-0 text-og-fg-muted" aria-hidden />}
              disabled={props.disabled}
              testId="realtime-language-row"
              onClick={() => setLanguagePage({ provider: props.provider!, open: true })}
            />
          </div>
        ) : null}
        {atRoot && providers.length > 1 ? (
          <div className={cn(!providerLanguages && "mt-1.5 border-t border-og-border pt-1.5")}>
            <PickerNavRow
              label={t("realtime.realtimeControl.otherVoices")}
              disabled={props.disabled}
              testId="realtime-other-voices-row"
              onClick={() => changeProvider(null, 1)}
            />
          </div>
        ) : null}
      </div>
    ) : (
      <div className="flex flex-col gap-0.5" data-testid="realtime-model-picker-providers">
        {props.rootProvider !== undefined ? (
          <PickerBackHeader
            label={t("realtime.realtimeControl.otherVoices")}
            onBack={() => changeProvider(props.rootProvider ?? null, -1)}
          />
        ) : null}
        {providers.map((provider) => {
          const meta = REALTIME_PROVIDER_META(t)[provider];
          return (
            <PickerNavRow
              key={provider}
              label={realtimeProviderLabel(t, provider)}
              hint={meta.hint}
              icon={<BillingClassMark billingClass={meta.billingClass} aria-label="" />}
              active={props.selectedModel.provider === provider}
              testId={`realtime-model-provider-${meta.key}`}
              onClick={() => changeProvider(provider, 1)}
            />
          );
        })}
      </div>
    );

  return (
    <div className="relative overflow-hidden" data-testid="realtime-model-picker-menu">
      <PickerAnimatedPage pageKey={pageKey} direction={direction}>
        {body}
      </PickerAnimatedPage>
    </div>
  );
}

function baseLanguage(tag: string): string {
  return tag.split(/[-_]/)[0] ?? tag;
}

function languageDisplayName(code: string, locale: string | undefined): string {
  try {
    return (
      new Intl.DisplayNames(locale ? [locale] : undefined, { type: "language" }).of(code) ?? code
    );
  } catch {
    return code;
  }
}

function sortedLanguages(
  codes: readonly string[],
  locale: string | undefined,
): { code: string; name: string; nativeName: string }[] {
  return codes
    .map((code) => ({
      code,
      name: languageDisplayName(code, locale),
      nativeName: languageDisplayName(code, code),
    }))
    .sort((left, right) => left.name.localeCompare(right.name, locale));
}

function RealtimeDiagnosticsMenu({ snapshot }: { snapshot: SessionRealtimeControllerSnapshot }) {
  const t = useOpenGeniText();
  const bridge = snapshot.bridge;
  const rows = [
    ["controller", snapshot.status],
    ["microphone", snapshot.microphone],
    [t("realtime.realtimeControl.microphoneMuted"), String(snapshot.inputMuted)],
    ["audio", snapshot.audibleOutput],
    [t("realtime.realtimeControl.audioMuted"), String(snapshot.outputMuted)],
    ["generation", String(snapshot.connectionGeneration)],
    [t("realtime.realtimeControl.reconnectAttempt"), String(snapshot.reconnectAttempt)],
    ["mode", snapshot.mode?.state ?? "none"],
    [
      t("realtime.realtimeControl.modeVersion"),
      snapshot.mode ? String(snapshot.mode.version) : "—",
    ],
    [
      t("realtime.realtimeControl.connectionEpoch"),
      snapshot.mode ? String(snapshot.mode.connectionEpoch) : "—",
    ],
    [
      t("realtime.realtimeControl.providerStarted"),
      bridge ? String(bridge.providerStarted) : "false",
    ],
    [t("realtime.realtimeControl.providerSpeaking"), bridge ? String(bridge.speaking) : "false"],
    ["delegation", bridge?.activeDelegationId ? "active" : "none"],
    [
      t("realtime.realtimeControl.pendingDurableEvents"),
      bridge ? String(bridge.pendingInbound) : "0",
    ],
    [t("realtime.realtimeControl.pendingBytes"), bridge ? String(bridge.pendingInboundBytes) : "0"],
    [t("realtime.realtimeControl.clientAck"), bridge?.clientAckThroughSequence?.toString() ?? "—"],
    [
      t("realtime.realtimeControl.ignoredProviderEvents"),
      bridge ? String(bridge.ignoredEventCount) : "0",
    ],
    [t("realtime.realtimeControl.lastIgnoredEvent"), bridge?.lastIgnoredEventType ?? "none"],
    [t("realtime.realtimeControl.bridgeError"), bridge?.lastError ?? "none"],
    ["diagnostic", snapshot.diagnostic?.kind ?? "none"],
  ] as const;

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="text-og-fg-muted">
          {t("realtime.realtimeControl.realtimeDiagnostics")}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-80 w-72 overflow-y-auto">
          {rows.map(([label, value]) => (
            <DropdownMenuItem
              key={label}
              disabled
              className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 rounded-og-md font-og-mono text-[11px] opacity-100"
            >
              <span className="truncate text-og-fg-subtle">{label}</span>
              <span className="truncate text-right text-og-fg">{value}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </>
  );
}

type RealtimeVisualPhase =
  | "idle"
  | "checking"
  | "connecting"
  | "listening"
  | "speaking"
  | "reconnecting"
  | "blocked"
  | "unavailable"
  | "error"
  | "elsewhere"
  | "stopping";

/** Use only structured failure data here: host and service strings can name providers. */
function voiceSettingsErrorText(
  t: OpenGeniText,
  snapshot: SessionRealtimeControllerSnapshot,
  showPurchasePrompts: boolean,
): string | null {
  const microphone = realtimeMicrophoneFailureCode(snapshot.microphone);
  if (microphone) return realtimeMicrophoneFailureText(t, microphone, "browser");
  switch (snapshot.failureCode) {
    case "incompatible":
    case "entitlement_denied":
    case "subscription_disabled":
    case "reconnect_required":
    case "credential_unavailable":
    case "voice_unavailable":
      return t("realtime.startFailure.voiceUnavailable");
    case null:
    case undefined:
      return snapshot.status === "error" ? t("realtime.startFailure.generic") : null;
    default:
      return realtimeFailureText(t, snapshot.failureCode, showPurchasePrompts ? "browser" : "app");
  }
}

function statusContent(
  t: OpenGeniText,
  snapshot: SessionRealtimeControllerSnapshot,
  modelAvailable: boolean,
  canStart: boolean,
  admissionBlocker: string | null,
  unavailableCode: string | null,
  loadState: RealtimeLoadState,
  microphone: MicrophoneAccess,
  showPurchasePrompts: boolean,
  settingsOnly: boolean,
  errorText: string | null,
): { phase: RealtimeVisualPhase; label: string; detail: string } {
  if (snapshot.audibleOutput === "blocked" && !snapshot.outputMuted) {
    return {
      phase: "blocked",
      label: t("realtime.realtimeControl.audioOutputBlocked"),
      detail: t("realtime.realtimeControl.resumeAudioToHearThe"),
    };
  }
  switch (snapshot.status) {
    case "starting":
      return {
        phase: "connecting",
        label: t("realtime.realtimeControl.connecting"),
        detail: t("realtime.realtimeControl.preparingYourMicrophoneAndLive"),
      };
    case "active":
      // Connected, yet silent on one side: say so instead of "Listening".
      if (snapshot.diagnostic?.kind === "no_input_audio" && !snapshot.inputMuted) {
        return {
          phase: "blocked",
          label: t("realtime.realtimeControl.noMicrophoneSound"),
          detail: t("realtime.realtimeControl.noMicrophoneSoundDetail"),
        };
      }
      if (snapshot.diagnostic?.kind === "output_silent" && !snapshot.outputMuted) {
        return {
          phase: "blocked",
          label: t("realtime.realtimeControl.replyNotPlayed"),
          detail: t("realtime.realtimeControl.replyNotPlayedDetail"),
        };
      }
      return snapshot.bridge?.speaking
        ? {
            phase: "speaking",
            label: t("realtime.realtimeControl.speaking"),
            detail: t("realtime.realtimeControl.interruptNaturallyWheneverYouWant"),
          }
        : {
            phase: "listening",
            label: t("realtime.realtimeControl.listening"),
            detail: t("realtime.realtimeControl.voiceAndTypedMessagesShare"),
          };
    case "stopping":
      return {
        phase: "stopping",
        label: t("realtime.realtimeControl.endingVoice"),
        detail: t("realtime.realtimeControl.savingTheRemainingConversationContext"),
      };
    case "recovering":
      return {
        phase: "reconnecting",
        label: t("realtime.realtimeControl.reconnecting"),
        detail: errorText ?? t("realtime.realtimeControl.keepingThisVoiceConversationConnected"),
      };
    case "lost_owner":
      return {
        phase: "elsewhere",
        label: t("realtime.realtimeControl.voiceActiveElsewhere"),
        detail: t("realtime.realtimeControl.returnToTheBrowserThat"),
      };
    case "error":
      if (snapshot.refusal) {
        return {
          phase: "unavailable",
          label:
            realtimeRefusalLabel(t, snapshot.refusal.code, showPurchasePrompts) ??
            t("realtime.realtimeControl.voiceUnavailable"),
          detail: settingsOnly
            ? (errorText ?? t("realtime.startFailure.voiceUnavailable"))
            : !showPurchasePrompts && snapshot.refusal.code === "insufficient_credits"
              ? t("realtime.sessionRealtime.thisVoiceModelIsUnavailable")
              : snapshot.failureCode
                ? (errorText ?? snapshot.refusal.message)
                : snapshot.refusal.message,
        };
      }
      return {
        phase: "error",
        label: t("realtime.realtimeControl.voiceUnavailable"),
        detail: errorText ?? t("realtime.realtimeControl.theConnectionCouldNotBe"),
      };
    case "idle":
      if (microphone !== "unknown") {
        return {
          phase: "unavailable",
          label: t("realtime.realtimeControl.voiceUnavailable"),
          detail:
            microphone === "blocked"
              ? t("realtime.realtimeControl.microphoneCantBeUsedHere")
              : t("composerTranscriptionControl.microphoneAccessIsBlockedAllow"),
        };
      }
      // Until what voice needs has loaded, a blocker may be a placeholder (the
      // model list starts as Codex Live alone); don't present it as a task.
      if (loadState === "loading" && (!modelAvailable || (!canStart && admissionBlocker))) {
        return {
          phase: "checking",
          label: t("realtime.realtimeControl.checkingVoice"),
          detail: settingsOnly ? "" : t("realtime.realtimeControl.findingTheVoiceModelsYou"),
        };
      }
      if (loadState === "failed" && !modelAvailable) {
        return {
          phase: "unavailable",
          label: t("realtime.realtimeControl.voiceUnavailable"),
          detail: t("realtime.realtimeControl.voiceCouldNotLoad"),
        };
      }
      if (!modelAvailable) {
        const refusal = realtimeRefusalLabel(t, unavailableCode, showPurchasePrompts);
        if (settingsOnly) {
          return {
            phase: "unavailable",
            label: refusal ?? t("realtime.realtimeControl.voiceUnavailable"),
            detail: "",
          };
        }
        const detail = admissionBlocker ?? t("realtime.realtimeControl.chooseAnotherVoiceModel");
        return {
          phase: "unavailable",
          label: refusal ?? t("realtime.realtimeControl.voiceModelUnavailable"),
          // Say it once: "Not supported in EU" needs no second line.
          detail:
            refusal !== null && (detail === refusal || isRegionRestricted(detail)) ? "" : detail,
        };
      }
      if (!canStart && (admissionBlocker || settingsOnly)) {
        return {
          phase: "unavailable",
          label: t("realtime.realtimeControl.voiceUnavailable"),
          detail: settingsOnly ? "" : (admissionBlocker ?? ""),
        };
      }
      return {
        phase: "idle",
        label: t(
          settingsOnly
            ? "realtime.realtimeControl.voiceReady"
            : "realtime.realtimeControl.startVoice",
        ),
        detail: t("realtime.realtimeControl.talkLiveWithTheAgent"),
      };
  }
}

function RealtimeComposerGlow(props: { phase: RealtimeVisualPhase; reduceMotion: boolean }) {
  const visible = [
    "connecting",
    "listening",
    "speaking",
    "reconnecting",
    "blocked",
    "error",
    "stopping",
  ].includes(props.phase);
  return (
    <AnimatePresence initial={false}>
      {visible ? (
        <motion.span
          aria-hidden
          key={props.phase}
          initial={{ opacity: 0 }}
          animate={
            props.reduceMotion
              ? { opacity: 0.48 }
              : props.phase === "speaking"
                ? { opacity: [0.42, 0.82, 0.52] }
                : props.phase === "listening"
                  ? { opacity: [0.34, 0.62, 0.42] }
                  : { opacity: [0.28, 0.58, 0.28] }
          }
          // Its own transition: the pulse repeats forever, and a fade-out that
          // inherited it would never finish, leaving the glow after the call.
          exit={{ opacity: 0, transition: { duration: props.reduceMotion ? 0.12 : 0.2 } }}
          transition={
            props.reduceMotion
              ? { duration: 0.12 }
              : {
                  duration: props.phase === "speaking" ? 1.15 : 2.1,
                  ease: "easeInOut",
                  repeat: Number.POSITIVE_INFINITY,
                }
          }
          className={cn(
            // The composer's own radius, so the glow lies on its border as one
            // ring rather than a second, differently rounded box.
            "pointer-events-none absolute -inset-px z-[1] rounded-og-composer ring-1 ring-inset shadow-og-glow",
            props.phase === "speaking"
              ? "ring-og-status-running/50"
              : props.phase === "blocked" || props.phase === "error"
                ? "ring-og-status-waiting/45"
                : "ring-og-accent/45",
          )}
        />
      ) : null}
    </AnimatePresence>
  );
}

function RealtimeActionGlyph(props: {
  phase: RealtimeVisualPhase;
  audioBlocked: boolean;
  endsCall: boolean;
  reduceMotion: boolean;
}) {
  if (["connecting", "reconnecting", "stopping"].includes(props.phase)) {
    return <LoaderCircleIcon className="size-3.5 animate-og-spin" aria-hidden />;
  }
  if (props.endsCall) return <PhoneOffIcon className="size-3.5" aria-hidden />;
  if (props.phase === "blocked") {
    return props.audioBlocked ? (
      <Volume2Icon className="size-3.5" aria-hidden />
    ) : (
      <CircleAlertIcon className="size-3.5" aria-hidden />
    );
  }
  if (props.phase === "error" || props.phase === "elsewhere" || props.phase === "unavailable") {
    return <CircleAlertIcon className="size-3.5" aria-hidden />;
  }
  return <AudioLinesIcon className="size-4" aria-hidden />;
}

/** Hanging up: the platform's red, never the primary fill Stop and Send use. */
const END_CALL_TONE =
  "border border-transparent bg-og-danger-fill text-og-danger-fg hover:bg-og-danger-fill/90";
const END_CALL_CHEVRON_TONE =
  "border border-l-0 border-transparent bg-og-danger-fill text-og-danger-fg hover:bg-og-danger-fill/90";

function RealtimeStatusDot(props: { phase: RealtimeVisualPhase; reduceMotion: boolean }) {
  const live = props.phase === "listening" || props.phase === "speaking";
  return (
    <span className="relative inline-flex size-2 shrink-0" aria-hidden>
      {live && !props.reduceMotion ? (
        <motion.span
          className="absolute inset-0 rounded-full bg-og-status-running"
          animate={{ opacity: [0.45, 0], scale: [1, 2.2] }}
          transition={{
            duration: 1.4,
            ease: "easeOut",
            repeat: Number.POSITIVE_INFINITY,
          }}
        />
      ) : null}
      <span
        className={cn(
          "relative size-2 rounded-full",
          live
            ? "bg-og-status-running"
            : props.phase === "blocked" || props.phase === "error"
              ? "bg-og-status-waiting"
              : props.phase === "elsewhere" ||
                  props.phase === "unavailable" ||
                  props.phase === "checking"
                ? "bg-og-fg-subtle"
                : "bg-og-accent",
        )}
      />
    </span>
  );
}

/**
 * The call is recorded for the chat's agent: a small still red dot at the
 * start of the call's controls (its name for screen readers and on hover).
 * When uploads keep failing it turns amber and says so in words, since parts
 * of the call may then be missing from the recording. While the recording is
 * starting the caller's voice is already being kept, so it shows as recording.
 */
function RealtimeRecordingMark(props: { state: "starting" | "recording" | "interrupted" }) {
  const t = useOpenGeniText();
  const interrupted = props.state === "interrupted";
  const label = interrupted
    ? t("realtime.realtimeControl.recordingInterrupted")
    : t("realtime.realtimeControl.recording");
  const hint = interrupted
    ? t("realtime.realtimeControl.recordingInterruptedHint")
    : t("realtime.realtimeControl.recordingHint");
  return (
    <span
      role="status"
      title={hint}
      data-testid="realtime-recording"
      data-recording-state={props.state}
      className={cn(
        "og-realtime-recording inline-flex shrink-0 items-center gap-1 pl-2 pr-0.5 text-og-xs font-medium leading-tight",
        interrupted ? "text-og-status-waiting" : "text-og-fg-muted",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          interrupted ? "bg-og-status-waiting" : "bg-og-status-failed",
        )}
      />
      {interrupted ? (
        <span className="max-w-32 truncate">{label}</span>
      ) : (
        <span className="sr-only">{label}</span>
      )}
    </span>
  );
}

function voiceButtonTone(phase: RealtimeVisualPhase): string {
  if (phase === "listening" || phase === "speaking") {
    return "border border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover";
  }
  if (phase === "blocked" || phase === "error") {
    return "border border-og-status-waiting/35 bg-og-status-waiting/10 text-og-status-waiting hover:bg-og-status-waiting/15";
  }
  if (phase === "connecting" || phase === "reconnecting" || phase === "stopping") {
    return "border border-og-accent/35 bg-og-accent-soft text-og-accent";
  }
  // Idle: same ghost treatment as the composer transcription mic — no box.
  return "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg";
}

function voiceChevronTone(phase: RealtimeVisualPhase): string {
  if (phase === "listening" || phase === "speaking") {
    return "border border-l-0 border-og-primary-border bg-og-primary text-og-primary-fg hover:bg-og-primary-hover";
  }
  if (phase === "blocked" || phase === "error") {
    return "border border-l-0 border-og-status-waiting/35 bg-og-status-waiting/10 text-og-status-waiting hover:bg-og-status-waiting/15";
  }
  if (phase === "connecting" || phase === "reconnecting" || phase === "stopping") {
    return "border border-l-0 border-og-accent/35 bg-og-accent-soft text-og-accent";
  }
  return "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg";
}

/** @deprecated Use the provider-neutral realtime names. */
export const useSessionCodexRealtime = useSessionRealtime;
/** @deprecated Use the provider-neutral realtime names. */
export const useWorkspaceRealtimeModelSelection = useRealtimeModelSelection;
/** @deprecated Use the provider-neutral realtime names. */
export const SessionCodexRealtimeControl = SessionRealtimeControl;
/** @deprecated Use the provider-neutral realtime names. */
export const CodexRealtimeControl = RealtimeVoiceControl;
