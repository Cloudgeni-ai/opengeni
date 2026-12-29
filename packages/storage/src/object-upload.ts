/**
 * Uploads of any size within what the storage backend itself accepts.
 *
 * A backend limits one request, not one object: S3 accepts at most 5 GB in a
 * single PUT but 5 TiB per object in up to 10,000 parts, and Azure Blob takes
 * about 5000 MiB per Put Blob but up to 50,000 blocks of 4000 MiB per blob.
 * GCS takes a whole 5 TiB object in one signed PUT. An upload plan is either
 * one signed PUT or a list of signed part PUTs; the server completes a part
 * upload from what the backend itself recorded, so a client only uploads
 * bytes and never reports ETags or block ids back.
 */

/** S3 and S3-compatible stores: the largest object, part limits. */
export const S3_MAX_OBJECT_BYTES = 5 * 1024 ** 4;
export const S3_MAX_SINGLE_PUT_BYTES = 5 * 1024 ** 3;
export const S3_MIN_PART_BYTES = 5 * 1024 ** 2;
export const S3_MAX_PART_BYTES = 5 * 1024 ** 3;
export const S3_MAX_PARTS = 10_000;
/** Azure block blobs (service version 2019-12-12 and later). */
export const AZURE_MAX_SINGLE_PUT_BYTES = 5000 * 1024 ** 2;
export const AZURE_MAX_BLOCK_BYTES = 4000 * 1024 ** 2;
export const AZURE_MAX_BLOCKS = 50_000;
export const AZURE_MAX_OBJECT_BYTES = AZURE_MAX_BLOCK_BYTES * AZURE_MAX_BLOCKS;
/** Google Cloud Storage: one object, also in a single request. */
export const GCS_MAX_OBJECT_BYTES = 5 * 1024 ** 4;

/** Above this size a client that can upload parts gets a part plan. Parts can
 * be retried one at a time, which a single long PUT cannot. */
export const DEFAULT_MULTIPART_THRESHOLD_BYTES = 1024 ** 3;
/** The size of one part unless the object needs larger parts. */
export const DEFAULT_MULTIPART_PART_BYTES = 64 * 1024 ** 2;
/** Parts get larger rather than a plan carrying more signed URLs than this.
 * A server-side stream signs nothing and uses the backend's own part limit. */
export const TARGET_MAX_SIGNED_PARTS = 1_000;
/** The slowest transfer a signed upload is given time for: 256 KiB/s. */
const SLOWEST_UPLOAD_BYTES_PER_SECOND = 256 * 1024;
/** S3 SigV4, Azure user delegation SAS and GCS V4 URLs live at most a week. */
export const MAX_SIGNED_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

export type SignedObjectUploadPart = {
  /** 1-based. */
  partNumber: number;
  /** Where the part starts in the object. */
  offset: number;
  sizeBytes: number;
  url: string;
  requiredHeaders: Record<string, string>;
};

export type SignedObjectUpload =
  | {
      kind: "single";
      url: string;
      requiredHeaders: Record<string, string>;
      expiresAt: Date;
    }
  | {
      kind: "multipart";
      /** The backend's id of the part upload (an S3 UploadId); null where
       * the backend has none (Azure blocks belong to the blob). */
      partUploadId: string | null;
      partSizeBytes: number;
      parts: SignedObjectUploadPart[];
      expiresAt: Date;
    };

/**
 * What an upload row keeps of its plan, so completing or discarding the upload
 * makes only the calls that plan needs: none for one PUT, and for parts the
 * backend's part upload itself, never a listing of the bucket.
 */
export type ObjectUploadRecord =
  | { kind: "single" }
  | { kind: "parts"; partUploadId: string | null };

export function objectUploadRecord(upload: SignedObjectUpload): ObjectUploadRecord {
  return upload.kind === "single"
    ? { kind: "single" }
    : { kind: "parts", partUploadId: upload.partUploadId };
}

/** The JSON form of a signed upload that an uploader (a browser controller,
 * a sandbox) receives: one PUT, or ordered parts covering the object. */
export type SignedObjectUploadTarget =
  | { url: string; requiredHeaders: Record<string, string>; expiresAt: string }
  | { parts: SignedObjectUploadPart[]; expiresAt: string };

export function signedUploadTarget(upload: SignedObjectUpload): SignedObjectUploadTarget {
  return upload.kind === "single"
    ? {
        url: upload.url,
        requiredHeaders: upload.requiredHeaders,
        expiresAt: upload.expiresAt.toISOString(),
      }
    : { parts: upload.parts, expiresAt: upload.expiresAt.toISOString() };
}

export type CreateObjectUploadArgs = {
  key: string;
  contentType: string;
  sha256?: string | null;
  sizeBytes: number;
  expiresInSeconds?: number;
  audience?: "public" | "sandbox";
  /** The uploader can send signed parts. Without it the plan is one PUT, and
   * an object larger than the backend's single PUT is refused. */
  allowMultipart?: boolean;
  /** Have the backend itself check a single PUT against `sha256`, where it can
   * (S3). The uploader must send every one of `requiredHeaders`. */
  verifySha256?: boolean;
  /** At most this many signed parts, with larger parts when needed. */
  maxSignedParts?: number;
  /** The plan this key already has. Planning parts again reuses its part
   * upload when the backend still has it, and signs every part again; a part
   * uploaded again replaces the earlier copy. */
  resume?: ObjectUploadRecord | null;
};

export type CompleteObjectUploadArgs = {
  key: string;
  contentType: string;
  sha256?: string | null;
  sizeBytes: number;
  /** The part upload to join (an S3 UploadId); null where the backend has none. */
  partUploadId: string | null;
};

/** The object's parts are not all there, or not as planned. Nothing was
 * completed; the uploader can send the missing parts and complete again. */
export class ObjectUploadIncompleteError extends Error {
  readonly name = "ObjectUploadIncompleteError";

  constructor(
    readonly objectKey: string,
    /** What is missing, for example "3 of 81 parts were uploaded". */
    readonly reason: string,
  ) {
    // The key stays a field: messages can reach people, storage paths should not.
    super(`the file upload is incomplete: ${reason}`);
  }
}

/** An object is larger than its backend accepts at all. */
export class ObjectTooLargeError extends Error {
  readonly name = "ObjectTooLargeError";

  constructor(
    readonly sizeBytes: number,
    readonly maxBytes: number,
    readonly reason: "backend_object_limit" | "single_put_limit",
  ) {
    super(
      reason === "backend_object_limit"
        ? `the object is ${sizeBytes} bytes; the storage backend accepts at most ${maxBytes} bytes per object`
        : `the object is ${sizeBytes} bytes; one PUT to the storage backend accepts at most ${maxBytes} bytes, and this uploader cannot send parts`,
    );
  }
}

export type MultipartLimits = {
  minPartBytes: number;
  maxPartBytes: number;
  maxParts: number;
};

export const S3_MULTIPART_LIMITS: MultipartLimits = {
  minPartBytes: S3_MIN_PART_BYTES,
  maxPartBytes: S3_MAX_PART_BYTES,
  maxParts: S3_MAX_PARTS,
};

export const AZURE_MULTIPART_LIMITS: MultipartLimits = {
  minPartBytes: 1,
  maxPartBytes: AZURE_MAX_BLOCK_BYTES,
  maxParts: AZURE_MAX_BLOCKS,
};

export type MultipartPlan = {
  partSizeBytes: number;
  parts: { partNumber: number; offset: number; sizeBytes: number }[];
};

/** Split an object into equal parts (the last may be smaller): the preferred
 * part size, or larger so the plan stays within `targetMaxParts` (a thousand
 * signed parts by default), and always within the backend's own part limits. */
export function planMultipartUpload(
  sizeBytes: number,
  limits: MultipartLimits,
  preferredPartBytes = DEFAULT_MULTIPART_PART_BYTES,
  targetMaxParts = TARGET_MAX_SIGNED_PARTS,
): MultipartPlan {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
    throw new RangeError("a multipart upload needs a positive byte size");
  }
  let partSizeBytes = Math.max(preferredPartBytes, limits.minPartBytes);
  const spread = Math.ceil(sizeBytes / Math.min(targetMaxParts, limits.maxParts));
  if (spread > partSizeBytes) partSizeBytes = Math.ceil(spread / 1024 ** 2) * 1024 ** 2;
  partSizeBytes = Math.min(partSizeBytes, limits.maxPartBytes);
  const count = Math.ceil(sizeBytes / partSizeBytes);
  if (count > limits.maxParts) {
    throw new ObjectTooLargeError(
      sizeBytes,
      limits.maxPartBytes * limits.maxParts,
      "backend_object_limit",
    );
  }
  const parts = Array.from({ length: count }, (_, index) => {
    const offset = index * partSizeBytes;
    return {
      partNumber: index + 1,
      offset,
      sizeBytes: Math.min(partSizeBytes, sizeBytes - offset),
    };
  });
  return { partSizeBytes, parts };
}

/** Check parts a backend recorded against one object of `sizeBytes`: numbered
 * 1..n without gaps, every part but the last of one size, summing exactly. */
export function recordedPartsMatch(
  parts: readonly { partNumber: number; sizeBytes: number }[],
  sizeBytes: number,
): { ok: true } | { ok: false; reason: string } {
  if (parts.length === 0) return { ok: false, reason: "no parts were uploaded" };
  const sorted = [...parts].sort((left, right) => left.partNumber - right.partNumber);
  const partSize = sorted[0]!.sizeBytes;
  let total = 0;
  for (const [index, part] of sorted.entries()) {
    if (part.partNumber !== index + 1) {
      return { ok: false, reason: `part ${index + 1} is missing` };
    }
    const last = index === sorted.length - 1;
    if (!last && part.sizeBytes !== partSize) {
      return { ok: false, reason: `part ${part.partNumber} has an unexpected size` };
    }
    if (last && (part.sizeBytes < 1 || part.sizeBytes > partSize)) {
      return { ok: false, reason: `part ${part.partNumber} has an unexpected size` };
    }
    total += part.sizeBytes;
  }
  if (total < sizeBytes) {
    const expectedParts = Math.ceil(sizeBytes / partSize);
    return {
      ok: false,
      reason: `${sorted.length} of ${expectedParts} parts were uploaded`,
    };
  }
  if (total !== sizeBytes) return { ok: false, reason: "the parts hold more bytes than the file" };
  return { ok: true };
}

/** How long a signed upload stays valid: the caller's minimum plus the time
 * the object takes at 256 KiB/s, at most a week (the longest any backend signs
 * for). A backend checks the expiry when a request starts, so this only needs
 * to cover the start of the last part. */
export function signedUploadTtlSeconds(sizeBytes: number, minimumSeconds: number): number {
  const transferSeconds = Math.ceil(Math.max(0, sizeBytes) / SLOWEST_UPLOAD_BYTES_PER_SECOND);
  return Math.min(
    MAX_SIGNED_URL_TTL_SECONDS,
    Math.max(minimumSeconds, minimumSeconds + transferSeconds),
  );
}

/** Azure block ids must all have one length within a blob. */
export function azureBlockId(partNumber: number): string {
  return Buffer.from(`opengeni-part-${String(partNumber).padStart(6, "0")}`).toString("base64");
}

export function azureBlockPartNumber(blockId: string): number | null {
  const decoded = Buffer.from(blockId, "base64").toString("utf8");
  const match = /^opengeni-part-([0-9]{6})$/u.exec(decoded);
  return match ? Number(match[1]) : null;
}
