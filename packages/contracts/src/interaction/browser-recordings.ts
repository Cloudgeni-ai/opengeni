import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  boundedHttpUrl,
  boundedOpaqueId,
  sha256HexText,
  workspaceRelativeFilePath,
} from "./primitives";

/** One browser recording as its controller reports it. */
export const BrowserRecordingSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: primitives.uuid,
      state: z.enum(["recording", "stopped"]),
      startedAt: primitives.string.datetime({ offset: true }),
      stoppedAt: primitives.string.datetime({ offset: true }).nullable(),
      stopReason: z.enum(["requested", "duration_limit", "size_limit", "session_ended"]).nullable(),
      durationMs: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      frameCount: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      frameBytes: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      actionCount: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
      bundle: z
        .object({
          sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
          sha256: sha256HexText,
        })
        .strict()
        .nullable(),
      streamError: z.string().max(2_048).nullable(),
    })
    .strict(),
);

export type BrowserRecordingSummary = z.infer<typeof BrowserRecordingSummary>;

export const BrowserRecordingStartRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ targetId: boundedOpaqueId }).strict(),
);

export type BrowserRecordingStartRequest = z.infer<typeof BrowserRecordingStartRequest>;

/** Controller-private, narrow object authority for uploading one stopped
 * recording's frame bundle. */
export const BrowserRecordingExportRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: primitives.uuid,
      upload: z
        .object({
          url: boundedHttpUrl,
          requiredHeaders: z.record(z.string().min(1).max(256), z.string().max(8_192)),
          expiresAt: primitives.string.datetime({ offset: true }),
        })
        .strict(),
    })
    .strict(),
);

export type BrowserRecordingExportRequest = z.infer<typeof BrowserRecordingExportRequest>;

export const BrowserRecordingExportReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: primitives.uuid,
      sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      sha256: sha256HexText,
    })
    .strict(),
);

export type BrowserRecordingExportReceipt = z.infer<typeof BrowserRecordingExportReceipt>;

/** Starts uploading a stopped recording's bundle, or joins the upload already
 * going to the same object, and waits at most `waitMs` for it to land. A slow
 * link keeps uploading in the background; the caller asks again. `replace`
 * uploads again even if an earlier upload to the same object finished, for a
 * caller that found that object gone. */
export const BrowserRecordingUploadRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: z.string().uuid(),
      upload: z
        .object({
          url: boundedHttpUrl,
          requiredHeaders: z.record(z.string().min(1).max(256), z.string().max(8_192)),
          expiresAt: z.string().datetime({ offset: true }),
        })
        .strict(),
      waitMs: z.number().int().min(0).max(60_000),
      replace: z.boolean().optional(),
    })
    .strict(),
);

export type BrowserRecordingUploadRequest = z.infer<typeof BrowserRecordingUploadRequest>;

export const BrowserRecordingUploadStatus = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recordingId: z.string().uuid(),
      state: z.enum(["uploading", "uploaded"]),
      sizeBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      sha256: sha256HexText,
    })
    .strict(),
);

export type BrowserRecordingUploadStatus = z.infer<typeof BrowserRecordingUploadStatus>;

/** Stops a recording and saves it as an MP4 (plus its action log) in the
 * browser's source session workspace, published as a retained artifact. */
export const BrowserRecordingSaveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      /** Where the MP4 goes; the action log is saved beside it as .actions.json. */
      destinationPath: workspaceRelativeFilePath.optional(),
    })
    .strict(),
);

export type BrowserRecordingSaveRequest = z.infer<typeof BrowserRecordingSaveRequest>;

export const BrowserRecordingSaveResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      recording: BrowserRecordingSummary,
      video: z
        .object({
          path: workspaceRelativeFilePath,
          artifactId: primitives.uuid,
          sizeBytes: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
          durationMs: primitives.nonnegativeInteger.max(Number.MAX_SAFE_INTEGER),
          width: z.number().int().positive().max(100_000),
          height: z.number().int().positive().max(100_000),
          frameCount: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
        })
        .strict(),
      actionLogPath: workspaceRelativeFilePath,
    })
    .strict(),
);

export type BrowserRecordingSaveResponse = z.infer<typeof BrowserRecordingSaveResponse>;

/** A save still in progress (HTTP 202): `uploading` while the recording
 * moves off its browser host, `encoding` while the worker makes its video.
 * Repeat the same request, with the same operationId, after `retryAfterMs`. */
export const BrowserRecordingSaveProgress = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      // `saving`: the sandbox is still downloading the outputs into the
      // workspace or uploading the video as an artifact.
      state: z.enum(["uploading", "encoding", "saving"]),
      recording: BrowserRecordingSummary,
      retryAfterMs: z.number().int().positive().max(60_000),
    })
    .strict(),
);

export type BrowserRecordingSaveProgress = z.infer<typeof BrowserRecordingSaveProgress>;
