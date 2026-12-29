import { MAX_SINGLE_PUT_SIZE_BYTES, UPLOAD_URL_TTL_SECONDS } from "./contract";
import {
  type CreateObjectUploadArgs,
  DEFAULT_MULTIPART_PART_BYTES,
  DEFAULT_MULTIPART_THRESHOLD_BYTES,
  type MultipartLimits,
  type MultipartPlan,
  ObjectTooLargeError,
  type SignedObjectUpload,
  type SignedObjectUploadPart,
  planMultipartUpload,
  signedUploadTtlSeconds,
} from "./object-upload";

/** Tuning for uploads in parts. Defaults suit production; tests lower them to
 * exercise parts without moving gigabytes. */
export type ObjectStorageOptions = {
  /** Above this size an uploader that can send parts gets a part plan.
   * Capped at the backend's single PUT. */
  multipartThresholdBytes?: number;
  /** Above this size a server-side stream to S3-compatible storage is sent in
   * parts. Defaults to, and is capped at, the most one PUT carries: one
   * streamed PUT is faster and holds less memory than parts. */
  streamMultipartThresholdBytes?: number;
  /** The preferred part size, raised to the backend's minimum when smaller. */
  multipartPartSizeBytes?: number;
};

export type ResolvedMultipartOptions = {
  thresholdBytes: number;
  streamThresholdBytes: number;
  partBytes: number;
};

export function resolveMultipartOptions(options: ObjectStorageOptions): ResolvedMultipartOptions {
  const thresholdBytes = options.multipartThresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD_BYTES;
  const streamThresholdBytes = Math.min(
    options.streamMultipartThresholdBytes ?? MAX_SINGLE_PUT_SIZE_BYTES,
    MAX_SINGLE_PUT_SIZE_BYTES,
  );
  const partBytes = options.multipartPartSizeBytes ?? DEFAULT_MULTIPART_PART_BYTES;
  if (!Number.isSafeInteger(thresholdBytes) || thresholdBytes < 0) {
    throw new RangeError("multipart threshold is invalid");
  }
  if (!Number.isSafeInteger(streamThresholdBytes) || streamThresholdBytes < 0) {
    throw new RangeError("stream multipart threshold is invalid");
  }
  if (!Number.isSafeInteger(partBytes) || partBytes < 1) {
    throw new RangeError("multipart part size is invalid");
  }
  return { thresholdBytes, streamThresholdBytes, partBytes };
}

type UploadPlanBackend = {
  maxObjectBytes: number;
  maxSinglePutBytes: number;
  thresholdBytes: number;
  partBytes: number;
  limits: MultipartLimits | null;
  single: (expiresInSeconds: number) => Promise<{
    url: string;
    requiredHeaders: Record<string, string>;
  }>;
  parts?: (
    plan: MultipartPlan,
    expiresInSeconds: number,
  ) => Promise<{ partUploadId: string | null; parts: SignedObjectUploadPart[] }>;
};

export async function planObjectUpload(
  args: CreateObjectUploadArgs,
  backend: UploadPlanBackend,
): Promise<SignedObjectUpload> {
  if (!Number.isSafeInteger(args.sizeBytes) || args.sizeBytes < 0) {
    throw new RangeError("upload size is invalid");
  }
  if (args.sizeBytes > backend.maxObjectBytes) {
    throw new ObjectTooLargeError(args.sizeBytes, backend.maxObjectBytes, "backend_object_limit");
  }
  const expiresIn = signedUploadTtlSeconds(
    args.sizeBytes,
    args.expiresInSeconds ?? UPLOAD_URL_TTL_SECONDS,
  );
  const expiresAt = new Date(Date.now() + expiresIn * 1000);
  const parts =
    args.allowMultipart === true &&
    backend.parts &&
    backend.limits &&
    args.sizeBytes > Math.min(backend.thresholdBytes, backend.maxSinglePutBytes);
  if (!parts) {
    if (args.sizeBytes > backend.maxSinglePutBytes) {
      throw new ObjectTooLargeError(args.sizeBytes, backend.maxSinglePutBytes, "single_put_limit");
    }
    return { kind: "single", ...(await backend.single(expiresIn)), expiresAt };
  }
  const plan = planMultipartUpload(
    args.sizeBytes,
    backend.limits!,
    backend.partBytes,
    args.maxSignedParts,
  );
  const signed = await backend.parts!(plan, expiresIn);
  return {
    kind: "multipart",
    partUploadId: signed.partUploadId,
    partSizeBytes: plan.partSizeBytes,
    parts: signed.parts,
    expiresAt,
  };
}

/**
 * Cut a stream into parts of `partBytes` (the last may be shorter), filling two
 * buffers in turn. The caller must be done with a part before it asks for the
 * part after next: it may send one part while the next one fills.
 */
export async function* fixedSizeParts(
  chunks: AsyncIterable<Uint8Array>,
  partBytes: number,
  totalBytes: number,
): AsyncGenerator<Buffer> {
  const size = Math.min(partBytes, totalBytes);
  const buffers = [Buffer.allocUnsafe(size), size < totalBytes ? Buffer.allocUnsafe(size) : null];
  let turn = 0;
  let buffer = buffers[0]!;
  let filled = 0;
  let seen = 0;
  for await (const chunk of chunks) {
    seen += chunk.byteLength;
    if (seen > totalBytes) throw new Error("the upload stream exceeded its declared length");
    let offset = 0;
    while (offset < chunk.byteLength) {
      const take = Math.min(buffer.byteLength - filled, chunk.byteLength - offset);
      buffer.set(chunk.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === buffer.byteLength) {
        yield buffer;
        turn = 1 - turn;
        buffer = buffers[turn] ?? buffers[0]!;
        filled = 0;
      }
    }
  }
  if (filled > 0) yield buffer.subarray(0, filled);
}
