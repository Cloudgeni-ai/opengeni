import { createHash, randomUUID } from "node:crypto";
import type { BrowserDownload, BrowserDownloadListResponse, FileAsset } from "@opengeni/contracts";
import {
  completeFileUpload,
  createFileUpload,
  currentSessionRlsActorContext,
  getBrowserDownloadPrivateOwner,
  getFileUpload,
  listRetainedBrowserDownloads,
  prepareGeneratedWorkspaceFile,
  recordFileUploadObjectPlan,
  recordRetainedBrowserDownload,
  withSessionRlsActorContext,
  type Database,
} from "@opengeni/db";
import {
  completeObjectUpload,
  createObjectUpload,
  objectUploadRecord,
  retryWhileMissing,
  signedUploadTarget,
  signedUploadTtlSeconds,
  type ObjectStorage,
  type SignedObjectUploadTarget,
} from "@opengeni/storage";
import type { Settings } from "@opengeni/config";
import { recordWorkspaceUsage, requireLimit } from "../billing/limits";
import { errorMessage } from "@opengeni/contracts/values";

/** How long a retention upload may take before its authority expires, at
 * least; larger downloads get longer at a slow connection's pace. */
const RETENTION_UPLOAD_TTL_SECONDS = 20 * 60;

/** The part of a running browser's controller that retention needs. */
export type RetainedDownloadSource = {
  listDownloads(): Promise<BrowserDownloadListResponse>;
  /** Whether the controller uploads this download in signed parts. Absent,
   * or false for a controller that predates parts: one signed PUT. */
  downloadForUpload?(downloadId: string): Promise<{ uploadParts: boolean }>;
  exportDownload(
    downloadId: string,
    request: {
      operationId: string;
      downloadId: string;
      upload: SignedObjectUploadTarget;
    },
    options?: { deadlineAt?: number },
  ): Promise<{ sizeBytes: number; sha256: string }>;
};

/** The stable file, upload and export operation ids of one download kept from
 * one browser controller, so every attempt to keep it is the same one. */
export function retainedDownloadIdentity(input: {
  workspaceId: string;
  browserSessionId: string;
  download: Pick<BrowserDownload, "id" | "controllerGeneration" | "sha256" | "receivedBytes">;
}): { fileId: string; uploadId: string; operationId: string } {
  const digest = createHash("sha256")
    .update("opengeni-retained-browser-download-v1\0")
    .update(input.workspaceId)
    .update("\0")
    .update(input.browserSessionId)
    .update("\0")
    .update(String(input.download.controllerGeneration))
    .update("\0")
    .update(input.download.id)
    .update("\0")
    .update(input.download.sha256 ?? "")
    .update("\0")
    .update(String(input.download.receivedBytes))
    .digest();
  const operation = createHash("sha256").update(digest).update("\0operation").digest();
  return {
    fileId: uuidFromBytes(digest.subarray(0, 16)),
    uploadId: uuidFromBytes(digest.subarray(16, 32)),
    operationId: uuidFromBytes(operation.subarray(0, 16)),
  };
}

function uuidFromBytes(source: Uint8Array): string {
  const bytes = Buffer.from(source);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type RetainBrowserDownloadsResult = {
  retained: string[];
  failed: { downloadId: string | null; error: string }[];
};

/** Workspace-safe stored filename: no path separators or unusual characters. */
export function sanitizeWorkspaceFilename(filename: string): string {
  const trimmed = filename.trim().replace(/[/\\]/g, "_");
  const safe = trimmed
    .replace(/[^A-Za-z0-9._ -]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  // `.` and `..` are directory segments, not names a sandbox can write a file
  // under; any other name (including one containing `..`) stays as typed.
  return safe && safe !== "." && safe !== ".." ? safe : "file";
}

/**
 * Runs `fn` able to read and write files private to `owner`. Callers must
 * already have authorized the browser's chat; a shared chat (null) runs as is.
 */
export async function withBrowserDownloadFileOwner<T>(
  owner: string | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!owner) return await fn();
  const current = currentSessionRlsActorContext();
  return await withSessionRlsActorContext(
    { ...(current ?? { subjectId: owner }), privateFileOwnerSubjectId: owner },
    fn,
  );
}

/**
 * Keep every completed download of a running browser as a ready file before
 * its working directory goes away (suspension removes it), so the download
 * can still be listed and saved into the task's workspace afterwards,
 * wherever the task runs then. A private chat's downloads stay private to its
 * owner, whoever's request stops the browser. Downloads kept earlier are
 * skipped. Each download is best effort: a failure is returned and never
 * blocks the browser's own lifecycle change.
 */
export async function retainCompletedBrowserDownloads(
  deps: { db: Database; settings: Settings; objectStorage: ObjectStorage },
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    browserSessionId: string;
    /** The browser's chat, which decides whether kept files are private. */
    sourceSessionId: string;
    source: RetainedDownloadSource;
    /** Network endpoint the browser's controller uploads to. */
    uploadAudience: "public" | "sandbox";
    /** Keep downloads only until this time (epoch milliseconds); any not kept
     * by then is reported failed. The browser stops after it. */
    deadlineAt?: number;
  },
): Promise<RetainBrowserDownloadsResult> {
  let owner: string | null;
  try {
    owner = await getBrowserDownloadPrivateOwner(deps.db, input);
  } catch (error) {
    return {
      retained: [],
      failed: [{ downloadId: null, error: errorMessage(error) }],
    };
  }
  return await withBrowserDownloadFileOwner(owner, () =>
    retainCompletedBrowserDownloadsAs(deps, input, owner),
  );
}

async function retainCompletedBrowserDownloadsAs(
  deps: { db: Database; settings: Settings; objectStorage: ObjectStorage },
  input: Parameters<typeof retainCompletedBrowserDownloads>[1],
  privateOwnerSubjectId: string | null,
): Promise<RetainBrowserDownloadsResult> {
  const { db, objectStorage } = deps;
  const result: RetainBrowserDownloadsResult = { retained: [], failed: [] };
  const fail = (downloadId: string | null, error: unknown) =>
    result.failed.push({
      downloadId,
      error: errorMessage(error),
    });
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    browserSessionId: input.browserSessionId,
  };
  let completed: BrowserDownload[];
  let kept: Set<string>;
  try {
    completed = (await input.source.listDownloads()).downloads.filter(
      (download) =>
        download.browserSessionId === input.browserSessionId &&
        download.status === "completed" &&
        download.sha256 !== null,
    );
    if (completed.length === 0) return result;
    kept = new Set(
      (await listRetainedBrowserDownloads(db, scope)).map((entry) => entry.download.id),
    );
  } catch (error) {
    fail(null, error);
    return result;
  }
  for (const download of completed) {
    if (kept.has(download.id)) continue;
    try {
      const sha256 = download.sha256!;
      await requireLimit(deps, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        action: "file:upload",
        quantity: download.receivedBytes,
      });
      if (input.deadlineAt !== undefined && Date.now() >= input.deadlineAt) {
        throw new Error("the browser had to stop before this download could be kept");
      }
      // One identity per download of this controller: a retry finds the same
      // file and joins the same export in the browser instead of starting a
      // second one beside it.
      const identity = retainedDownloadIdentity({
        workspaceId: input.workspaceId,
        browserSessionId: input.browserSessionId,
        download,
      });
      // An empty file cannot be prepared by identity; there is nothing to join.
      const byIdentity = download.receivedBytes > 0;
      const fileId = byIdentity ? identity.fileId : randomUUID();
      const safeFilename = sanitizeWorkspaceFilename(download.filename);
      const contentType = "application/octet-stream";
      const objectKey = `workspaces/${input.workspaceId}/files/${fileId}/original/${safeFilename}`;
      const fileFacts = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        fileId,
        privateOwnerSubjectId,
        filename: download.filename,
        safeFilename,
        contentType,
        sizeBytes: download.receivedBytes,
        sha256,
        bucket: objectStorage.bucket,
        objectKey,
        expiresAt: new Date(
          Date.now() +
            signedUploadTtlSeconds(download.receivedBytes, RETENTION_UPLOAD_TTL_SECONDS) * 1_000,
        ),
      };
      const created = byIdentity
        ? await prepareGeneratedWorkspaceFile(db, { ...fileFacts, uploadId: identity.uploadId })
        : await createFileUpload(db, fileFacts);
      if (created.file.status !== "ready") {
        await exportRetainedDownload(deps, input, {
          download,
          sha256,
          uploadId: created.uploadId,
          file: created.file,
          operationId: identity.operationId,
        });
      }
      let file = created.file;
      if (file.status !== "ready") {
        try {
          file = await completeFileUpload(db, input.workspaceId, created.uploadId);
        } catch (error) {
          const current = await getFileUpload(db, input.workspaceId, created.uploadId);
          if (current?.status !== "completed" || current.file.status !== "ready") throw error;
          file = current.file;
        }
      }
      await recordWorkspaceUsage(deps, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        eventType: "file.uploaded",
        quantity: file.sizeBytes,
        unit: "byte",
        sourceResourceType: "file",
        sourceResourceId: file.id,
        idempotencyKey: `file.uploaded:${input.workspaceId}:${file.id}`,
      });
      await recordRetainedBrowserDownload(db, {
        ...scope,
        download,
        fileId: created.file.id,
        uploadId: created.uploadId,
      });
      result.retained.push(download.id);
    } catch (error) {
      fail(download.id, error);
    }
  }
  return result;
}

/** Upload one download from the browser into its prepared file's object and
 * join it there: in parts when the controller uploads parts, reusing the part
 * upload an earlier attempt started. */
async function exportRetainedDownload(
  deps: { db: Database; objectStorage: ObjectStorage },
  input: Parameters<typeof retainCompletedBrowserDownloads>[1],
  target: {
    download: BrowserDownload;
    sha256: string;
    uploadId: string;
    file: FileAsset;
    operationId: string;
  },
): Promise<void> {
  const { db, objectStorage } = deps;
  const { download, sha256, file } = target;
  const earlier = await getFileUpload(db, input.workspaceId, target.uploadId);
  const uploadParts = (await input.source.downloadForUpload?.(download.id))?.uploadParts ?? false;
  const upload = await createObjectUpload(objectStorage, {
    key: file.objectKey,
    contentType: file.contentType,
    sha256,
    sizeBytes: download.receivedBytes,
    expiresInSeconds: RETENTION_UPLOAD_TTL_SECONDS,
    audience: input.uploadAudience,
    allowMultipart: uploadParts,
    resume: earlier?.objectUpload ?? null,
  });
  const objectUpload = objectUploadRecord(upload);
  await recordFileUploadObjectPlan(db, {
    workspaceId: input.workspaceId,
    uploadId: target.uploadId,
    objectUpload,
  });
  const receipt = await input.source.exportDownload(
    download.id,
    {
      operationId: target.operationId,
      downloadId: download.id,
      upload: signedUploadTarget(upload),
    },
    input.deadlineAt === undefined ? {} : { deadlineAt: input.deadlineAt },
  );
  if (receipt.sizeBytes !== download.receivedBytes || receipt.sha256 !== sha256) {
    throw new Error("the browser exported different download bytes");
  }
  await completeObjectUpload(objectStorage, {
    key: file.objectKey,
    contentType: file.contentType,
    sha256,
    sizeBytes: download.receivedBytes,
    upload: objectUpload,
  });
  const head = await retryWhileMissing(async () =>
    (await objectStorage.fileExists(file)) ? await objectStorage.headFile(file) : null,
  );
  if (
    !head ||
    Number(head.ContentLength ?? -1) !== download.receivedBytes ||
    (head.ContentType !== undefined && head.ContentType !== file.contentType) ||
    head.Metadata?.sha256 !== sha256
  ) {
    throw new Error("the retained download object failed verification");
  }
}
