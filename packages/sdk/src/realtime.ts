import { createGptLiveTransportStarter } from "./azure-live-transport";
import { defaultRealtimeRemoteAudio } from "./codex-realtime";
/**
 * Public, provider-neutral realtime browser SDK.
 *
 * Import this subpath lazily in browser applications. The base `@opengeni/sdk`
 * entry remains free of eager realtime transport initialization.
 */
import {
  createCodexRealtimeController,
  hasStoredSessionRealtimeOwnerProof,
  sessionRealtimeOwnerStorageKey,
  sessionRealtimeOwnerStorageNamespace,
  type CodexRealtimeController,
  type CodexRealtimeControllerClient,
  type CodexRealtimeControllerSnapshot,
  type CodexRealtimeControllerStatus,
  type CodexRealtimeDiagnostic,
  type CodexRealtimeDiagnosticKind,
  type CodexRealtimeMicrophoneState,
  type CodexRealtimeOwnerStorage,
  type CreateCodexRealtimeControllerOptions,
  type RealtimeControllerTransportStarter,
} from "./codex-realtime-controller";
import {
  createGatewayRealtimeTransportStarter,
  createXaiSubscriptionRealtimeTransportStarter,
} from "./gateway-realtime-transport";
import { createRealtimeWebsocketTransportStarter } from "./realtime-websocket-transport";
import type {
  CodexRealtimeWebrtcResponse,
  SessionRealtimeModel,
  WorkspaceRealtimeModelCatalogResponse,
} from "./types";

/** Exact backend-facing methods required by the batteries-included realtime SDK. */
export type SessionRealtimeClientLike = CodexRealtimeControllerClient & {
  getWorkspaceRealtimeModelCatalog(
    workspaceId: string,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<WorkspaceRealtimeModelCatalogResponse>;
};

/**
 * Codex Live and GPT-Live (on Azure: `azure-live`; on the OpenAI API:
 * `gpt-live`, the same wire) negotiate WebRTC; every other voice model is
 * reached over one provider WebSocket. `gateway` and `xai-subscription` are
 * deprecated names that are no longer returned.
 */
export type SessionRealtimeTransportKind =
  | "codex"
  | "azure-live"
  | "gpt-live"
  | "websocket"
  | "gateway"
  | "xai-subscription";

/** Provider-neutral names for the existing, battle-tested controller projection. */
export type SessionRealtimeController = CodexRealtimeController;
export type SessionRealtimeControllerSnapshot = CodexRealtimeControllerSnapshot;
export type SessionRealtimeControllerStatus = CodexRealtimeControllerStatus;
export type SessionRealtimeDiagnostic = CodexRealtimeDiagnostic;
export type SessionRealtimeDiagnosticKind = CodexRealtimeDiagnosticKind;
export type SessionRealtimeMicrophoneState = CodexRealtimeMicrophoneState;
export type SessionRealtimeOwnerStorage = CodexRealtimeOwnerStorage;

export type CreateSessionRealtimeControllerOptions = Omit<
  CreateCodexRealtimeControllerOptions,
  "client" | "model" | "ownerStorageNamespace" | "startTransport"
> & {
  client: CodexRealtimeControllerClient;
  model: SessionRealtimeModel;
};

/** GPT-Live models on the deployment's own Azure resource. */
const AZURE_GPT_LIVE_MODELS: ReadonlySet<SessionRealtimeModel> = new Set<SessionRealtimeModel>([
  "opengeni-azure/gpt-live-1",
  "opengeni-azure/gpt-live-1.2",
]);

/** GPT-Live models on the OpenAI API, which the server brokers on the `/v1/live/sessions` wire. */
const OPENAI_GPT_LIVE_MODELS: ReadonlySet<SessionRealtimeModel> = new Set<SessionRealtimeModel>([
  "opengeni-openai/gpt-live-1.2",
  "opengeni-openai/gpt-live-1.1",
  "workspace-openai/gpt-live-1.2",
  "workspace-openai/gpt-live-1.1",
]);

/** Select the existing transport without exposing provider mechanics to hosts. */
export function sessionRealtimeTransportKind(
  model: SessionRealtimeModel,
): SessionRealtimeTransportKind {
  if (AZURE_GPT_LIVE_MODELS.has(model)) return "azure-live";
  if (OPENAI_GPT_LIVE_MODELS.has(model)) return "gpt-live";
  if (model === "gpt-live-1-boulder-alpha") return "codex";
  return "websocket";
}

/** Whether the model's transport negotiates WebRTC (and so can carry live video). */
export function sessionRealtimeUsesWebrtc(model: SessionRealtimeModel): boolean {
  const transport = sessionRealtimeTransportKind(model);
  return transport === "codex" || transport === "azure-live" || transport === "gpt-live";
}

/**
 * Compose the controller with the model's transport. Wire, ledger, delegation,
 * recovery, and lifecycle semantics are shared by every transport.
 * `video` negotiates live video only on a transport that carries it; pass the
 * model's catalog `capabilities.videoInput`. Likewise `instantConnect` and
 * `preNegotiatedDataChannel` apply only where the route has them (GPT-Live on
 * the OpenAI API); pass the catalog's `capabilities` values.
 */
export function createSessionRealtimeController(
  options: CreateSessionRealtimeControllerOptions,
): SessionRealtimeController {
  const transport = sessionRealtimeTransportKind(options.model);
  const gptLive = transport === "azure-live" || transport === "gpt-live";
  const video = gptLive && options.video === true;
  const openAiApi = transport === "gpt-live";
  return createCodexRealtimeController({
    ...options,
    video,
    instantConnect: openAiApi && options.instantConnect === true,
    preNegotiatedDataChannel: openAiApi && options.preNegotiatedDataChannel === true,
    ownerStorageNamespace: sessionRealtimeOwnerStorageNamespace(options.model),
    ...(gptLive
      ? {
          startTransport: createGptLiveTransportStarter({
            model: options.model as CodexRealtimeWebrtcResponse["model"],
            video,
            remoteAudio: options.remoteAudio ?? defaultRealtimeRemoteAudio(),
            createPeerConnection: options.createPeerConnection,
          }),
          prepareWebrtc: true,
        }
      : transport === "codex"
        ? {}
        : { startTransport: createRealtimeWebsocketTransportStarter() }),
  });
}

export {
  createCodexRealtimeController,
  createGptLiveTransportStarter,
  createGatewayRealtimeTransportStarter,
  createRealtimeWebsocketTransportStarter,
  createXaiSubscriptionRealtimeTransportStarter,
  hasStoredSessionRealtimeOwnerProof,
  sessionRealtimeOwnerStorageKey,
  sessionRealtimeOwnerStorageNamespace,
};
export type {
  CodexRealtimeController,
  CodexRealtimeControllerClient,
  CodexRealtimeControllerSnapshot,
  CodexRealtimeControllerStatus,
  CodexRealtimeDiagnostic,
  CodexRealtimeDiagnosticKind,
  CodexRealtimeMicrophoneState,
  CodexRealtimeOwnerStorage,
  CreateCodexRealtimeControllerOptions,
  RealtimeControllerTransportStarter,
};

export {
  CODEX_REALTIME_NEGOTIATION_TIMEOUT_MS,
  codexRealtimeFailureCode,
  codexRealtimeRefusal,
  projectSessionRealtimeLifecycle,
} from "./codex-realtime-controller";
export type { CodexRealtimeFailureCode } from "./codex-realtime-controller";
export type { SessionRealtimeLifecycleProjection } from "./codex-realtime-lifecycle";
export { isSessionRealtimeModel, SESSION_REALTIME_MODELS } from "./codex-realtime-lifecycle";

export {
  CodexRealtimeMicrophoneError,
  acquireCodexRealtimeMicrophone,
  codexRealtimeMicrophoneHealthy,
  startCodexRealtimeWebrtc,
} from "./codex-realtime";
export type { RealtimeVideoSource } from "./codex-realtime-controller";
export type {
  AcquireCodexRealtimeMicrophoneOptions,
  CodexRealtimeAudibleOutputState,
  CodexRealtimeConnectionHealth,
  CodexRealtimeMicrophoneErrorCode,
  CodexRealtimeNegotiator,
  CodexRealtimeWebrtcSession,
  StartCodexRealtimeWebrtcOptions,
} from "./codex-realtime";

export {
  CODEX_REALTIME_CONTEXT_APPEND_MAX_BYTES,
  CODEX_REALTIME_V3_MAX_EVENT_BYTES,
  CODEX_REALTIME_V3_MAX_IDENTIFIER_BYTES,
  CODEX_REALTIME_V3_MAX_TEXT_BYTES,
  CODEX_REALTIME_V3_PENDING_MAX_BYTES,
  CODEX_REALTIME_V3_PENDING_MAX_ENTRIES,
  CODEX_REALTIME_V3_SYNC_MAX_ENTRIES,
  contextAppendChunks,
  createCodexRealtimeV3Bridge,
  encodeCodexRealtimeV3DelegationContextAppend,
  encodeCodexRealtimeV3SessionContextAppend,
  parseCodexRealtimeV3Event,
} from "./codex-realtime-v3";
export type {
  CodexRealtimeV3Bridge,
  CodexRealtimeV3BridgeFatal,
  CodexRealtimeV3BridgeOptions,
  CodexRealtimeV3BridgeSnapshot,
  CodexRealtimeV3ContextAppendChannel,
  CodexRealtimeV3DelegationContextAppend,
  CodexRealtimeV3Event,
  CodexRealtimeV3ParseFailure,
  CodexRealtimeV3ParseResult,
  CodexRealtimeV3SessionContextAppend,
} from "./codex-realtime-v3";

export {
  CODEX_REALTIME_INITIAL_ITEMS_MAX_COUNT,
  CODEX_REALTIME_INITIAL_ITEMS_MAX_TOKENS,
} from "@opengeni/contracts/codex-realtime-v3";
export type { CodexRealtimeInitialItem } from "@opengeni/contracts/codex-realtime-v3";

export type {
  ActivateCodexRealtimeConnectionRequest,
  ReleaseSessionRealtimeConnectionRequest,
  BeginSessionRealtimeRequest,
  CodexRealtimeVoice,
  CodexRealtimeWebrtcRequest,
  CodexRealtimeWebrtcResponse,
  CodexRealtimeWebrtcVersion,
  EndSessionRealtimeRequest,
  GatewayRealtimeConnectRequest,
  GatewayRealtimeConnectResponse,
  GatewayRealtimeInitialItem,
  RealtimeWebsocketProtocol,
  RenewSessionRealtimeRequest,
  SessionRealtimeEndReason,
  SessionRealtimeLedgerEntry,
  SessionRealtimeMode,
  SessionRealtimeModel,
  SessionRealtimeMutationResponse,
  SessionRealtimeState,
  SessionRealtimeWebsocketInitialItem,
  SessionRealtimeWebsocketRequest,
  SessionRealtimeWebsocketResponse,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
  WorkspaceRealtimeModelCatalogItem,
  WorkspaceRealtimeModelCatalogResponse,
  RealtimeTurnEagerness,
  RealtimeVoiceSettings,
} from "./types";
export {
  callRecorderClientFromTransport,
  createCallRecorder,
  nativeCallCaptureSources,
  webCallCaptureSources,
} from "./call-recorder";
export type {
  CallCaptureSources,
  CallRecorder,
  CallRecorderClient,
  NativeCallCapture,
} from "./call-recorder";
