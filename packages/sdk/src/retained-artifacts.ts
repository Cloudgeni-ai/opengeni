import type {
  GeneratedImageReceipt,
  GeneratedVideoReceipt,
  MediaGenerationResult,
  RetainedArtifactReference,
  SandboxFileArtifactReceipt,
} from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const ISO_DATETIME_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const WORKSPACE_PATH = /^\/v1\/workspaces\/([0-9a-f-]+)\/artifacts\/([0-9a-f-]+)\/content$/;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
const MAX_DIMENSION = 16_384;
const MAX_PIXELS = 67_108_864;
const MAX_RANGE_BYTES = 1024 * 1024;
/** The largest object any supported storage backend stores. */
const MAX_SANDBOX_FILE_BYTES = 4000 * 1024 ** 2 * 50_000;

/** Zero-dependency validation for a permanent generic workspace-file receipt. */
export function parseRetainedWorkspaceFileReference(
  value: unknown,
  expectedWorkspaceId?: string,
): RetainedArtifactReference | null {
  if (!recordWithKeys(value, WORKSPACE_FILE_REFERENCE_KEYS)) return null;
  const artifact = value as Record<string, unknown>;
  if (
    artifact.available !== true ||
    artifact.kind !== "file" ||
    typeof artifact.artifactId !== "string" ||
    !UUID.test(artifact.artifactId) ||
    typeof artifact.contentType !== "string" ||
    !/^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/.test(
      artifact.contentType,
    ) ||
    !safeIntegerBetween(artifact.originalBytes, 1, MAX_SANDBOX_FILE_BYTES) ||
    typeof artifact.sha256 !== "string" ||
    !SHA256.test(artifact.sha256) ||
    typeof artifact.retainedAt !== "string" ||
    artifact.retainedAt.length > 64 ||
    !ISO_DATETIME_WITH_OFFSET.test(artifact.retainedAt) ||
    !Number.isFinite(Date.parse(artifact.retainedAt)) ||
    !recordWithKeys(artifact.retention, RETENTION_KEYS) ||
    !recordWithKeys(artifact.retrieval, RETRIEVAL_KEYS)
  ) {
    return null;
  }
  const retention = artifact.retention as Record<string, unknown>;
  if (retention.policy !== "workspace_file" || retention.expiresAt !== null) return null;
  const retrieval = artifact.retrieval as Record<string, unknown>;
  if (
    retrieval.method !== "GET" ||
    retrieval.acceptRanges !== "bytes" ||
    retrieval.maxRangeBytes !== MAX_RANGE_BYTES ||
    typeof retrieval.path !== "string" ||
    retrieval.path.length > 256
  ) {
    return null;
  }
  const match = WORKSPACE_PATH.exec(retrieval.path);
  if (
    !match ||
    !UUID.test(match[1] ?? "") ||
    match[2] !== artifact.artifactId ||
    (expectedWorkspaceId !== undefined && match[1] !== expectedWorkspaceId)
  ) {
    return null;
  }
  return value as RetainedArtifactReference;
}

/** Parse the closed result returned by sandbox_file_publish and the session API. */
export function parseSandboxFileArtifactReceipt(
  value: unknown,
  expectedWorkspaceId?: string,
): SandboxFileArtifactReceipt | null {
  if (typeof value === "string" && value.length <= 8_192) {
    try {
      return parseSandboxFileArtifactReceipt(JSON.parse(value), expectedWorkspaceId);
    } catch {
      return null;
    }
  }
  if (
    !recordWithKeys(value, SANDBOX_FILE_RECEIPT_KEYS) &&
    !recordWithKeys(value, SANDBOX_FILE_RECEIPT_WITH_ACCESS_KEYS)
  )
    return null;
  if (value.access !== undefined && !isFileAccess(value.access)) return null;
  const artifact = parseRetainedWorkspaceFileReference(value.artifact, expectedWorkspaceId);
  const pathSegments = typeof value.sandboxPath === "string" ? value.sandboxPath.split("/") : [];
  if (
    value.type !== "sandbox_file" ||
    typeof value.sandboxPath !== "string" ||
    !value.sandboxPath.startsWith("/workspace/") ||
    value.sandboxPath.length > 4_096 ||
    value.sandboxPath.includes("\0") ||
    pathSegments.some(
      (segment, index) => index > 1 && (!segment || segment === "." || segment === ".."),
    ) ||
    typeof value.filename !== "string" ||
    value.filename.length < 1 ||
    value.filename.length > 1_024 ||
    pathSegments.at(-1) !== value.filename ||
    !artifact
  ) {
    return null;
  }
  return value as SandboxFileArtifactReceipt;
}

/** Zero-dependency validation for the SDK's permanent generated-image wire receipt. */
export function parseRetainedGeneratedImageReference(
  value: unknown,
  expectedWorkspaceId?: string,
): RetainedArtifactReference | null {
  if (!recordWithKeys(value, GENERATED_IMAGE_REFERENCE_KEYS)) return null;
  const artifact = value as Record<string, unknown>;
  if (
    artifact.available !== true ||
    artifact.kind !== "generated_image" ||
    typeof artifact.artifactId !== "string" ||
    !UUID.test(artifact.artifactId) ||
    !["image/png", "image/jpeg", "image/webp"].includes(String(artifact.contentType)) ||
    !safeIntegerBetween(artifact.originalBytes, 1, MAX_BYTES) ||
    typeof artifact.sha256 !== "string" ||
    !SHA256.test(artifact.sha256) ||
    typeof artifact.retainedAt !== "string" ||
    artifact.retainedAt.length > 64 ||
    !ISO_DATETIME_WITH_OFFSET.test(artifact.retainedAt) ||
    !Number.isFinite(Date.parse(artifact.retainedAt)) ||
    !recordWithKeys(artifact.dimensions, DIMENSION_KEYS) ||
    !recordWithKeys(artifact.retention, RETENTION_KEYS) ||
    !recordWithKeys(artifact.retrieval, RETRIEVAL_KEYS)
  ) {
    return null;
  }
  const dimensions = artifact.dimensions as Record<string, unknown>;
  if (
    !safeIntegerBetween(dimensions.width, 1, MAX_DIMENSION) ||
    !safeIntegerBetween(dimensions.height, 1, MAX_DIMENSION) ||
    Number(dimensions.width) * Number(dimensions.height) > MAX_PIXELS
  ) {
    return null;
  }
  const retention = artifact.retention as Record<string, unknown>;
  if (retention.policy !== "workspace_file" || retention.expiresAt !== null) return null;
  const retrieval = artifact.retrieval as Record<string, unknown>;
  if (
    retrieval.method !== "GET" ||
    retrieval.acceptRanges !== "bytes" ||
    retrieval.maxRangeBytes !== MAX_RANGE_BYTES ||
    typeof retrieval.path !== "string" ||
    retrieval.path.length > 256
  ) {
    return null;
  }
  const match = WORKSPACE_PATH.exec(retrieval.path);
  if (
    !match ||
    !UUID.test(match[1] ?? "") ||
    match[2] !== artifact.artifactId ||
    (expectedWorkspaceId !== undefined && match[1] !== expectedWorkspaceId)
  ) {
    return null;
  }
  return value as RetainedArtifactReference;
}

export function generatedImageSandboxPathMatches(
  artifact: RetainedArtifactReference,
  sandboxPath: unknown,
): sandboxPath is string {
  if (typeof sandboxPath !== "string") return false;
  const extension =
    artifact.contentType === "image/png"
      ? "png"
      : artifact.contentType === "image/jpeg"
        ? "jpg"
        : artifact.contentType === "image/webp"
          ? "webp"
          : null;
  return (
    extension !== null &&
    sandboxPath ===
      `/workspace/generated-images/generated-image-${artifact.artifactId}.${extension}`
  );
}

/** Parse the complete closed generated-image tool result. */
export function parseGeneratedImageReceipt(
  value: unknown,
  expectedWorkspaceId?: string,
): GeneratedImageReceipt | null {
  if (typeof value === "string" && value.length <= 4_096) {
    try {
      return parseGeneratedImageReceipt(JSON.parse(value), expectedWorkspaceId);
    } catch {
      return null;
    }
  }
  if (
    !recordWithKeys(value, GENERATED_IMAGE_RECEIPT_KEYS) &&
    !recordWithKeys(value, GENERATED_IMAGE_RECEIPT_WITH_NOTICE_KEYS)
  ) {
    return null;
  }
  if (value.type !== "generated_image") return null;
  const artifact = parseRetainedGeneratedImageReference(value.artifact, expectedWorkspaceId);
  if (!artifact || !generatedImageSandboxPathMatches(artifact, value.sandboxPath)) return null;
  const receipt = { type: "generated_image" as const, artifact, sandboxPath: value.sandboxPath };
  if (!("notice" in value)) return receipt;
  const { notice } = value;
  if (typeof notice !== "string" || notice.length < 1 || notice.length > 512) return null;
  return { ...receipt, notice };
}

/** Zero-dependency validation for a permanent generated-video reference. */
export function parseRetainedGeneratedVideoReference(
  value: unknown,
  expectedWorkspaceId?: string,
): RetainedArtifactReference | null {
  if (!recordWithKeys(value, GENERATED_IMAGE_REFERENCE_KEYS)) return null;
  const artifact = value as Record<string, unknown>;
  if (
    artifact.available !== true ||
    artifact.kind !== "generated_video" ||
    typeof artifact.artifactId !== "string" ||
    !UUID.test(artifact.artifactId) ||
    artifact.contentType !== "video/mp4" ||
    !safeIntegerBetween(artifact.originalBytes, 1, MAX_VIDEO_BYTES) ||
    typeof artifact.sha256 !== "string" ||
    !SHA256.test(artifact.sha256) ||
    typeof artifact.retainedAt !== "string" ||
    artifact.retainedAt.length > 64 ||
    !ISO_DATETIME_WITH_OFFSET.test(artifact.retainedAt) ||
    !Number.isFinite(Date.parse(artifact.retainedAt)) ||
    !recordWithKeys(artifact.dimensions, DIMENSION_KEYS) ||
    !recordWithKeys(artifact.retention, RETENTION_KEYS) ||
    !recordWithKeys(artifact.retrieval, RETRIEVAL_KEYS)
  ) {
    return null;
  }
  const dimensions = artifact.dimensions as Record<string, unknown>;
  if (
    !safeIntegerBetween(dimensions.width, 1, 8_192) ||
    !safeIntegerBetween(dimensions.height, 1, 8_192)
  ) {
    return null;
  }
  const retention = artifact.retention as Record<string, unknown>;
  if (retention.policy !== "workspace_file" || retention.expiresAt !== null) return null;
  const retrieval = artifact.retrieval as Record<string, unknown>;
  if (
    retrieval.method !== "GET" ||
    retrieval.acceptRanges !== "bytes" ||
    retrieval.maxRangeBytes !== MAX_RANGE_BYTES ||
    typeof retrieval.path !== "string" ||
    retrieval.path.length > 256
  ) {
    return null;
  }
  const match = WORKSPACE_PATH.exec(retrieval.path);
  if (
    !match ||
    !UUID.test(match[1] ?? "") ||
    match[2] !== artifact.artifactId ||
    (expectedWorkspaceId !== undefined && match[1] !== expectedWorkspaceId)
  ) {
    return null;
  }
  return value as RetainedArtifactReference;
}

/** Parse the compact successful video result placed in model/timeline history. */
export function parseGeneratedVideoReceipt(
  value: unknown,
  expectedWorkspaceId?: string,
): GeneratedVideoReceipt | null {
  if (typeof value === "string" && value.length <= 8_192) {
    try {
      return parseGeneratedVideoReceipt(JSON.parse(value), expectedWorkspaceId);
    } catch {
      return null;
    }
  }
  if (!recordWithKeys(value, GENERATED_VIDEO_RECEIPT_KEYS)) return null;
  if (
    value.type !== "generated_video" ||
    value.schemaVersion !== 1 ||
    typeof value.operationId !== "string" ||
    !UUID.test(value.operationId) ||
    !recordWithKeys(value.video, GENERATED_VIDEO_FACT_KEYS)
  ) {
    return null;
  }
  const artifact = parseRetainedGeneratedVideoReference(value.artifact, expectedWorkspaceId);
  const video = value.video as Record<string, unknown>;
  if (
    !artifact ||
    typeof value.sandboxPath !== "string" ||
    value.sandboxPath !==
      `/workspace/generated-videos/generated-video-${artifact.artifactId}.mp4` ||
    typeof video.durationSeconds !== "number" ||
    !Number.isFinite(video.durationSeconds) ||
    video.durationSeconds <= 0 ||
    video.durationSeconds > 120 ||
    video.width !== artifact.dimensions?.width ||
    video.height !== artifact.dimensions?.height ||
    typeof video.fps !== "number" ||
    !Number.isFinite(video.fps) ||
    video.fps <= 0 ||
    video.fps > 120 ||
    typeof video.hasAudio !== "boolean" ||
    video.videoCodec !== "h264" ||
    (video.audioCodec !== null && video.audioCodec !== "aac")
  ) {
    return null;
  }
  return value as GeneratedVideoReceipt;
}

/** Parse one closed terminal envelope; failures never fabricate an artifact. */
export function parseMediaGenerationResult(
  value: unknown,
  expectedWorkspaceId?: string,
): MediaGenerationResult | null {
  if (typeof value === "string" && value.length <= 12_000) {
    try {
      return parseMediaGenerationResult(JSON.parse(value), expectedWorkspaceId);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  if (
    result.type !== "media_generation_result" ||
    result.schemaVersion !== 1 ||
    typeof result.operationId !== "string" ||
    !UUID.test(result.operationId)
  ) {
    return null;
  }
  if (result.status === "ready") {
    if (!recordWithKeys(result, MEDIA_RESULT_READY_KEYS)) return null;
    const receipt = parseGeneratedVideoReceipt(result.receipt, expectedWorkspaceId);
    if (!receipt || receipt.operationId !== result.operationId) return null;
    return value as MediaGenerationResult;
  }
  if (
    !["provider_failed", "retention_failed", "cancelled_before_submit", "outcome_unknown"].includes(
      String(result.status),
    ) ||
    !recordWithKeys(result, MEDIA_RESULT_FAILURE_KEYS) ||
    typeof result.boundedPublicReason !== "string" ||
    result.boundedPublicReason.length < 1 ||
    result.boundedPublicReason.length > 1_000
  ) {
    return null;
  }
  return value as MediaGenerationResult;
}

const GENERATED_IMAGE_REFERENCE_KEYS = new Set([
  "available",
  "artifactId",
  "kind",
  "contentType",
  "originalBytes",
  "sha256",
  "retainedAt",
  "dimensions",
  "retention",
  "retrieval",
]);
const WORKSPACE_FILE_REFERENCE_KEYS = new Set([
  "available",
  "artifactId",
  "kind",
  "contentType",
  "originalBytes",
  "sha256",
  "retainedAt",
  "retention",
  "retrieval",
]);
const DIMENSION_KEYS = new Set(["width", "height"]);
const RETENTION_KEYS = new Set(["policy", "expiresAt"]);
const RETRIEVAL_KEYS = new Set(["method", "path", "acceptRanges", "maxRangeBytes"]);
const GENERATED_IMAGE_RECEIPT_KEYS = new Set(["type", "artifact", "sandboxPath"]);
/** Receipts whose image could not be copied into the sandbox also say so. */
const GENERATED_IMAGE_RECEIPT_WITH_NOTICE_KEYS = new Set([
  ...GENERATED_IMAGE_RECEIPT_KEYS,
  "notice",
]);
const SANDBOX_FILE_RECEIPT_KEYS = new Set(["type", "sandboxPath", "filename", "artifact"]);
/** Receipts from servers where files have audiences also say who can open them. */
const SANDBOX_FILE_RECEIPT_WITH_ACCESS_KEYS = new Set([...SANDBOX_FILE_RECEIPT_KEYS, "access"]);
const FILE_ACCESS_KEYS = new Set(["visibility", "whoCanOpen"]);

function isFileAccess(value: unknown): boolean {
  return (
    recordWithKeys(value, FILE_ACCESS_KEYS) &&
    (value.visibility === "private" || value.visibility === "workspace") &&
    typeof value.whoCanOpen === "string" &&
    value.whoCanOpen.length >= 1 &&
    value.whoCanOpen.length <= 512
  );
}
const GENERATED_VIDEO_RECEIPT_KEYS = new Set([
  "type",
  "schemaVersion",
  "operationId",
  "artifact",
  "video",
  "sandboxPath",
]);
const GENERATED_VIDEO_FACT_KEYS = new Set([
  "durationSeconds",
  "width",
  "height",
  "fps",
  "hasAudio",
  "videoCodec",
  "audioCodec",
]);
const MEDIA_RESULT_READY_KEYS = new Set([
  "type",
  "schemaVersion",
  "status",
  "operationId",
  "receipt",
]);
const MEDIA_RESULT_FAILURE_KEYS = new Set([
  "type",
  "schemaVersion",
  "status",
  "operationId",
  "boundedPublicReason",
]);

function recordWithKeys(
  value: unknown,
  allowed: ReadonlySet<string>,
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === allowed.size &&
    Object.keys(value).every((key) => allowed.has(key))
  );
}

function safeIntegerBetween(value: unknown, min: number, max: number): boolean {
  return Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
}
