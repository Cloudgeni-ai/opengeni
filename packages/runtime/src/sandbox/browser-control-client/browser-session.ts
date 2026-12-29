import {
  BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER,
  BROWSER_ACTION_RECEIPT_NOTES_PARAMETER,
  BROWSER_ACTION_RECEIPT_NOTES_VERSION,
  BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER,
  BrowserActionCommand,
  type BrowserActionCommand as BrowserActionCommandValue,
  type BrowserActionDeadlineOptions,
  BrowserActionReceipt,
  type BrowserActionReceipt as BrowserActionReceiptValue,
  BrowserClipboard,
  type BrowserClipboard as BrowserClipboardValue,
  BrowserDiagnosticBatch,
  type BrowserDiagnosticBatch as BrowserDiagnosticBatchValue,
  type BrowserDiagnosticKind,
  BrowserDomReadRequest,
  type BrowserDomReadRequest as BrowserDomReadRequestValue,
  BrowserDomReadResponse,
  type BrowserDomReadResponse as BrowserDomReadResponseValue,
  BrowserDownload,
  type BrowserDownload as BrowserDownloadValue,
  BrowserDownloadExportReceipt,
  type BrowserDownloadExportReceipt as BrowserDownloadExportReceiptValue,
  BrowserDownloadExportRequest,
  type BrowserDownloadExportRequest as BrowserDownloadExportRequestValue,
  BrowserDownloadListResponse,
  type BrowserDownloadListResponse as BrowserDownloadListResponseValue,
  BrowserDownloadUploadRequest,
  type BrowserDownloadUploadRequest as BrowserDownloadUploadRequestValue,
  BrowserDownloadUploadStatus,
  type BrowserDownloadUploadStatus as BrowserDownloadUploadStatusValue,
  BrowserExternalAuthCommand,
  type BrowserExternalAuthCommand as BrowserExternalAuthCommandValue,
  BrowserExternalAuthResult,
  type BrowserExternalAuthResult as BrowserExternalAuthResultValue,
  BrowserObservation,
  type BrowserObservation as BrowserObservationValue,
  BrowserPasskeySyncRequest,
  type BrowserPasskeySyncRequest as BrowserPasskeySyncRequestValue,
  BrowserPasskeySyncResponse,
  type BrowserPasskeySyncResponse as BrowserPasskeySyncResponseValue,
  BrowserRecordingExportReceipt,
  type BrowserRecordingExportReceipt as BrowserRecordingExportReceiptValue,
  BrowserRecordingExportRequest,
  type BrowserRecordingExportRequest as BrowserRecordingExportRequestValue,
  BrowserRecordingStartRequest,
  BrowserRecordingSummary,
  type BrowserRecordingSummary as BrowserRecordingSummaryValue,
  BrowserRecordingUploadRequest,
  type BrowserRecordingUploadRequest as BrowserRecordingUploadRequestValue,
  BrowserRecordingUploadStatus,
  type BrowserRecordingUploadStatus as BrowserRecordingUploadStatusValue,
  BrowserTarget,
  type BrowserTarget as BrowserTargetValue,
  BrowserTargetListResponse,
  type BrowserTargetListResponse as BrowserTargetListResponseValue,
  BrowserTargetState,
  type BrowserTargetState as BrowserTargetStateValue,
  BrowserWorkspaceFileStageRequest,
  type BrowserWorkspaceFileStageRequest as BrowserWorkspaceFileStageRequestValue,
  BrowserWorkspaceFileStageResponse,
  type BrowserWorkspaceFileStageResponse as BrowserWorkspaceFileStageResponseValue,
  BrowserWorkspaceFileStagingRequest,
  BrowserWorkspaceFileStagingStatus,
  type BrowserWorkspaceFileStagingStatus as BrowserWorkspaceFileStagingStatusValue,
  type InteractionFailureReason,
  browserActionDeadlineMs,
  parseInteractionFailureReason,
} from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import type { BrowserControlClient } from "../browser-control-client";
import { olderBrowserControllerMessage } from "../browser-controller-compatibility";
import { withActionDeadline } from "./action-deadline";
import {
  BROWSER_RECORDING_STOP_TIMEOUT_MS,
  BROWSER_STAGING_STALL_MS,
  BROWSER_STAGING_WAIT_MS,
  BROWSER_STATE_TRANSFER_TIMEOUT_MS,
  BROWSER_UPLOAD_RESPONSE_MARGIN_MS,
} from "./constants";
import { parseReference } from "./creation";
import {
  type BrowserControlActionReceipt,
  BrowserControlDeadlineError,
  BrowserControlProtocolError,
  BrowserControlRequestError,
  browserControllerCompatibilityError,
  isLegacyRouteMiss,
} from "./errors";
import { BrowserFrameHealth, type BrowserFrameHealthValue } from "./schemas";
import type {
  BrowserControlFrame,
  BrowserControlScreenshotOptions,
  PlacementBrowserSessionReference,
} from "./types";
import {
  type BrowserObservationNoticeRequest,
  boundedInteger,
  boundedUrl,
  nonnegativeSafeInteger,
  positiveSafeInteger,
  requireOpaqueId,
  requireToken,
  requireUuid,
  withObservationNotices,
} from "./value-checks";

export class BrowserControlSessionClient {
  readonly reference: PlacementBrowserSessionReference;
  private readonly parent: BrowserControlClient;
  private readonly controlToken: string;
  private readonly viewToken: string;

  constructor(
    parent: BrowserControlClient,
    input: {
      reference: PlacementBrowserSessionReference;
      controlToken: string;
      viewToken: string;
    },
  ) {
    this.parent = parent;
    this.reference = parseReference(input.reference);
    this.controlToken = requireToken(input.controlToken, "browser control token");
    this.viewToken = requireToken(input.viewToken, "browser view token");
  }

  async listTargets(): Promise<BrowserTargetValue[]> {
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path("targets"),
      token: this.viewToken,
    });
    if (!Array.isArray(data)) {
      throw new BrowserControlProtocolError("browser controller returned malformed targets");
    }
    return data.map((target) => BrowserTarget.parse(target));
  }

  /** How the session's live frame streams are doing, from controllers that
   * report it (an older controller refuses the route). Diagnostics only:
   * states, counts and times, never page content. */
  async frameHealth(): Promise<BrowserFrameHealthValue> {
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path("frame-health"),
      token: this.viewToken,
    });
    const health = BrowserFrameHealth.parse(data);
    if (
      health.browserSessionId !== this.reference.browserSessionId ||
      health.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError(
        "browser controller returned frame health for another session binding",
      );
    }
    return health;
  }

  async listDownloads(): Promise<BrowserDownloadListResponseValue> {
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path("downloads"),
      token: this.viewToken,
    });
    const response = BrowserDownloadListResponse.parse(data);
    if (
      response.browserSessionId !== this.reference.browserSessionId ||
      response.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError(
        "browser controller returned downloads for another session binding",
      );
    }
    return response;
  }

  async download(downloadId: string): Promise<BrowserDownloadValue> {
    const id = requireUuid(downloadId, "download id");
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path(`downloads/${id}`),
      token: this.viewToken,
    });
    const download = BrowserDownload.parse(data);
    if (
      download.id !== id ||
      download.browserSessionId !== this.reference.browserSessionId ||
      download.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("browser controller returned another download binding");
    }
    return download;
  }

  /** A download and whether this controller uploads it in signed parts.
   * A controller that predates part uploads ignores the question and answers
   * with the download alone; it takes one signed PUT. */
  async downloadForUpload(
    downloadId: string,
  ): Promise<{ download: BrowserDownloadValue; uploadParts: boolean }> {
    const id = requireUuid(downloadId, "download id");
    const data = await this.parent.requestForSession({
      method: "GET",
      path: this.path(`downloads/${id}?uploadParts=1`),
      token: this.viewToken,
    });
    let uploadParts = false;
    let value = data;
    if (data && typeof data === "object" && "uploadParts" in data) {
      const { uploadParts: flag, ...rest } = data as Record<string, unknown>;
      if (flag !== true) {
        throw new BrowserControlProtocolError("browser controller returned an invalid download");
      }
      uploadParts = true;
      value = rest;
    }
    const download = BrowserDownload.parse(value);
    if (
      download.id !== id ||
      download.browserSessionId !== this.reference.browserSessionId ||
      download.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("browser controller returned another download binding");
    }
    return { download, uploadParts };
  }

  async exportDownload(
    downloadId: string,
    requestInput: BrowserDownloadExportRequestValue,
    options: {
      /** Give up (the upload keeps its operation, so a retry joins it) once
       * this time (epoch milliseconds) passes. */
      deadlineAt?: number;
      /** How long the reported bytes may stay unchanged; tests shorten it. */
      stallMs?: number;
    } = {},
  ): Promise<BrowserDownloadExportReceiptValue> {
    const id = requireUuid(downloadId, "download id");
    const request = BrowserDownloadExportRequest.parse(requestInput);
    if (request.downloadId !== id) {
      throw new BrowserControlProtocolError("download export targets another resource");
    }
    // A large download uploads for as long as it keeps moving: join it in
    // bounded waits, and stop when the bytes it reports stop growing. The
    // controller also fails an upload that stops moving, which ends this loop
    // with its error.
    let lastBytes = -1;
    let lastMovedAt = Date.now();
    for (;;) {
      const remainingMs =
        options.deadlineAt === undefined
          ? Number.POSITIVE_INFINITY
          : options.deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new BrowserControlDeadlineError(
          "the time left ran out before the download finished uploading",
        );
      }
      const status = await this.uploadDownload(
        {
          ...request,
          waitMs: Math.max(1_000, Math.min(BROWSER_STAGING_WAIT_MS, Math.floor(remainingMs))),
        },
        { progress: true },
      );
      if (!status) break;
      if (status.receipt) return status.receipt;
      if (status.uploadedBytes === undefined) continue;
      if (status.uploadedBytes !== lastBytes) {
        lastBytes = status.uploadedBytes;
        lastMovedAt = Date.now();
      } else if (Date.now() - lastMovedAt > (options.stallMs ?? BROWSER_STAGING_STALL_MS)) {
        throw new BrowserControlProtocolError("the download stopped uploading from the browser");
      }
    }
    // A controller that predates joinable uploads exports in one request.
    const receipt = BrowserDownloadExportReceipt.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`downloads/${id}/exports`),
        token: this.controlToken,
        body: request,
      }),
    );
    if (receipt.operationId !== request.operationId || receipt.downloadId !== id) {
      throw new BrowserControlProtocolError("browser controller returned another export receipt");
    }
    return receipt;
  }

  /** Starts or joins a download export with a bounded wait. Null means the
   * controller predates this route, not that an upload is still running. */
  async uploadDownload(
    requestInput: BrowserDownloadUploadRequestValue,
    options: { progress?: boolean } = {},
  ): Promise<BrowserDownloadUploadStatusValue | null> {
    const request = BrowserDownloadUploadRequest.parse(requestInput);
    let data: unknown;
    try {
      data = await this.parent.requestForSession({
        method: "POST",
        // A controller that predates progress ignores the question.
        path: this.path(
          `downloads/${request.downloadId}/uploads${options.progress ? "?progress=1" : ""}`,
        ),
        token: this.controlToken,
        body: request,
        timeoutMs: request.waitMs + BROWSER_UPLOAD_RESPONSE_MARGIN_MS,
      });
    } catch (error) {
      if (isLegacyRouteMiss(error)) return null;
      throw error;
    }
    const status = BrowserDownloadUploadStatus.parse(data);
    if (
      status.downloadId !== request.downloadId ||
      status.operationId !== request.operationId ||
      (status.receipt &&
        (status.receipt.downloadId !== request.downloadId ||
          status.receipt.operationId !== request.operationId))
    ) {
      throw new BrowserControlProtocolError("browser controller returned another export receipt");
    }
    return status;
  }

  async startRecording(targetId: string): Promise<BrowserRecordingSummaryValue> {
    let data: unknown;
    try {
      data = await this.parent.requestForSession({
        method: "POST",
        path: this.path("recordings"),
        token: this.controlToken,
        body: BrowserRecordingStartRequest.parse({ targetId }),
      });
    } catch (error) {
      // A controller older than browser recording has no such route; say so
      // instead of surfacing a bare "route not found".
      if (isLegacyRouteMiss(error))
        throw browserControllerCompatibilityError(
          "browser recording",
          this.parent.controllerRunsInAgent(),
        );
      throw error;
    }
    return BrowserRecordingSummary.parse(data);
  }

  async recording(recordingId: string): Promise<BrowserRecordingSummaryValue> {
    const id = requireUuid(recordingId, "recording id");
    return BrowserRecordingSummary.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path(`recordings/${id}`),
        token: this.viewToken,
      }),
    );
  }

  async stopRecording(recordingId: string): Promise<BrowserRecordingSummaryValue> {
    const id = requireUuid(recordingId, "recording id");
    return BrowserRecordingSummary.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`recordings/${id}/stop`),
        token: this.controlToken,
        body: {},
        timeoutMs: BROWSER_RECORDING_STOP_TIMEOUT_MS,
      }),
    );
  }

  /** Waits for the whole bundle upload. Controllers that support it are asked
   * through `uploadRecording` instead, which never outlives a slow link. */
  async exportRecording(
    requestInput: BrowserRecordingExportRequestValue,
    options: { timeoutMs?: number } = {},
  ): Promise<BrowserRecordingExportReceiptValue> {
    const request = BrowserRecordingExportRequest.parse(requestInput);
    const receipt = BrowserRecordingExportReceipt.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`recordings/${request.recordingId}/exports`),
        token: this.controlToken,
        body: request,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }),
    );
    if (receipt.recordingId !== request.recordingId) {
      throw new BrowserControlProtocolError("browser controller returned another recording");
    }
    return receipt;
  }

  /** Starts or joins the bundle upload and waits at most `waitMs` for it to
   * land. Returns null from a controller that predates resumable uploads. */
  async uploadRecording(
    requestInput: BrowserRecordingUploadRequestValue,
  ): Promise<BrowserRecordingUploadStatusValue | null> {
    const request = BrowserRecordingUploadRequest.parse(requestInput);
    let data: unknown;
    try {
      data = await this.parent.requestForSession({
        method: "POST",
        path: this.path(`recordings/${request.recordingId}/uploads`),
        token: this.controlToken,
        body: request,
        timeoutMs: request.waitMs + BROWSER_UPLOAD_RESPONSE_MARGIN_MS,
      });
    } catch (error) {
      if (isLegacyRouteMiss(error)) return null;
      throw error;
    }
    const status = BrowserRecordingUploadStatus.parse(data);
    if (status.recordingId !== request.recordingId) {
      throw new BrowserControlProtocolError("browser controller returned another recording");
    }
    return status;
  }

  async openTarget(url?: string): Promise<BrowserObservationValue> {
    return BrowserObservation.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path("targets"),
        token: this.controlToken,
        body: url === undefined ? {} : { url: boundedUrl(url) },
      }),
    );
  }

  async openTargetWithInventory(url?: string): Promise<BrowserTargetListResponseValue> {
    let response: BrowserTargetListResponseValue;
    try {
      response = BrowserTargetListResponse.parse(
        await this.parent.requestForSession({
          method: "POST",
          path: this.path("targets/open-with-inventory"),
          token: this.controlToken,
          body: url === undefined ? {} : { url: boundedUrl(url) },
        }),
      );
    } catch (error) {
      // A controller image older than this release has no such route. Its
      // route table rejects the request before dispatch, so no tab was opened
      // and the original open route is safe to use instead. Every other
      // failure, including an uncertain open outcome, is never re-sent.
      if (!isLegacyRouteMiss(error)) throw error;
      const opened = await this.openTarget(url);
      if (
        opened.target.browserSessionId !== this.reference.browserSessionId ||
        opened.target.controllerGeneration !== this.reference.controllerGeneration
      ) {
        throw new BrowserControlProtocolError(
          "browser controller opened a tab for another session binding",
        );
      }
      let targets: BrowserTargetValue[];
      try {
        targets = await this.listTargets();
      } catch {
        // The tab is open. A raw inventory error (for example a missing or
        // re-tokened session) would let a caller's recovery replay the open.
        throw new BrowserControlRequestError(409, {
          code: "outcome_unknown",
          message:
            "browser tab was opened, but the tab list could not be read; list tabs before opening it again",
          retryable: false,
        });
      }
      response = {
        browserSessionId: this.reference.browserSessionId,
        controllerGeneration: this.reference.controllerGeneration,
        targets,
      };
    }
    if (
      response.browserSessionId !== this.reference.browserSessionId ||
      response.controllerGeneration !== this.reference.controllerGeneration ||
      response.targets.some(
        (target) =>
          target.browserSessionId !== this.reference.browserSessionId ||
          target.controllerGeneration !== this.reference.controllerGeneration,
      )
    ) {
      throw new BrowserControlProtocolError(
        "browser controller returned inventory for another session binding",
      );
    }
    return response;
  }

  /** notices: the caller is the agent and receives (and so uses up) any
   * notice about the tab; see BROWSER_OBSERVATION_NOTICES_PARAMETER. */
  async selectTarget(
    targetId: string,
    options: BrowserObservationNoticeRequest = {},
  ): Promise<BrowserObservationValue> {
    return BrowserObservation.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: withObservationNotices(this.targetPath(targetId, "select"), options),
        token: this.controlToken,
        body: {},
      }),
    );
  }

  async closeTarget(targetId: string): Promise<BrowserTargetValue[]> {
    const data = await this.parent.requestForSession({
      method: "DELETE",
      path: this.targetPath(targetId),
      token: this.controlToken,
    });
    if (!Array.isArray(data)) {
      throw new BrowserControlProtocolError("browser controller returned malformed targets");
    }
    return data.map((target) => BrowserTarget.parse(target));
  }

  async observe(
    targetId: string,
    options: BrowserObservationNoticeRequest = {},
  ): Promise<BrowserObservationValue> {
    return BrowserObservation.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: withObservationNotices(this.targetPath(targetId, "observation"), options),
        token: this.viewToken,
      }),
    );
  }

  async targetState(targetId: string): Promise<BrowserTargetStateValue> {
    let state: BrowserTargetStateValue;
    try {
      state = BrowserTargetState.parse(
        await this.parent.requestForSession({
          method: "GET",
          path: this.targetPath(targetId, "state"),
          token: this.viewToken,
        }),
      );
    } catch (error) {
      // Active Connected Machines can run an older browserd during an API rollout.
      // Only its exact unknown-route response permits the existing observation path.
      // A missing session or target must keep its original error.
      if (
        !(error instanceof BrowserControlRequestError) ||
        error.status !== 404 ||
        error.error.code !== "resource_not_found" ||
        error.error.message !== "route not found"
      ) {
        throw error;
      }
      const observation = await this.observe(targetId);
      state = BrowserTargetState.parse({
        browserSessionId: observation.browserSessionId,
        controllerGeneration: observation.target.controllerGeneration,
        targetId: observation.target.id,
        targetGeneration: observation.target.targetGeneration,
        documentGeneration: observation.target.documentGeneration,
        frameId: observation.frameId,
      });
    }
    if (
      state.browserSessionId !== this.reference.browserSessionId ||
      state.controllerGeneration !== this.reference.controllerGeneration ||
      state.targetId !== targetId
    ) {
      throw new BrowserControlProtocolError("browser target state belongs to another binding");
    }
    return state;
  }

  async readDom(
    targetId: string,
    requestInput: BrowserDomReadRequestValue,
  ): Promise<BrowserDomReadResponseValue> {
    const request = BrowserDomReadRequest.parse(requestInput);
    let data: unknown;
    try {
      data = await this.parent.requestForSession({
        method: "POST",
        path: this.targetPath(targetId, "dom-read"),
        token: this.viewToken,
        body: request,
      });
    } catch (error) {
      // Protocol v1 predates focused DOM reads. Distinguish that exact legacy
      // route response from a missing target/session; neither is safe to retry.
      if (isLegacyRouteMiss(error)) {
        throw browserControllerCompatibilityError(
          "focused DOM reads",
          this.parent.controllerRunsInAgent(),
        );
      }
      throw error;
    }
    const result = BrowserDomReadResponse.parse(data);
    if (
      result.browserSessionId !== this.reference.browserSessionId ||
      result.controllerGeneration !== this.reference.controllerGeneration ||
      result.targetId !== targetId ||
      result.targetGeneration !== request.expectedTargetGeneration ||
      result.documentGeneration !== request.expectedDocumentGeneration ||
      result.frameId !== request.expectedFrameId ||
      result.kind !== request.kind
    ) {
      throw new BrowserControlProtocolError("browser DOM read belongs to another binding");
    }
    return result;
  }

  async capture(
    targetId: string,
    options: BrowserControlScreenshotOptions = {},
  ): Promise<BrowserControlFrame> {
    const query = new URLSearchParams({
      format: options.format ?? "jpeg",
      quality: String(boundedInteger(options.quality ?? 55, 1, 100, "browser screenshot quality")),
    });
    if (options.format !== undefined && options.format !== "jpeg" && options.format !== "png") {
      throw new RangeError("browser screenshot format is invalid");
    }
    if (options.fullPage !== undefined) {
      if (typeof options.fullPage !== "boolean") {
        throw new RangeError("browser screenshot fullPage is invalid");
      }
      query.set("fullPage", String(options.fullPage));
    }
    return await this.parent.requestBrowserBytesForSession({
      method: "GET",
      path: this.targetPath(targetId, `screenshot?${query}`),
      token: this.viewToken,
      expectedFrameEvidence: {
        browserSessionId: this.reference.browserSessionId,
        controllerGeneration: this.reference.controllerGeneration,
        targetId: requireOpaqueId(targetId, "browser target id"),
      },
    });
  }

  async readClipboard(): Promise<BrowserClipboardValue> {
    return BrowserClipboard.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path("clipboard"),
        token: this.viewToken,
      }),
    );
  }

  /** `deadline.uploadBytes`, when the caller knows the uploaded files' sizes,
   * lets the request's deadline follow them (browserActionDeadlineMs). */
  async action(
    command: BrowserActionCommandValue,
    options: BrowserObservationNoticeRequest = {},
    deadline: BrowserActionDeadlineOptions = {},
  ): Promise<BrowserControlActionReceipt> {
    const parsed = BrowserActionCommand.parse(command);
    if (
      parsed.browserSessionId !== this.reference.browserSessionId ||
      parsed.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("browser action targets another controller binding");
    }
    let data: unknown;
    try {
      data = await withActionDeadline(
        "browser",
        browserActionDeadlineMs(parsed.action, deadline),
        async (timeoutMs) =>
          await this.parent.requestForSession({
            method: "POST",
            // Controllers that predate resolved targets, notes, notices or
            // failure reasons ignore these parameters.
            path: withObservationNotices(
              `${this.path("actions")}?${BROWSER_ACTION_RECEIPT_TARGETS_PARAMETER}=1&${BROWSER_ACTION_RECEIPT_NOTES_PARAMETER}=${BROWSER_ACTION_RECEIPT_NOTES_VERSION}&${BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER}=1`,
              options,
            ),
            token: this.controlToken,
            body: parsed,
            timeoutMs,
          }),
      );
    } catch (error) {
      // This command already passed the release's schema. The controller's
      // exact parser rejection proves a schema mismatch, not invalid tool use.
      // Do not replay the action, restart the controller, or lose live tabs.
      // The controller parses before it runs anything, so nothing ran; name the
      // newer option it did not know.
      if (
        error instanceof BrowserControlRequestError &&
        error.status === 400 &&
        error.error.code === "invalid_action" &&
        error.error.message === "browser action is invalid"
      ) {
        throw new BrowserControlRequestError(409, {
          code: "unsupported",
          message: olderBrowserControllerMessage(
            parsed.action,
            this.parent.controllerRunsInAgent(),
          ),
          retryable: false,
        });
      }
      throw error;
    }
    // The failure reason travels beside the receipt's own fields.
    let failureReason: InteractionFailureReason | null = null;
    if (isRecord(data) && "failureReason" in data) {
      const { failureReason: sent, ...receipt } = data;
      failureReason = parseInteractionFailureReason(sent);
      data = receipt;
    }
    const receipt = BrowserActionReceipt.parse(data);
    return failureReason === null ? receipt : { ...receipt, failureReason };
  }

  /** API-broker-only file authority path. Signed read URLs are materialized by
   * browserd and never become part of the public action or durable receipt. */
  async stageWorkspaceFiles(
    request: BrowserWorkspaceFileStageRequestValue,
    options: {
      onProgress?: (status: BrowserWorkspaceFileStagingStatusValue) => void;
      /** How long no bytes may move before this gives up (tests shorten it). */
      stallMs?: number;
    } = {},
  ): Promise<BrowserWorkspaceFileStageResponseValue> {
    const parsed = BrowserWorkspaceFileStageRequest.parse(request);
    // Large files copy for as long as they keep moving: ask in bounded waits
    // and give up only when nothing moved for a while (the controller fails
    // a stalled download itself well before that).
    let lastBytes = -1;
    let lastMovedAt = Date.now();
    for (;;) {
      let data: unknown;
      try {
        data = await this.parent.requestForSession({
          method: "POST",
          path: this.path(`operations/${parsed.operationId}/workspace-files/stagings`),
          token: this.controlToken,
          body: BrowserWorkspaceFileStagingRequest.parse({
            stage: parsed,
            waitMs: BROWSER_STAGING_WAIT_MS,
          }),
          timeoutMs: BROWSER_STAGING_WAIT_MS + BROWSER_UPLOAD_RESPONSE_MARGIN_MS,
        });
      } catch (error) {
        if (isLegacyRouteMiss(error)) break;
        throw error;
      }
      const status = BrowserWorkspaceFileStagingStatus.parse(data);
      if (status.operationId !== parsed.operationId) {
        throw new BrowserControlProtocolError(
          "browser controller returned another staging operation",
        );
      }
      if (status.state === "staged" && status.response) {
        if (status.response.operationId !== parsed.operationId) {
          throw new BrowserControlProtocolError(
            "browser controller returned another staging operation",
          );
        }
        return status.response;
      }
      options.onProgress?.(status);
      if (status.receivedBytes !== lastBytes) {
        lastBytes = status.receivedBytes;
        lastMovedAt = Date.now();
      } else if (Date.now() - lastMovedAt > (options.stallMs ?? BROWSER_STAGING_STALL_MS)) {
        throw new BrowserControlProtocolError(
          "workspace files stopped copying to the browser placement",
        );
      }
    }
    // A controller that predates joinable staging stages in one request.
    return BrowserWorkspaceFileStageResponse.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`operations/${parsed.operationId}/workspace-files`),
        token: this.controlToken,
        body: parsed,
        timeoutMs: BROWSER_STATE_TRANSFER_TIMEOUT_MS,
      }),
    );
  }

  async receipt(operationId: string): Promise<BrowserActionReceiptValue> {
    return BrowserActionReceipt.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: this.path(`operations/${requireUuid(operationId, "operation id")}`),
        token: this.viewToken,
      }),
    );
  }

  /** Controller-private passkey exchange (design §10B.4): load the
   * principal's passkeys into every authenticator and pull registration and
   * assertion events. Controllers that predate it answer 404. */
  async passkeySync(
    request: BrowserPasskeySyncRequestValue,
  ): Promise<BrowserPasskeySyncResponseValue> {
    const parsed = BrowserPasskeySyncRequest.parse(request);
    if (
      parsed.browserSessionId !== this.reference.browserSessionId ||
      parsed.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError("passkey sync targets another controller binding");
    }
    // The owner rides in the query: controllers that predate it parse the
    // body strictly and ignore unknown query parameters.
    const { owner, ...body } = parsed;
    const options = "backupFlags=1&credentialsTag=1";
    const query = owner ? `${options}&owner=${encodeURIComponent(owner)}` : options;
    return BrowserPasskeySyncResponse.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path(`passkeys/sync?${query}`),
        token: this.controlToken,
        body,
      }),
    );
  }

  /** API-broker-only provider-auth path. The interactive URL response is
   * deliberately not exposed by any model-facing SDK or Codemode facade. */
  async externalAuth(
    commandInput: BrowserExternalAuthCommandValue,
  ): Promise<BrowserExternalAuthResultValue> {
    const command = BrowserExternalAuthCommand.parse(commandInput);
    if (
      command.browserSessionId !== this.reference.browserSessionId ||
      command.controllerGeneration !== this.reference.controllerGeneration
    ) {
      throw new BrowserControlProtocolError(
        "external authentication targets another browser controller binding",
      );
    }
    return BrowserExternalAuthResult.parse(
      await this.parent.requestForSession({
        method: "POST",
        path: this.path("external-auth"),
        token: this.controlToken,
        body: command,
      }),
    );
  }

  async diagnostics(
    targetId: string,
    options: {
      kinds?: readonly BrowserDiagnosticKind[];
      afterSequence?: number;
      limit?: number;
    } = {},
  ): Promise<BrowserDiagnosticBatchValue> {
    const query = new URLSearchParams();
    if (options.kinds) query.set("kinds", [...new Set(options.kinds)].join(","));
    if (options.afterSequence !== undefined) {
      query.set(
        "after",
        nonnegativeSafeInteger(options.afterSequence, "diagnostic cursor").toString(),
      );
    }
    if (options.limit !== undefined) {
      const limit = positiveSafeInteger(options.limit, "diagnostic limit");
      if (limit > 1_000) throw new RangeError("diagnostic limit is too large");
      query.set("limit", limit.toString());
    }
    const suffix = query.size === 0 ? "" : `?${query.toString()}`;
    return BrowserDiagnosticBatch.parse(
      await this.parent.requestForSession({
        method: "GET",
        path: `${this.targetPath(targetId, "diagnostics")}${suffix}`,
        token: this.viewToken,
      }),
    );
  }

  private path(suffix: string): string {
    return `/v1/browser-sessions/${this.reference.browserSessionId}/${suffix}`;
  }

  private targetPath(targetId: string, suffix?: string): string {
    const base = this.path(`targets/${encodeURIComponent(requireOpaqueId(targetId, "target id"))}`);
    return suffix ? `${base}/${suffix}` : base;
  }
}
