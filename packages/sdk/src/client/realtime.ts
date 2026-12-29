import { OpenGeniApiError } from "../errors";
import type {
  ActivateCodexRealtimeConnectionRequest,
  ReleaseSessionRealtimeConnectionRequest,
  BeginSessionRealtimeRequest,
  CodexRealtimeWebrtcRequest,
  CodexRealtimeWebrtcResponse,
  CheckSessionRealtimeSpokenStopRequest,
  CheckSessionRealtimeSpokenStopResponse,
  ReportSessionRealtimeSpokenStopRequest,
  EndSessionRealtimeRequest,
  GatewayRealtimeConnectRequest,
  GatewayRealtimeConnectResponse,
  PrepareSessionRealtimeConnectionRequest,
  PrepareSessionRealtimeConnectionResponse,
  RenewSessionRealtimeRequest,
  SessionRealtimeMutationResponse,
  SessionRealtimeWebsocketRequest,
  SessionRealtimeWebsocketResponse,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
  TranscribeAudioResponse,
  WorkspaceRealtimeModelCatalogResponse,
} from "../types";
import type { FetchResponse, OpenGeniRequestOptions } from "./options";
import { PreferenceRegistryApi } from "./preference-registry";
import { sessionPath } from "./requests";
import {
  apiErrorFromResponse,
  assertApiContractResponse,
  assertJsonResponse,
  mutationTransportError,
} from "./responses";

export type TranscribeAudioInput = {
  audio: Blob | File | Uint8Array;
  mimeType: string;
  durationSeconds?: number | undefined;
  /** ISO 639-1 or 639-3 code of what is spoken ("nb", "en"); omitted means detect. */
  language?: string | undefined;
  signal?: AbortSignal | undefined;
};

/** Voice sessions, their connections and transcription. @internal */
export class RealtimeApi extends PreferenceRegistryApi {
  /** Make one finalization attempt for a recording; callers may retry retained audio. */
  async transcribeAudio(
    workspaceId: string,
    input: TranscribeAudioInput,
  ): Promise<TranscribeAudioResponse> {
    const correlationId = crypto.randomUUID();
    const form = new FormData();
    const filename = filenameForAudioMimeType(input.mimeType);
    const audio =
      input.audio instanceof File
        ? input.audio
        : input.audio instanceof Uint8Array
          ? new File([Uint8Array.from(input.audio)], filename, {
              type: input.mimeType,
            })
          : new File([input.audio], filename, {
              type: input.mimeType || input.audio.type,
            });
    form.append("audio", audio, filename);
    form.append("mimeType", input.mimeType);
    if (input.durationSeconds !== undefined) {
      form.append("durationSeconds", String(input.durationSeconds));
    }
    if (input.language) form.append("language", input.language);
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(this.url(`/v1/workspaces/${workspaceId}/transcriptions`), {
        method: "POST",
        headers: {
          ...this.headers(correlationId),
          Accept: "application/json",
        },
        body: form,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      throw mutationTransportError(correlationId);
    }
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok)
      throw await apiErrorFromResponse(response, {
        method: "POST",
        correlationId,
      });
    await assertJsonResponse(response, { method: "POST", correlationId });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new OpenGeniApiError(response.status, "Invalid transcription response.", {
        code: "invalid_response",
        mutation: true,
        correlationId,
      });
    }
    if (!isTranscribeAudioResponse(body)) {
      throw new OpenGeniApiError(response.status, "Invalid transcription response.", {
        code: "invalid_response",
        mutation: true,
        correlationId,
      });
    }
    return body;
  }

  /** Negotiate one server-mediated connected-Codex GPT-Live V3 WebRTC call. */
  async negotiateCodexRealtimeWebrtc(
    workspaceId: string,
    sessionId: string,
    request: CodexRealtimeWebrtcRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<CodexRealtimeWebrtcResponse> {
    return await this.requestJson<CodexRealtimeWebrtcResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/webrtc`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /**
   * Prepare a WebRTC connection for a call the caller is likely to start
   * (for example when the call button is hovered or the call screen opens),
   * or refresh one by passing its `ticket`. Only for models whose catalog
   * entry has `capabilities.instantConnect`. Nothing starts or is billed:
   * start the call with the returned ticket as `connectionTicket`, and the
   * server answers without contacting the provider again.
   */
  async prepareSessionRealtimeWebrtcConnection(
    workspaceId: string,
    sessionId: string,
    request: PrepareSessionRealtimeConnectionRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<PrepareSessionRealtimeConnectionResponse> {
    return await this.requestJson<PrepareSessionRealtimeConnectionResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/webrtc/connections`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /**
   * Open (or rotate) the provider WebSocket of an active realtime mode. The
   * response carries a short-lived client secret and the provider session.
   */
  async negotiateRealtimeWebsocket(
    workspaceId: string,
    sessionId: string,
    request: SessionRealtimeWebsocketRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SessionRealtimeWebsocketResponse> {
    return await this.requestJson<SessionRealtimeWebsocketResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/websocket`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** @deprecated Use negotiateRealtimeWebsocket; this alias route is served by the same handler. */
  async negotiateGatewayRealtime(
    workspaceId: string,
    sessionId: string,
    request: GatewayRealtimeConnectRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<GatewayRealtimeConnectResponse> {
    return await this.requestJson<GatewayRealtimeConnectResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/gateway`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** @deprecated Use negotiateRealtimeWebsocket; this alias route is served by the same handler. */
  async negotiateXaiSubscriptionRealtime(
    workspaceId: string,
    sessionId: string,
    request: GatewayRealtimeConnectRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<GatewayRealtimeConnectResponse> {
    return await this.requestJson<GatewayRealtimeConnectResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/supergrok`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** Promote a negotiated connection only after its browser data channel is ready. */
  async activateCodexRealtimeConnection(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    connectionId: string,
    request: ActivateCodexRealtimeConnectionRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/connections/${connectionId}/activate`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /**
   * Ask whether words the caller spoke over the voice only ask it to be quiet.
   * Only for a call whose WebRTC answer had `spokenStop`. The words are judged
   * and forgotten.
   */
  async checkSessionRealtimeSpokenStop(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: CheckSessionRealtimeSpokenStopRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<CheckSessionRealtimeSpokenStopResponse> {
    return await this.requestJson<CheckSessionRealtimeSpokenStopResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/spoken-stop`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** Count one finished mute after a spoken stop: how long, and what ended it. */
  async reportSessionRealtimeSpokenStop(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: ReportSessionRealtimeSpokenStopRequest,
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/spoken-stop/ended`,
      request,
    );
  }

  /** Close a negotiated replacement connection that will not be activated. */
  async releaseSessionRealtimeConnection(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    connectionId: string,
    request: ReleaseSessionRealtimeConnectionRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/connections/${connectionId}/release`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** Atomically enter realtime mode for this ordinary session. */
  async beginSessionRealtime(
    workspaceId: string,
    sessionId: string,
    request: BeginSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime`,
      request,
    );
  }

  /** Renew the exact authenticated browser owner's realtime lease. */
  async heartbeatSessionRealtime(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: RenewSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "PATCH",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/heartbeat`,
      request,
    );
  }

  /** Persist finalized V3 events, acknowledge delivery, and replay pending outbound context. */
  async syncSessionRealtimeLedger(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: SyncSessionRealtimeLedgerRequest,
  ): Promise<SyncSessionRealtimeLedgerResponse> {
    return await this.requestJson<SyncSessionRealtimeLedgerResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/sync`,
      request,
    );
  }

  /** End realtime mode and restore ordinary text workflow admission. */
  async endSessionRealtime(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: EndSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}`,
      request,
    );
  }

  /** Authenticated realtime voice models and credential readiness. */
  async getWorkspaceRealtimeModelCatalog(
    workspaceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceRealtimeModelCatalogResponse> {
    return await this.requestJson<WorkspaceRealtimeModelCatalogResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/realtime-model-catalog`,
      undefined,
      {},
      options,
    );
  }
}

function isTranscribeAudioResponse(value: unknown): value is TranscribeAudioResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.text === "string" &&
    Array.isArray(record.languages) &&
    record.languages.every((language) => typeof language === "string")
  );
}

function filenameForAudioMimeType(mimeType: string): string {
  const bare = mimeType.trim().toLowerCase().split(";")[0] ?? "audio/webm";
  switch (bare) {
    case "audio/mp4":
    case "audio/m4a":
      return "audio.mp4";
    case "audio/ogg":
      return "audio.ogg";
    case "audio/mpeg":
    case "audio/mp3":
      return "audio.mp3";
    case "audio/wav":
    case "audio/x-wav":
      return "audio.wav";
    case "audio/webm":
    default:
      return "audio.webm";
  }
}
