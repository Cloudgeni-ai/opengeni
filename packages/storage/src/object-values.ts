import { type FileAsset, RETAINED_OUTPUT_MAX_PAGE_BYTES } from "@opengeni/contracts";
import { OBJECT_LISTING_MAX_PAGE_SIZE, type ObjectHead } from "./contract";
import { ObjectBodyIncompleteError } from "./object-body-incomplete";

export const INTERNAL_STREAM_BUFFER_BYTES = 1024 * 1024;

export const INTERNAL_STREAM_CONCURRENCY = 2;

export function listingPageSize(pageSize: number | undefined): number {
  if (pageSize === undefined || !Number.isFinite(pageSize)) return OBJECT_LISTING_MAX_PAGE_SIZE;
  return Math.min(Math.max(Math.trunc(pageSize), 1), OBJECT_LISTING_MAX_PAGE_SIZE);
}

export function listedDate(value: unknown): Date | null {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}

/**
 * Read a found object's whole body. Failing mid-body or ending short of the
 * declared length is ObjectBodyIncompleteError; the store already answered.
 */
export async function completeObjectBody(
  objectKey: string,
  declaredBytes: number | undefined,
  read: () => Promise<Uint8Array>,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  try {
    bytes = await read();
  } catch (error) {
    throw new ObjectBodyIncompleteError(objectKey, { cause: error });
  }
  if (typeof declaredBytes === "number" && bytes.byteLength !== declaredBytes) {
    throw new ObjectBodyIncompleteError(objectKey, { receivedBytes: bytes.byteLength });
  }
  return bytes;
}

export function parseContentLength(value: string | number | undefined): number | undefined {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function stringMetadata(
  value: Record<string, string | number | boolean | null> | undefined,
): Record<string, string> | undefined {
  if (!value) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

export function assertFileByteRange(
  file: Pick<FileAsset, "sizeBytes" | "objectKey">,
  range: { start: number; end: number },
): number {
  if (
    !Number.isSafeInteger(range.start) ||
    !Number.isSafeInteger(range.end) ||
    range.start < 0 ||
    range.end < range.start ||
    range.end >= file.sizeBytes
  ) {
    throw new RangeError(`Invalid object byte range for ${file.objectKey}`);
  }
  const length = range.end - range.start + 1;
  if (length > RETAINED_OUTPUT_MAX_PAGE_BYTES) {
    throw new RangeError(
      `Object byte range exceeds ${RETAINED_OUTPUT_MAX_PAGE_BYTES} bytes for ${file.objectKey}`,
    );
  }
  return length;
}

export function assertRawObjectByteRange(key: string, start: number, endInclusive: number): number {
  if (
    typeof key !== "string" ||
    key.length < 1 ||
    key.length > 2048 ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(endInclusive) ||
    start < 0 ||
    endInclusive < start
  ) {
    throw new RangeError("Invalid raw object byte range");
  }
  const length = endInclusive - start + 1;
  if (length > RETAINED_OUTPUT_MAX_PAGE_BYTES) {
    throw new RangeError("Raw object byte range exceeds the bounded page limit");
  }
  return length;
}

export function exactRangeBytes(
  bytes: Uint8Array,
  objectKey: string,
  expectedBytes: number,
): Uint8Array {
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(
      `Object range length mismatch for ${objectKey}: expected ${expectedBytes}, received ${bytes.byteLength}`,
    );
  }
  return bytes;
}

export function objectHead(input: {
  contentLength?: number | undefined;
  contentType?: string | undefined;
  metadata?: Record<string, string> | undefined;
  versionToken?: string | undefined;
}): ObjectHead {
  return {
    ...(input.contentLength !== undefined ? { ContentLength: input.contentLength } : {}),
    ...(input.contentType !== undefined ? { ContentType: input.contentType } : {}),
    ...(input.metadata !== undefined ? { Metadata: input.metadata } : {}),
    ...(input.versionToken !== undefined ? { VersionToken: input.versionToken } : {}),
  };
}

export function bytesToDataUrl(bytes: Uint8Array, contentType: string): string {
  return `data:${contentType};base64,${Buffer.from(bytes).toString("base64")}`;
}
