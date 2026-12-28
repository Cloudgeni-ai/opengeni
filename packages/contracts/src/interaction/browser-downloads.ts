import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  boundedHttpUrl,
  boundedOpaqueId,
  opaqueGeneration,
  sha256HexText,
  workspaceRelativeFilePath,
} from "./primitives";

export const BrowserDownloadStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["in_progress", "completed", "cancelled", "failed", "unavailable"]),
);

export type BrowserDownloadStatus = z.infer<typeof BrowserDownloadStatus>;

/** One browser-produced file. Its bytes remain private to the exact controller
 * until an explicit save publishes and materializes them. No placement path or
 * source URL crosses this contract. */
export const BrowserDownload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: boundedOpaqueId.nullable(),
      filename: z
        .string()
        .min(1)
        .max(4_096)
        .regex(/^[^\u0000-\u001f\u007f]+$/u),
      status: BrowserDownloadStatus,
      receivedBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      totalBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).nullable(),
      sha256: sha256HexText.nullable(),
      version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      startedAt: primitives.string.datetime({ offset: true }),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
      failureCode: boundedOpaqueId.nullable(),
    })
    .strict()
    .superRefine((download, context) => {
      const terminal = download.status !== "in_progress";
      if (terminal !== (download.settledAt !== null)) {
        context.addIssue({
          code: "custom",
          path: ["settledAt"],
          message: "download settlement must match its terminal status",
        });
      }
      if (
        (download.status === "failed" || download.status === "unavailable") !==
        (download.failureCode !== null)
      ) {
        context.addIssue({
          code: "custom",
          path: ["failureCode"],
          message: "failed or unavailable downloads require one failure code",
        });
      }
      if (download.status === "completed") {
        if (download.sha256 === null || download.totalBytes !== download.receivedBytes) {
          context.addIssue({
            code: "custom",
            path: ["sha256"],
            message: "completed downloads require exact bytes and SHA-256",
          });
        }
      } else if (download.sha256 !== null) {
        context.addIssue({
          code: "custom",
          path: ["sha256"],
          message: "only completed downloads carry a SHA-256",
        });
      }
    }),
);

export type BrowserDownload = z.infer<typeof BrowserDownload>;

export const BrowserDownloadListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      browserSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      downloads: z.array(BrowserDownload).max(10_000),
    })
    .strict(),
);

export type BrowserDownloadListResponse = z.infer<typeof BrowserDownloadListResponse>;

export const BrowserDownloadSaveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      destinationPath: workspaceRelativeFilePath,
      overwrite: primitives.boolean.default(false),
    })
    .strict(),
);

export type BrowserDownloadSaveRequest = z.infer<typeof BrowserDownloadSaveRequest>;

export const BrowserDownloadSaveResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      download: BrowserDownload,
      destinationPath: workspaceRelativeFilePath,
      fileId: primitives.uuid,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);

export type BrowserDownloadSaveResponse = z.infer<typeof BrowserDownloadSaveResponse>;

/** Returned only to save callers opting in with respondAsync=true:
 * `uploading` while the download moves from the browser to storage, then
 * `importing` while the sandbox downloads it into the workspace, with the
 * bytes moved so far. Saving again with the same operation follows it. */
export const BrowserDownloadSaveProgress = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      state: z.enum(["uploading", "importing"]),
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      retryAfterMs: primitives.nonnegativeInteger.max(60_000),
      transferredBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
      sizeBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict(),
);

export type BrowserDownloadSaveProgress = z.infer<typeof BrowserDownloadSaveProgress>;

/** What browser_download_save tells the model about a save still moving
 * the download. Every clause holds in every case: calling again with the
 * same arguments while the save runs joins it; a save that ended without a
 * result starts again. */
export function browserDownloadSaveProgressMessage(
  progress: Partial<Pick<BrowserDownloadSaveProgress, "state">> &
    Pick<BrowserDownloadSaveProgress, "transferredBytes" | "sizeBytes">,
): string {
  // The size is named only while it is known (a size of 0 is not yet known).
  const done =
    progress.transferredBytes === undefined
      ? ""
      : progress.sizeBytes
        ? ` (${progress.transferredBytes} of ${progress.sizeBytes} bytes so far)`
        : ` (${progress.transferredBytes} bytes so far)`;
  const where =
    progress.state === "uploading"
      ? `The download is still uploading from the browser to storage${done}.`
      : progress.state === "importing"
        ? `The download is still being written into the workspace${done}.`
        : // No step has answered yet, so which leg it is on is not known.
          `The download is still being saved into the workspace${done}.`;
  return `${where} Call browser_download_save again with the same arguments: while the save runs, that call joins it instead of starting another.`;
}

/** Why a browser download can't be saved now, for the refusal the model
 * reads: the state it is in, and what helps. Only a download that is still
 * arriving can become saveable by itself. */
export function browserDownloadNotSaveable(
  download: Pick<BrowserDownload, "status" | "receivedBytes" | "totalBytes" | "failureCode">,
): { message: string; retryable: boolean } {
  const { receivedBytes, failureCode } = download;
  // The browser reports a size the site did not give as 0.
  const totalBytes = download.totalBytes || null;
  const restart = "To get the file, start the download again on the page.";
  if (download.status === "in_progress") {
    const state =
      totalBytes === null
        ? `The download is still arriving: ${receivedBytes} bytes so far, and the site has not said how large the file is.`
        : receivedBytes < totalBytes
          ? `The download is still arriving: ${receivedBytes} of ${totalBytes} bytes so far.`
          : `All ${totalBytes} bytes of the download have arrived, but the browser has not finished the file yet.`;
    return {
      message: `${state} Nothing was saved. Save it once browser_downloads lists it as completed. If it stays as it is there, start the download again on the page.`,
      retryable: true,
    };
  }
  const reached =
    totalBytes === null
      ? `after ${receivedBytes} bytes`
      : `after ${receivedBytes} of ${totalBytes} bytes`;
  if (download.status === "cancelled") {
    return {
      message: `The download stopped ${reached}: it was cancelled or its connection broke off. The browser kept no file. ${restart}`,
      retryable: false,
    };
  }
  const code = failureCode ? ` (${failureCode})` : "";
  if (download.status === "failed") {
    return {
      message: `The download failed ${reached}: ${browserDownloadFailureReason(failureCode)}${code}. ${restart}`,
      retryable: false,
    };
  }
  return {
    message: `The download finished, but its file can no longer be read from the browser's storage${code}. ${restart}`,
    retryable: false,
  };
}

function browserDownloadFailureReason(failureCode: string | null): string {
  switch (failureCode) {
    case "download_disk_full":
      return "the disk the browser saves to has too little free space";
    case "download_integrity_failed":
      return "the file the browser saved could not be confirmed as this download's";
    case "download_location_unavailable":
      return "Chrome did not say where it saved the file";
    case "browser_restarted":
    case "browser_ended":
    case "controller_restarted":
      return "the browser stopped before the download finished";
    default:
      return "the browser could not finish it";
  }
}

/** browser_download_save's result while the save still runs: its progress
 * and what to do next. The finished result is a {@link BrowserDownloadSaveResponse}. */
export const BrowserDownloadSaveToolProgress = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Absent when the tool's time ran out before any step answered. */
      state: z.enum(["uploading", "importing"]).optional(),
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      transferredBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
      sizeBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
      message: z.string().min(1).max(1_024),
    })
    .strict(),
);

export type BrowserDownloadSaveToolProgress = z.infer<typeof BrowserDownloadSaveToolProgress>;

export const BrowserDownloadSaveToolResult = /* @__PURE__ */ defineSchema(() =>
  z.union([BrowserDownloadSaveResponse, BrowserDownloadSaveToolProgress]),
);

export type BrowserDownloadSaveToolResult = z.infer<typeof BrowserDownloadSaveToolResult>;

/** One signed PUT of an object uploaded in parts: the bytes from `offset`
 * for `sizeBytes`. The server joins the parts once all are uploaded. */
export const SignedUploadPart = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      partNumber: z.number().int().min(1).max(50_000),
      offset: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      url: boundedHttpUrl,
      requiredHeaders: z.record(z.string().min(1).max(256), z.string().max(8_192)),
    })
    .strict(),
);

export type SignedUploadPart = z.infer<typeof SignedUploadPart>;

/** Where a controller uploads one object: one signed PUT, or signed part PUTs
 * that together cover the object exactly, in order. */
export const SignedObjectUploadTarget = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z
      .object({
        url: boundedHttpUrl,
        requiredHeaders: z.record(z.string().min(1).max(256), z.string().max(8_192)),
        expiresAt: primitives.string.datetime({ offset: true }),
      })
      .strict(),
    z
      .object({
        parts: z
          .array(SignedUploadPart)
          .min(1)
          .max(50_000)
          .superRefine((parts, context) => {
            let offset = 0;
            for (const [index, part] of parts.entries()) {
              if (part.partNumber !== index + 1 || part.offset !== offset) {
                context.addIssue({
                  code: "custom",
                  path: [index],
                  message: "upload parts must be numbered from 1 and cover the object in order",
                });
                return;
              }
              offset += part.sizeBytes;
            }
          }),
        expiresAt: primitives.string.datetime({ offset: true }),
      })
      .strict(),
  ]),
);

export type SignedObjectUploadTarget = z.infer<typeof SignedObjectUploadTarget>;

/** Controller-private, narrow object authority for publishing one exact
 * completed download. Signed URLs and headers never appear in public SDK or
 * durable controller receipts. */
export const BrowserDownloadExportRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      upload: SignedObjectUploadTarget,
    })
    .strict(),
);

export type BrowserDownloadExportRequest = z.infer<typeof BrowserDownloadExportRequest>;

export const BrowserDownloadExportReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      sizeBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      sha256: sha256HexText,
      replayed: primitives.boolean,
    })
    .strict(),
);

export type BrowserDownloadExportReceipt = z.infer<typeof BrowserDownloadExportReceipt>;

/** Controller-private bounded wait for the same export operation. */
export const BrowserDownloadUploadRequest = /* @__PURE__ */ defineSchema(() =>
  BrowserDownloadExportRequest.extend({ waitMs: primitives.nonnegativeInteger.max(60_000) }),
);

export type BrowserDownloadUploadRequest = z.infer<typeof BrowserDownloadUploadRequest>;

export const BrowserDownloadUploadStatus = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      downloadId: primitives.uuid,
      receipt: BrowserDownloadExportReceipt.nullable(),
      /** Bytes the upload has sent so far (a resent part counts again), when
       * the caller asked for progress and the upload is still running. */
      uploadedBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict(),
);

export type BrowserDownloadUploadStatus = z.infer<typeof BrowserDownloadUploadStatus>;

/** Controller-private authority used to materialize immutable workspace files
 * beside a BrowserSession before an upload action dispatches. Signed URLs and
 * placement paths never appear in the public BrowserAction or its receipt. */
export const BrowserWorkspaceFileAuthority = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      fileId: primitives.uuid,
      safeFilename: z.string().min(1).max(240).refine(isPortableUploadFilename, {
        message: "safe filename must be one portable path segment",
      }),
      sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      sha256: sha256HexText.nullable(),
      download: z
        .object({
          url: boundedHttpUrl,
          expiresAt: primitives.string.datetime({ offset: true }),
        })
        .strict(),
    })
    .strict(),
);

export type BrowserWorkspaceFileAuthority = z.infer<typeof BrowserWorkspaceFileAuthority>;

/** A file name a controller can write on any platform as one path segment,
 * with letters of every script (`Rørføring – rev A (2).pdf`): no path
 * separator, control character or character Windows forbids, not `.` or `..`,
 * and at most 240 UTF-8 bytes. */
export function isPortableUploadFilename(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !/[\u0000-\u001f\u007f/\\<>:"|?*]/u.test(value) &&
    new TextEncoder().encode(value).byteLength <= 240
  );
}

export const BrowserWorkspaceFileStageRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      files: z.array(BrowserWorkspaceFileAuthority).min(1).max(100),
    })
    .strict()
    .superRefine((request, context) => {
      const seen = new Set<string>();
      for (const [index, file] of request.files.entries()) {
        if (seen.has(file.fileId)) {
          context.addIssue({
            code: "custom",
            path: ["files", index, "fileId"],
            message: "workspace file authority is duplicated",
          });
        }
        seen.add(file.fileId);
      }
    }),
);

export type BrowserWorkspaceFileStageRequest = z.infer<typeof BrowserWorkspaceFileStageRequest>;

export const BrowserWorkspaceFileStageResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      fileIds: z.array(primitives.uuid).min(1).max(100),
      replayed: primitives.boolean,
    })
    .strict(),
);

export type BrowserWorkspaceFileStageResponse = z.infer<typeof BrowserWorkspaceFileStageResponse>;

/** Starts staging workspace files beside a BrowserSession, or joins the
 * staging already running for the same operation, and waits at most `waitMs`
 * for it to finish. A large file keeps copying in the background while the
 * caller asks again. */
export const BrowserWorkspaceFileStagingRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      stage: BrowserWorkspaceFileStageRequest,
      waitMs: primitives.nonnegativeInteger.max(60_000),
    })
    .strict(),
);

export type BrowserWorkspaceFileStagingRequest = z.infer<typeof BrowserWorkspaceFileStagingRequest>;

export const BrowserWorkspaceFileStagingStatus = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      state: z.enum(["staging", "staged"]),
      receivedBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      totalBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      /** Present once staged. */
      response: BrowserWorkspaceFileStageResponse.nullable(),
    })
    .strict(),
);

export type BrowserWorkspaceFileStagingStatus = z.infer<typeof BrowserWorkspaceFileStagingStatus>;
