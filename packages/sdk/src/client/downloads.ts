import { invalidApiResponseError } from "../read-retry";
import {
  parseRetainedGeneratedImageReference,
  parseRetainedWorkspaceFileReference,
} from "../retained-artifacts";
import {
  type FileDownloadUrlResponse,
  GENERATED_VIDEO_MAX_BYTES,
  RETAINED_OUTPUT_MAX_PAGE_BYTES,
  type RetainedArtifactReference,
  type VideoArtifactPlaybackSource,
} from "../types";
import type { FetchResponse } from "./options";

export function assertRetainedWorkspaceArtifactReceipt(
  workspaceId: string,
  artifact: RetainedArtifactReference,
): void {
  if (
    !parseRetainedGeneratedImageReference(artifact, workspaceId) &&
    !parseRetainedWorkspaceFileReference(artifact, workspaceId)
  ) {
    throw invalidApiResponseError("retained workspace artifact receipt is invalid");
  }
}

export function assertSafeArtifactDownloadUrl(value: FileDownloadUrlResponse): void {
  if (
    !value ||
    typeof value.url !== "string" ||
    typeof value.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(value.expiresAt))
  ) {
    throw invalidApiResponseError("retained artifact download URL is invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(value.url);
  } catch {
    throw invalidApiResponseError("retained artifact download URL is invalid");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw invalidApiResponseError("retained artifact download URL is unsafe");
  }
}

export function assertSafeVideoArtifactPlaybackSource(
  value: VideoArtifactPlaybackSource,
  expectedArtifactId: string,
): void {
  if (
    !value ||
    value.schemaVersion !== 1 ||
    value.artifactId !== expectedArtifactId ||
    value.contentType !== "video/mp4" ||
    value.acceptRanges !== "bytes" ||
    !Number.isSafeInteger(value.sizeBytes) ||
    value.sizeBytes <= 0 ||
    value.sizeBytes > GENERATED_VIDEO_MAX_BYTES ||
    !/^[0-9a-f]{64}$/.test(value.sha256)
  ) {
    throw invalidApiResponseError("generated-video playback source is invalid");
  }
  assertSafeArtifactDownloadUrl({ url: value.url, expiresAt: value.expiresAt });
}

export function parseBoundedContentLength(value: string | null): number | null {
  if (value === null) return null;
  if (!/^\d+$/.test(value)) {
    throw invalidApiResponseError("invalid retained artifact content-length");
  }
  const length = Number(value);
  if (!Number.isSafeInteger(length) || length > RETAINED_OUTPUT_MAX_PAGE_BYTES) {
    throw invalidApiResponseError("retained artifact response exceeds the SDK byte limit");
  }
  return length;
}

export async function readBoundedResponseBytes(
  response: FetchResponse,
  maxBytes: number,
  expectedBytes: number | null,
): Promise<Uint8Array> {
  if (!response.body) {
    if (expectedBytes !== null && expectedBytes !== 0) {
      throw invalidApiResponseError("retained artifact response length mismatch");
    }
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader
          .cancel("retained artifact response exceeded the SDK byte limit")
          .catch(() => undefined);
        throw invalidApiResponseError("retained artifact response exceeds the SDK byte limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (expectedBytes !== null && totalBytes !== expectedBytes) {
    throw invalidApiResponseError("retained artifact response length mismatch");
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
