import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

/** Hard server-side ceiling for one retained-output response body. */
export const RETAINED_OUTPUT_MAX_PAGE_BYTES = 1024 * 1024;
/** Default first page when the client does not send a Range header. */
export const RETAINED_OUTPUT_DEFAULT_PAGE_BYTES = 256 * 1024;
/** Receipts are timeline references, never an extensible metadata bag. */
export const RETAINED_OUTPUT_RECEIPT_MAX_BYTES = 2 * 1024;

/** Screenshot bytes are accounted separately from the 10k-token text policy. */
export const COMPUTER_SCREENSHOT_MAX_BYTES = 32 * 1024 * 1024;
export const COMPUTER_SCREENSHOT_MAX_DIMENSION = 16_384;
export const COMPUTER_SCREENSHOT_MAX_PIXELS = 67_108_864;
/** Canonical ready-object retention window: 30 days from successful settlement. */
export const COMPUTER_SCREENSHOT_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
/** Generated images are permanent workspace files, never inline history blobs. */
export const GENERATED_IMAGE_MAX_BYTES = 64 * 1024 * 1024;
/** Generated videos are permanent workspace files and are always streamed. */
export const GENERATED_VIDEO_MAX_BYTES = 512 * 1024 * 1024;
/**
 * Media types of the excerpts a recording tool cuts: audio for models that
 * take audio input, and JPEG frames. Excerpts are kept with their chat until
 * it is deleted (retention policy `session_media`), or for the workspace's
 * audio retention when it sets one.
 */
export const RECORDING_EXCERPT_AUDIO_MEDIA_TYPES = ["audio/mpeg", "audio/wav"] as const;
export const RECORDING_EXCERPT_FRAME_MEDIA_TYPES = ["image/jpeg"] as const;
/** The largest excerpt file: well under one tool result's transport bound. */
export const RECORDING_EXCERPT_MAX_BYTES = 1024 * 1024;

const encoder = new TextEncoder();
const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOWERCASE_SHA256 = /^[0-9a-f]{64}$/;
const CANONICAL_MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/;
const WORKSPACE_RETRIEVAL_PATH =
  /^\/v1\/workspaces\/([0-9a-f-]+)\/artifacts\/([0-9a-f-]+)\/content$/;
const SESSION_RETRIEVAL_PATH =
  /^\/v1\/workspaces\/([0-9a-f-]+)\/sessions\/([0-9a-f-]+)\/artifacts\/([0-9a-f-]+)\/content$/;

export const RetainedOutputKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "tool_result",
    "assistant_completion",
    "internal_update",
    "event_media",
    "computer_screenshot",
    "browser_screenshot",
    "recording_audio",
    "recording_frame",
    "generated_image",
    "generated_video",
    "file",
  ]),
);
export type RetainedOutputKind = z.infer<typeof RetainedOutputKind>;

export const RetainedOutputUnavailableReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "not_retained",
    "pending",
    "failed",
    "expired",
    "deleted",
    "missing_storage",
    "storage_write_failed",
    "quota_exceeded",
    "invalid_content",
    "oversized",
    "unsupported",
    // The file exists but is Only me for someone else. Never says whose.
    "private",
  ]),
);
export type RetainedOutputUnavailableReason = z.infer<typeof RetainedOutputUnavailableReason>;

const RetainedOutputUnavailableEvidenceSchema = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      available: z.literal(false),
      reason: RetainedOutputUnavailableReason,
    })
    .strict(),
);

export const RetainedArtifactReferenceSchema = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      available: z.literal(true),
      artifactId: primitives.string.regex(LOWERCASE_UUID),
      kind: RetainedOutputKind,
      contentType: z.string().max(127).regex(CANONICAL_MEDIA_TYPE),
      originalBytes: primitives.nonnegativeInteger.safe(),
      sha256: primitives.string.regex(LOWERCASE_SHA256),
      retainedAt: primitives.string.datetime({ offset: true }),
      dimensions: z
        .object({
          width: primitives.positiveInteger.max(COMPUTER_SCREENSHOT_MAX_DIMENSION),
          height: primitives.positiveInteger.max(COMPUTER_SCREENSHOT_MAX_DIMENSION),
        })
        .strict()
        .optional(),
      retention: z.union([
        z
          .object({
            policy: z.literal("workspace_file"),
            expiresAt: z.null(),
          })
          .strict(),
        z
          .object({
            policy: z.literal("session_screenshot"),
            expiresAt: primitives.string.datetime({ offset: true }),
          })
          .strict(),
        // Kept with its chat until the chat is deleted, or until the
        // workspace's audio retention passes when it sets one.
        z
          .object({
            policy: z.literal("session_media"),
            expiresAt: primitives.string.datetime({ offset: true }).nullable(),
          })
          .strict(),
      ]),
      retrieval: z
        .object({
          method: z.literal("GET"),
          path: z.string().max(256),
          acceptRanges: z.literal("bytes"),
          maxRangeBytes: primitives.positiveInteger.max(RETAINED_OUTPUT_MAX_PAGE_BYTES),
        })
        .strict(),
    })
    .strict()
    .superRefine((value, ctx) => {
      const workspaceMatch = WORKSPACE_RETRIEVAL_PATH.exec(value.retrieval.path);
      const sessionMatch = SESSION_RETRIEVAL_PATH.exec(value.retrieval.path);
      const workspaceId = workspaceMatch?.[1] ?? sessionMatch?.[1];
      const sessionId = sessionMatch?.[2];
      const artifactId = workspaceMatch?.[2] ?? sessionMatch?.[3];
      if (
        !workspaceId ||
        !LOWERCASE_UUID.test(workspaceId) ||
        (sessionId !== undefined && !LOWERCASE_UUID.test(sessionId)) ||
        artifactId !== value.artifactId
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["retrieval", "path"],
          message: "retrieval path must be a workspace/session API content path for this artifact",
        });
      }

      if (
        value.kind === "computer_screenshot" ||
        value.kind === "browser_screenshot" ||
        value.kind === "recording_frame" ||
        value.kind === "generated_image" ||
        value.kind === "generated_video"
      ) {
        if (!value.dimensions) {
          ctx.addIssue({
            code: "custom",
            path: ["dimensions"],
            message: `${value.kind} receipts require exact dimensions`,
          });
        } else if (
          value.dimensions.width * value.dimensions.height >
          COMPUTER_SCREENSHOT_MAX_PIXELS
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["dimensions"],
            message: `${value.kind} dimensions exceed the pixel limit`,
          });
        }
      }

      if (value.kind === "generated_image") {
        if (value.retention.policy !== "workspace_file" || !workspaceMatch || sessionMatch) {
          ctx.addIssue({
            code: "custom",
            path: ["retention"],
            message: "generated images require permanent workspace-file retrieval",
          });
        }
        if (
          !["image/png", "image/jpeg", "image/webp"].includes(value.contentType) ||
          value.originalBytes <= 0 ||
          value.originalBytes > GENERATED_IMAGE_MAX_BYTES
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["contentType"],
            message: "generated image media metadata is invalid",
          });
        }
      }

      if (value.kind === "generated_video") {
        if (value.retention.policy !== "workspace_file" || !workspaceMatch || sessionMatch) {
          ctx.addIssue({
            code: "custom",
            path: ["retention"],
            message: "generated videos require permanent workspace-file retrieval",
          });
        }
        if (
          value.contentType !== "video/mp4" ||
          value.originalBytes <= 0 ||
          value.originalBytes > GENERATED_VIDEO_MAX_BYTES
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["contentType"],
            message: "generated video media metadata is invalid",
          });
        }
      }

      if (value.kind === "computer_screenshot" || value.kind === "browser_screenshot") {
        if (value.retention.policy !== "session_screenshot" || !sessionMatch) {
          ctx.addIssue({
            code: "custom",
            path: ["retention"],
            message: "session screenshots require session-scoped expiring retrieval",
          });
        }
      }

      if (value.kind === "recording_audio" || value.kind === "recording_frame") {
        if (value.retention.policy !== "session_media" || !sessionMatch) {
          ctx.addIssue({
            code: "custom",
            path: ["retention"],
            message: "recording excerpts require session-scoped retrieval kept with the session",
          });
        }
        const mediaTypes: readonly string[] =
          value.kind === "recording_audio"
            ? RECORDING_EXCERPT_AUDIO_MEDIA_TYPES
            : RECORDING_EXCERPT_FRAME_MEDIA_TYPES;
        if (
          !mediaTypes.includes(value.contentType) ||
          value.originalBytes <= 0 ||
          value.originalBytes > RECORDING_EXCERPT_MAX_BYTES
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["contentType"],
            message: "recording excerpt media metadata is invalid",
          });
        }
        if (value.kind === "recording_audio" && value.dimensions) {
          ctx.addIssue({
            code: "custom",
            path: ["dimensions"],
            message: "recording audio has no dimensions",
          });
        }
      }

      if (encoder.encode(JSON.stringify(value)).byteLength > RETAINED_OUTPUT_RECEIPT_MAX_BYTES) {
        ctx.addIssue({
          code: "custom",
          message: "retained-output receipt exceeds its byte envelope",
        });
      }
    }),
);

/**
 * Canonical evidence fact carried by bounded audit/NATS/SSE/UI previews.
 *
 * The available variant is intentionally provider-neutral and closed: no bucket,
 * object key, signed URL, arbitrary metadata, or producer-controlled labels can
 * cross this boundary.
 */
export const RetainedOutputEvidenceSchema = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("available", [
    RetainedOutputUnavailableEvidenceSchema,
    RetainedArtifactReferenceSchema,
  ]),
);
export type RetainedOutputEvidence = z.infer<typeof RetainedOutputEvidenceSchema>;
export type RetainedArtifactReference = z.infer<typeof RetainedArtifactReferenceSchema>;
/** @deprecated use RetainedArtifactReference. */
export type RetainedOutputAvailableEvidence = RetainedArtifactReference;

export const RetainedArtifactUnavailableSchema = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      available: z.literal(false),
      artifactId: primitives.string.regex(LOWERCASE_UUID),
      reason: RetainedOutputUnavailableReason,
    })
    .strict(),
);
export type RetainedArtifactUnavailable = z.infer<typeof RetainedArtifactUnavailableSchema>;

/** Authenticated metadata result for one opaque workspace file identity. */
export const RetainedArtifactMetadataSchema = /* @__PURE__ */ defineSchema(() =>
  z.union([RetainedArtifactReferenceSchema, RetainedArtifactUnavailableSchema]),
);
export type RetainedArtifactMetadata = z.infer<typeof RetainedArtifactMetadataSchema>;

export type RetainedArtifactFileInput = {
  id: string;
  workspaceId: string;
  status: string;
  contentType: string;
  sizeBytes: number;
  sha256: string | null;
  updatedAt: string;
};

export type RetainedScreenshotArtifactInput = RetainedArtifactFileInput & {
  sessionId: string;
  width: number;
  height: number;
  expiresAt: string;
  kind?: "computer_screenshot" | "browser_screenshot";
};

export type RetainedSessionScreenshotKind = "computer_screenshot" | "browser_screenshot";

/**
 * Every kind of server-made media inside a tool result that the session
 * keeps and replays byte for byte (`retained_screenshot_artifacts`):
 * screenshots for a fixed time, recording excerpts with the chat.
 */
export type RetainedSessionMediaKind =
  | RetainedSessionScreenshotKind
  | "recording_audio"
  | "recording_frame";

/** The persisted, server-authored storage key distinguishes browser captures from legacy computer captures. */
export function retainedSessionScreenshotKindFromObjectKey(
  objectKey: string,
): RetainedSessionScreenshotKind | null {
  const kind = retainedSessionMediaKindFromObjectKey(objectKey);
  return kind === "computer_screenshot" || kind === "browser_screenshot" ? kind : null;
}

/**
 * The kind of a retained session media object, from its server-authored
 * storage key: screenshots by their legacy names, and recording excerpts as
 * `recording-audio.(mp3|wav)` or `recording-frame.jpg`.
 */
export function retainedSessionMediaKindFromObjectKey(
  objectKey: string,
): RetainedSessionMediaKind | null {
  const match =
    /^workspaces\/[0-9a-f-]+\/files\/[0-9a-f-]+\/retained\/(session-image|computer-screenshot|screenshot|browser-screenshot|recording-frame|recording-audio)\.(png|jpg|webp|mp3|wav)$/.exec(
      objectKey,
    );
  if (!match) return null;
  const [, name, extension] = match;
  if (name === "recording-audio") {
    return extension === "mp3" || extension === "wav" ? "recording_audio" : null;
  }
  if (extension === "mp3" || extension === "wav") return null;
  if (name === "recording-frame") return extension === "jpg" ? "recording_frame" : null;
  return name === "browser-screenshot" ? "browser_screenshot" : "computer_screenshot";
}

/** True for a retained session media kind kept with its chat rather than for a fixed time. */
export function retainedSessionMediaKeptWithSession(kind: RetainedSessionMediaKind): boolean {
  return kind === "recording_audio" || kind === "recording_frame";
}

export type RetainedRecordingExcerptInput = RetainedArtifactFileInput & {
  sessionId: string;
  kind: "recording_audio" | "recording_frame";
  /** A frame's pixels; null for audio. */
  dimensions: { width: number; height: number } | null;
  /** When the workspace's audio retention deletes it; null keeps it with the chat. */
  expiresAt: string | null;
};

/**
 * Build the session-scoped receipt for one ready recording excerpt, kept
 * with its chat (or until the workspace's audio retention passes).
 */
export function retainedRecordingExcerptReferenceFromFile(
  file: RetainedRecordingExcerptInput,
): RetainedArtifactReference | null {
  if (file.status !== "ready" || !file.sha256 || file.sizeBytes <= 0) return null;
  const value = {
    available: true as const,
    artifactId: file.id,
    kind: file.kind,
    contentType: canonicalRetainedContentType(file.contentType),
    originalBytes: file.sizeBytes,
    sha256: file.sha256,
    retainedAt: file.updatedAt,
    ...(file.dimensions ? { dimensions: file.dimensions } : {}),
    retention: {
      policy: "session_media" as const,
      expiresAt: file.expiresAt,
    },
    retrieval: {
      method: "GET" as const,
      path: `/v1/workspaces/${file.workspaceId}/sessions/${file.sessionId}/artifacts/${file.id}/content`,
      acceptRanges: "bytes" as const,
      maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
    },
  };
  const parsed = RetainedArtifactReferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export type RetainedGeneratedImageArtifactInput = RetainedArtifactFileInput & {
  width: number;
  height: number;
};

export type RetainedGeneratedVideoArtifactInput = RetainedArtifactFileInput & {
  width: number;
  height: number;
};

/**
 * Convert a ready, integrity-addressed workspace file into the only available
 * retained-output receipt shape. Invalid, pending, or checksum-less files fail
 * closed instead of implying that full evidence is retrievable.
 */
export function retainedArtifactReferenceFromFile(
  file: RetainedArtifactFileInput,
  kind: RetainedOutputKind = "file",
): RetainedArtifactReference | null {
  if (file.status !== "ready" || !file.sha256) return null;
  const value = {
    available: true as const,
    artifactId: file.id,
    kind,
    contentType: canonicalRetainedContentType(file.contentType),
    originalBytes: file.sizeBytes,
    sha256: file.sha256,
    retainedAt: file.updatedAt,
    retention: {
      policy: "workspace_file" as const,
      expiresAt: null,
    },
    retrieval: {
      method: "GET" as const,
      path: `/v1/workspaces/${file.workspaceId}/artifacts/${file.id}/content`,
      acceptRanges: "bytes" as const,
      maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
    },
  };
  const parsed = RetainedArtifactReferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Build the closed, session-scoped receipt for one ready screenshot file. */
export function retainedScreenshotReferenceFromFile(
  file: RetainedScreenshotArtifactInput,
): RetainedArtifactReference | null {
  if (file.status !== "ready" || !file.sha256 || file.sizeBytes <= 0) return null;
  const value = {
    available: true as const,
    artifactId: file.id,
    kind: file.kind ?? "computer_screenshot",
    contentType: canonicalRetainedContentType(file.contentType),
    originalBytes: file.sizeBytes,
    sha256: file.sha256,
    retainedAt: file.updatedAt,
    dimensions: { width: file.width, height: file.height },
    retention: {
      policy: "session_screenshot" as const,
      expiresAt: file.expiresAt,
    },
    retrieval: {
      method: "GET" as const,
      path: `/v1/workspaces/${file.workspaceId}/sessions/${file.sessionId}/artifacts/${file.id}/content`,
      acceptRanges: "bytes" as const,
      maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
    },
  };
  const parsed = RetainedArtifactReferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Build the permanent workspace receipt for one validated generated image. */
export function retainedGeneratedImageReferenceFromFile(
  file: RetainedGeneratedImageArtifactInput,
): RetainedArtifactReference | null {
  if (
    file.status !== "ready" ||
    !file.sha256 ||
    file.sizeBytes <= 0 ||
    file.sizeBytes > GENERATED_IMAGE_MAX_BYTES
  ) {
    return null;
  }
  const value = {
    available: true as const,
    artifactId: file.id,
    kind: "generated_image" as const,
    contentType: canonicalRetainedContentType(file.contentType),
    originalBytes: file.sizeBytes,
    sha256: file.sha256,
    retainedAt: file.updatedAt,
    dimensions: { width: file.width, height: file.height },
    retention: {
      policy: "workspace_file" as const,
      expiresAt: null,
    },
    retrieval: {
      method: "GET" as const,
      path: `/v1/workspaces/${file.workspaceId}/artifacts/${file.id}/content`,
      acceptRanges: "bytes" as const,
      maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
    },
  };
  const parsed = RetainedArtifactReferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Build the permanent workspace receipt for one validated generated video. */
export function retainedGeneratedVideoReferenceFromFile(
  file: RetainedGeneratedVideoArtifactInput,
): RetainedArtifactReference | null {
  if (
    file.status !== "ready" ||
    file.contentType !== "video/mp4" ||
    !file.sha256 ||
    file.sizeBytes <= 0 ||
    file.sizeBytes > GENERATED_VIDEO_MAX_BYTES
  ) {
    return null;
  }
  const value = {
    available: true as const,
    artifactId: file.id,
    kind: "generated_video" as const,
    contentType: "video/mp4" as const,
    originalBytes: file.sizeBytes,
    sha256: file.sha256,
    retainedAt: file.updatedAt,
    dimensions: { width: file.width, height: file.height },
    retention: {
      policy: "workspace_file" as const,
      expiresAt: null,
    },
    retrieval: {
      method: "GET" as const,
      path: `/v1/workspaces/${file.workspaceId}/artifacts/${file.id}/content`,
      acceptRanges: "bytes" as const,
      maxRangeBytes: RETAINED_OUTPUT_MAX_PAGE_BYTES,
    },
  };
  const parsed = RetainedArtifactReferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function canonicalRetainedContentType(value: string): string {
  const mediaType = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return CANONICAL_MEDIA_TYPE.test(mediaType) ? mediaType : "application/octet-stream";
}

/** Parse and clone a trusted server receipt; invalid/untrusted data fails closed. */
export function validateRetainedOutputEvidence(value: unknown): RetainedOutputEvidence | null {
  const parsed = RetainedOutputEvidenceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function retainedOutputUnavailable(
  reason: RetainedOutputUnavailableReason = "not_retained",
): RetainedOutputEvidence {
  return { available: false, reason };
}

export type RetainedOutputResolvedRange = {
  kind: "range";
  start: number;
  end: number;
  length: number;
  totalBytes: number;
  status: 200 | 206;
  contentRange: string | null;
  acceptRanges: "bytes";
};

export type RetainedOutputRangeResolution =
  | RetainedOutputResolvedRange
  | {
      kind: "empty";
      length: 0;
      totalBytes: 0;
      status: 200;
      contentRange: null;
      acceptRanges: "bytes";
    }
  | {
      kind: "invalid";
      reason: "malformed" | "multipart_not_supported" | "numeric_overflow" | "range_too_large";
      maxPageBytes: number;
    }
  | {
      kind: "unsatisfiable";
      reason: "empty_artifact" | "start_out_of_bounds" | "end_before_start" | "zero_suffix";
      totalBytes: number;
      contentRange: string;
    };

/**
 * Resolve one RFC-style bytes range without ever licensing a response larger
 * than `maxPageBytes`. Multipart ranges and oversized explicit/suffix requests
 * fail closed. An omitted or open-ended range becomes one resumable bounded page.
 */
export function resolveRetainedOutputRange(
  rangeHeader: string | null | undefined,
  totalBytes: number,
  maxPageBytes = RETAINED_OUTPUT_DEFAULT_PAGE_BYTES,
): RetainedOutputRangeResolution {
  assertRangeInputs(totalBytes, maxPageBytes);

  if (rangeHeader === null || rangeHeader === undefined || rangeHeader === "") {
    if (totalBytes === 0) {
      return {
        kind: "empty",
        length: 0,
        totalBytes: 0,
        status: 200,
        contentRange: null,
        acceptRanges: "bytes",
      };
    }
    const end = Math.min(totalBytes - 1, maxPageBytes - 1);
    const partial = end + 1 < totalBytes;
    return resolvedRange(0, end, totalBytes, partial ? 206 : 200);
  }

  if (rangeHeader.length > 128 || /[^\x20-\x7e]/.test(rangeHeader)) {
    return invalidRange("malformed", maxPageBytes);
  }
  if (rangeHeader.includes(",")) {
    return invalidRange("multipart_not_supported", maxPageBytes);
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match || (!match[1] && !match[2])) {
    return invalidRange("malformed", maxPageBytes);
  }

  const first = parseRangeInteger(match[1]);
  const second = parseRangeInteger(match[2]);
  if (first === "overflow" || second === "overflow") {
    return invalidRange("numeric_overflow", maxPageBytes);
  }

  if (first === null) {
    const suffixLength = second;
    if (suffixLength === null) return invalidRange("malformed", maxPageBytes);
    if (suffixLength === 0) return unsatisfiableRange("zero_suffix", totalBytes);
    if (suffixLength > maxPageBytes) return invalidRange("range_too_large", maxPageBytes);
    if (totalBytes === 0) return unsatisfiableRange("empty_artifact", totalBytes);
    const length = Math.min(suffixLength, totalBytes);
    return resolvedRange(totalBytes - length, totalBytes - 1, totalBytes, 206);
  }

  if (totalBytes === 0) return unsatisfiableRange("empty_artifact", totalBytes);
  if (first >= totalBytes) return unsatisfiableRange("start_out_of_bounds", totalBytes);

  if (second === null) {
    const end = Math.min(totalBytes - 1, first + maxPageBytes - 1);
    return resolvedRange(first, end, totalBytes, 206);
  }
  if (second < first) return unsatisfiableRange("end_before_start", totalBytes);
  if (second - first >= maxPageBytes) {
    return invalidRange("range_too_large", maxPageBytes);
  }
  return resolvedRange(first, Math.min(second, totalBytes - 1), totalBytes, 206);
}

function assertRangeInputs(totalBytes: number, maxPageBytes: number): void {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw new RangeError("totalBytes must be a nonnegative safe integer");
  }
  if (
    !Number.isSafeInteger(maxPageBytes) ||
    maxPageBytes <= 0 ||
    maxPageBytes > RETAINED_OUTPUT_MAX_PAGE_BYTES
  ) {
    throw new RangeError(
      `maxPageBytes must be an integer between 1 and ${RETAINED_OUTPUT_MAX_PAGE_BYTES}`,
    );
  }
}

function parseRangeInteger(value: string | undefined): number | null | "overflow" {
  if (!value) return null;
  // Avoid both precision loss and work proportional to an adversarial digit run.
  if (value.length > 16) return "overflow";
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : "overflow";
}

function resolvedRange(
  start: number,
  end: number,
  totalBytes: number,
  status: 200 | 206,
): RetainedOutputResolvedRange {
  return {
    kind: "range",
    start,
    end,
    length: end - start + 1,
    totalBytes,
    status,
    contentRange: status === 206 ? `bytes ${start}-${end}/${totalBytes}` : null,
    acceptRanges: "bytes",
  };
}

function invalidRange(
  reason: Extract<RetainedOutputRangeResolution, { kind: "invalid" }>["reason"],
  maxPageBytes: number,
): RetainedOutputRangeResolution {
  return { kind: "invalid", reason, maxPageBytes };
}

function unsatisfiableRange(
  reason: Extract<RetainedOutputRangeResolution, { kind: "unsatisfiable" }>["reason"],
  totalBytes: number,
): RetainedOutputRangeResolution {
  return {
    kind: "unsatisfiable",
    reason,
    totalBytes,
    contentRange: `bytes */${totalBytes}`,
  };
}
