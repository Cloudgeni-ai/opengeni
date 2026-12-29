import type { ChatClient } from "@opengeni/sdk";
/**
 * Platform-neutral session realtime: the controller hook, admission rules and
 * the workspace voice-model catalog. Free of DOM components, so web and native
 * hosts (which inject their own WebRTC through `controllerFactory`) share it.
 */
import { type EffectiveSessionControl, type SessionEvent, type SessionStatus } from "@opengeni/sdk";
import {
  hasStoredSessionRealtimeOwnerProof,
  isSessionRealtimeModel,
  projectSessionRealtimeLifecycle,
  type CreateSessionRealtimeControllerOptions,
  type SessionRealtimeClientLike,
  type SessionRealtimeController,
  type SessionRealtimeControllerSnapshot,
  type SessionRealtimeLifecycleProjection,
  type RealtimeVoiceSettings,
  type RealtimeVideoSource,
  type SessionRealtimeModel,
  type WorkspaceRealtimeModelCatalogItem,
} from "@opengeni/sdk/realtime";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EmbeddedRealtimeSessionClientLike } from "../client";
import { useEmbeddedRealtimeSession } from "../session-context";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import { listenToPage } from "../lib/page-listener";

/** An abort reason that works where DOMException is missing (React Native). */
function abortError(message: string): Error {
  if (typeof DOMException !== "undefined") return new DOMException(message, "AbortError");
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

export type RealtimeModelOption = {
  incomingPreparation?: boolean | undefined;
  id: SessionRealtimeModel;
  label: string;
  provider: WorkspaceRealtimeModelCatalogItem["provider"];
  description: string;
  available: boolean;
  unavailableReason: string | null;
  /** Machine-readable reason, e.g. `insufficient_credits` (same codes as voice input). */
  unavailableCode?: string | null | undefined;
  recommended: boolean;
  /**
   * Languages a conversation with this model can be set to. Absent when the
   * model detects the spoken language itself.
   */
  languages?: readonly string[] | undefined;
  /** Voices this model can speak with. Absent when the voice cannot be chosen. */
  voices?: WorkspaceRealtimeModelCatalogItem["voices"];
  /** Whether any provider voice id is accepted beyond the listed `voices`. */
  customVoice?: boolean | undefined;
  /** Turn eagerness values this model accepts. */
  turnEagerness?: WorkspaceRealtimeModelCatalogItem["turnEagerness"];
  /** The provider's defaults for the settings it offers, other than language. */
  voiceDefaults?: RealtimeVoiceSettings | undefined;
  /** What the model can do on a call beyond voice (live video, standby). */
  capabilities?: WorkspaceRealtimeModelCatalogItem["capabilities"];
  /** The workspace's saved voice settings for this model. */
  workspaceVoiceSettings?: RealtimeVoiceSettings | undefined;
  /** True on the model the workspace chose to start voice conversations with. */
  workspaceDefault?: boolean | undefined;
  /** True on the model the organization chose; the workspace's own choice wins. */
  organizationDefault?: boolean | undefined;
};

/**
 * Whether the voice model catalog has loaded: `loading` until it arrives,
 * `failed` when it could not load, `ready` once the models are known.
 */
export type RealtimeLoadState = "loading" | "ready" | "failed";

export const CODEX_LIVE_MODEL = (t: OpenGeniText): RealtimeModelOption => ({
  id: "gpt-live-1-boulder-alpha",
  label: t("realtime.sessionRealtime.codexLive"),
  provider: "Connected Codex",
  description: t("realtime.sessionRealtime.deepSessionIntegration"),
  available: false,
  unavailableReason: t("realtime.sessionRealtime.connectCodexToUseThis"),
  recommended: false,
});

const REALTIME_MODEL_STORAGE_PREFIX = "opengeni:realtime-model";
const REALTIME_LANGUAGE_STORAGE_KEY = "opengeni:realtime-language";
const REALTIME_MODEL_CATALOG_CACHE_TTL_MS = 60_000;
const REALTIME_MODEL_CATALOG_CACHE_MAX_WORKSPACES = 64;

export type RealtimeControllerClient = EmbeddedRealtimeSessionClientLike<ChatClient> &
  SessionRealtimeClientLike;

const realtimeLanguageListeners = new Set<() => void>();
let realtimeLanguageMemory: string | null = null;

function readRealtimeLanguagePreference(): string | null {
  if (typeof localStorage === "undefined") return realtimeLanguageMemory;
  try {
    return localStorage.getItem(REALTIME_LANGUAGE_STORAGE_KEY) ?? null;
  } catch {
    return realtimeLanguageMemory;
  }
}

function subscribeRealtimeLanguagePreference(listener: () => void): () => void {
  realtimeLanguageListeners.add(listener);
  return () => realtimeLanguageListeners.delete(listener);
}

/**
 * The person's chosen voice-conversation language (a catalog language code), or
 * `null` to follow their app language. Kept on this device for every workspace.
 */
export function useRealtimeLanguagePreference(): {
  language: string | null;
  setLanguage(language: string | null): void;
} {
  const language = useSyncExternalStore(
    subscribeRealtimeLanguagePreference,
    readRealtimeLanguagePreference,
    () => null,
  );
  const setLanguage = useCallback((next: string | null) => {
    realtimeLanguageMemory = next;
    if (typeof localStorage !== "undefined") {
      try {
        if (next === null) localStorage.removeItem(REALTIME_LANGUAGE_STORAGE_KEY);
        else localStorage.setItem(REALTIME_LANGUAGE_STORAGE_KEY, next);
      } catch {
        // The choice still applies on this page when browser storage is unavailable.
      }
    }
    for (const listener of realtimeLanguageListeners) listener();
  }, []);
  return { language, setLanguage };
}

/** The person's app language: the host locale, else the browser's language. */
export function realtimeAppLanguage(locale: string | undefined): string | undefined {
  if (locale) return locale;
  return typeof navigator === "undefined" ? undefined : navigator.language || undefined;
}

/**
 * The language a voice conversation with `model` is held in: the person's
 * choice, else their app language. Undefined for models that detect the spoken
 * language themselves, so nothing is sent for them.
 */
export function realtimeConversationLanguage(
  model: Pick<RealtimeModelOption, "languages"> | undefined,
  preference: string | null,
  locale: string | undefined,
): string | undefined {
  if (!model?.languages?.length) return undefined;
  return preference ?? realtimeAppLanguage(locale);
}

type RealtimeModelCatalogCacheEntry =
  | {
      state: "loading";
      promise: Promise<RealtimeModelOption[]>;
      controller: AbortController;
      consumers: number;
    }
  | { state: "ready"; models: RealtimeModelOption[]; expiresAt: number };

// Scope advisory availability to the exact client object and workspace. The
// server still authorizes every realtime operation; changing principals should
// replace the client just as it does for the rest of the SDK state.
const realtimeModelCatalogCache = new WeakMap<
  RealtimeControllerClient,
  Map<string, RealtimeModelCatalogCacheEntry>
>();

function realtimeModelFallback(t: OpenGeniText, codexConnected: boolean): RealtimeModelOption[] {
  return [
    {
      ...CODEX_LIVE_MODEL(t),
      available: codexConnected,
      unavailableReason: codexConnected ? null : CODEX_LIVE_MODEL(t).unavailableReason,
    },
  ];
}

function realtimeModelCatalogCacheFor(
  client: RealtimeControllerClient,
): Map<string, RealtimeModelCatalogCacheEntry> {
  const existing = realtimeModelCatalogCache.get(client);
  if (existing) return existing;
  const created = new Map<string, RealtimeModelCatalogCacheEntry>();
  realtimeModelCatalogCache.set(client, created);
  return created;
}

function readCachedRealtimeModelCatalog(
  client: RealtimeControllerClient,
  workspaceId: string,
  now = Date.now(),
): RealtimeModelOption[] | null {
  const cache = realtimeModelCatalogCache.get(client);
  const entry = cache?.get(workspaceId);
  if (!entry || entry.state === "loading") return null;
  if (entry.expiresAt > now) return entry.models;
  cache?.delete(workspaceId);
  return null;
}

function pruneRealtimeModelCatalogCache(
  cache: Map<string, RealtimeModelCatalogCacheEntry>,
  now: number,
): void {
  for (const [workspaceId, entry] of cache) {
    if (entry.state === "ready" && entry.expiresAt <= now) cache.delete(workspaceId);
  }
  while (cache.size >= REALTIME_MODEL_CATALOG_CACHE_MAX_WORKSPACES) {
    const oldestWorkspaceId = cache.keys().next().value;
    if (oldestWorkspaceId === undefined) return;
    cache.delete(oldestWorkspaceId);
  }
}

/** Shared by the lazy conversation offer and the stock voice control. */
export function loadRealtimeModelCatalog(
  client: RealtimeControllerClient,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<RealtimeModelOption[]> | null {
  const load = client.getWorkspaceRealtimeModelCatalog;
  if (!load) return null;
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? abortError("Request aborted"));
  }
  const now = Date.now();
  const cache = realtimeModelCatalogCacheFor(client);
  const entry = cache.get(workspaceId);
  if (entry?.state === "loading" && !entry.controller.signal.aborted) {
    return consumeRealtimeModelCatalog(entry, signal);
  }
  if (entry?.state === "ready" && entry.expiresAt > now) return Promise.resolve(entry.models);
  if (entry) cache.delete(workspaceId);
  pruneRealtimeModelCatalogCache(cache, now);

  const controller = new AbortController();
  const promise = load
    .call(client, workspaceId, { signal: controller.signal })
    .then((response) => response.models.map(toRealtimeModelOption))
    .then((models) => {
      const current = cache.get(workspaceId);
      if (current?.state === "loading" && current.promise === promise) {
        cache.delete(workspaceId);
        cache.set(workspaceId, {
          state: "ready",
          models,
          expiresAt: Date.now() + REALTIME_MODEL_CATALOG_CACHE_TTL_MS,
        });
      }
      return models;
    })
    .catch((error: unknown) => {
      const current = cache.get(workspaceId);
      if (current?.state === "loading" && current.promise === promise) cache.delete(workspaceId);
      throw error;
    });
  const loading: RealtimeModelCatalogCacheEntry & { state: "loading" } = {
    state: "loading",
    promise,
    controller,
    consumers: 0,
  };
  cache.set(workspaceId, loading);
  return consumeRealtimeModelCatalog(loading, signal);
}

function consumeRealtimeModelCatalog(
  entry: RealtimeModelCatalogCacheEntry & { state: "loading" },
  signal?: AbortSignal,
): Promise<RealtimeModelOption[]> {
  entry.consumers += 1;
  return new Promise((resolve, reject) => {
    let released = false;
    const release = (abandoned: boolean) => {
      if (released) return;
      released = true;
      entry.consumers = Math.max(0, entry.consumers - 1);
      if (abandoned && entry.consumers === 0) {
        entry.controller.abort(signal?.reason ?? abortError("Request abandoned"));
      }
    };
    const onAbort = () => {
      release(true);
      reject(signal?.reason ?? abortError("Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    void entry.promise.then(resolve, reject).finally(() => {
      signal?.removeEventListener("abort", onAbort);
      release(false);
    });
  });
}

export type SessionRealtimeControllerFactory = (
  options: CreateSessionRealtimeControllerOptions,
) => SessionRealtimeController;

/**
 * Whether and how a call is recorded for the chat's agent (docs/recordings.md).
 * Off unless the host opts in: `true` records with the browser's
 * MediaRecorder and a canvas, when the client speaks the Opengeni API; a host
 * with its own capture (React Native) passes its client and sources; `false`
 * or nothing records nothing. Upgrading the library never starts recording a
 * host's calls on its own.
 */
export type SessionRealtimeCallRecording =
  | boolean
  | NonNullable<CreateSessionRealtimeControllerOptions["callRecording"]>;

function callRecordingFor(
  sdk: typeof import("@opengeni/sdk/realtime"),
  client: unknown,
  explicit: SessionRealtimeCallRecording | undefined,
): CreateSessionRealtimeControllerOptions["callRecording"] {
  if (!explicit) return undefined;
  if (explicit !== true) return explicit;
  const transport = client as { requestJson?: unknown } | null;
  if (!transport || typeof transport.requestJson !== "function") return undefined;
  return {
    client: sdk.callRecorderClientFromTransport(
      transport as Parameters<typeof sdk.callRecorderClientFromTransport>[0],
    ),
    sources: sdk.webCallCaptureSources(),
  };
}

type PrestartedSessionRealtime = {
  model: SessionRealtimeModel;
  controller: Promise<SessionRealtimeController>;
  /** Filled in by the session view that adopts the call. */
  modelContext: { current: (() => string | undefined) | undefined };
  /** The conversation language; the adopting view takes it over. */
  language: { current: () => string | undefined };
  /** The voice settings; the adopting view takes them over. */
  voiceSettings: { current: () => RealtimeVoiceSettings | undefined };
};

const prestartedSessionRealtime = new Map<string, PrestartedSessionRealtime>();
/** Calls being ended after their host abandoned them, per session. */
const abandonedSessionRealtime = new Map<string, Promise<void>>();

function prestartKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\u0000${sessionId}`;
}

/**
 * Start voice for a session the host has just created, before its session view
 * mounts. The connection comes up while the host navigates, and the view's
 * `useSessionRealtime` (with the same workspace, session and model) adopts the
 * running call instead of starting another. Call it from the action that
 * created the session, so the microphone prompt follows the user's gesture.
 *
 * Returns `abandon`, which ends the call if no view adopted it yet (for
 * example when navigation to the session failed).
 */
export function prestartSessionRealtime(input: {
  client: RealtimeControllerClient;
  workspaceId: string;
  sessionId: string;
  model: SessionRealtimeModel;
  /**
   * BCP 47 language the conversation is held in, for models that need one
   * (see `realtimeConversationLanguage`).
   */
  language?: string | undefined;
  /**
   * Voice settings for this call (voice, language, turn eagerness), over the
   * workspace's saved settings for the model.
   */
  voiceSettings?: RealtimeVoiceSettings | undefined;
  /** The model takes live video (its catalog `capabilities.videoInput`). */
  video?: boolean | undefined;
  /** The model's route pre-negotiates its events channel (catalog `capabilities.preNegotiatedDataChannel`). */
  preNegotiatedDataChannel?: boolean | undefined;
  /** How the call is recorded for the chat's agent; see `SessionRealtimeCallRecording`. */
  callRecording?: SessionRealtimeCallRecording | undefined;
  /** The view that adopts the call shows a voice muted by a spoken stop; see `useSessionRealtime`. */
  canShowVoiceQuiet?: boolean | undefined;
  controllerFactory?: SessionRealtimeControllerFactory | undefined;
}): () => void {
  const key = prestartKey(input.workspaceId, input.sessionId);
  const existing = prestartedSessionRealtime.get(key);
  // A retried handoff keeps the call already starting for the same model.
  if (existing?.model === input.model) return abandonPrestarted(key, existing);
  if (existing) abandonPrestarted(key, existing)();
  const modelContext: PrestartedSessionRealtime["modelContext"] = { current: undefined };
  const language: PrestartedSessionRealtime["language"] = { current: () => input.language };
  const voiceSettings: PrestartedSessionRealtime["voiceSettings"] = {
    current: () => input.voiceSettings,
  };
  // An abandoned call for this session ends before the next one begins.
  const controller = (abandonedSessionRealtime.get(key) ?? Promise.resolve())
    .then(() => import("@opengeni/sdk/realtime"))
    .then((sdk) => {
      const { createSessionRealtimeController } = sdk;
      const callRecording = callRecordingFor(sdk, input.client, input.callRecording);
      const created = (input.controllerFactory ?? createSessionRealtimeController)({
        client: input.client,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        model: input.model,
        getModelContext: () => modelContext.current?.(),
        getLanguage: () => language.current(),
        getVoiceSettings: () => voiceSettings.current(),
        ...(input.video ? { video: true } : {}),
        ...(input.preNegotiatedDataChannel ? { preNegotiatedDataChannel: true } : {}),
        ...(input.canShowVoiceQuiet ? { canShowVoiceQuiet: true } : {}),
        ...(callRecording ? { callRecording } : {}),
      });
      // The call's state (including a failed start) is read from the
      // controller by the view that adopts it.
      void created.start().catch(() => undefined);
      return created;
    });
  const entry: PrestartedSessionRealtime = {
    model: input.model,
    controller,
    modelContext,
    language,
    voiceSettings,
  };
  prestartedSessionRealtime.set(key, entry);
  controller.catch(() => {
    if (prestartedSessionRealtime.get(key) === entry) prestartedSessionRealtime.delete(key);
  });
  return abandonPrestarted(key, entry);
}

function abandonPrestarted(key: string, entry: PrestartedSessionRealtime): () => void {
  return () => {
    if (prestartedSessionRealtime.get(key) !== entry) return;
    prestartedSessionRealtime.delete(key);
    const ended = entry.controller.then(
      (abandoned) =>
        abandoned
          .stop()
          .catch(() => undefined)
          .finally(() => abandoned.close()),
      () => undefined,
    );
    abandonedSessionRealtime.set(key, ended);
    void ended.finally(() => {
      if (abandonedSessionRealtime.get(key) === ended) abandonedSessionRealtime.delete(key);
    });
  };
}

type AdmissionInput = {
  sessionStatus: SessionStatus;
  controlState: "active" | "paused";
  settlement: { state: string } | null;
  codexConnected: boolean;
  lifecycleActive: boolean;
};

export function codexRealtimeAdmissionAllowed(t: OpenGeniText, input: AdmissionInput): boolean {
  return codexRealtimeAdmissionBlocker(t, input) === null;
}

export function codexRealtimeAdmissionBlocker(
  t: OpenGeniText,
  input: AdmissionInput,
): string | null {
  if (input.sessionStatus === "cancelled")
    return t("realtime.sessionRealtime.thisSessionWasCancelled");
  if (input.controlState !== "active")
    return t("realtime.sessionRealtime.resumeThisSessionBeforeStarting");
  if (input.settlement !== null) return t("realtime.sessionRealtime.waitForTheCurrentSession");
  if (!input.codexConnected) return t("realtime.sessionRealtime.connectCodexToUseThis2");
  if (input.lifecycleActive) return t("realtime.sessionRealtime.voiceIsAlreadyActiveFor");
  return null;
}

export function useSessionRealtime(options: {
  client?: RealtimeControllerClient | undefined;
  workspaceId?: string | undefined;
  sessionId: string;
  sessionStatus: SessionStatus;
  effectiveControl: EffectiveSessionControl;
  events: SessionEvent[];
  eventsReady: boolean;
  codexConnected: boolean;
  model?: SessionRealtimeModel | undefined;
  modelAvailable?: boolean | undefined;
  modelUnavailableReason?: string | null | undefined;
  /** Model-visible application context captured with each durable realtime message. */
  getModelContext?: (() => string | undefined) | undefined;
  /**
   * BCP 47 language the conversation is held in, for models that need one
   * (see `realtimeConversationLanguage`). Applies from the next connection.
   */
  language?: string | undefined;
  /**
   * Voice settings (voice, language, turn eagerness) over the workspace's saved
   * settings for the model. Applies from the next connection.
   */
  voiceSettings?: RealtimeVoiceSettings | undefined;
  /**
   * The model takes live video (its catalog `capabilities.videoInput`), so the
   * caller can share a camera or screen with `setVideoSource`.
   */
  video?: boolean | undefined;
  /**
   * The model's route can prepare its connection in advance (catalog
   * `capabilities.instantConnect`). Then, while this hook is mounted, the
   * page (or app) is visible and a call could start, the connection is
   * prepared in advance, refreshed when the conversation or voice settings
   * change, and dropped after the page has been hidden for a while, so
   * starting makes no provider request. Preparing starts nothing and is not
   * billed; the microphone is still asked for only at start.
   */
  instantConnect?: boolean | undefined;
  /**
   * Whether the page or app is in the foreground, for `instantConnect`. On
   * the web it defaults to the document's visibility; native hosts pass
   * their app state.
   */
  visible?: boolean | undefined;
  /** The model's route pre-negotiates its events channel (catalog `capabilities.preNegotiatedDataChannel`). */
  preNegotiatedDataChannel?: boolean | undefined;
  /** How the call is recorded for the chat's agent; see `SessionRealtimeCallRecording`. */
  callRecording?: SessionRealtimeCallRecording | undefined;
  /**
   * The host shows `snapshot.voiceQuiet` with a button that calls
   * `hearVoiceAgain`, as `RealtimeControl` does. Without it a spoken stop never
   * mutes the voice, even where the deployment offers it.
   */
  canShowVoiceQuiet?: boolean | undefined;
  /** Deterministic browser-test/demo seam. Production hosts should use the SDK default. */
  controllerFactory?: SessionRealtimeControllerFactory | undefined;
}) {
  const t = useOpenGeniText();
  const { client, workspaceId } = useEmbeddedRealtimeSession({
    client: options.client,
    workspaceId: options.workspaceId,
  });
  const model = options.model ?? CODEX_LIVE_MODEL(t).id;
  const video = options.video === true;
  const instantConnect = options.instantConnect === true;
  const preNegotiatedDataChannel = options.preNegotiatedDataChannel === true;
  const canShowVoiceQuiet = options.canShowVoiceQuiet === true;
  /**
   * Kept for compatibility. Replies play through the controller's own audio
   * element, so a mounted element is no longer used.
   */
  const audioRef = useRef<HTMLAudioElement>(null);
  const controllerRef = useRef<SessionRealtimeController | null>(null);
  const controllerModelRef = useRef<SessionRealtimeModel | null>(null);
  const modelContextProviderRef = useRef(options.getModelContext);
  modelContextProviderRef.current = options.getModelContext;
  const languageRef = useRef(options.language);
  languageRef.current = options.language;
  const voiceSettingsRef = useRef(options.voiceSettings);
  voiceSettingsRef.current = options.voiceSettings;
  // Read when a call's controller is made; changing it never restarts a call.
  const callRecordingRef = useRef(options.callRecording);
  callRecordingRef.current = options.callRecording;
  const [snapshot, setSnapshot] = useState<SessionRealtimeControllerSnapshot>(() => ({
    status: hasStoredSessionRealtimeOwnerProof({
      workspaceId,
      sessionId: options.sessionId,
      model,
    })
      ? "recovering"
      : "idle",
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
  }));
  const lifecycle = useMemo(
    () => projectSessionRealtimeLifecycle(options.events),
    [options.events],
  );
  const lifecycleRef = useRef(lifecycle);
  const eventsReadyRef = useRef(options.eventsReady);
  lifecycleRef.current = lifecycle;
  eventsReadyRef.current = options.eventsReady;
  // A call hung up here is over, also before the server's end of it arrives.
  const [hungUpRealtimeId, setHungUpRealtimeId] = useState<string | null>(null);
  const lifecycleActive =
    sessionRealtimeLifecycleIsActive(lifecycle) && lifecycle?.realtimeId !== hungUpRealtimeId;
  const [prestarted, setPrestarted] = useState(false);
  // Bumped when a controller is attached, so effects that drive it re-run.
  const [controllerVersion, setControllerVersion] = useState(0);

  useEffect(() => {
    let disposed = false;
    let controller: SessionRealtimeController | null = null;
    let unsubscribe: (() => void) | null = null;
    const key = prestartKey(workspaceId, options.sessionId);
    const adopted = prestartedSessionRealtime.get(key);
    // A call started before this view mounted owns the session's voice. Wait
    // for the selection to reach its model rather than racing it with another
    // controller.
    if (adopted && adopted.model !== model) return;
    if (adopted) {
      prestartedSessionRealtime.delete(key);
      adopted.modelContext.current = () => modelContextProviderRef.current?.();
      adopted.language.current = () => languageRef.current;
      adopted.voiceSettings.current = () => voiceSettingsRef.current;
    }
    const pending: Promise<SessionRealtimeController | null> = adopted
      ? adopted.controller
      : import("@opengeni/sdk/realtime").then((sdk) => {
          const { createSessionRealtimeController } = sdk;
          if (disposed) return null;
          const controllerFactory = options.controllerFactory ?? createSessionRealtimeController;
          const callRecording = callRecordingFor(sdk, client, callRecordingRef.current);
          return controllerFactory({
            client,
            workspaceId,
            sessionId: options.sessionId,
            model,
            getModelContext: () => modelContextProviderRef.current?.(),
            getLanguage: () => languageRef.current,
            getVoiceSettings: () => voiceSettingsRef.current,
            ...(video ? { video: true } : {}),
            ...(instantConnect ? { instantConnect: true } : {}),
            ...(preNegotiatedDataChannel ? { preNegotiatedDataChannel: true } : {}),
            ...(canShowVoiceQuiet ? { canShowVoiceQuiet: true } : {}),
            ...(callRecording ? { callRecording } : {}),
          });
        });
    void pending
      .then((created) => {
        if (!created) return;
        if (disposed) {
          created.close();
          return;
        }
        controller = created;
        controllerRef.current = controller;
        controllerModelRef.current = model;
        setPrestarted(adopted !== undefined);
        setControllerVersion((version) => version + 1);
        unsubscribe = controller.subscribe(setSnapshot);
        if (eventsReadyRef.current) {
          void controller.observeLifecycle(lifecycleRef.current).catch(() => undefined);
        }
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setSnapshot({
          status: "error",
          realtimeId: null,
          mode: null,
          bridge: null,
          microphone: "inactive",
          inputMuted: false,
          audibleOutput: "inactive",
          outputMuted: false,
          connectionGeneration: 0,
          reconnectAttempt: 0,
          diagnostic: {
            kind: "negotiation_failure",
            message:
              error instanceof Error
                ? error.message
                : t("realtime.sessionRealtime.codexRealtimeControllerFailedTo"),
            recoverable: false,
            connectionGeneration: 0,
            attempt: 0,
          },
          error:
            error instanceof Error
              ? error.message
              : t("realtime.sessionRealtime.codexRealtimeControllerFailedTo"),
        });
      });
    return () => {
      disposed = true;
      unsubscribe?.();
      controller?.close();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        controllerModelRef.current = null;
      }
    };
  }, [
    client,
    model,
    video,
    instantConnect,
    preNegotiatedDataChannel,
    canShowVoiceQuiet,
    options.controllerFactory,
    options.sessionId,
    workspaceId,
    t,
  ]);

  useEffect(() => {
    if (!options.eventsReady) return;
    void controllerRef.current?.observeLifecycle(lifecycle).catch(() => undefined);
  }, [lifecycle, options.eventsReady]);

  // A delegated turn's result reaches the voice model through the realtime
  // ledger. Pull it as soon as the session reports the turn's outcome instead
  // of waiting for the next periodic sync.
  const delegationOutcomeSequence = useMemo(
    () => latestDelegationOutcomeSequence(options.events),
    [options.events],
  );
  const flushedOutcomeSequenceRef = useRef(delegationOutcomeSequence);
  useEffect(() => {
    if (delegationOutcomeSequence <= flushedOutcomeSequenceRef.current) return;
    flushedOutcomeSequenceRef.current = delegationOutcomeSequence;
    void controllerRef.current?.flush().catch(() => undefined);
  }, [delegationOutcomeSequence]);

  const start = useCallback(async () => {
    const controller = controllerRef.current;
    if (!controller || controllerModelRef.current !== model) {
      throw new Error(t("realtime.sessionRealtime.theSelectedVoiceModelIs"));
    }
    await controller.start();
  }, [model, t]);
  const prepare = useCallback(async () => {
    await controllerRef.current?.prepare?.();
  }, []);
  const prepareIncoming = useCallback(async (input: { callId: string; device: string }) => {
    await controllerRef.current?.prepareIncoming?.(input);
  }, []);
  const stop = useCallback(async () => {
    const controller = controllerRef.current;
    if (!controller) return;
    const { status, realtimeId } = controller.snapshot();
    if (realtimeId && status !== "lost_owner") setHungUpRealtimeId(realtimeId);
    await controller.stop();
  }, []);
  const retry = useCallback(async () => {
    await controllerRef.current?.retry();
  }, []);
  const retryAudibleOutput = useCallback(async () => {
    await controllerRef.current?.retryAudibleOutput();
  }, []);
  const setInputMuted = useCallback((muted: boolean) => {
    controllerRef.current?.setInputMuted(muted);
  }, []);
  const setOutputMuted = useCallback((muted: boolean) => {
    controllerRef.current?.setOutputMuted(muted);
  }, []);
  /** Hear the voice again after it was asked to be quiet (`snapshot.voiceQuiet`). */
  const hearVoiceAgain = useCallback(() => {
    controllerRef.current?.hearVoiceAgain?.();
  }, []);
  /**
   * Share a camera or screen track on the call, or stop with null. The call
   * owns the track from here and stops it when sharing ends.
   */
  const setVideoSource = useCallback(async (source: RealtimeVideoSource | null) => {
    const controller = controllerRef.current;
    if (!controller?.setVideoSource) {
      source?.track.stop();
      return;
    }
    await controller.setVideoSource(source);
  }, []);
  const admissionInput = {
    sessionStatus: options.sessionStatus,
    controlState: options.effectiveControl.state,
    settlement: options.effectiveControl.settlement,
    codexConnected: options.modelAvailable ?? options.codexConnected,
    lifecycleActive,
  } satisfies AdmissionInput;
  const admissionBlocker =
    options.modelAvailable === false
      ? (options.modelUnavailableReason ??
        t("realtime.sessionRealtime.thisVoiceModelIsUnavailable"))
      : codexRealtimeAdmissionBlocker(t, admissionInput);
  const canStart =
    controllerRef.current !== null &&
    controllerModelRef.current === model &&
    (["idle", "error"].includes(snapshot.status) || snapshot.mode?.state === "preparing") &&
    admissionBlocker === null;

  // Instant Connect: keep one connection prepared while a call could start
  // from this visible view, so Start applies a ready answer.
  const documentVisible = useDocumentVisible();
  const visible = options.visible ?? documentVisible;
  const preparable = instantConnect && canStart && snapshot.status === "idle";
  useEffect(() => {
    if (!preparable) return;
    const controller = controllerRef.current;
    if (visible) {
      void controller?.prepare?.().catch(() => undefined);
      return;
    }
    const timer = setTimeout(
      () => controller?.releasePreparation?.(),
      INSTANT_CONNECT_HIDDEN_RELEASE_MS,
    );
    return () => clearTimeout(timer);
  }, [preparable, visible, controllerVersion]);
  // What a call would start with: the conversation so far and the voice
  // settings. A change refreshes the prepared connection (debounced).
  const conversationSequence = useMemo(
    () => latestConversationSequence(options.events),
    [options.events],
  );
  const startContextKey = `${conversationSequence}:${options.language ?? ""}:${JSON.stringify(
    options.voiceSettings ?? null,
  )}`;
  const preparedContextKeyRef = useRef(startContextKey);
  useEffect(() => {
    if (!instantConnect || preparedContextKeyRef.current === startContextKey) return;
    preparedContextKeyRef.current = startContextKey;
    const timer = setTimeout(
      () => controllerRef.current?.refreshPreparation?.(),
      INSTANT_CONNECT_REFRESH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [instantConnect, startContextKey]);

  return {
    snapshot,
    lifecycleActive,
    /** The current call was started before this view mounted and adopted here. */
    prestarted,
    canStart,
    admissionBlocker,
    codexConnected: options.codexConnected,
    /** @deprecated Replies play without a mounted element; rendering this ref has no effect. */
    audioRef,
    prepare,
    prepareIncoming,
    start,
    stop,
    retry,
    retryAudibleOutput,
    setInputMuted,
    setOutputMuted,
    hearVoiceAgain,
    setVideoSource,
    /** Live video on the call: whether it can be shared now and what is shared. */
    video: snapshot.video ?? { available: false, source: null },
  };
}

const DELEGATION_OUTCOME_EVENT_TYPES: ReadonlySet<string> = new Set([
  "agent.message.completed",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.superseded",
]);

/** The newest event that can settle a delegated turn's spoken result. */
function latestDelegationOutcomeSequence(events: readonly SessionEvent[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (DELEGATION_OUTCOME_EVENT_TYPES.has(event.type)) return event.sequence;
  }
  return 0;
}

/** How long a hidden page keeps its prepared connection before dropping it. */
const INSTANT_CONNECT_HIDDEN_RELEASE_MS = 30_000;
/** Changes to what a call starts with are batched this long before a refresh. */
const INSTANT_CONNECT_REFRESH_DEBOUNCE_MS = 1_500;

/** The newest event that changes the conversation a call starts from. */
function latestConversationSequence(events: readonly SessionEvent[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "user.message" || DELEGATION_OUTCOME_EVENT_TYPES.has(event.type)) {
      return event.sequence;
    }
  }
  return 0;
}

function subscribeDocumentVisibility(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  return listenToPage(document, "visibilitychange", onChange);
}

/** Whether the document is visible; always true where there is no document. */
function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    subscribeDocumentVisibility,
    () => typeof document === "undefined" || document.visibilityState !== "hidden",
    () => true,
  );
}

export function sessionRealtimeLifecycleIsActive(
  lifecycle: SessionRealtimeLifecycleProjection | null,
): boolean {
  if (lifecycle?.state !== "active") return false;
  const leaseExpiresAt = Date.parse(lifecycle.leaseExpiresAt);
  return !Number.isFinite(leaseExpiresAt) || leaseExpiresAt > Date.now();
}

/**
 * First available model; otherwise the model whose blocker the user can act on
 * (for example adding credits) rather than an unrelated "connect" prompt.
 */
function fallbackRealtimeModelId(
  t: OpenGeniText,
  models: readonly RealtimeModelOption[],
): SessionRealtimeModel {
  return (
    models.find((model) => model.available)?.id ??
    models.find((model) => model.unavailableCode)?.id ??
    CODEX_LIVE_MODEL(t).id
  );
}

/**
 * The model a voice conversation starts with: the person's own pick when they
 * can use it, else the model the workspace (or else its organization) chose,
 * else Codex Live, else the first model they can use.
 */
function startingRealtimeModelId(
  t: OpenGeniText,
  models: readonly RealtimeModelOption[],
  picked: SessionRealtimeModel | null,
): SessionRealtimeModel {
  const usable = (id: SessionRealtimeModel) =>
    models.some((model) => model.id === id && model.available);
  if (picked && usable(picked)) return picked;
  const chosen =
    models.find((model) => model.workspaceDefault) ??
    models.find((model) => model.organizationDefault);
  if (chosen?.available) return chosen.id;
  // A pick the person can no longer use falls to the first usable model.
  if (!picked && usable(CODEX_LIVE_MODEL(t).id)) return CODEX_LIVE_MODEL(t).id;
  return fallbackRealtimeModelId(t, models);
}

export function useRealtimeModelSelection(options: {
  client?: RealtimeControllerClient | undefined;
  workspaceId?: string | undefined;
  codexConnected: boolean;
  activeModel?: SessionRealtimeModel | null | undefined;
}) {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const { client, workspaceId } = useEmbeddedRealtimeSession({
    client: options.client,
    workspaceId: options.workspaceId,
  });
  const activeModel = options.activeModel;
  const initialCachedCatalog = readCachedRealtimeModelCatalog(client, workspaceId);
  const [catalog, setCatalog] = useState<RealtimeModelOption[]>(
    () => initialCachedCatalog ?? realtimeModelFallback(t, options.codexConnected),
  );
  const catalogScopeRef = useRef({
    client,
    workspaceId,
    source: initialCachedCatalog ? ("cache" as const) : ("fallback" as const),
  });
  // Set when no real catalog will come (no loader, or loading failed): the
  // fallback is then the catalog. `failed` tells a failed load from a host
  // without a catalog, whose only voice model is Codex Live.
  const [fallbackFinal, setFallbackFinal] = useState<{
    client: unknown;
    workspaceId: string;
    failed: boolean;
  } | null>(null);
  // A pick made here, for when browser storage can't keep it.
  const pickedRef = useRef<{ workspaceId: string; model: SessionRealtimeModel } | null>(null);
  // The model of a call already running here: a catalog that arrives later must
  // not swap it for a default.
  const activeModelRef = useRef<SessionRealtimeModel | null>(activeModel ?? null);
  const [selectedModelId, setSelectedModelId] = useState<SessionRealtimeModel>(() => {
    const picked = readRealtimeModelPreference(workspaceId);
    if (!initialCachedCatalog) return picked ?? CODEX_LIVE_MODEL(t).id;
    return startingRealtimeModelId(t, initialCachedCatalog, picked);
  });

  useEffect(() => {
    activeModelRef.current = activeModel ?? null;
  }, [activeModel]);

  useEffect(() => {
    let disposed = false;
    const requestAbort = new AbortController();
    const applyCatalog = (models: RealtimeModelOption[]) => {
      catalogScopeRef.current = { client, workspaceId, source: "cache" };
      setCatalog(models);
      if (activeModelRef.current) {
        setSelectedModelId(activeModelRef.current);
        return;
      }
      const picked =
        readRealtimeModelPreference(workspaceId) ??
        (pickedRef.current?.workspaceId === workspaceId ? pickedRef.current.model : null);
      setSelectedModelId(startingRealtimeModelId(t, models, picked));
    };
    const cached = readCachedRealtimeModelCatalog(client, workspaceId);
    if (cached) {
      const scope = catalogScopeRef.current;
      if (
        scope.client !== client ||
        scope.workspaceId !== workspaceId ||
        scope.source !== "cache"
      ) {
        applyCatalog(cached);
      }
      return;
    }
    const loading = loadRealtimeModelCatalog(client, workspaceId, requestAbort.signal);
    if (!loading) {
      setFallbackFinal({ client, workspaceId, failed: false });
      return;
    }
    void loading
      .then((models) => {
        if (disposed) return;
        applyCatalog(models);
      })
      .catch(() => {
        if (!disposed) setFallbackFinal({ client, workspaceId, failed: true });
      });
    return () => {
      disposed = true;
      requestAbort.abort();
    };
  }, [client, workspaceId, t]);

  useEffect(() => {
    if (activeModel) setSelectedModelId(activeModel);
  }, [activeModel]);

  const presentedCatalog = useMemo(
    () =>
      showPurchasePrompts
        ? catalog
        : catalog.map((model) =>
            model.unavailableCode === "insufficient_credits" ||
            model.unavailableCode === "subscription_plan_required"
              ? {
                  ...model,
                  unavailableReason: t("realtime.sessionRealtime.thisVoiceModelIsUnavailable"),
                }
              : model,
          ),
    [catalog, showPurchasePrompts, t],
  );
  const selectedModel =
    presentedCatalog.find((model) => model.id === selectedModelId) ??
    ({
      ...CODEX_LIVE_MODEL(t),
      available: options.codexConnected,
      unavailableReason: options.codexConnected ? null : CODEX_LIVE_MODEL(t).unavailableReason,
    } satisfies RealtimeModelOption);
  const selectModel = useCallback(
    (value: string) => {
      const model = catalog.find((candidate) => candidate.id === value);
      if (!model || !model.available || activeModel) return;
      setSelectedModelId(model.id);
      pickedRef.current = { workspaceId, model: model.id };
      writeRealtimeModelPreference(workspaceId, model.id);
    },
    [activeModel, catalog, workspaceId],
  );
  const { language: languagePreference } = useRealtimeLanguagePreference();
  /**
   * The person's own language to send when starting voice with `modelId`: the
   * fallback when neither they nor the workspace chose a conversation language.
   */
  const languageFor = useCallback(
    (modelId: SessionRealtimeModel) =>
      realtimeConversationLanguage(
        catalog.find((model) => model.id === modelId),
        null,
        t.locale,
      ),
    [catalog, t.locale],
  );
  /**
   * The voice settings to send when starting voice with `modelId`: the host's
   * `base` settings, with the language the person picked in the voice menu on
   * top. The workspace's saved settings apply on the server under these.
   */
  const voiceSettingsFor = useCallback(
    (
      modelId: SessionRealtimeModel,
      base?: RealtimeVoiceSettings | undefined,
    ): RealtimeVoiceSettings | undefined => {
      const picked =
        languagePreference !== null &&
        catalog.find((model) => model.id === modelId)?.languages?.length
          ? languagePreference
          : null;
      if (picked === null) return base;
      return { ...base, language: picked };
    },
    [catalog, languagePreference],
  );

  // The fallback catalog is a placeholder: a caller that starts voice on its own
  // (a call from outside the app) waits for the real one, or the selection
  // would change under the starting connection.
  const scope = catalogScopeRef.current;
  const realCatalog =
    scope.source === "cache" && scope.client === client && scope.workspaceId === workspaceId;
  const fallbackIsFinal =
    fallbackFinal?.client === client && fallbackFinal.workspaceId === workspaceId;
  const catalogReady = realCatalog || fallbackIsFinal;
  // The placeholder's "Connect Codex" is not a reason while the real catalog is
  // on its way, nor after it failed to load; the voice control says so instead.
  const loadState: RealtimeLoadState = realCatalog
    ? "ready"
    : !fallbackIsFinal
      ? "loading"
      : fallbackFinal?.failed
        ? "failed"
        : "ready";
  return {
    models: presentedCatalog,
    selectedModel,
    selectModel,
    catalogReady,
    loadState,
    languageFor,
    voiceSettingsFor,
  };
}

function toRealtimeModelOption(model: WorkspaceRealtimeModelCatalogItem): RealtimeModelOption {
  return { ...model };
}

function readRealtimeModelPreference(workspaceId: string): SessionRealtimeModel | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const value = localStorage.getItem(`${REALTIME_MODEL_STORAGE_PREFIX}:${workspaceId}`);
    return isSessionRealtimeModel(value) ? value : null;
  } catch {
    return null;
  }
}

function writeRealtimeModelPreference(workspaceId: string, model: SessionRealtimeModel): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(`${REALTIME_MODEL_STORAGE_PREFIX}:${workspaceId}`, model);
  } catch {
    // Voice selection still works when browser storage is unavailable.
  }
}
