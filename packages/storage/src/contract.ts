import type { FileAsset } from "@opengeni/contracts";
import type {
  CompleteObjectUploadArgs,
  CreateObjectUploadArgs,
  SignedObjectUpload,
} from "./object-upload";

/** The most one S3 PUT accepts. {@link ObjectStorage.maxSinglePutSizeBytes}
 * is each backend's own value; uploads beyond it use parts. */
export const MAX_SINGLE_PUT_SIZE_BYTES = 5_000_000_000;

export const UPLOAD_URL_TTL_SECONDS = 15 * 60;

export const DOWNLOAD_URL_TTL_SECONDS = 5 * 60;

export type ObjectHead = {
  ContentLength?: number;
  ContentType?: string;
  Metadata?: Record<string, string>;
  /** Opaque provider generation/etag used only for conditional internal reads. */
  VersionToken?: string;
};

/** One object of a listing page. */
export type ListedObject = {
  key: string;
  bytes: number;
  /** When the provider last wrote the object (S3 LastModified, Azure
   * Last-Modified, GCS updated). */
  lastModified: Date;
};

/** One page of a prefix listing. `nextContinuationToken` is absent on the
 * last page. */
export type ObjectListingPage = {
  objects: ListedObject[];
  nextContinuationToken?: string;
};

/** The most keys a listing page asks for (S3's own ceiling). */
export const OBJECT_LISTING_MAX_PAGE_SIZE = 1000;

export type ObjectStorage = {
  bucket: string;
  backend: "s3-compatible" | "aws-s3" | "azure-blob" | "gcs";
  /** The most one signed PUT ({@link ObjectStorage.createPutUrl}) accepts. */
  maxSinglePutSizeBytes: number;
  /** The largest object the backend stores at all. Uploads up to this size
   * go through {@link ObjectStorage.createUpload}. Absent on minimal test
   * doubles; see {@link objectStorageMaxObjectBytes}. */
  maxObjectSizeBytes?: number;
  /**
   * Plan an upload of `sizeBytes`: one signed PUT, or (for an uploader that
   * can send parts and an object above the multipart threshold) signed part
   * PUTs that {@link ObjectStorage.completeUpload} then joins into the
   * object. See `object-upload.ts`.
   */
  createUpload?: (args: CreateObjectUploadArgs) => Promise<SignedObjectUpload>;
  /**
   * Make an object uploaded in parts visible: join the parts the backend
   * recorded for the part upload, or throw {@link ObjectUploadIncompleteError}
   * when any is missing. A part upload joined earlier is a no-op when its
   * object stands; the caller still checks the object itself. Never called
   * for a single PUT (see {@link completeObjectUpload}).
   */
  completeUpload?: (args: CompleteObjectUploadArgs) => Promise<void>;
  /** Discard the parts of one unfinished part upload of `key`. Idempotent. */
  abortUpload?: (key: string, partUploadId: string | null) => Promise<void>;
  createPutUrl: (args: {
    key: string;
    contentType: string;
    sha256?: string | null;
    /** See {@link CreateObjectUploadArgs.verifySha256}. */
    verifySha256?: boolean;
    expiresInSeconds?: number;
    /** Select the network endpoint embedded in the signed URL. */
    audience?: "public" | "sandbox";
  }) => Promise<{ url: string; requiredHeaders: Record<string, string>; expiresAt: Date }>;
  createGetUrl: (args: {
    key: string;
    expiresInSeconds?: number;
    /** Select the network endpoint embedded in the signed URL. */
    audience?: "public" | "sandbox";
    /**
     * Signed `Content-Disposition` override for the response (S3
     * `response-content-disposition`, Azure `rscd`, GCS
     * `response-content-disposition`). An `attachment` value makes a browser
     * that opens the URL download the object instead of rendering it with its
     * stored content type. Omitted, the object's stored headers apply.
     */
    responseContentDisposition?: string;
  }) => Promise<{ url: string; expiresAt: Date }>;
  headFile: (file: FileAsset) => Promise<ObjectHead>;
  /** Check provider existence without downloading object bytes. */
  fileExists: (file: FileAsset) => Promise<boolean>;
  getFileBytes: (file: FileAsset) => Promise<Uint8Array>;
  /**
   * Fetch exactly one inclusive byte range without materializing the complete
   * object. Returns null when the provider reports that the object is missing.
   */
  getFileRange: (
    file: FileAsset,
    range: { start: number; end: number },
  ) => Promise<Uint8Array | null>;
  /**
   * Fetch an object by raw storage key (not a tracked FileAsset). Returns null on
   * 404/missing. S3 and Azure throw ObjectBodyIncompleteError when the object was
   * found but its body failed or ended short.
   */
  getObjectBytes: (key: string) => Promise<{ bytes: Uint8Array; contentType?: string } | null>;
  /** Provider-versioned raw-key primitives used by bounded immutable adapters. */
  headObject?: (key: string) => Promise<ObjectHead | null>;
  getObjectRange?: (args: {
    key: string;
    start: number;
    endInclusive: number;
    expectedVersionToken: string;
  }) => Promise<{ bytes: Uint8Array; versionToken: string } | null>;
  /**
   * SERVER-SIDE authenticated direct PUT (no presign + browser fetch). For an
   * in-process upload from a trusted holder of the storage credentials (e.g. the
   * worker writing a recording), this sends the bytes straight to the storage
   * backend over the configured endpoint with the in-process SDK client — bypassing
   * the presigned-URL round-trip, which on split public/internal topologies (a
   * public `objectStorageEndpoint` with no in-cluster route) would otherwise 401.
   * Browser uploads keep using `createPutUrl`; this is the trusted-server twin.
   * Repeating a PUT for the same deterministic key and verified sha256 is
   * permitted: storage backends converge to the same bytes, while the database
   * completion fence remains the source of truth.
   */
  putObject: (args: {
    key: string;
    contentType: string;
    body: Uint8Array;
    sha256?: string | null;
  }) => Promise<void>;
  /**
   * Unconditional authenticated upload from a bounded byte stream. May overwrite
   * an existing key; this is NOT an atomic create-only operation. Callers needing
   * write isolation must supply a fresh unique key and verify stored content.
   */
  putObjectStream?: (args: {
    key: string;
    contentType: string;
    chunks: AsyncIterable<Uint8Array>;
    byteSize: number;
    sha256?: string;
    signal?: AbortSignal;
  }) => Promise<void>;
  /** Atomic create-only raw PUT. Returns false when the key already exists. */
  putObjectIfAbsent?: (args: {
    key: string;
    contentType: string;
    body: Uint8Array;
    sha256: string;
  }) => Promise<boolean>;
  /**
   * Atomic create-only raw upload from a bounded asynchronous byte stream.
   * Providers may buffer a small fixed number of chunks, never the whole body.
   */
  putObjectStreamIfAbsent?: (args: {
    key: string;
    contentType: string;
    chunks: AsyncIterable<Uint8Array>;
    byteSize: number;
    sha256?: string;
    signal?: AbortSignal;
  }) => Promise<boolean>;
  /**
   * SERVER-SIDE authenticated delete of a single object by raw storage key.
   * Idempotent: a missing key is a no-op (S3/GCS/Azure delete-by-key does not
   * 404 on absent objects, or the 404 is swallowed). Used by the Workbench v2
   * capture GC (keep the latest 10) to reap after-image blobs that no
   * surviving revision references. Best-effort at the call site — a failed
   * delete leaves an orphan blob, never corrupts a live capture.
   */
  deleteObject: (key: string) => Promise<void>;
  /**
   * SERVER-SIDE listing of one page of raw keys under a prefix, in the
   * provider's key order, with each object's size and last-modified time.
   * Pass the previous page's `nextContinuationToken` to continue. An object
   * the provider reports without a usable size or time is left out. Optional:
   * a caller without it must treat the listing as unsupported.
   */
  listObjects?: (args: {
    prefix: string;
    continuationToken?: string;
    pageSize?: number;
  }) => Promise<ObjectListingPage>;
};
