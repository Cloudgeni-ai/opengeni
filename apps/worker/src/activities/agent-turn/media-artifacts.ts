import {
  getMaterializedSandboxFileResources,
  markSandboxFileResourcesMaterialized,
  requireFile,
} from "@opengeni/db";
import {
  materializeSandboxFileDownloads,
  type CodemodeTokenWriterSession,
  type RetainableSessionImageOutputHook,
  type SandboxFileDownload,
  type TurnToolCancellationFence,
} from "@opengeni/runtime";
import { retainedImageWorkspaceQuotaBytes, type Settings } from "@opengeni/config";
import type { RetainedSessionScreenshotKind } from "@opengeni/contracts";
import type { ResumedTurnSandbox } from "../../sandbox-resume/services";
import type { SharedActivityServices } from "../types";
import {
  GENERATED_IMAGE_COPY_FAILED_NOTICE,
  assertGeneratedImageHistoryRetained,
  collectGeneratedImageReceipts,
  generatedImagesFromHistory,
  retainGeneratedImage,
  type GeneratedImageOutput,
  type GeneratedImageReceipt,
} from "../generated-images";
import { collectRetainedScreenshotReceipts } from "../retained-screenshots/run-state";
import {
  materializeRetainedScreenshotHistory,
  retainComputerScreenshot,
  unavailableRetainedSessionImage,
} from "../retained-screenshots/history";
import {
  type HistoryImageOmission,
  omitOlderHistoryImages,
} from "../retained-screenshots/history-omission";
import {
  toolOutputContainsInlineImage,
  typedScreenshotFromToolOutput,
  type RetainedImageReceipts,
} from "../retained-screenshots/inline-images";
import { objectStorageForSandboxDownloads } from "./file-resources";
import { resolveShellPlacement } from "./shell-placement";
import type { TurnEventPublisher } from "./model-usage/events";

export type NativeImageGenerationRetention = {
  providerId: string;
  providerBindingHash: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
};

export type TurnMediaArtifactDeps = {
  db: SharedActivityServices["db"];
  objectStorage: SharedActivityServices["objectStorage"];
  observability: SharedActivityServices["observability"];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  getTurnId: () => string | undefined;
  getModelRunSettings: () => Settings;
  getPublish: () => TurnEventPublisher | null;
  toolCancellationFenceRef: { current: TurnToolCancellationFence | null };
  getResolvedSandbox: () => ResumedTurnSandbox | null;
  getSetupBoxSession: () => unknown;
  getSandboxGroupId: () => string | null;
  runWorkspaceMutation: <T>(
    sandbox: ResumedTurnSandbox,
    operation: string,
    mutation: () => Promise<T>,
  ) => Promise<T>;
};

export class TurnMediaArtifacts {
  readonly retainedScreenshotReceiptsByCallId = new Map<string, RetainedImageReceipts>();
  modelCanReceiveRetainedSessionImages = true;
  /** Recording audio excerpts are inlined only where the turn's model and route take audio. */
  recordingAudioReplay: boolean | "v2" = false;
  readonly generatedImageReceiptsByProviderItemId = new Map<string, GeneratedImageReceipt>();
  readonly generatedImageReceiptsCreatedThisTurn = new Map<string, GeneratedImageReceipt>();
  private generatedImageMaterializationCache: {
    key: string;
    fileIds: Set<string>;
  } | null = null;
  sdkOwnedSandboxSession: CodemodeTokenWriterSession | null = null;
  sandboxFileDownloadBackend: Settings["sandboxBackend"];
  nativeImageGenerationRetention: NativeImageGenerationRetention | null = null;
  readonly retainedSessionImageCallIds = new Set<string>();
  readonly retainedSessionImageKindsByCallId = new Map<string, RetainedSessionScreenshotKind>();

  constructor(private readonly deps: TurnMediaArtifactDeps) {
    this.sandboxFileDownloadBackend = deps.getModelRunSettings().sandboxBackend;
  }

  rememberGeneratedImageCreatedThisTurn = (receipt: GeneratedImageReceipt): void => {
    this.generatedImageReceiptsCreatedThisTurn.set(receipt.artifact.artifactId, receipt);
  };

  private prepareGeneratedImageDownload = async (receipt: GeneratedImageReceipt) => {
    const { db, objectStorage } = this.deps;
    if (!objectStorage) {
      throw new Error("Generated image sandbox materialization requires object storage");
    }
    const file = await requireFile(db, this.deps.workspaceId, receipt.artifact.artifactId);
    const downloadStorage = objectStorageForSandboxDownloads(
      this.deps.getModelRunSettings(),
      objectStorage,
      this.sandboxFileDownloadBackend,
    );
    const signed = await downloadStorage.createGetUrl({
      key: file.objectKey,
    });
    return {
      file,
      download: {
        fileId: file.id,
        mountPath: "generated-images",
        filename: file.safeFilename,
        url: signed.url,
        expiresAt: signed.expiresAt,
        renewUrl: async () => await downloadStorage.createGetUrl({ key: file.objectKey }),
        sizeBytes: file.sizeBytes,
        ...(file.sha256 ? { sha256: file.sha256 } : {}),
      } satisfies SandboxFileDownload,
    };
  };

  private writeGeneratedImageDownload = async (
    sessionForDownload: CodemodeTokenWriterSession,
    download: SandboxFileDownload,
  ): Promise<void> => {
    const publish = this.deps.getPublish();
    const fence = this.deps.toolCancellationFenceRef.current;
    const materialized = await materializeSandboxFileDownloads(sessionForDownload, [download], {
      sandboxBackend: this.sandboxFileDownloadBackend,
      onRuntimeEvent: async (event) => {
        await publish?.([{ type: event.type, payload: event.payload }], true);
      },
      ...(fence
        ? {
            commandRunner: fence.runSandboxCommand.bind(fence),
            runCancellable: fence.runCancellable?.bind(fence),
          }
        : {}),
    });
    if (materialized.failures.length > 0) {
      throw new Error(materialized.failures[0]!.reason);
    }
  };

  private warnGeneratedImageMaterializationDeferred = (error: unknown): void => {
    this.deps.observability.warn("Generated image sandbox materialization deferred", {
      errorClass: error instanceof Error ? error.name : "UnknownError",
      errorCode: "generated_image_materialization_deferred",
      origin: "worker",
    });
  };

  materializeGeneratedImageInSandbox = async (
    receipt: GeneratedImageReceipt,
    sandbox: ResumedTurnSandbox,
    setupBoxSession: unknown,
  ): Promise<boolean> => {
    try {
      const { file, download } = await this.prepareGeneratedImageDownload(receipt);
      // Where the shell runs now: a mid-turn swap moves it off the established box.
      const placement = await resolveShellPlacement(sandbox, setupBoxSession);
      const sandboxGroupId = placement.establishedBox ? this.deps.getSandboxGroupId() : null;
      if (this.generatedImageMaterializationCache?.key !== placement.key) {
        const fileIds = sandboxGroupId
          ? await getMaterializedSandboxFileResources(this.deps.db, {
              accountId: this.deps.accountId,
              workspaceId: this.deps.workspaceId,
              sandboxGroupId,
              expectedEpoch: sandbox.leaseEpoch,
              instanceId: sandbox.established.instanceId,
            })
          : new Set<string>();
        this.generatedImageMaterializationCache = { key: placement.key, fileIds };
      }
      if (this.generatedImageMaterializationCache.fileIds.has(file.id)) return true;
      await this.deps.runWorkspaceMutation(
        sandbox,
        "generatedImageMaterialization",
        async () =>
          await this.writeGeneratedImageDownload(
            placement.session as CodemodeTokenWriterSession,
            download,
          ),
      );
      this.generatedImageMaterializationCache.fileIds.add(file.id);
      if (sandboxGroupId) {
        await markSandboxFileResourcesMaterialized(this.deps.db, {
          accountId: this.deps.accountId,
          workspaceId: this.deps.workspaceId,
          sandboxGroupId,
          expectedEpoch: sandbox.leaseEpoch,
          instanceId: sandbox.established.instanceId,
          fileIds: [file.id],
        });
      }
      return true;
    } catch (error) {
      this.warnGeneratedImageMaterializationDeferred(error);
      return false;
    }
  };

  materializeGeneratedImageInOwnedSdkSession = async (
    receipt: GeneratedImageReceipt,
    sessionForDownload: unknown,
  ): Promise<boolean> => {
    try {
      const { download } = await this.prepareGeneratedImageDownload(receipt);
      await this.writeGeneratedImageDownload(
        sessionForDownload as CodemodeTokenWriterSession,
        download,
      );
      return true;
    } catch (error) {
      this.warnGeneratedImageMaterializationDeferred(error);
      return false;
    }
  };

  /** Copies a new image into the sandbox and returns the receipt the agent
   * reads: the same one, or one that says the copy failed. A sandbox that has
   * not started yet gets the image when it does, so that is no failure. */
  materializeGeneratedImage = async (
    receipt: GeneratedImageReceipt,
  ): Promise<GeneratedImageReceipt> => {
    const copied = await this.copyGeneratedImage(receipt);
    return copied === false ? { ...receipt, notice: GENERATED_IMAGE_COPY_FAILED_NOTICE } : receipt;
  };

  /** Null when there is no sandbox to copy to (yet). */
  private copyGeneratedImage = async (receipt: GeneratedImageReceipt): Promise<boolean | null> => {
    if (this.sandboxFileDownloadBackend === "none") return null;
    const resolvedSandbox = this.deps.getResolvedSandbox();
    const setupBoxSession = this.deps.getSetupBoxSession();
    if (resolvedSandbox && setupBoxSession) {
      return await this.materializeGeneratedImageInSandbox(
        receipt,
        resolvedSandbox,
        setupBoxSession,
      );
    }
    if (this.sdkOwnedSandboxSession) {
      return await this.materializeGeneratedImageInOwnedSdkSession(
        receipt,
        this.sdkOwnedSandboxSession,
      );
    }
    return null;
  };

  retainNativeGeneratedImage = async (
    output: GeneratedImageOutput,
  ): Promise<GeneratedImageReceipt> => {
    if (output.providerItemId) {
      const existing = this.generatedImageReceiptsByProviderItemId.get(output.providerItemId);
      if (existing) return existing;
    }
    const context = this.nativeImageGenerationRetention;
    if (!context || !output.providerItemId) {
      throw new Error("Native generated image arrived without provider retention identity");
    }
    const retained = await retainGeneratedImage({
      db: this.deps.db,
      objectStorage: this.deps.objectStorage,
      accountId: this.deps.accountId,
      workspaceId: this.deps.workspaceId,
      sessionId: context.sessionId,
      turnId: context.turnId,
      attemptId: context.attemptId,
      sourceStrategy: "native_hosted",
      providerId: context.providerId,
      providerBindingHash: context.providerBindingHash,
      output,
    });
    this.rememberGeneratedImageCreatedThisTurn(retained.receipt);
    const receipt = await this.materializeGeneratedImage(retained.receipt);
    // History and events are written from this map: only the final receipt goes in.
    this.generatedImageReceiptsByProviderItemId.set(output.providerItemId, receipt);
    return receipt;
  };

  retainNativeGeneratedImagesFromHistory = async (
    history: Array<Record<string, unknown>>,
  ): Promise<void> => {
    collectGeneratedImageReceipts(history, this.generatedImageReceiptsByProviderItemId);
    for (const output of generatedImagesFromHistory(
      history,
      this.generatedImageReceiptsByProviderItemId,
    )) {
      if (
        !output.providerItemId ||
        this.generatedImageReceiptsByProviderItemId.has(output.providerItemId)
      ) {
        continue;
      }
      await this.retainNativeGeneratedImage(output);
    }
    assertGeneratedImageHistoryRetained(history, this.generatedImageReceiptsByProviderItemId);
  };

  retainSessionImageAtToolBoundary: RetainableSessionImageOutputHook = async ({
    toolCallId,
    output,
  }) => {
    const activeTurnId = this.deps.getTurnId();
    if (!activeTurnId) {
      throw new Error("Session image tool completed before turn initialization");
    }
    const typedScreenshot = typedScreenshotFromToolOutput({
      callId: toolCallId,
      output,
    });
    this.retainedSessionImageCallIds.add(toolCallId);
    if (!typedScreenshot) {
      if (toolOutputContainsInlineImage(output)) {
        this.retainedScreenshotReceiptsByCallId.set(
          toolCallId,
          unavailableRetainedSessionImage({
            sessionId: this.deps.sessionId,
            turnId: activeTurnId,
            attemptId: this.deps.attemptId,
            toolCallId,
            toolOutputId: toolCallId,
            reason: "unsupported",
          }),
        );
      }
      return;
    }
    this.retainedScreenshotReceiptsByCallId.set(
      toolCallId,
      unavailableRetainedSessionImage({
        sessionId: this.deps.sessionId,
        turnId: activeTurnId,
        attemptId: this.deps.attemptId,
        toolCallId,
        toolOutputId: toolCallId,
        reason: "pending",
      }),
    );
    this.retainedScreenshotReceiptsByCallId.set(
      toolCallId,
      await retainComputerScreenshot({
        db: this.deps.db,
        objectStorage: this.deps.objectStorage,
        accountId: this.deps.accountId,
        workspaceId: this.deps.workspaceId,
        sessionId: this.deps.sessionId,
        turnId: activeTurnId,
        attemptId: this.deps.attemptId,
        output: typedScreenshot,
        workspaceQuotaBytes: retainedImageWorkspaceQuotaBytes(
          this.deps.getModelRunSettings(),
          this.deps.workspaceId,
        ),
      }),
    );
  };

  materializeScreenshotHistory = async (
    history: Array<Record<string, unknown>>,
    // Required: every request of a chat, compaction included, must omit the
    // same images, decided from the stored rows.
    options: { historyImages: HistoryImageOmission },
  ) => {
    collectRetainedScreenshotReceipts(history, this.retainedScreenshotReceiptsByCallId);
    if (!this.modelCanReceiveRetainedSessionImages) return history;
    return await materializeRetainedScreenshotHistory({
      db: this.deps.db,
      objectStorage: this.deps.objectStorage,
      workspaceId: this.deps.workspaceId,
      sessionId: this.deps.sessionId,
      audioInput: this.recordingAudioReplay,
      // Older images become a note on how to see them again; receipts above
      // still come from the complete history.
      history: omitOlderHistoryImages(history, options.historyImages),
    });
  };
}

export function createTurnMediaArtifacts(deps: TurnMediaArtifactDeps): TurnMediaArtifacts {
  return new TurnMediaArtifacts(deps);
}
