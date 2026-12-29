import {
  claimExpiredFileUploadCleanup,
  completeExpiredFileUploadCleanup,
  claimVideoGenerationOperations,
  claimSessionTitleWorkflows,
} from "@opengeni/db";
import { abortObjectUpload, type ObjectStorage } from "@opengeni/storage";
import type { ControlActivityServices } from "./types";
import { randomUUID } from "node:crypto";

export const FILE_UPLOAD_CLEANUP_GRACE_MS = 60 * 60 * 1_000;
export const FILE_UPLOAD_CLEANUP_CLAIM_TIMEOUT_MS = 10 * 60 * 1_000;
export const FILE_UPLOAD_CLEANUP_BATCH_SIZE = 100;
const SAFE_CLEANUP_ERROR_CATEGORIES = new Set([
  "aborted",
  "conflict",
  "invalid_response",
  "network",
  "not_found",
  "permission_denied",
  "provider",
  "timeout",
  "unavailable",
]);

function cleanupErrorAttributes(error: unknown): {
  errorCategory: string;
  errorStatus?: number;
} {
  let errorCategory = "provider_error";
  let errorStatus: number | undefined;
  if (error && typeof error === "object") {
    const rawCode = (error as { code?: unknown }).code;
    if (typeof rawCode === "string" && SAFE_CLEANUP_ERROR_CATEGORIES.has(rawCode)) {
      errorCategory = rawCode;
    } else if (rawCode !== undefined) {
      errorCategory = "unknown";
    }
    const rawStatus = Number(
      (error as { status?: unknown; statusCode?: unknown }).status ??
        (error as { statusCode?: unknown }).statusCode,
    );
    if (Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599) {
      errorStatus = rawStatus;
    }
  }
  return { errorCategory, ...(errorStatus === undefined ? {} : { errorStatus }) };
}

export type ReapExpiredFileUploadsResult = {
  claimed: number;
  deleted: number;
  failed: number;
};

export type FileUploadReaperActivityOptions = {
  graceMs?: number;
  claimTimeoutMs?: number;
  batchSize?: number;
  /** Failure-injection seam; production uses the configured provider delete. */
  deleteObject?: (storage: ObjectStorage, key: string) => Promise<void>;
  /** Failure-injection seam; production discards the upload's parts. */
  abortUpload?: typeof abortObjectUpload;
  claimFileUploads?: typeof claimExpiredFileUploadCleanup;
  completeFileUpload?: typeof completeExpiredFileUploadCleanup;
};

/**
 * Build the provider-neutral expired direct-upload reaper. Claims are durable
 * and reclaimable; object deletion is idempotent; only a successful delete is
 * settled terminally. One provider failure never aborts the rest of the batch.
 */
export function createFileUploadReaperActivities(
  services: () => Promise<ControlActivityServices>,
  options: FileUploadReaperActivityOptions = {},
) {
  const graceMs = options.graceMs ?? FILE_UPLOAD_CLEANUP_GRACE_MS;
  const claimTimeoutMs = options.claimTimeoutMs ?? FILE_UPLOAD_CLEANUP_CLAIM_TIMEOUT_MS;
  const batchSize = options.batchSize ?? FILE_UPLOAD_CLEANUP_BATCH_SIZE;
  const deleteObject = options.deleteObject ?? (async (storage, key) => storage.deleteObject(key));
  const abortUpload = options.abortUpload ?? abortObjectUpload;
  const claimFileUploads = options.claimFileUploads ?? claimExpiredFileUploadCleanup;
  const completeFileUpload = options.completeFileUpload ?? completeExpiredFileUploadCleanup;

  async function reapExpiredFileUploads(): Promise<ReapExpiredFileUploadsResult> {
    const { db, objectStorage, observability } = await services();
    if (!objectStorage) return { claimed: 0, deleted: 0, failed: 0 };

    const claims = await claimFileUploads(db, {
      graceMs,
      claimTimeoutMs,
      limit: batchSize,
    });
    let deleted = 0;
    let failed = 0;
    for (const claim of claims) {
      try {
        // An upload in parts that never completed leaves parts the backend
        // keeps (and bills) until they are discarded. Failing to discard them
        // never keeps the object: the bucket's own cleanup clears parts later.
        try {
          await abortUpload(objectStorage, claim.objectKey, claim.objectUpload);
        } catch (error) {
          observability.warn("expired file upload parts were not discarded; deleting its object", {
            workspaceId: claim.workspaceId,
            uploadId: claim.uploadId,
            fileId: claim.fileId,
            ...cleanupErrorAttributes(error),
          });
        }
        await deleteObject(objectStorage, claim.objectKey);
        const settled = await completeFileUpload(db, claim);
        if (!settled) {
          throw new Error("cleanup claim no longer owns a reclaimable upload");
        }
        deleted += 1;
      } catch (error) {
        failed += 1;
        observability.warn("expired file upload cleanup failed; claim remains reclaimable", {
          workspaceId: claim.workspaceId,
          uploadId: claim.uploadId,
          fileId: claim.fileId,
          ...cleanupErrorAttributes(error),
        });
      }
    }
    const claimed = claims.length;
    if (claimed > 0) {
      observability.info("expired file upload cleanup swept", { claimed, deleted, failed });
    }
    return { claimed, deleted, failed };
  }

  async function recoverVideoGenerationWorkflows(): Promise<{
    claimed: number;
    started: number;
    failed: number;
  }> {
    const { db, startVideoGenerationWorkflow, observability } = await services();
    if (!startVideoGenerationWorkflow) return { claimed: 0, started: 0, failed: 0 };
    const claims = await claimVideoGenerationOperations(db, {
      owner: `video-workflow-recovery:${randomUUID()}`,
      leaseSeconds: 120,
      limit: 100,
    });
    let started = 0;
    let failed = 0;
    for (const claim of claims) {
      try {
        await startVideoGenerationWorkflow(claim);
        started += 1;
      } catch (error) {
        failed += 1;
        observability.warn("Video generation workflow recovery start failed", {
          operationId: claim.operationId,
          errorClass: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
    return { claimed: claims.length, started, failed };
  }

  async function recoverSessionTitleWorkflows(): Promise<{
    claimed: number;
    started: number;
    failed: number;
  }> {
    const { db, startSessionTitleWorkflow, observability } = await services();
    if (!startSessionTitleWorkflow) return { claimed: 0, started: 0, failed: 0 };
    const claims = await claimSessionTitleWorkflows(db);
    let started = 0;
    let failed = 0;
    for (const claim of claims) {
      try {
        await startSessionTitleWorkflow(claim);
        started++;
      } catch (error) {
        failed++;
        observability.warn("Session title workflow recovery start failed", {
          operationId: claim.operationId,
          errorClass: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
    return { claimed: claims.length, started, failed };
  }

  /** Deletes staged transient objects once their deferred deadline arrives.
   * Deleting an object that is already gone succeeds, so a request that
   * finished and removed its own objects early makes this a no-op. */
  async function deleteTransientObjects(input: {
    workspaceId: string;
    objectKeys: string[];
  }): Promise<{ deleted: number }> {
    const { objectStorage } = await services();
    if (!objectStorage) return { deleted: 0 };
    const prefix = `workspaces/${input.workspaceId}/`;
    const keys = input.objectKeys.filter((key) => key.startsWith(prefix));
    for (const key of keys) {
      await deleteObject(objectStorage, key);
    }
    return { deleted: keys.length };
  }

  return {
    reapExpiredFileUploads,
    recoverVideoGenerationWorkflows,
    recoverSessionTitleWorkflows,
    deleteTransientObjects,
  };
}
