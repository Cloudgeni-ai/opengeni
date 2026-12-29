/** Mirrors the closed, provider-neutral retained-output contract. */
export const RETAINED_OUTPUT_DEFAULT_PAGE_BYTES = 256 * 1024;

export const RETAINED_OUTPUT_MAX_PAGE_BYTES = 1024 * 1024;

export const COMPUTER_SCREENSHOT_MAX_BYTES = 32 * 1024 * 1024;

export const GENERATED_IMAGE_MAX_BYTES = 64 * 1024 * 1024;

export const GENERATED_VIDEO_MAX_BYTES = 512 * 1024 * 1024;

export type RetainedOutputKind =
  | "tool_result"
  | "assistant_completion"
  | "internal_update"
  | "event_media"
  | "computer_screenshot"
  | "browser_screenshot"
  | "recording_audio"
  | "recording_frame"
  | "generated_image"
  | "generated_video"
  | "file";

export type RetainedOutputUnavailableReason =
  | "not_retained"
  | "pending"
  | "failed"
  | "expired"
  | "deleted"
  | "missing_storage"
  | "storage_write_failed"
  | "quota_exceeded"
  | "invalid_content"
  | "oversized"
  | "unsupported"
  /** The file exists but is Only me for someone else. */
  | "private";

export type RetainedArtifactReference = {
  available: true;
  artifactId: string;
  kind: RetainedOutputKind;
  contentType: string;
  originalBytes: number;
  sha256: string;
  retainedAt: string;
  dimensions?: { width: number; height: number } | undefined;
  retention:
    | { policy: "workspace_file"; expiresAt: null }
    | { policy: "session_screenshot"; expiresAt: string }
    /**
     * Kept with its chat (recording excerpts): until the chat is deleted, or
     * until `expiresAt` when the workspace keeps recording audio for N days.
     */
    | { policy: "session_media"; expiresAt: string | null };
  retrieval: {
    method: "GET";
    path: string;
    acceptRanges: "bytes";
    maxRangeBytes: number;
  };
};

export type RetainedArtifactUnavailable = {
  available: false;
  artifactId: string;
  reason: RetainedOutputUnavailableReason;
};

export type RetainedArtifactMetadata = RetainedArtifactReference | RetainedArtifactUnavailable;

export type RetainedArtifactContentOptions = {
  /** One RFC-style bytes range, for example `bytes=1048576-2097151`. */
  range?: string | undefined;
  signal?: AbortSignal | undefined;
};

export type RetainedArtifactContent = {
  bytes: Uint8Array;
  status: 200 | 206;
  contentType: string;
  contentLength: number;
  contentRange: string | null;
  acceptRanges: "bytes";
};

export type RetainedArtifactDownloadOptions = {
  signal?: AbortSignal | undefined;
  /** Retry transient range failures; bounded to 0..3, default 2. */
  maxRetries?: number | undefined;
};

export type RetainedScreenshotDownloadOptions = RetainedArtifactDownloadOptions;

export type RetainedScreenshotDownload = {
  metadata: RetainedArtifactMetadata;
  /** Null when metadata truth says the screenshot is unavailable. */
  bytes: Uint8Array | null;
};

export type RetainedArtifactDownload = {
  artifact: RetainedArtifactReference;
  bytes: Uint8Array;
};
