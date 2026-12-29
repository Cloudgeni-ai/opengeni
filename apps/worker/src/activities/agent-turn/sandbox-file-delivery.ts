import type { Settings } from "@opengeni/config";
import type { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import {
  getMaterializedSandboxFileResources,
  markSandboxFileResourcesMaterialized,
} from "@opengeni/db";
import {
  type CodemodeTokenWriterSession,
  type SandboxFileDownload,
  type SandboxFileDownloadFailure,
  materializeSandboxFileDownloads,
  sandboxFileDownloadFailureNote,
} from "@opengeni/runtime";
import { recordTurnStartupPhase } from "../../observability-metrics/turn-startup";
import type { RunAgentTurnInput, TurnActivityServices as ActivityServices } from "../types";
import type { ClaimTurnOk } from "./claim";
import {
  filterUnmaterializedSandboxFileDownloads,
  objectStorageForSandboxDownloads,
  sandboxFileDownloadsForRun,
  sandboxFileMaterializationOutcome,
} from "./file-resources";
import {
  type DeliveredSandboxDirectories,
  deliveredSandboxDirectories,
  eagerSandboxIdentity,
} from "./owned-sandbox-setup";
import { waitForTurnOperation } from "./sandbox-provision";
import type { TurnStreamAttemptDeps } from "./stream-attempt/turn-stream";
import type { EventingState } from "./turn-context";

/** The files the turn's sandbox needs: its attached files and the generated videos it still lacks. */
export async function collectSandboxFileDownloads({
  input,
  db,
  objectStorage,
  observability,
  cancellationSignal,
  eventing,
  media,
  requiredGeneratedVideoFiles,
  turn,
  fileAuthoritySubjectId,
  turnExecutionPolicy,
  runSettings,
  activeSandboxBackend,
  groupBoxBackend,
}: {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  objectStorage: ActivityServices["objectStorage"];
  observability: ActivityServices["observability"];
  cancellationSignal: AbortSignal | undefined;
  eventing: EventingState;
  media: TurnStreamAttemptDeps["media"];
  requiredGeneratedVideoFiles: Array<{
    operationId: string;
    artifactId: string;
    fileId: string;
    objectKey: string;
    sizeBytes: number;
    sha256: string;
    filename: string;
  }>;
  turn: ClaimTurnOk["turn"];
  fileAuthoritySubjectId: string | null;
  turnExecutionPolicy: TurnExecutionPolicyV1;
  runSettings: Settings;
  activeSandboxBackend: TurnStreamAttemptDeps["activeSandboxBackend"];
  groupBoxBackend: TurnStreamAttemptDeps["groupBoxBackend"];
}) {
  const ordinaryFileResourceDownloads = await (async () => {
    const fileResolutionStartedAt = performance.now();
    let fileResolutionOutcome: "completed" | "failed" = "completed";
    try {
      return await waitForTurnOperation(
        sandboxFileDownloadsForRun(
          runSettings,
          db,
          objectStorage,
          input.accountId,
          input.workspaceId,
          fileAuthoritySubjectId,
          turn.resources,
          activeSandboxBackend ?? groupBoxBackend,
        ),
        cancellationSignal,
        undefined,
      );
    } catch (error) {
      fileResolutionOutcome = "failed";
      throw error;
    } finally {
      recordTurnStartupPhase(observability, {
        phase: "file_resolution",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: fileResolutionOutcome,
        durationSeconds: (performance.now() - fileResolutionStartedAt) / 1_000,
        count: turn.resources.length,
      });
    }
  })();
  if (requiredGeneratedVideoFiles.length > 0 && !objectStorage) {
    throw new Error("Generated video materialization requires object storage");
  }
  const generatedVideoDownloads: SandboxFileDownload[] = [];
  if (objectStorage && requiredGeneratedVideoFiles.length > 0) {
    const downloadStorage = objectStorageForSandboxDownloads(
      eventing.modelRunSettings,
      objectStorage,
      media.sandboxFileDownloadBackend,
    );
    for (const file of requiredGeneratedVideoFiles) {
      const signed = await downloadStorage.createGetUrl({
        key: file.objectKey,
      });
      generatedVideoDownloads.push({
        fileId: file.fileId,
        mountPath: "generated-videos",
        filename: file.filename,
        url: signed.url,
        expiresAt: signed.expiresAt,
        renewUrl: async () => await downloadStorage.createGetUrl({ key: file.objectKey }),
        sizeBytes: file.sizeBytes,
        sha256: file.sha256,
      });
    }
  }
  const fileResourceDownloads = [
    ...new Map(
      [...ordinaryFileResourceDownloads, ...generatedVideoDownloads].map((download) => [
        download.fileId,
        download,
      ]),
    ).values(),
  ];
  return { fileResourceDownloads };
}

/** Copies the turn's files into its sandbox before the first model request, and names the ones that could not be copied. */
export async function deliverSandboxFiles({
  input,
  db,
  observability,
  sandboxState,
  eventing,
  runWorkspaceMutationForSandbox,
  requiredGeneratedVideoFiles,
  session,
  turnExecutionPolicy,
  activeSandboxBackend,
  groupBoxBackend,
  fileResourceDownloads,
}: {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  sandboxState: TurnStreamAttemptDeps["sandboxState"];
  eventing: EventingState;
  runWorkspaceMutationForSandbox: TurnStreamAttemptDeps["runWorkspaceMutationForSandbox"];
  requiredGeneratedVideoFiles: Array<{
    operationId: string;
    artifactId: string;
    fileId: string;
    objectKey: string;
    sizeBytes: number;
    sha256: string;
    filename: string;
  }>;
  session: ClaimTurnOk["session"];
  turnExecutionPolicy: TurnExecutionPolicyV1;
  activeSandboxBackend: TurnStreamAttemptDeps["activeSandboxBackend"];
  groupBoxBackend: TurnStreamAttemptDeps["groupBoxBackend"];
  fileResourceDownloads: SandboxFileDownload[];
}) {
  let fileMaterializationFailures: SandboxFileDownloadFailure[] = [];
  let fileDownloadsMaterializedForRun = false;
  let deliveredFileDirectories: DeliveredSandboxDirectories | undefined;
  if (
    sandboxState.resolvedSandbox &&
    sandboxState.setupBoxSession &&
    fileResourceDownloads.length > 0
  ) {
    const fileMaterializationStartedAt = performance.now();
    let fileMaterializationOutcome: "completed" | "failed" = "completed";
    let fileMaterializationCache: "hit" | "miss" = "miss";
    try {
      const boxInstanceId = sandboxState.resolvedSandbox.established.instanceId;
      const deliveryBox = eagerSandboxIdentity(sandboxState);
      // A successful transfer is durable for this exact filesystem instance.
      // Do not turn later model startup into an integrity scan. If an owner or
      // agent removes the file, it can be restored explicitly through the
      // existing Files MCP using the durable file id carried in model history.
      const alreadyMaterialized = await getMaterializedSandboxFileResources(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        expectedEpoch: sandboxState.resolvedSandbox.leaseEpoch,
        instanceId: boxInstanceId,
      });
      const downloadsToMaterialize = filterUnmaterializedSandboxFileDownloads(
        fileResourceDownloads,
        alreadyMaterialized,
      );
      if (downloadsToMaterialize.length === 0) {
        fileMaterializationCache = "hit";
      }
      if (downloadsToMaterialize.length > 0) {
        const materialized = await runWorkspaceMutationForSandbox(
          sandboxState.resolvedSandbox,
          "fileMaterialization",
          async () =>
            await materializeSandboxFileDownloads(
              sandboxState.setupBoxSession as CodemodeTokenWriterSession,
              downloadsToMaterialize,
              {
                sandboxBackend: activeSandboxBackend ?? groupBoxBackend,
                onRuntimeEvent: async (event) => {
                  await eventing.publish!([{ type: event.type, payload: event.payload }], true);
                },
                ...(eventing.toolCancellationFenceRef.current
                  ? {
                      commandRunner:
                        eventing.toolCancellationFenceRef.current.runSandboxCommand.bind(
                          eventing.toolCancellationFenceRef.current,
                        ),
                      runCancellable:
                        eventing.toolCancellationFenceRef.current.runCancellable?.bind(
                          eventing.toolCancellationFenceRef.current,
                        ),
                    }
                  : {}),
              },
            ),
        );
        fileMaterializationFailures = materialized.failures;
        fileMaterializationOutcome = sandboxFileMaterializationOutcome(materialized.failures);
        const failedFileIds = new Set(materialized.failures.map((failure) => failure.fileId));
        const succeededFileIds = downloadsToMaterialize
          .map((download) => download.fileId)
          .filter((fileId) => !failedFileIds.has(fileId));
        deliveredFileDirectories = deliveredSandboxDirectories(
          deliveryBox,
          downloadsToMaterialize,
          failedFileIds,
        );
        if (succeededFileIds.length > 0) {
          await markSandboxFileResourcesMaterialized(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId: session.sandboxGroupId,
            expectedEpoch: sandboxState.resolvedSandbox.leaseEpoch,
            instanceId: boxInstanceId,
            fileIds: succeededFileIds,
          });
        }
      }
      fileDownloadsMaterializedForRun = true;
    } catch (error) {
      fileMaterializationOutcome = "failed";
      throw error;
    } finally {
      recordTurnStartupPhase(observability, {
        phase: "file_materialization",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: fileMaterializationOutcome,
        durationSeconds: (performance.now() - fileMaterializationStartedAt) / 1_000,
        count: fileResourceDownloads.length,
        cache: fileMaterializationCache,
      });
    }
  } else {
    recordTurnStartupPhase(observability, {
      phase: "file_materialization",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: "completed",
      durationSeconds: 0,
      count: 0,
    });
  }
  const requiredVideoFileIds = new Set(requiredGeneratedVideoFiles.map((file) => file.fileId));
  const failedRequiredVideo = fileMaterializationFailures.find((failure) =>
    requiredVideoFileIds.has(failure.fileId),
  );
  if (failedRequiredVideo) {
    // Retention is already durable. A sandbox copy miss must not fail the
    // turn or replay generation; the File remains retrievable via Files MCP.
    observability.warn("Generated video sandbox materialization deferred", {
      errorClass: "SandboxFileDownloadFailure",
      errorCode: "generated_video_materialization_deferred",
      origin: "worker",
    });
  }
  const unavailableSandboxFilesNote = sandboxFileDownloadFailureNote(fileMaterializationFailures);
  const unavailableSandboxFileIds: ReadonlySet<string> = new Set(
    fileMaterializationFailures.map((failure) => failure.fileId),
  );
  return {
    fileDownloadsMaterializedForRun,
    deliveredFileDirectories,
    unavailableSandboxFilesNote,
    unavailableSandboxFileIds,
  };
}
