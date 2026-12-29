import type { BrowserDownloadSaveProgress } from "@opengeni/contracts";
import {
  type AttachedBrowserDevice,
  type AttachedBrowserDeviceListOptions,
  type AttachedBrowserDeviceListResponse,
  type BrowserActionReceipt,
  type BrowserActionRequest,
  type BrowserClipboard,
  type BrowserDiagnosticBatch,
  type BrowserDiagnosticsOptions,
  type BrowserDomReadRequest,
  type BrowserDomReadResponse,
  type BrowserDownload,
  type BrowserDownloadListResponse,
  type BrowserDownloadSaveRequest,
  type BrowserDownloadSaveResponse,
  type BrowserFrame,
  type BrowserFrameMetadata,
  type BrowserIdentity,
  type BrowserIdentityListOptions,
  type BrowserIdentityListResponse,
  type BrowserIdentityMutationResponse,
  type BrowserObservation,
  type BrowserOpenTargetRequest,
  type BrowserRecordingSaveProgress,
  type BrowserRecordingSaveRequest,
  type BrowserRecordingSaveResponse,
  type BrowserRecordingSummary,
  type BrowserRevisionListResponse,
  type BrowserScreenshotOptions,
  type BrowserSession,
  type BrowserSessionAttachment,
  type BrowserSessionAttachmentRequest,
  type BrowserSessionHeartbeatResponse,
  type BrowserSessionLifecycleRequest,
  type BrowserSessionListResponse,
  type BrowserSessionMutationResponse,
  type BrowserTargetListResponse,
  type BrowserTargetState,
  type BrowserWorkingCopyAdoptionRequest,
  type BrowserWorkingCopyAdoptionResponse,
  type BrowserWorkingCopyInspection,
  type CreateBrowserIdentityRequest,
  type CreateBrowserSessionRequest,
  type PublishBrowserRevisionRequest,
  type PublishBrowserRevisionResponse,
  type UpdateBrowserIdentityRequest,
  parseBrowserFrameMetadata,
} from "../interaction";
import { abortableReadRetryDelay, invalidApiResponseError } from "../read-retry";
import { BrowserAccessApi } from "./browser-access";
import { readBoundedResponseBytes } from "./downloads";
import type { OpenGeniRequestOptions } from "./options";
import { type InteractionSessionListOptions, interactionSessionListQuery } from "./requests";
import { cancelResponseBody } from "./responses";

/** Browser identities, sessions, targets, downloads and recordings. @internal */
export class BrowsersApi extends BrowserAccessApi {
  async listAttachedBrowsers(
    workspaceId: string,
    options: AttachedBrowserDeviceListOptions = {},
  ): Promise<AttachedBrowserDeviceListResponse> {
    return await this.requestJson<AttachedBrowserDeviceListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/attached-browsers`,
      undefined,
      options.includeDisconnected ? { includeDisconnected: "true" } : {},
      options,
    );
  }

  async getAttachedBrowser(
    workspaceId: string,
    deviceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<AttachedBrowserDevice> {
    return await this.requestJson<AttachedBrowserDevice>(
      "GET",
      `/v1/workspaces/${workspaceId}/attached-browsers/${encodeURIComponent(deviceId)}`,
      undefined,
      {},
      options,
    );
  }

  async listBrowserIdentities(
    workspaceId: string,
    options: BrowserIdentityListOptions = {},
  ): Promise<BrowserIdentityListResponse> {
    return await this.requestJson<BrowserIdentityListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-identities`,
      undefined,
      options.includeArchived ? { includeArchived: "true" } : {},
      options,
    );
  }

  async getBrowserIdentity(
    workspaceId: string,
    identityId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentity> {
    return await this.requestJson<BrowserIdentity>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-identities/${encodeURIComponent(identityId)}`,
      undefined,
      {},
      options,
    );
  }

  async createBrowserIdentity(
    workspaceId: string,
    request: CreateBrowserIdentityRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentityMutationResponse> {
    return await this.requestJson<BrowserIdentityMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-identities`,
      request,
      {},
      options,
    );
  }

  async updateBrowserIdentity(
    workspaceId: string,
    identityId: string,
    request: UpdateBrowserIdentityRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentityMutationResponse> {
    return await this.requestJson<BrowserIdentityMutationResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/browser-identities/${encodeURIComponent(identityId)}`,
      request,
      {},
      options,
    );
  }

  async listBrowserRevisions(
    workspaceId: string,
    identityId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserRevisionListResponse> {
    return await this.requestJson<BrowserRevisionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-identities/${encodeURIComponent(identityId)}/revisions`,
      undefined,
      {},
      options,
    );
  }

  /** Workspace-wide BrowserSession inventory. Associations express relevance,
   *  not access: peers and child agents intentionally remain discoverable. */
  async listBrowserSessions(
    workspaceId: string,
    options: OpenGeniRequestOptions | InteractionSessionListOptions = {},
  ): Promise<BrowserSessionListResponse> {
    const { query, request } = interactionSessionListQuery(options);
    return await this.requestJson<BrowserSessionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions`,
      undefined,
      query,
      request,
    );
  }

  async getBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSession> {
    return await this.requestJson<BrowserSession>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}`,
      undefined,
      {},
      options,
    );
  }

  async readBrowserClipboard(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserClipboard> {
    return await this.requestJson<BrowserClipboard>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/clipboard`,
      undefined,
      {},
      options,
    );
  }

  async listBrowserDownloads(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDownloadListResponse> {
    return await this.requestJson<BrowserDownloadListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/downloads`,
      undefined,
      {},
      options,
    );
  }

  async getBrowserDownload(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDownload> {
    return await this.requestJson<BrowserDownload>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/downloads/${encodeURIComponent(downloadId)}`,
      undefined,
      {},
      options,
    );
  }

  /** Save exact download bytes to the source workspace. Slow exports are
   * polled with the same operationId; only the final materialized receipt is
   * returned. Aborting stops waiting, not the controller's running upload. */
  async saveBrowserDownload(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    request: BrowserDownloadSaveRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDownloadSaveResponse> {
    for (;;) {
      const response = await this.requestJson<
        BrowserDownloadSaveResponse | BrowserDownloadSaveProgress
      >(
        "POST",
        `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/downloads/${encodeURIComponent(downloadId)}/save`,
        request,
        { respondAsync: "true" },
        options,
      );
      if (!("state" in response)) return response;
      if (response.operationId !== request.operationId || response.downloadId !== downloadId) {
        throw new Error("Browser download save returned another operation binding");
      }
      await abortableReadRetryDelay(response.retryAfterMs, options.signal);
    }
  }

  /** One bounded step of saving a download: the receipt once the save has
   * finished, else its progress. The step waits up to `waitMs` in total
   * (at most 90 seconds, the default; at most 45 seconds of it on the
   * export from the browser). With `joinRunning`, a save of the same request
   * still running under another operation id is followed instead of starting
   * a second one; the result then names that operation, so the next step
   * passes its id. */
  async saveBrowserDownloadStep(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    request: BrowserDownloadSaveRequest,
    options: OpenGeniRequestOptions & { joinRunning?: boolean; waitMs?: number } = {},
  ): Promise<BrowserDownloadSaveResponse | BrowserDownloadSaveProgress> {
    const { joinRunning, waitMs, ...requestOptions } = options;
    const response = await this.requestJson<
      BrowserDownloadSaveResponse | BrowserDownloadSaveProgress
    >(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/downloads/${encodeURIComponent(downloadId)}/save`,
      request,
      {
        respondAsync: "true",
        ...(joinRunning ? { joinRunning: "true" } : {}),
        ...(waitMs !== undefined ? { waitMs: String(Math.max(0, Math.round(waitMs))) } : {}),
      },
      requestOptions,
    );
    const responseDownloadId = "state" in response ? response.downloadId : response.download.id;
    if (
      responseDownloadId !== downloadId ||
      (!joinRunning && response.operationId !== request.operationId)
    ) {
      throw new Error("Browser download save returned another operation binding");
    }
    return response;
  }

  /** Starts recording one tab of a browser session as a video. The recording
   * follows the agent to other tabs it acts on, opens or selects. */
  async startBrowserRecording(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserRecordingSummary> {
    return await this.requestJson<BrowserRecordingSummary>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/recordings`,
      { targetId },
      {},
      options,
    );
  }

  async getBrowserRecording(
    workspaceId: string,
    browserSessionId: string,
    recordingId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserRecordingSummary> {
    return await this.requestJson<BrowserRecordingSummary>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/recordings/${encodeURIComponent(recordingId)}`,
      undefined,
      {},
      options,
    );
  }

  /** Stops a recording and saves it as an MP4 plus an action log in the
   * browser's source session workspace; the MP4 is also a retained artifact.
   * While the recording is still moving off a slow browser host, or its
   * video is being made, the request is repeated with the same operationId
   * until the save completes or `options.signal` aborts. */
  async saveBrowserRecording(
    workspaceId: string,
    browserSessionId: string,
    recordingId: string,
    request: BrowserRecordingSaveRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserRecordingSaveResponse> {
    for (;;) {
      const response = await this.requestJson<
        BrowserRecordingSaveResponse | BrowserRecordingSaveProgress
      >(
        "POST",
        `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/recordings/${encodeURIComponent(recordingId)}/save`,
        request,
        {},
        options,
      );
      if (!("state" in response)) return response;
      await abortableReadRetryDelay(response.retryAfterMs, options.signal);
    }
  }

  async createBrowserSession(
    workspaceId: string,
    request: CreateBrowserSessionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.requestJson<BrowserSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions`,
      request,
      {},
      options,
    );
  }

  async listBrowserTargets(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetListResponse> {
    return await this.requestJson<BrowserTargetListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets`,
      undefined,
      {},
      options,
    );
  }

  async openBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserOpenTargetRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.requestJson<BrowserObservation>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets`,
      request,
      {},
      options,
    );
  }

  /** Opens a tab and returns inventory without collecting page content. */
  async openBrowserTargetWithInventory(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserOpenTargetRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetListResponse> {
    return await this.requestJson<BrowserTargetListResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/open-with-inventory`,
      request,
      {},
      options,
    );
  }

  async selectBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.requestJson<BrowserObservation>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/select`,
      {},
      {},
      options,
    );
  }

  async captureBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
    captureOptions: BrowserScreenshotOptions = {},
  ): Promise<BrowserFrame> {
    const query = new URLSearchParams();
    if (captureOptions.fullPage !== undefined) {
      if (typeof captureOptions.fullPage !== "boolean") {
        throw new TypeError("browser screenshot fullPage must be a boolean");
      }
      query.set("fullPage", String(captureOptions.fullPage));
    }
    if (captureOptions.format !== undefined) {
      if (captureOptions.format !== "jpeg" && captureOptions.format !== "png") {
        throw new TypeError("browser screenshot format must be jpeg or png");
      }
      query.set("format", captureOptions.format);
    }
    if (captureOptions.quality !== undefined) {
      if (
        !Number.isSafeInteger(captureOptions.quality) ||
        captureOptions.quality < 1 ||
        captureOptions.quality > 100
      ) {
        throw new RangeError("browser screenshot quality must be an integer from 1 to 100");
      }
      query.set("quality", String(captureOptions.quality));
    }
    const suffix = query.size > 0 ? `?${query}` : "";
    const response = await this.requestResponse(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/screenshot${suffix}`,
      {},
      options,
    );
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    const header = response.headers.get("x-opengeni-browser-frame");
    if (
      (mediaType !== "image/jpeg" && mediaType !== "image/png") ||
      !header ||
      header.length > 64 * 1024
    ) {
      await cancelResponseBody(response, "browser frame metadata is invalid");
      throw invalidApiResponseError("browser frame metadata is invalid");
    }
    let metadata: BrowserFrameMetadata;
    try {
      metadata = parseBrowserFrameMetadata(
        JSON.parse(atob(header.replace(/-/gu, "+").replace(/_/gu, "/"))),
      );
    } catch {
      await cancelResponseBody(response, "browser frame metadata is invalid");
      throw invalidApiResponseError("browser frame metadata is invalid");
    }
    const data = await readBoundedResponseBytes(response, 24 * 1024 * 1024, null);
    if (
      metadata.browserSessionId !== browserSessionId ||
      metadata.targetId !== targetId ||
      metadata.mediaType !== mediaType
    ) {
      throw invalidApiResponseError("browser frame evidence does not match its request");
    }
    const hiddenScrolled =
      response.headers.get("x-opengeni-browser-frame-hidden-scrolled-height") ?? "";
    return {
      ...metadata,
      data,
      ...(response.headers.get("x-opengeni-browser-frame-note") === "inexact-scrollbars"
        ? { inexactScrollbars: true as const }
        : {}),
      ...(/^[1-9][0-9]{0,8}$/.test(hiddenScrolled)
        ? { hiddenScrolledHeight: Number(hiddenScrolled) }
        : {}),
    };
  }

  async closeBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetListResponse> {
    return await this.requestJson<BrowserTargetListResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}`,
      undefined,
      {},
      options,
    );
  }

  async observeBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.requestJson<BrowserObservation>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/observation`,
      undefined,
      {},
      options,
    );
  }

  async getBrowserTargetState(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetState> {
    const state = await this.requestJson<BrowserTargetState>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/state`,
      undefined,
      {},
      options,
    );
    if (state.browserSessionId !== browserSessionId || state.targetId !== targetId) {
      throw invalidApiResponseError("browser target state belongs to another binding");
    }
    return state;
  }

  async readBrowserDom(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    request: BrowserDomReadRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDomReadResponse> {
    const result = await this.requestJson<BrowserDomReadResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/dom-read`,
      request,
      {},
      options,
    );
    if (
      result.browserSessionId !== browserSessionId ||
      result.targetId !== targetId ||
      result.kind !== request.kind ||
      result.targetGeneration !== request.expectedTargetGeneration ||
      result.documentGeneration !== request.expectedDocumentGeneration ||
      result.frameId !== request.expectedFrameId
    ) {
      throw invalidApiResponseError("browser DOM read belongs to another binding");
    }
    return result;
  }

  async actInBrowser(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserActionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserActionReceipt> {
    return await this.requestJson<BrowserActionReceipt>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/actions`,
      request,
      {},
      options,
    );
  }

  async getBrowserActionReceipt(
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserActionReceipt> {
    return await this.requestJson<BrowserActionReceipt>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/operations/${encodeURIComponent(operationId)}`,
      undefined,
      {},
      options,
    );
  }

  async listBrowserDiagnostics(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: BrowserDiagnosticsOptions = {},
  ): Promise<BrowserDiagnosticBatch> {
    return await this.requestJson<BrowserDiagnosticBatch>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/diagnostics`,
      undefined,
      {
        ...(options.kinds?.length ? { kinds: options.kinds.join(",") } : {}),
        ...(options.after !== undefined ? { after: String(options.after) } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      },
      options.signal ? { signal: options.signal } : {},
    );
  }

  async attachBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionAttachmentRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionAttachment> {
    return await this.requestJson<BrowserSessionAttachment>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/attachments`,
      request,
      {},
      options,
    );
  }

  async heartbeatBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionHeartbeatResponse> {
    return await this.requestJson<BrowserSessionHeartbeatResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/heartbeat`,
      {},
      {},
      options,
    );
  }

  async publishBrowserRevision(
    workspaceId: string,
    browserSessionId: string,
    request: PublishBrowserRevisionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<PublishBrowserRevisionResponse> {
    return await this.requestJson<PublishBrowserRevisionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/revisions`,
      request,
      {},
      options,
    );
  }

  async suspendBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.requestJson<BrowserSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/suspend`,
      request,
      {},
      options,
    );
  }

  async resumeBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.requestJson<BrowserSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/resume`,
      request,
      {},
      options,
    );
  }

  async endBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.requestJson<BrowserSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/end`,
      request,
      {},
      options,
    );
  }

  /** Inspect an active browser's preserved working copy after its controller
   * lost it, for example when its machine's disk was restored from a copy.
   * Read-only; returns the exact manifest digest an adoption must name. */
  async inspectBrowserSessionWorkingCopy(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserWorkingCopyInspection> {
    return await this.requestJson<BrowserWorkingCopyInspection>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/working-copy/inspection`,
      {},
      {},
      options,
    );
  }

  /** Adopt the exact inspected bytes of a preserved working copy as the
   * browser's state. If the reply is lost, read the recorded outcome of the
   * same operationId instead of sending again. */
  async adoptBrowserSessionWorkingCopy(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserWorkingCopyAdoptionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserWorkingCopyAdoptionResponse> {
    return await this.requestJson<BrowserWorkingCopyAdoptionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/working-copy/adoptions`,
      request,
      {},
      options,
    );
  }

  async getBrowserSessionWorkingCopyAdoption(
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserWorkingCopyAdoptionResponse> {
    return await this.requestJson<BrowserWorkingCopyAdoptionResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/working-copy/adoptions/${encodeURIComponent(operationId)}`,
      undefined,
      {},
      options,
    );
  }

  /** Revert an unfinished adoption: the browser's own directory goes back in
   * place and the staged copy is kept, never used. The supported way out of
   * a collision or of an adoption nobody wants finished. Retrying the same
   * revert finishes one that stopped part way. */
  async revertBrowserSessionWorkingCopyAdoption(
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserWorkingCopyAdoptionResponse> {
    return await this.requestJson<BrowserWorkingCopyAdoptionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/working-copy/adoptions/${encodeURIComponent(operationId)}/revert`,
      {},
      {},
      options,
    );
  }
}
