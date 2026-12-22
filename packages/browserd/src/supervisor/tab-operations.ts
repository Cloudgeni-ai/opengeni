import {
  type BrowserActionCommand,
  type BrowserActionReceipt,
  type BrowserClipboard,
  type BrowserDiagnosticBatch,
  type BrowserDiagnosticKind,
  type BrowserDomReadRequest,
  type BrowserDomReadResponse,
  type BrowserDownload,
  type BrowserDownloadExportReceipt as BrowserDownloadExportReceiptValue,
  BrowserDownloadExportRequest,
  type BrowserDownloadExportRequest as BrowserDownloadExportRequestValue,
  BrowserDownloadUploadRequest,
  type BrowserDownloadUploadRequest as BrowserDownloadUploadRequestValue,
  type BrowserDownloadUploadStatus as BrowserDownloadUploadStatusValue,
  type BrowserExternalAuthCommand,
  type BrowserExternalAuthResult as BrowserExternalAuthResultValue,
  type BrowserObservation,
  type BrowserPasskeySyncRequest,
  type BrowserPasskeySyncResponse,
  type BrowserTarget,
  type BrowserTargetState,
  type BrowserWorkspaceFileStageRequest,
  type BrowserWorkspaceFileStageResponse,
  type BrowserWorkspaceFileStagingStatus,
} from "@opengeni/contracts";
import {
  type BrowserControllerActionReceipt,
  InteractionControllerError,
} from "@opengeni/interaction";
import { join } from "node:path";
import type { BrowserFrameStreamHealth } from "../cdp-driver/types";
import type { CompletedBrowserDownloadFile } from "../downloads";
import type {
  BrowserFrameStreamOptions,
  BrowserFrameSubscription,
  BrowserImageFrame,
  BrowserScreenshotOptions,
} from "../media";
import { BrowserRecording, type RecordingSummary } from "../recording";
import { SupervisorIdleRelease } from "./idle-release";
import type {
  BrowserObservationNoticeOptions,
  BrowserSessionReference,
  RecordingUploadTarget,
  Runtime,
} from "./types";

/** The same frame subscription, calling `release` once it is closed or its
 * frames end. */
function releaseOnClose(
  subscription: BrowserFrameSubscription,
  release: () => void,
): BrowserFrameSubscription {
  return {
    async close() {
      try {
        await subscription.close();
      } finally {
        release();
      }
    },
    [Symbol.asyncIterator]() {
      const frames = subscription[Symbol.asyncIterator]();
      return {
        async next() {
          const result = await frames.next();
          if (result.done) release();
          return result;
        },
        async return(value?: unknown) {
          try {
            return (await frames.return?.(value)) ?? { done: true as const, value: undefined };
          } finally {
            release();
          }
        },
      };
    },
  };
}

/** Tabs, observations, actions and the files and frames that belong to them. @internal */
export abstract class SupervisorTabs extends SupervisorIdleRelease {
  async listTargets(reference: BrowserSessionReference): Promise<BrowserTarget[]> {
    const runtime = this.requireActive(reference);
    const targets = await this.readWithRecovery(runtime, async () => {
      return await runtime.driver.listTargets();
    });
    this.rememberTargets(runtime, targets);
    return targets;
  }

  async openTarget(reference: BrowserSessionReference, url?: string): Promise<BrowserObservation> {
    const runtime = this.requireActive(reference);
    const observation = await this.mutateWithRecovery(runtime, async () => {
      return await runtime.driver.openTarget(url);
    });
    this.rememberObservation(runtime, observation);
    this.noteRecordingTarget(runtime, "open_tab", observation.target.id, {
      url: observation.target.url,
    });
    return observation;
  }

  async openTargetWithInventory(
    reference: BrowserSessionReference,
    url?: string,
  ): Promise<BrowserTarget[]> {
    const runtime = this.requireActive(reference);
    const open = runtime.driver.openTargetWithInventory;
    if (!open) {
      throw new InteractionControllerError(
        "unsupported",
        "browser driver does not support metadata-only tab opening",
      );
    }
    const targets = await this.mutateWithRecovery(runtime, async () => {
      return await open.call(runtime.driver, url);
    });
    this.rememberTargets(runtime, targets);
    return targets;
  }

  async selectTarget(
    reference: BrowserSessionReference,
    targetId: string,
    options: BrowserObservationNoticeOptions = {},
  ): Promise<BrowserObservation> {
    const runtime = this.requireActive(reference);
    const observation = await this.mutateWithRecovery(runtime, async () => {
      return await runtime.driver.selectTarget(targetId);
    });
    this.rememberObservation(runtime, observation);
    this.noteRecordingTarget(runtime, "select_tab", observation.target.id, {
      url: observation.target.url,
    });
    return this.reported(runtime, observation, options);
  }

  async closeTarget(
    reference: BrowserSessionReference,
    targetId: string,
  ): Promise<BrowserTarget[]> {
    const runtime = this.requireActive(reference);
    const targets = await this.mutateWithRecovery(runtime, async () => {
      return await runtime.driver.closeTarget(targetId);
    });
    this.rememberTargets(runtime, targets);
    return targets;
  }

  async observe(
    reference: BrowserSessionReference,
    targetId: string,
    options: BrowserObservationNoticeOptions = {},
  ): Promise<BrowserObservation> {
    const runtime = this.requireActive(reference);
    const observation = await this.readWithRecovery(runtime, async () => {
      return await runtime.controller.observe(targetId);
    });
    this.rememberObservation(runtime, observation);
    return this.reported(runtime, observation, options);
  }

  async targetState(
    reference: BrowserSessionReference,
    targetId: string,
  ): Promise<BrowserTargetState> {
    const runtime = this.requireActive(reference);
    return await this.readWithRecovery(
      runtime,
      async () => await runtime.driver.targetState(targetId),
    );
  }

  async readDom(
    reference: BrowserSessionReference,
    targetId: string,
    request: BrowserDomReadRequest,
  ): Promise<BrowserDomReadResponse> {
    const runtime = this.requireActive(reference);
    return await this.readWithRecovery(
      runtime,
      async () => await runtime.driver.readDom(targetId, request),
    );
  }

  readClipboard(reference: BrowserSessionReference): BrowserClipboard {
    return this.requireActive(reference).driver.readClipboard();
  }

  async action(
    command: BrowserActionCommand,
    options: BrowserObservationNoticeOptions = {},
  ): Promise<BrowserControllerActionReceipt> {
    const runtime = this.requireActive({
      browserSessionId: command.browserSessionId,
      controllerGeneration: command.controllerGeneration,
    });
    // Logged as the agent sent it: secret references are not resolved here.
    this.noteRecordingTarget(runtime, "action", command.targetId, { action: command.action });
    const ran = await this.presented(runtime, async () => await runtime.controller.run(command));
    const receipt = ran.observation
      ? { ...ran, observation: this.reported(runtime, ran.observation, options) }
      : ran;
    if (receipt.observation) this.rememberObservation(runtime, receipt.observation);
    if (
      receipt.error?.code === "controller_lost" ||
      receipt.error?.code === "driver_failed" ||
      // A tab that stopped answering may be a stuck page (left alone) or a
      // hung browser process (restarted); the probe tells them apart.
      receipt.error?.code === "tab_not_responding"
    ) {
      await this.recoverIfUnavailable(runtime).catch(() => false);
    }
    if (browserActionUsesWorkspaceFiles(command.action)) {
      if (receipt.state === "failed" && receipt.dispatchedAt === null) {
        await runtime.workspaceFileStager.discard(command.operationId).catch(() => undefined);
      } else if (receipt.dispatchedAt !== null) {
        // The page's File objects read the staged bytes: keep them until that
        // document is gone.
        await this.noteStagedUploadDocument(runtime, command).catch(() => undefined);
      }
    }
    return receipt;
  }

  private async noteStagedUploadDocument(
    runtime: Runtime,
    command: BrowserActionCommand,
  ): Promise<void> {
    const target = (await runtime.driver.listTargets()).find(
      (entry) => entry.id === command.targetId,
    );
    runtime.workspaceFileStager.given(command.operationId, {
      targetId: command.targetId,
      documentGeneration: target?.documentGeneration ?? null,
    });
  }

  async stageWorkspaceFiles(
    reference: BrowserSessionReference,
    request: BrowserWorkspaceFileStageRequest,
  ): Promise<BrowserWorkspaceFileStageResponse> {
    const runtime = this.requireActive(reference);
    await this.sweepStagedUploads(runtime);
    return await runtime.workspaceFileStager.stage(request);
  }

  /** Starts or joins staging and waits at most `waitMs` for it. */
  async stagingWorkspaceFiles(
    reference: BrowserSessionReference,
    request: BrowserWorkspaceFileStageRequest,
    waitMs: number,
  ): Promise<BrowserWorkspaceFileStagingStatus> {
    const runtime = this.requireActive(reference);
    await this.sweepStagedUploads(runtime);
    return await runtime.workspaceFileStager.staging(request, waitMs);
  }

  /** Controller-private: load the session's passkeys and drain its events. */
  async passkeySync(request: BrowserPasskeySyncRequest): Promise<BrowserPasskeySyncResponse> {
    const runtime = this.requireActive({
      browserSessionId: request.browserSessionId,
      controllerGeneration: request.controllerGeneration,
    });
    const passkeys = runtime.driverContext.passkeys;
    if (!passkeys) {
      throw new InteractionControllerError(
        "unsupported",
        "this browser placement does not support passkeys",
      );
    }
    return await passkeys.sync(request);
  }

  externalAuth(command: BrowserExternalAuthCommand): Promise<BrowserExternalAuthResultValue> {
    this.assertOpen();
    const runtime = this.requireBound({
      browserSessionId: command.browserSessionId,
      controllerGeneration: command.controllerGeneration,
    });
    const previous = runtime.externalAuthTail ?? Promise.resolve();
    const operation = previous.then(
      async () =>
        await this.presented(runtime, async () => await this.performExternalAuth(runtime, command)),
    );
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    runtime.externalAuthTail = tail;
    void tail.finally(() => {
      if (runtime.externalAuthTail === tail) runtime.externalAuthTail = null;
    });
    return operation;
  }

  receipt(reference: BrowserSessionReference, operationId: string): BrowserActionReceipt | null {
    return this.requireBound(reference).controller.receipt(operationId);
  }

  async screenshot(
    reference: BrowserSessionReference,
    targetId: string,
    options?: BrowserScreenshotOptions,
  ): Promise<BrowserImageFrame> {
    const runtime = this.requireActive(reference);
    return await this.readWithRecovery(runtime, async () => {
      return await runtime.driver.captureScreenshot(targetId, options);
    });
  }

  async subscribeFrames(
    reference: BrowserSessionReference,
    targetId: string,
    options?: BrowserFrameStreamOptions,
  ): Promise<BrowserFrameSubscription> {
    const runtime = this.requireActive(reference);
    // A live view keeps the windows presented for as long as it is open.
    const release = await this.acquirePresence(runtime);
    try {
      const subscription = await this.readWithRecovery(runtime, async () => {
        return await runtime.driver.subscribeFrames(targetId, options);
      });
      return releaseOnClose(subscription, release);
    } catch (error) {
      release();
      throw error;
    }
  }

  /** How the session's live frame streams are doing; null when its driver
   * does not stream frames. Reads controller state only, never the page. */
  frameStreamHealth(reference: BrowserSessionReference): BrowserFrameStreamHealth | null {
    const runtime = this.requireActive(reference);
    return runtime.driver.frameStreamHealth?.() ?? null;
  }

  async debug(
    reference: BrowserSessionReference,
    targetId: string,
    options?: {
      kinds?: readonly BrowserDiagnosticKind[];
      afterSequence?: number;
      limit?: number;
    },
  ): Promise<BrowserDiagnosticBatch> {
    const runtime = this.requireActive(reference);
    return await this.readWithRecovery(runtime, async () => {
      return await runtime.driver.debug(targetId, options);
    });
  }

  async listDownloads(reference: BrowserSessionReference): Promise<BrowserDownload[]> {
    const store = this.requireActive(reference).downloadStore;
    if (!store) {
      throw new InteractionControllerError(
        "unsupported",
        "Lightpanda browsers do not expose downloads",
      );
    }
    return await store.list();
  }

  async getDownload(
    reference: BrowserSessionReference,
    downloadId: string,
  ): Promise<BrowserDownload | null> {
    const store = this.requireActive(reference).downloadStore;
    if (!store) {
      throw new InteractionControllerError(
        "unsupported",
        "Lightpanda browsers do not expose downloads",
      );
    }
    return await store.get(downloadId);
  }

  async completedDownloadFile(
    reference: BrowserSessionReference,
    downloadId: string,
  ): Promise<CompletedBrowserDownloadFile> {
    const store = this.requireActive(reference).downloadStore;
    if (!store) {
      throw new InteractionControllerError(
        "unsupported",
        "browser placement cannot publish device-local downloads",
      );
    }
    return await store.completedFile(downloadId);
  }

  async exportDownload(
    reference: BrowserSessionReference,
    requestInput: BrowserDownloadExportRequestValue,
  ): Promise<BrowserDownloadExportReceiptValue> {
    const request = BrowserDownloadExportRequest.parse(requestInput);
    const store = this.requireActive(reference).downloadStore;
    if (!store) {
      throw new InteractionControllerError(
        "unsupported",
        "browser placement cannot publish device-local downloads",
      );
    }
    return await store.export(request, this.uploadFile);
  }

  async uploadDownload(
    reference: BrowserSessionReference,
    requestInput: BrowserDownloadUploadRequestValue,
  ): Promise<BrowserDownloadUploadStatusValue> {
    const { waitMs, ...request } = BrowserDownloadUploadRequest.parse(requestInput);
    const store = this.requireActive(reference).downloadStore;
    if (!store) {
      throw new InteractionControllerError(
        "unsupported",
        "browser placement cannot publish device-local downloads",
      );
    }
    const receipt = await store.upload(request, this.uploadFile, waitMs);
    const uploadedBytes = receipt ? null : store.exportProgress(request.operationId);
    return {
      operationId: request.operationId,
      downloadId: request.downloadId,
      receipt,
      ...(uploadedBytes === null ? {} : { uploadedBytes }),
    };
  }

  /** Starts recording the session's tab; the recording follows the agent to
   * other tabs it acts on, opens or selects. One recording at a time. */
  async startRecording(
    reference: BrowserSessionReference,
    targetId: string,
  ): Promise<RecordingSummary> {
    const runtime = this.requireActive(reference);
    if (runtime.recording?.isRecording) {
      throw new InteractionControllerError(
        "operation_conflict",
        "this browser is already recording; stop that recording first",
      );
    }
    const source = this.recordingSourceFor(runtime);
    const previous = runtime.recording;
    runtime.recording = null;
    await previous?.discard();
    const release = await this.acquirePresence(runtime);
    runtime.recording = await BrowserRecording.start({
      directory: join(runtime.sessionDirectory, "recordings"),
      targetId,
      source,
      releasePresence: release,
    });
    return runtime.recording.summary();
  }

  async stopRecording(
    reference: BrowserSessionReference,
    recordingId: string,
  ): Promise<RecordingSummary> {
    return await this.requireRecording(reference, recordingId).stop("requested");
  }

  recordingStatus(reference: BrowserSessionReference, recordingId: string): RecordingSummary {
    return this.requireRecording(reference, recordingId).summary();
  }

  /** Uploads a stopped recording's bundle through a narrow object grant and
   * waits for it to land, however long that takes. */
  async exportRecording(
    reference: BrowserSessionReference,
    recordingId: string,
    upload: RecordingUploadTarget,
  ): Promise<{ sizeBytes: number; sha256: string }> {
    const recording = this.requireRecording(reference, recordingId);
    const bundle = recording.exportable();
    await this.recordingTransfer(recording, upload).done;
    return { sizeBytes: bundle.sizeBytes, sha256: bundle.sha256 };
  }

  /** Starts or joins the bundle upload and waits at most `waitMs` for it. A
   * slow link keeps uploading after this returns `uploading`; asking again
   * with a grant for the same object joins that upload. */
  async uploadRecording(
    reference: BrowserSessionReference,
    recordingId: string,
    upload: RecordingUploadTarget,
    waitMs: number,
    replace = false,
  ): Promise<{ state: "uploading" | "uploaded"; sizeBytes: number; sha256: string }> {
    const recording = this.requireRecording(reference, recordingId);
    const bundle = recording.exportable();
    const transfer = this.recordingTransfer(recording, upload, replace);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<"waited">((settle) => {
      timer = setTimeout(() => settle("waited"), waitMs);
      timer.unref?.();
    });
    try {
      await Promise.race([transfer.done, waited]);
    } finally {
      clearTimeout(timer);
    }
    return {
      state: transfer.state === "uploaded" ? "uploaded" : "uploading",
      sizeBytes: bundle.sizeBytes,
      sha256: bundle.sha256,
    };
  }

  private recordingTransfer(
    recording: BrowserRecording,
    upload: RecordingUploadTarget,
    replace = false,
  ) {
    const bundle = recording.exportable();
    const target = new URL(upload.url);
    target.search = "";
    return recording.transferTo(
      target.toString(),
      async () => {
        await this.uploadFile(bundle.path, upload, {
          sizeBytes: bundle.sizeBytes,
          sha256: bundle.sha256,
        });
      },
      replace,
    );
  }

  private requireRecording(
    reference: BrowserSessionReference,
    recordingId: string,
  ): BrowserRecording {
    const recording = this.requireBound(reference).recording;
    if (!recording || recording.recordingId !== recordingId) {
      throw new InteractionControllerError("resource_not_found", "recording not found");
    }
    return recording;
  }

  /** Logs a tab the agent used and keeps the recording on the current
   * browser after recovery replaced it. */
  private noteRecordingTarget(
    runtime: Runtime,
    kind: "action" | "open_tab" | "select_tab",
    targetId: string,
    detail: { url?: string; action?: unknown } = {},
  ): void {
    const recording = runtime.recording;
    if (!recording?.isRecording) return;
    try {
      recording.rebind(this.recordingSourceFor(runtime));
    } catch {
      /* The replacement browser cannot record; keep what was captured. */
    }
    recording.noteTarget(kind, targetId, detail);
  }
}

function browserActionUsesWorkspaceFiles(action: BrowserActionCommand["action"]): boolean {
  return (
    action.type === "upload" ||
    (action.type === "batch" && action.actions.some((entry) => entry.type === "upload"))
  );
}
