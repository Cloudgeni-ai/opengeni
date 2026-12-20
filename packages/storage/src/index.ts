import type { ObjectStorageSettings } from "@opengeni/config";
import { RETAINED_OUTPUT_MAX_PAGE_BYTES, type FileAsset } from "@opengeni/contracts";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {
  StorageSharedKeyCredential,
  BlobDownloadResponseParsed,
  BlobGetPropertiesResponse,
  BlobSASSignatureValues,
  BlobServiceClient as AzureBlobServiceClient,
} from "@azure/storage-blob";
import type { GetObjectCommandOutput, S3ClientConfig } from "@aws-sdk/client-s3";
import type { GetSignedUrlConfig, StorageOptions } from "@google-cloud/storage";
import {
  azureBlobIdentityCredential,
  azureBlobTokenCredential,
  azureBlobTokenSource,
  createAzureUserDelegationKeySource,
} from "./azure-blob-identity";
import {
  AZURE_MAX_OBJECT_BYTES,
  AZURE_MAX_SINGLE_PUT_BYTES,
  AZURE_MULTIPART_LIMITS,
  azureBlockId,
  azureBlockPartNumber,
  type CompleteObjectUploadArgs,
  type CreateObjectUploadArgs,
  DEFAULT_MULTIPART_PART_BYTES,
  DEFAULT_MULTIPART_THRESHOLD_BYTES,
  GCS_MAX_OBJECT_BYTES,
  type MultipartLimits,
  type MultipartPlan,
  type ObjectUploadRecord,
  ObjectTooLargeError,
  ObjectUploadIncompleteError,
  planMultipartUpload,
  recordedPartsMatch,
  S3_MAX_OBJECT_BYTES,
  S3_MULTIPART_LIMITS,
  type SignedObjectUpload,
  type SignedObjectUploadPart,
  signedUploadTtlSeconds,
} from "./object-upload";

export * from "./bounded-object-read";
export * from "./bounded-object-write";
export * from "./object-storage-bounded";
export * from "./retry-while-missing";
export * from "./compressed-json-lines";
export * from "./object-upload";

/** The most one S3 PUT accepts. {@link ObjectStorage.maxSinglePutSizeBytes}
 * is each backend's own value; uploads beyond it use parts. */
export const MAX_SINGLE_PUT_SIZE_BYTES = 5_000_000_000;
export const UPLOAD_URL_TTL_SECONDS = 15 * 60;
/** The S3 user-metadata header that carries an upload's expected sha256. */
const S3_SHA256_METADATA_HEADER = "x-amz-meta-sha256";
/** Where the one-off presigned metadata probe writes (and then deletes) its
 * empty object. */
const S3_METADATA_PROBE_PREFIX = ".opengeni/probes/presigned-query-metadata";
const S3_METADATA_PROBE_TIMEOUT_MS = 10_000;
/** After a failed probe, uploads sign the header and probe again after this. */
const S3_METADATA_PROBE_RETRY_MS = 60_000;

/** One query-metadata probe per S3-compatible store (endpoint and bucket) and
 * process, shared by every storage instance that talks to it. */
const s3MetadataProbes = new Map<string, { kept: Promise<boolean>; retryAt: number }>();

class S3MetadataProbeError extends Error {
  constructor(readonly status: number) {
    super(`object storage refused the metadata probe (HTTP ${status})`);
    this.name = "S3MetadataProbeError";
  }
}

/** Status and error name only: never the signed probe URL. */
function probeErrorSummary(error: unknown): string {
  if (error instanceof S3MetadataProbeError) return `HTTP ${error.status}`;
  if (error instanceof Error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    return status ? `${error.name} (HTTP ${status})` : error.name;
  }
  return "unknown error";
}

function discardResponseBody(body: unknown): void {
  if (!body || typeof body !== "object") return;
  if ("destroy" in body && typeof body.destroy === "function") {
    body.destroy();
  } else if ("cancel" in body && typeof body.cancel === "function") {
    (body.cancel() as Promise<void>).catch(() => undefined);
  }
}
export const DOWNLOAD_URL_TTL_SECONDS = 5 * 60;
const INTERNAL_STREAM_BUFFER_BYTES = 1024 * 1024;
const INTERNAL_STREAM_CONCURRENCY = 2;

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

function listingPageSize(pageSize: number | undefined): number {
  if (pageSize === undefined || !Number.isFinite(pageSize)) return OBJECT_LISTING_MAX_PAGE_SIZE;
  return Math.min(Math.max(Math.trunc(pageSize), 1), OBJECT_LISTING_MAX_PAGE_SIZE);
}

function listedDate(value: unknown): Date | null {
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}

/**
 * The store found the object and began answering, but its bytes never arrived
 * intact: the body stream failed or ended short of the declared length. A
 * replica that lost the object's data blocks behaves this way on every read,
 * unlike an unreachable store, which fails before answering. Callers that can
 * do without the object may treat a repeated occurrence as the object being
 * gone; a single occurrence can still be a dropped connection.
 */
export class ObjectBodyIncompleteError extends Error {
  readonly objectKey: string;

  constructor(objectKey: string, options?: { cause?: unknown; receivedBytes?: number }) {
    // The key stays a field: messages can reach people, storage paths should not.
    super(
      options?.receivedBytes === undefined
        ? "Object body could not be read completely"
        : `Object body ended after ${options.receivedBytes} bytes`,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "ObjectBodyIncompleteError";
    this.objectKey = objectKey;
  }
}

export {
  uploadWorkspaceArchiveSpool,
  downloadWorkspaceArchiveSpool,
  verifyStoredWorkspaceArchiveObject,
  WorkspaceArchiveStorageError,
} from "./workspace-archive-spool";
export type {
  DownloadWorkspaceArchiveSpoolOptions,
  UploadWorkspaceArchiveSpoolOptions,
  VerifiedWorkspaceArchiveObject,
  VerifyStoredWorkspaceArchiveOptions,
  WorkspaceArchiveTemporaryDirectory,
  WorkspaceArchiveSpool,
} from "./workspace-archive-spool";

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

// Literal synchronous requires remain bundle-visible, but do not initialize an
// unselected provider. Keep imports out of request methods: service startup
// prepares its selected SDK, and client construction remains synchronous.
function s3Sdk(): typeof import("./provider-sdk-s3") {
  return require("./provider-sdk-s3.js");
}

function azureSdk(): typeof import("./provider-sdk-azure") {
  return require("./provider-sdk-azure.js");
}

function gcsSdk(): typeof import("./provider-sdk-gcs") {
  return require("./provider-sdk-gcs.js");
}

/** Load only the selected SDK before readiness, without constructing a client. */
export function prepareObjectStorageProvider(settings: ObjectStorageSettings): void {
  if (settings.objectStorageBackend === "azure-blob") {
    azureSdk();
  } else if (settings.objectStorageBackend === "gcs") {
    gcsSdk();
  } else if (
    settings.objectStorageBackend === "aws-s3" ||
    (settings.objectStorageEndpoint &&
      settings.objectStorageAccessKeyId &&
      settings.objectStorageSecretAccessKey)
  ) {
    s3Sdk();
  }
}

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

type ResolvedMultipartOptions = {
  thresholdBytes: number;
  streamThresholdBytes: number;
  partBytes: number;
};

function resolveMultipartOptions(options: ObjectStorageOptions): ResolvedMultipartOptions {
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

/** The largest object `storage` stores: its backend maximum, or one PUT for a
 * storage double that predates uploads in parts. */
export function objectStorageMaxObjectBytes(
  storage: Pick<ObjectStorage, "maxSinglePutSizeBytes" | "maxObjectSizeBytes">,
): number {
  return storage.maxObjectSizeBytes ?? storage.maxSinglePutSizeBytes;
}

/** Plan an upload through `storage.createUpload`, or one signed PUT for a
 * storage double without it. */
export async function createObjectUpload(
  storage: Pick<ObjectStorage, "createUpload" | "createPutUrl" | "maxSinglePutSizeBytes">,
  args: CreateObjectUploadArgs,
): Promise<SignedObjectUpload> {
  if (storage.createUpload) return await storage.createUpload(args);
  if (args.sizeBytes > storage.maxSinglePutSizeBytes) {
    throw new ObjectTooLargeError(
      args.sizeBytes,
      storage.maxSinglePutSizeBytes,
      "single_put_limit",
    );
  }
  const put = await storage.createPutUrl({
    key: args.key,
    contentType: args.contentType,
    ...(args.sha256 ? { sha256: args.sha256 } : {}),
    ...(args.expiresInSeconds === undefined ? {} : { expiresInSeconds: args.expiresInSeconds }),
    ...(args.audience ? { audience: args.audience } : {}),
  });
  return { kind: "single", ...put };
}

/** Complete an upload planned by {@link createObjectUpload}, from the plan
 * its row recorded: nothing to join for one PUT (or a row from before plans
 * were recorded), else the backend joins the parts. */
export async function completeObjectUpload(
  storage: Pick<ObjectStorage, "completeUpload">,
  args: Omit<CompleteObjectUploadArgs, "partUploadId"> & {
    upload: ObjectUploadRecord | null;
  },
): Promise<void> {
  if (args.upload?.kind !== "parts") return;
  const { upload, ...rest } = args;
  await storage.completeUpload?.({ ...rest, partUploadId: upload.partUploadId });
}

/** Discard the unfinished parts of an upload, when its plan has parts the
 * backend keeps. One PUT leaves nothing to discard but the object itself. */
export async function abortObjectUpload(
  storage: Pick<ObjectStorage, "abortUpload">,
  key: string,
  upload: ObjectUploadRecord | null,
): Promise<void> {
  if (upload?.kind !== "parts") return;
  await storage.abortUpload?.(key, upload.partUploadId);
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

async function planObjectUpload(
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
  const plan = planMultipartUpload(args.sizeBytes, backend.limits!, backend.partBytes);
  const signed = await backend.parts!(plan, expiresIn);
  return {
    kind: "multipart",
    partUploadId: signed.partUploadId,
    partSizeBytes: plan.partSizeBytes,
    parts: signed.parts,
    expiresAt,
  };
}

export function createObjectStorage(
  settings: ObjectStorageSettings,
  options: ObjectStorageOptions = {},
): ObjectStorage | null {
  const multipart = resolveMultipartOptions(options);
  if (settings.objectStorageBackend === "azure-blob") {
    return createAzureBlobObjectStorage(settings, multipart);
  }
  if (settings.objectStorageBackend === "gcs") {
    return createGcsObjectStorage(settings);
  }
  return createS3CompatibleObjectStorage(settings, multipart);
}

function createS3CompatibleObjectStorage(
  settings: ObjectStorageSettings,
  multipart: ResolvedMultipartOptions,
): ObjectStorage | null {
  if (
    settings.objectStorageBackend === "s3-compatible" &&
    (!settings.objectStorageEndpoint ||
      !settings.objectStorageAccessKeyId ||
      !settings.objectStorageSecretAccessKey)
  ) {
    return null;
  }
  const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    DeleteObjectCommand,
    ListObjectsV2Command,
    CreateMultipartUploadCommand,
    UploadPartCommand,
    CompleteMultipartUploadCommand,
    AbortMultipartUploadCommand,
    ListPartsCommand,
    getSignedUrl,
  } = s3Sdk();
  const sharedClientConfig: S3ClientConfig = {
    region: settings.objectStorageRegion,
    forcePathStyle: settings.objectStorageForcePathStyle,
    requestChecksumCalculation: "WHEN_REQUIRED",
    ...(settings.objectStorageAccessKeyId && settings.objectStorageSecretAccessKey
      ? {
          credentials: {
            accessKeyId: settings.objectStorageAccessKeyId,
            secretAccessKey: settings.objectStorageSecretAccessKey,
          },
        }
      : {}),
  };
  const presignClient = new S3Client({
    ...sharedClientConfig,
    ...(settings.objectStorageEndpoint ? { endpoint: settings.objectStorageEndpoint } : {}),
  });
  const sandboxPresignClient = settings.objectStorageSandboxEndpoint
    ? new S3Client({
        ...sharedClientConfig,
        endpoint: settings.objectStorageSandboxEndpoint,
      })
    : presignClient;
  const requestClient = settings.objectStorageInternalEndpoint
    ? new S3Client({
        ...sharedClientConfig,
        endpoint: settings.objectStorageInternalEndpoint,
      })
    : presignClient;
  // Where a presigned PUT carries its checksum. By default the presigner puts
  // x-amz-meta-* in the URL query, so the uploader sends only content-type:
  // every uploader and bucket CORS rule in the field works that way, and AWS
  // S3 and Garage store that metadata. Some S3-compatible stores (Cloudflare
  // R2, SeaweedFS) accept the PUT but drop query-string metadata; there the
  // checksum must be a signed header the uploader sends from
  // `requiredHeaders`. One probe per store and process tells the two apart, so
  // stores that keep query metadata never require the header.
  const probeCacheKey = [
    settings.objectStorageInternalEndpoint ?? settings.objectStorageEndpoint ?? "",
    settings.objectStorageBucket,
  ].join("\n");
  const keepsQueryMetadata = async (): Promise<boolean> => {
    // AWS S3 itself keeps query metadata; `aws-s3` pointed at another
    // endpoint (for example R2) is probed like any S3-compatible store.
    if (
      settings.objectStorageBackend === "aws-s3" &&
      !settings.objectStorageEndpoint &&
      !settings.objectStorageInternalEndpoint
    ) {
      return true;
    }
    let metadataProbe = s3MetadataProbes.get(probeCacheKey);
    if (!metadataProbe || Date.now() >= metadataProbe.retryAt) {
      const probe = { kept: probeQueryMetadata(), retryAt: Number.POSITIVE_INFINITY };
      // A failed probe runs again a minute later. Until then uploads sign the
      // header, which stores the checksum on every store for uploaders that
      // send `requiredHeaders`.
      probe.kept.then(
        (kept) => {
          console.info(
            kept
              ? "[storage] object storage keeps presigned query metadata; upload checksums stay in the signed URL"
              : "[storage] object storage drops presigned query metadata; uploads must send the signed x-amz-meta-sha256 header",
            { bucket: settings.objectStorageBucket },
          );
        },
        (error: unknown) => {
          probe.retryAt = Date.now() + S3_METADATA_PROBE_RETRY_MS;
          console.warn(
            "[storage] object storage metadata probe failed; uploads must send the signed x-amz-meta-sha256 header until a probe succeeds",
            {
              bucket: settings.objectStorageBucket,
              probePrefix: S3_METADATA_PROBE_PREFIX,
              error: probeErrorSummary(error),
              retryInSeconds: S3_METADATA_PROBE_RETRY_MS / 1000,
            },
          );
        },
      );
      metadataProbe = probe;
      s3MetadataProbes.set(probeCacheKey, probe);
    }
    try {
      return await metadataProbe.kept;
    } catch {
      return false;
    }
  };
  const probeQueryMetadata = async (): Promise<boolean> => {
    const key = `${S3_METADATA_PROBE_PREFIX}/${crypto.randomUUID()}`;
    const marker = crypto.randomUUID().replaceAll("-", "");
    const abortSignal = AbortSignal.timeout(S3_METADATA_PROBE_TIMEOUT_MS);
    const url = await getSignedUrl(
      requestClient,
      new PutObjectCommand({
        Bucket: settings.objectStorageBucket,
        Key: key,
        ContentType: "application/octet-stream",
        Metadata: { sha256: marker },
      }),
      { expiresIn: 60 },
    );
    try {
      // The presigned PUT goes through the storage client's own HTTP handler,
      // so it takes the same network path (no HTTP_PROXY, no redirects) as
      // every other storage request instead of the global fetch.
      const target = new URL(url);
      const { response } = await requestClient.config.requestHandler.handle(
        {
          method: "PUT",
          protocol: target.protocol,
          hostname: target.hostname,
          ...(target.port ? { port: Number(target.port) } : {}),
          path: `${target.pathname}${target.search}`,
          query: {},
          headers: { "content-type": "application/octet-stream", "content-length": "0" },
          body: new Uint8Array(0),
        },
        { abortSignal },
      );
      discardResponseBody(response.body);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new S3MetadataProbeError(response.statusCode);
      }
      const head = await requestClient.send(
        new HeadObjectCommand({ Bucket: settings.objectStorageBucket, Key: key }),
        { abortSignal },
      );
      return head.Metadata?.sha256 === marker;
    } finally {
      // Not awaited: removing the empty probe object never delays uploads. An
      // object left behind (denied DELETE, process exit) is harmless.
      void requestClient
        .send(new DeleteObjectCommand({ Bucket: settings.objectStorageBucket, Key: key }), {
          abortSignal: AbortSignal.timeout(S3_METADATA_PROBE_TIMEOUT_MS),
        })
        .catch(() => undefined);
    }
  };
  const bucketName = settings.objectStorageBucket;
  const createPutUrl: ObjectStorage["createPutUrl"] = async (args) => {
    {
      const expiresIn = args.expiresInSeconds ?? UPLOAD_URL_TTL_SECONDS;
      const signedHeader = Boolean(args.sha256) && !(await keepsQueryMetadata());
      const requiredHeaders: Record<string, string> = {
        "content-type": args.contentType,
        // Azure and GCS sign their metadata headers and return them here the
        // same way.
        ...(signedHeader ? { [S3_SHA256_METADATA_HEADER]: args.sha256! } : {}),
      };
      const command = new PutObjectCommand({
        Bucket: settings.objectStorageBucket,
        Key: args.key,
        ContentType: args.contentType,
        Metadata: args.sha256 ? { sha256: args.sha256 } : undefined,
      });
      return {
        url: await getSignedUrl(
          args.audience === "sandbox" ? sandboxPresignClient : presignClient,
          command,
          {
            expiresIn,
            ...(signedHeader ? { unhoistableHeaders: new Set([S3_SHA256_METADATA_HEADER]) } : {}),
          },
        ),
        requiredHeaders,
        expiresAt: new Date(Date.now() + expiresIn * 1000),
      };
    }
  };
  const s3ObjectSize = async (key: string): Promise<number | null> => {
    try {
      const head = await requestClient.send(
        new HeadObjectCommand({ Bucket: bucketName, Key: key }),
      );
      return parseContentLength(head.ContentLength) ?? null;
    } catch (error) {
      if (isS3NotFound(error)) return null;
      throw error;
    }
  };
  const s3RecordedParts = async (
    key: string,
    uploadId: string,
  ): Promise<{ partNumber: number; sizeBytes: number; etag: string }[]> => {
    const parts: { partNumber: number; sizeBytes: number; etag: string }[] = [];
    let marker: string | undefined;
    for (;;) {
      const page = await requestClient.send(
        new ListPartsCommand({
          Bucket: bucketName,
          Key: key,
          UploadId: uploadId,
          ...(marker ? { PartNumberMarker: marker } : {}),
        }),
      );
      for (const part of page.Parts ?? []) {
        const sizeBytes = parseContentLength(part.Size);
        if (part.PartNumber === undefined || sizeBytes === undefined || !part.ETag) continue;
        parts.push({ partNumber: part.PartNumber, sizeBytes, etag: part.ETag });
      }
      if (!page.IsTruncated || page.NextPartNumberMarker === undefined) break;
      marker = String(page.NextPartNumberMarker);
    }
    return parts.sort((left, right) => left.partNumber - right.partNumber);
  };
  const s3AbortUpload = async (key: string, uploadId: string): Promise<void> => {
    try {
      await requestClient.send(
        new AbortMultipartUploadCommand({ Bucket: bucketName, Key: key, UploadId: uploadId }),
      );
    } catch (error) {
      if (!isS3NoSuchUpload(error)) throw error;
    }
  };
  /** The parts S3 recorded for `uploadId`, or null when the upload is gone
   * (completed or discarded). */
  const s3PartsOrGone = async (
    key: string,
    uploadId: string,
  ): Promise<{ partNumber: number; sizeBytes: number; etag: string }[] | null> => {
    try {
      return await s3RecordedParts(key, uploadId);
    } catch (error) {
      if (isS3NoSuchUpload(error)) return null;
      throw error;
    }
  };
  const completeUpload = async (args: CompleteObjectUploadArgs): Promise<void> => {
    if (!args.partUploadId) {
      throw new Error("an S3 upload in parts needs its upload id to complete");
    }
    const parts = await s3PartsOrGone(args.key, args.partUploadId);
    if (parts === null) {
      // Joined by an earlier completion: its object stands.
      if ((await s3ObjectSize(args.key)) === args.sizeBytes) return;
      throw new ObjectUploadIncompleteError(args.key, "its parts were discarded");
    }
    const check = recordedPartsMatch(parts, args.sizeBytes);
    if (!check.ok) {
      throw new ObjectUploadIncompleteError(args.key, check.reason);
    }
    try {
      await requestClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: bucketName,
          Key: args.key,
          UploadId: args.partUploadId,
          MultipartUpload: {
            Parts: parts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })),
          },
        }),
      );
    } catch (error) {
      // A concurrent completion of the same upload wins; its object stands.
      if ((await s3ObjectSize(args.key)) === args.sizeBytes) return;
      throw error;
    }
  };
  /** Upload a byte stream of known length in parts, one part filling while
   * one is in flight, in two buffers reused for every part; the parts are
   * discarded when any step fails. */
  const putObjectStreamInParts = async (args: {
    key: string;
    contentType: string;
    chunks: AsyncIterable<Uint8Array>;
    byteSize: number;
    sha256?: string;
    signal?: AbortSignal;
  }): Promise<void> => {
    // Nothing is signed, so only S3's own 10,000-part limit makes parts
    // larger than the preferred size.
    const plan = planMultipartUpload(
      args.byteSize,
      S3_MULTIPART_LIMITS,
      multipart.partBytes,
      S3_MULTIPART_LIMITS.maxParts,
    );
    const created = await requestClient.send(
      new CreateMultipartUploadCommand({
        Bucket: bucketName,
        Key: args.key,
        ContentType: args.contentType,
        Metadata: args.sha256 ? { sha256: args.sha256 } : undefined,
      }),
      args.signal ? { abortSignal: args.signal } : undefined,
    );
    const uploadId = created.UploadId;
    if (!uploadId) throw new Error("the storage backend did not start a multipart upload");
    try {
      const completed: { PartNumber: number; ETag: string }[] = [];
      let inFlight: Promise<void> | null = null;
      const send = (partNumber: number, body: Buffer) =>
        (async () => {
          const sent = await requestClient.send(
            new UploadPartCommand({
              Bucket: bucketName,
              Key: args.key,
              UploadId: uploadId,
              PartNumber: partNumber,
              ContentLength: body.byteLength,
              Body: body,
            }),
            args.signal ? { abortSignal: args.signal } : undefined,
          );
          if (!sent.ETag) throw new Error("the storage backend did not acknowledge a part");
          completed.push({ PartNumber: partNumber, ETag: sent.ETag });
        })();
      let partNumber = 1;
      for await (const part of fixedSizeParts(args.chunks, plan.partSizeBytes, args.byteSize)) {
        if (inFlight) await inFlight;
        inFlight = send(partNumber, part);
        partNumber += 1;
      }
      if (inFlight) await inFlight;
      if (partNumber - 1 !== plan.parts.length) {
        throw new Error("the upload stream ended before its declared length");
      }
      await requestClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: bucketName,
          Key: args.key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: completed.sort((left, right) => left.PartNumber - right.PartNumber),
          },
        }),
        args.signal ? { abortSignal: args.signal } : undefined,
      );
    } catch (error) {
      await s3AbortUpload(args.key, uploadId).catch(() => undefined);
      throw error;
    }
  };
  return {
    bucket: settings.objectStorageBucket,
    backend: settings.objectStorageBackend === "aws-s3" ? "aws-s3" : "s3-compatible",
    maxSinglePutSizeBytes: MAX_SINGLE_PUT_SIZE_BYTES,
    maxObjectSizeBytes: S3_MAX_OBJECT_BYTES,
    createPutUrl,
    async createUpload(args) {
      return await planObjectUpload(args, {
        maxObjectBytes: S3_MAX_OBJECT_BYTES,
        maxSinglePutBytes: MAX_SINGLE_PUT_SIZE_BYTES,
        thresholdBytes: multipart.thresholdBytes,
        partBytes: multipart.partBytes,
        limits: S3_MULTIPART_LIMITS,
        single: async (expiresInSeconds) =>
          await createPutUrl({
            key: args.key,
            contentType: args.contentType,
            ...(args.sha256 ? { sha256: args.sha256 } : {}),
            expiresInSeconds,
            ...(args.audience ? { audience: args.audience } : {}),
          }),
        parts: async (plan, expiresIn) => {
          // Planning the same object again (a caller polling a long upload)
          // reuses its part upload while S3 still has it and signs every part
          // again: parts already sent stay, the plan is deterministic, and a
          // part sent again replaces the earlier copy.
          const resumable =
            args.resume?.kind === "parts" && args.resume.partUploadId
              ? args.resume.partUploadId
              : null;
          const unfinished =
            resumable && (await s3PartsOrGone(args.key, resumable)) !== null ? resumable : null;
          const uploadId =
            unfinished ??
            (
              await requestClient.send(
                new CreateMultipartUploadCommand({
                  Bucket: bucketName,
                  Key: args.key,
                  ContentType: args.contentType,
                  Metadata: args.sha256 ? { sha256: args.sha256 } : undefined,
                }),
              )
            ).UploadId;
          if (!uploadId) throw new Error("the storage backend did not start a multipart upload");
          const signer = args.audience === "sandbox" ? sandboxPresignClient : presignClient;
          const parts = await Promise.all(
            plan.parts.map(async (part) => ({
              ...part,
              url: await getSignedUrl(
                signer,
                new UploadPartCommand({
                  Bucket: bucketName,
                  Key: args.key,
                  UploadId: uploadId,
                  PartNumber: part.partNumber,
                }),
                { expiresIn },
              ),
              requiredHeaders: {},
            })),
          );
          return { partUploadId: uploadId, parts };
        },
      });
    },
    completeUpload,
    async abortUpload(key, partUploadId) {
      if (partUploadId) await s3AbortUpload(key, partUploadId);
    },
    async createGetUrl(args) {
      const expiresIn = args.expiresInSeconds ?? DOWNLOAD_URL_TTL_SECONDS;
      return {
        url: await getSignedUrl(
          args.audience === "sandbox" ? sandboxPresignClient : presignClient,
          new GetObjectCommand({
            Bucket: settings.objectStorageBucket,
            Key: args.key,
            ...(args.responseContentDisposition
              ? { ResponseContentDisposition: args.responseContentDisposition }
              : {}),
          }),
          { expiresIn },
        ),
        expiresAt: new Date(Date.now() + expiresIn * 1000),
      };
    },
    async putObject(args) {
      // Authenticated in-process PUT against the configured (in-cluster) endpoint.
      // A presigned URL buys nothing here — the worker already holds the creds — and
      // on a split public/internal endpoint topology the presigned URL points at the
      // PUBLIC host (no MinIO route → 401). This sends bytes straight to the backend.
      await requestClient.send(
        new PutObjectCommand({
          Bucket: settings.objectStorageBucket,
          Key: args.key,
          ContentType: args.contentType,
          Body: args.body,
          Metadata: args.sha256 ? { sha256: args.sha256 } : undefined,
        }),
      );
    },
    async putObjectIfAbsent(args) {
      try {
        await requestClient.send(
          new PutObjectCommand({
            Bucket: settings.objectStorageBucket,
            Key: args.key,
            ContentType: args.contentType,
            Body: args.body,
            Metadata: args.sha256 ? { sha256: args.sha256 } : undefined,
            IfNoneMatch: "*",
          }),
        );
        return true;
      } catch (error) {
        if (isS3VersionMismatch(error)) return false;
        throw error;
      }
    },
    async putObjectStream(args) {
      // One streamed PUT holds memory flat and is fastest; only a stream
      // larger than one PUT carries (5 GB) goes in parts.
      if (args.byteSize > multipart.streamThresholdBytes) {
        await putObjectStreamInParts(args);
        return;
      }
      const body = Readable.from(args.chunks, {
        objectMode: false,
        highWaterMark: INTERNAL_STREAM_BUFFER_BYTES,
      });
      // A producer error can leave the HTTP request waiting for its advertised
      // ContentLength. Abort this request explicitly; never abort the caller's
      // controller or rely on provider timeouts to settle the failed upload.
      const request = new AbortController();
      let producerFailed = false;
      let producerError: unknown;
      const onBodyError = (error: unknown) => {
        producerFailed = true;
        producerError = error;
        request.abort(error);
      };
      const onCallerAbort = () => request.abort(args.signal?.reason);
      body.once("error", onBodyError);
      // Keep an error listener through asynchronous destruction, then release it.
      const detachBodyError = () => body.off("error", onBodyError);
      body.once("close", detachBodyError);
      args.signal?.addEventListener("abort", onCallerAbort, { once: true });
      if (args.signal?.aborted) onCallerAbort();
      try {
        await requestClient.send(
          new PutObjectCommand({
            Bucket: settings.objectStorageBucket,
            Key: args.key,
            ContentType: args.contentType,
            ContentLength: args.byteSize,
            Body: body,
            Metadata: args.sha256 ? { sha256: args.sha256 } : undefined,
          }),
          { abortSignal: request.signal },
        );
        if (producerFailed) throw producerError;
      } catch (error) {
        // The SDK commonly rejects with AbortError after our producer abort;
        // preserve the original integrity/source failure for its caller.
        if (producerFailed) throw producerError;
        throw error;
      } finally {
        args.signal?.removeEventListener("abort", onCallerAbort);
        body.destroy();
      }
    },
    async putObjectStreamIfAbsent(args) {
      try {
        await requestClient.send(
          new PutObjectCommand({
            Bucket: settings.objectStorageBucket,
            Key: args.key,
            ContentType: args.contentType,
            ContentLength: args.byteSize,
            Body: Readable.from(args.chunks),
            Metadata: args.sha256 ? { sha256: args.sha256 } : undefined,
            IfNoneMatch: "*",
          }),
          args.signal ? { abortSignal: args.signal } : undefined,
        );
        return true;
      } catch (error) {
        if (isS3VersionMismatch(error)) return false;
        throw error;
      }
    },
    async headFile(file) {
      const head = await requestClient.send(
        new HeadObjectCommand({
          Bucket: file.bucket,
          Key: file.objectKey,
        }),
      );
      return objectHead({
        contentLength: head.ContentLength,
        contentType: head.ContentType,
        metadata: head.Metadata,
        versionToken: head.ETag,
      });
    },
    async fileExists(file) {
      try {
        await requestClient.send(
          new HeadObjectCommand({
            Bucket: file.bucket,
            Key: file.objectKey,
          }),
        );
        return true;
      } catch (error) {
        if (isS3NotFound(error)) return false;
        throw error;
      }
    },
    async getFileBytes(file) {
      const result = await requestClient.send(
        new GetObjectCommand({
          Bucket: file.bucket,
          Key: file.objectKey,
        }),
      );
      return await s3BodyToBytes(result.Body, file.objectKey);
    },
    async getFileRange(file, range) {
      const length = assertFileByteRange(file, range);
      try {
        const result = await requestClient.send(
          new GetObjectCommand({
            Bucket: file.bucket,
            Key: file.objectKey,
            Range: `bytes=${range.start}-${range.end}`,
          }),
        );
        return await s3BodyToBoundedBytes(result.Body, file.objectKey, length);
      } catch (error) {
        if (isS3NotFound(error)) return null;
        throw error;
      }
    },
    async headObject(key) {
      try {
        const head = await requestClient.send(
          new HeadObjectCommand({ Bucket: settings.objectStorageBucket, Key: key }),
        );
        return objectHead({
          contentLength: head.ContentLength,
          contentType: head.ContentType,
          metadata: head.Metadata,
          versionToken: head.ETag,
        });
      } catch (error) {
        if (isS3NotFound(error)) return null;
        throw error;
      }
    },
    async getObjectRange(args) {
      const length = assertRawObjectByteRange(args.key, args.start, args.endInclusive);
      try {
        const result = await requestClient.send(
          new GetObjectCommand({
            Bucket: settings.objectStorageBucket,
            Key: args.key,
            Range: `bytes=${args.start}-${args.endInclusive}`,
            IfMatch: args.expectedVersionToken,
          }),
        );
        if (!result.ETag || result.ETag !== args.expectedVersionToken) return null;
        return {
          bytes: await s3BodyToBoundedBytes(result.Body, args.key, length),
          versionToken: result.ETag,
        };
      } catch (error) {
        if (isS3NotFound(error) || isS3VersionMismatch(error)) return null;
        throw error;
      }
    },
    async getObjectBytes(key) {
      let result: GetObjectCommandOutput;
      try {
        result = await requestClient.send(
          new GetObjectCommand({
            Bucket: settings.objectStorageBucket,
            Key: key,
          }),
        );
      } catch (error) {
        if (isS3NotFound(error)) {
          return null;
        }
        throw error;
      }
      const bytes = await completeObjectBody(key, result.ContentLength, () =>
        s3BodyToBytes(result.Body, key),
      );
      return { bytes, ...(result.ContentType ? { contentType: result.ContentType } : {}) };
    },
    async deleteObject(key) {
      // S3 DeleteObject is idempotent — deleting an absent key returns 204.
      await requestClient.send(
        new DeleteObjectCommand({
          Bucket: settings.objectStorageBucket,
          Key: key,
        }),
      );
    },
    async listObjects(args) {
      const response = await requestClient.send(
        new ListObjectsV2Command({
          Bucket: settings.objectStorageBucket,
          Prefix: args.prefix,
          MaxKeys: listingPageSize(args.pageSize),
          ...(args.continuationToken ? { ContinuationToken: args.continuationToken } : {}),
        }),
      );
      const objects: ListedObject[] = [];
      for (const entry of response.Contents ?? []) {
        const lastModified = listedDate(entry.LastModified);
        const bytes = parseContentLength(entry.Size);
        if (!entry.Key || !lastModified || bytes === undefined) continue;
        objects.push({ key: entry.Key, bytes, lastModified });
      }
      return {
        objects,
        ...(response.IsTruncated && response.NextContinuationToken
          ? { nextContinuationToken: response.NextContinuationToken }
          : {}),
      };
    },
  };
}

/**
 * Cut a stream into parts of `partBytes` (the last may be shorter), filling two
 * buffers in turn. The caller must be done with a part before it asks for the
 * part after next: it may send one part while the next one fills.
 */
async function* fixedSizeParts(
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

/**
 * Read a found object's whole body. Failing mid-body or ending short of the
 * declared length is ObjectBodyIncompleteError; the store already answered.
 */
async function completeObjectBody(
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

async function s3BodyToBytes(body: unknown, objectKey: string): Promise<Uint8Array> {
  if (!body) {
    throw new Error(`Object body is empty: ${objectKey}`);
  }
  const withTransform = body as { transformToByteArray?: () => Promise<Uint8Array> };
  if (typeof withTransform.transformToByteArray === "function") {
    return await withTransform.transformToByteArray();
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | Buffer | string>) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function s3BodyToBoundedBytes(
  body: unknown,
  objectKey: string,
  expectedBytes: number,
): Promise<Uint8Array> {
  if (!body) {
    throw new Error(`Object body is empty: ${objectKey}`);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array | Buffer | string>) {
    const normalized = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    bytes += normalized.byteLength;
    if (bytes > expectedBytes) {
      throw new Error(`Object range exceeded requested length: ${objectKey}`);
    }
    chunks.push(normalized);
  }
  if (bytes !== expectedBytes) {
    throw new Error(
      `Object range length mismatch for ${objectKey}: expected ${expectedBytes}, received ${bytes}`,
    );
  }
  return Buffer.concat(chunks, bytes);
}

function isS3NotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const name = "name" in error ? (error as { name?: unknown }).name : undefined;
  if (name === "NoSuchKey" || name === "NotFound") {
    return true;
  }
  const metadata =
    "$metadata" in error
      ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata
      : undefined;
  return metadata?.httpStatusCode === 404;
}

/** The part upload is gone: completed, discarded, or never started. */
function isS3NoSuchUpload(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? (error as { name?: unknown }).name : undefined;
  return name === "NoSuchUpload" || isS3NotFound(error);
}

function isS3VersionMismatch(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const metadata =
    "$metadata" in error
      ? (error as { $metadata?: { httpStatusCode?: number } }).$metadata
      : undefined;
  return metadata?.httpStatusCode === 412;
}

function createGcsObjectStorage(settings: ObjectStorageSettings): ObjectStorage {
  const { Storage: GcsClient } = gcsSdk();
  const client = new GcsClient(gcsClientOptions(settings));
  const bucket = client.bucket(settings.objectStorageBucket);
  const storage: ObjectStorage = {
    bucket: settings.objectStorageBucket,
    backend: "gcs",
    // One signed PUT takes a whole object of up to 5 TiB: no parts needed.
    maxSinglePutSizeBytes: GCS_MAX_OBJECT_BYTES,
    maxObjectSizeBytes: GCS_MAX_OBJECT_BYTES,
    async createPutUrl(args) {
      const expiresIn = args.expiresInSeconds ?? UPLOAD_URL_TTL_SECONDS;
      const expiresAt = new Date(Date.now() + expiresIn * 1000);
      const config: GetSignedUrlConfig = {
        version: "v4",
        action: "write",
        expires: expiresAt,
        contentType: args.contentType,
      };
      if (args.sha256) {
        config.extensionHeaders = { "x-goog-meta-sha256": args.sha256 };
      }
      const [url] = await bucket.file(args.key).getSignedUrl(config);
      return {
        url,
        requiredHeaders: {
          "content-type": args.contentType,
          ...(args.sha256 ? { "x-goog-meta-sha256": args.sha256 } : {}),
        },
        expiresAt,
      };
    },
    async createGetUrl(args) {
      const expiresIn = args.expiresInSeconds ?? DOWNLOAD_URL_TTL_SECONDS;
      const expiresAt = new Date(Date.now() + expiresIn * 1000);
      const [url] = await bucket.file(args.key).getSignedUrl({
        version: "v4",
        action: "read",
        expires: expiresAt,
        ...(args.responseContentDisposition
          ? { responseDisposition: args.responseContentDisposition }
          : {}),
      });
      return { url, expiresAt };
    },
    async putObject(args) {
      // Authenticated in-process PUT via the GCS SDK (the server holds the creds).
      await bucket.file(args.key).save(Buffer.from(args.body), {
        contentType: args.contentType,
        ...(args.sha256 ? { metadata: { metadata: { sha256: args.sha256 } } } : {}),
      });
    },
    async putObjectIfAbsent(args) {
      try {
        await bucket.file(args.key).save(Buffer.from(args.body), {
          contentType: args.contentType,
          ...(args.sha256 ? { metadata: { metadata: { sha256: args.sha256 } } } : {}),
          preconditionOpts: { ifGenerationMatch: 0 },
        });
        return true;
      } catch (error) {
        if (isGcsVersionMismatch(error)) return false;
        throw error;
      }
    },
    async putObjectStream(args) {
      const destination = bucket.file(args.key).createWriteStream({
        resumable: false,
        contentType: args.contentType,
        highWaterMark: INTERNAL_STREAM_BUFFER_BYTES,
        ...(args.sha256 ? { metadata: { metadata: { sha256: args.sha256 } } } : {}),
      });
      const source = Readable.from(args.chunks, {
        objectMode: false,
        highWaterMark: INTERNAL_STREAM_BUFFER_BYTES,
      });
      if (args.signal) {
        await pipeline(source, destination, { signal: args.signal });
      } else {
        await pipeline(source, destination);
      }
    },
    async putObjectStreamIfAbsent(args) {
      const destination = bucket.file(args.key).createWriteStream({
        resumable: false,
        contentType: args.contentType,
        highWaterMark: INTERNAL_STREAM_BUFFER_BYTES,
        ...(args.sha256 ? { metadata: { metadata: { sha256: args.sha256 } } } : {}),
        preconditionOpts: { ifGenerationMatch: 0 },
      });
      try {
        if (args.signal) {
          await pipeline(Readable.from(args.chunks), destination, { signal: args.signal });
        } else {
          await pipeline(Readable.from(args.chunks), destination);
        }
        return true;
      } catch (error) {
        if (isGcsVersionMismatch(error)) return false;
        throw error;
      }
    },
    async headFile(file) {
      const [metadata] = await bucket.file(file.objectKey).getMetadata();
      return objectHead({
        contentLength: parseContentLength(metadata.size),
        contentType: metadata.contentType,
        metadata: stringMetadata(metadata.metadata),
        versionToken: gcsGenerationToken(metadata.generation),
      });
    },
    async fileExists(file) {
      try {
        await bucket.file(file.objectKey).getMetadata();
        return true;
      } catch (error) {
        if (isGcsNotFound(error)) return false;
        throw error;
      }
    },
    async getFileBytes(file) {
      const [bytes] = await bucket.file(file.objectKey).download();
      return bytes;
    },
    async getFileRange(file, range) {
      const length = assertFileByteRange(file, range);
      try {
        const [bytes] = await bucket
          .file(file.objectKey)
          .download({ start: range.start, end: range.end });
        return exactRangeBytes(bytes, file.objectKey, length);
      } catch (error) {
        if (isGcsNotFound(error)) return null;
        throw error;
      }
    },
    async headObject(key) {
      try {
        const [metadata] = await bucket.file(key).getMetadata();
        return objectHead({
          contentLength: parseContentLength(metadata.size),
          contentType: metadata.contentType,
          metadata: stringMetadata(metadata.metadata),
          versionToken: gcsGenerationToken(metadata.generation),
        });
      } catch (error) {
        if (isGcsNotFound(error)) return null;
        throw error;
      }
    },
    async getObjectRange(args) {
      const length = assertRawObjectByteRange(args.key, args.start, args.endInclusive);
      try {
        const [bytes] = await bucket
          .file(args.key, { generation: args.expectedVersionToken })
          .download({ start: args.start, end: args.endInclusive });
        return {
          bytes: exactRangeBytes(bytes, args.key, length),
          versionToken: args.expectedVersionToken,
        };
      } catch (error) {
        if (isGcsNotFound(error) || isGcsVersionMismatch(error)) return null;
        throw error;
      }
    },
    async getObjectBytes(key) {
      try {
        const [bytes] = await bucket.file(key).download();
        return { bytes };
      } catch (error) {
        if (isGcsNotFound(error)) {
          return null;
        }
        throw error;
      }
    },
    async deleteObject(key) {
      // ignoreNotFound keeps the delete idempotent (a missing blob is a no-op).
      await bucket.file(key).delete({ ignoreNotFound: true });
    },
    async listObjects(args) {
      const [files, nextQuery] = await bucket.getFiles({
        prefix: args.prefix,
        maxResults: listingPageSize(args.pageSize),
        autoPaginate: false,
        ...(args.continuationToken ? { pageToken: args.continuationToken } : {}),
      });
      const objects: ListedObject[] = [];
      for (const entry of files) {
        const lastModified = listedDate(entry.metadata.updated ?? entry.metadata.timeCreated);
        const bytes = parseContentLength(entry.metadata.size);
        if (!entry.name || !lastModified || bytes === undefined) continue;
        objects.push({ key: entry.name, bytes, lastModified });
      }
      const pageToken = (nextQuery as { pageToken?: unknown } | null | undefined)?.pageToken;
      return {
        objects,
        ...(typeof pageToken === "string" && pageToken ? { nextContinuationToken: pageToken } : {}),
      };
    },
  };
  storage.createUpload = async (args) =>
    await planObjectUpload(args, {
      maxObjectBytes: GCS_MAX_OBJECT_BYTES,
      maxSinglePutBytes: GCS_MAX_OBJECT_BYTES,
      thresholdBytes: GCS_MAX_OBJECT_BYTES,
      partBytes: GCS_MAX_OBJECT_BYTES,
      limits: null,
      single: async (expiresInSeconds) =>
        await storage.createPutUrl({
          key: args.key,
          contentType: args.contentType,
          ...(args.sha256 ? { sha256: args.sha256 } : {}),
          expiresInSeconds,
        }),
    });
  // A signed PUT creates the whole object; nothing is left to join or discard.
  storage.completeUpload = async () => undefined;
  storage.abortUpload = async () => undefined;
  return storage;
}

function isGcsNotFound(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { code?: unknown }).code === 404;
}

function isGcsVersionMismatch(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { code?: unknown }).code === 412;
}

function createAzureBlobObjectStorage(
  settings: ObjectStorageSettings,
  multipart: ResolvedMultipartOptions,
): ObjectStorage | null {
  const { BlobSASPermissions } = azureSdk();
  const { requestServiceClient, presignServiceClient, signSas } = azureBlobAccess(settings);
  const requestContainerClient = requestServiceClient.getContainerClient(
    settings.objectStorageBucket,
  );
  const presignContainerClient = presignServiceClient.getContainerClient(
    settings.objectStorageBucket,
  );

  const storage: ObjectStorage = {
    bucket: settings.objectStorageBucket,
    backend: "azure-blob",
    maxSinglePutSizeBytes: AZURE_MAX_SINGLE_PUT_BYTES,
    maxObjectSizeBytes: AZURE_MAX_OBJECT_BYTES,
    async createPutUrl(args) {
      const expiresIn = args.expiresInSeconds ?? UPLOAD_URL_TTL_SECONDS;
      const expiresAt = new Date(Date.now() + expiresIn * 1000);
      const blobClient = presignContainerClient.getBlockBlobClient(args.key);
      const sas = await signSas({
        containerName: settings.objectStorageBucket,
        blobName: args.key,
        permissions: BlobSASPermissions.parse("cw"),
        expiresOn: expiresAt,
        contentType: args.contentType,
      });
      return {
        url: `${blobClient.url}?${sas}`,
        requiredHeaders: {
          "content-type": args.contentType,
          "x-ms-blob-type": "BlockBlob",
          ...(args.sha256 ? { "x-ms-meta-sha256": args.sha256 } : {}),
        },
        expiresAt,
      };
    },
    async createGetUrl(args) {
      const expiresIn = args.expiresInSeconds ?? DOWNLOAD_URL_TTL_SECONDS;
      const expiresAt = new Date(Date.now() + expiresIn * 1000);
      const blobClient = presignContainerClient.getBlobClient(args.key);
      const sas = await signSas({
        containerName: settings.objectStorageBucket,
        blobName: args.key,
        permissions: BlobSASPermissions.parse("r"),
        expiresOn: expiresAt,
        ...(args.responseContentDisposition
          ? { contentDisposition: args.responseContentDisposition }
          : {}),
      });
      return {
        url: `${blobClient.url}?${sas}`,
        expiresAt,
      };
    },
    async putObject(args) {
      // Authenticated in-process upload with the client's own sign-in (no SAS).
      const blobClient = requestContainerClient.getBlockBlobClient(args.key);
      const body = Buffer.from(args.body);
      await blobClient.upload(body, body.byteLength, {
        blobHTTPHeaders: { blobContentType: args.contentType },
        ...(args.sha256 ? { metadata: { sha256: args.sha256 } } : {}),
      });
    },
    async putObjectIfAbsent(args) {
      const blobClient = requestContainerClient.getBlockBlobClient(args.key);
      const body = Buffer.from(args.body);
      try {
        await blobClient.upload(body, body.byteLength, {
          blobHTTPHeaders: { blobContentType: args.contentType },
          ...(args.sha256 ? { metadata: { sha256: args.sha256 } } : {}),
          conditions: { ifNoneMatch: "*" },
        });
        return true;
      } catch (error) {
        if (isAzureVersionMismatch(error)) return false;
        throw error;
      }
    },
    async putObjectStream(args) {
      const blobClient = requestContainerClient.getBlockBlobClient(args.key);
      const source = Readable.from(args.chunks, {
        objectMode: false,
        highWaterMark: INTERNAL_STREAM_BUFFER_BYTES,
      });
      try {
        await blobClient.uploadStream(
          source,
          azureStreamBlockBytes(args.byteSize),
          INTERNAL_STREAM_CONCURRENCY,
          {
            blobHTTPHeaders: { blobContentType: args.contentType },
            ...(args.sha256 ? { metadata: { sha256: args.sha256 } } : {}),
            ...(args.signal ? { abortSignal: args.signal } : {}),
          },
        );
      } finally {
        source.destroy();
      }
    },
    async putObjectStreamIfAbsent(args) {
      const blobClient = requestContainerClient.getBlockBlobClient(args.key);
      // Azure's buffer scheduler expects Buffer chunks, not object-mode Uint8Arrays.
      const source = Readable.from(args.chunks, {
        objectMode: false,
        highWaterMark: INTERNAL_STREAM_BUFFER_BYTES,
      });
      try {
        await blobClient.uploadStream(
          source,
          azureStreamBlockBytes(args.byteSize),
          INTERNAL_STREAM_CONCURRENCY,
          {
            blobHTTPHeaders: { blobContentType: args.contentType },
            ...(args.sha256 ? { metadata: { sha256: args.sha256 } } : {}),
            conditions: { ifNoneMatch: "*" },
            ...(args.signal ? { abortSignal: args.signal } : {}),
          },
        );
        return true;
      } catch (error) {
        if (isAzureVersionMismatch(error)) return false;
        throw error;
      } finally {
        source.destroy();
      }
    },
    async headFile(file) {
      return azureHeadToObjectHead(
        await requestContainerClient.getBlobClient(file.objectKey).getProperties(),
      );
    },
    async fileExists(file) {
      try {
        await requestContainerClient.getBlobClient(file.objectKey).getProperties();
        return true;
      } catch (error) {
        if (isAzureNotFound(error)) return false;
        throw error;
      }
    },
    async getFileBytes(file) {
      return await azureDownloadToBytes(
        await requestContainerClient.getBlobClient(file.objectKey).download(),
      );
    },
    async getFileRange(file, range) {
      const length = assertFileByteRange(file, range);
      try {
        return await azureDownloadToBoundedBytes(
          await requestContainerClient.getBlobClient(file.objectKey).download(range.start, length),
          file.objectKey,
          length,
        );
      } catch (error) {
        if (isAzureNotFound(error)) return null;
        throw error;
      }
    },
    async headObject(key) {
      try {
        return azureHeadToObjectHead(
          await requestContainerClient.getBlobClient(key).getProperties(),
        );
      } catch (error) {
        if (isAzureNotFound(error)) return null;
        throw error;
      }
    },
    async getObjectRange(args) {
      const length = assertRawObjectByteRange(args.key, args.start, args.endInclusive);
      try {
        const download = await requestContainerClient
          .getBlobClient(args.key)
          .download(args.start, length, { conditions: { ifMatch: args.expectedVersionToken } });
        if (!download.etag || download.etag !== args.expectedVersionToken) return null;
        return {
          bytes: await azureDownloadToBoundedBytes(download, args.key, length),
          versionToken: download.etag,
        };
      } catch (error) {
        if (isAzureNotFound(error) || isAzureVersionMismatch(error)) return null;
        throw error;
      }
    },
    async getObjectBytes(key) {
      let download: BlobDownloadResponseParsed;
      try {
        download = await requestContainerClient.getBlobClient(key).download();
      } catch (error) {
        if (isAzureNotFound(error)) {
          return null;
        }
        throw error;
      }
      const bytes = await completeObjectBody(key, download.contentLength, () =>
        azureDownloadToBytes(download),
      );
      return { bytes, ...(download.contentType ? { contentType: download.contentType } : {}) };
    },
    async deleteObject(key) {
      // deleteIfExists keeps the delete idempotent (a missing blob is a no-op).
      await requestContainerClient.getBlockBlobClient(key).deleteIfExists();
    },
    async listObjects(args) {
      const pages = requestContainerClient.listBlobsFlat({ prefix: args.prefix }).byPage({
        maxPageSize: listingPageSize(args.pageSize),
        ...(args.continuationToken ? { continuationToken: args.continuationToken } : {}),
      });
      const { value: page } = await pages.next();
      const objects: ListedObject[] = [];
      for (const entry of page?.segment.blobItems ?? []) {
        const lastModified = listedDate(entry.properties.lastModified);
        const bytes = parseContentLength(entry.properties.contentLength);
        if (!entry.name || !lastModified || bytes === undefined) continue;
        objects.push({ key: entry.name, bytes, lastModified });
      }
      const token = page?.continuationToken;
      return {
        objects,
        ...(typeof token === "string" && token ? { nextContinuationToken: token } : {}),
      };
    },
  };
  storage.createUpload = async (args) =>
    await planObjectUpload(args, {
      maxObjectBytes: AZURE_MAX_OBJECT_BYTES,
      maxSinglePutBytes: AZURE_MAX_SINGLE_PUT_BYTES,
      thresholdBytes: multipart.thresholdBytes,
      partBytes: multipart.partBytes,
      limits: AZURE_MULTIPART_LIMITS,
      single: async (expiresInSeconds) =>
        await storage.createPutUrl({
          key: args.key,
          contentType: args.contentType,
          ...(args.sha256 ? { sha256: args.sha256 } : {}),
          expiresInSeconds,
          ...(args.audience ? { audience: args.audience } : {}),
        }),
      // Put Block with a write SAS; the blob appears only when the server
      // commits the block list, with its content type and digest.
      parts: async (plan, expiresInSeconds) => {
        const blobUrl = presignContainerClient.getBlockBlobClient(args.key).url;
        const sas = await signSas({
          containerName: settings.objectStorageBucket,
          blobName: args.key,
          permissions: BlobSASPermissions.parse("w"),
          expiresOn: new Date(Date.now() + expiresInSeconds * 1000),
        });
        return {
          partUploadId: null,
          parts: plan.parts.map((part) => ({
            ...part,
            url: `${blobUrl}?comp=block&blockid=${encodeURIComponent(azureBlockId(part.partNumber))}&${sas}`,
            requiredHeaders: {},
          })),
        };
      },
    });
  storage.completeUpload = async (args) => {
    const blob = requestContainerClient.getBlockBlobClient(args.key);
    let uncommitted: { name: string; size: number }[];
    try {
      uncommitted = (await blob.getBlockList("uncommitted")).uncommittedBlocks ?? [];
    } catch (error) {
      if (!isAzureNotFound(error)) throw error;
      uncommitted = [];
    }
    const parts = uncommitted.flatMap((block) => {
      const partNumber = azureBlockPartNumber(block.name);
      return partNumber === null ? [] : [{ partNumber, sizeBytes: block.size, id: block.name }];
    });
    const check = recordedPartsMatch(parts, args.sizeBytes);
    if (!check.ok) {
      // A blob already whole from an earlier commit stands; Azure discards
      // the leftover blocks itself.
      try {
        const properties = await blob.getProperties();
        if (parseContentLength(properties.contentLength) === args.sizeBytes) return;
      } catch (error) {
        if (!isAzureNotFound(error)) throw error;
      }
      throw new ObjectUploadIncompleteError(args.key, check.reason);
    }
    await blob.commitBlockList(
      parts.sort((left, right) => left.partNumber - right.partNumber).map((part) => part.id),
      {
        blobHTTPHeaders: { blobContentType: args.contentType },
        ...(args.sha256 ? { metadata: { sha256: args.sha256 } } : {}),
      },
    );
  };
  // Azure discards uncommitted blocks itself after a week.
  storage.abortUpload = async () => undefined;
  return storage;
}

/** Azure stages a stream in blocks of this size: 1 MiB, or larger so the
 * whole object fits its 50,000-block limit. */
function azureStreamBlockBytes(byteSize: number): number {
  const spread = Math.ceil(Math.max(0, byteSize) / AZURE_MULTIPART_LIMITS.maxParts);
  return Math.min(
    AZURE_MULTIPART_LIMITS.maxPartBytes,
    Math.max(INTERNAL_STREAM_BUFFER_BYTES, Math.ceil(spread / 1024 ** 2) * 1024 ** 2),
  );
}

function isAzureNotFound(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    (error as { statusCode?: unknown }).statusCode === 404
  );
}

function isAzureVersionMismatch(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    (error as { statusCode?: unknown }).statusCode === 412
  );
}

/**
 * The Azure clients and SAS signer for the configured sign-in. Shared Key
 * signs URLs with the account key. An identity signs in with an Entra token
 * for every server-side call and signs URLs as user delegation SAS, so no
 * operation needs Shared Key.
 */
function azureBlobAccess(settings: ObjectStorageSettings): {
  requestServiceClient: AzureBlobServiceClient;
  presignServiceClient: AzureBlobServiceClient;
  signSas: (values: BlobSASSignatureValues & { expiresOn: Date }) => Promise<string>;
} {
  const { BlobServiceClient, generateBlobSASQueryParameters } = azureSdk();
  const auth = settings.objectStorageAzureAuth;
  if (auth === "deployment_identity" || auth === "managed_identity") {
    const accountName = settings.objectStorageAzureAccountName;
    if (!accountName) {
      throw new Error(
        `OPENGENI_OBJECT_STORAGE_AZURE_AUTH=${auth} needs OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME`,
      );
    }
    const client = new BlobServiceClient(
      azureBlobServiceUrl(settings),
      azureBlobTokenCredential(
        azureBlobTokenSource(
          azureBlobIdentityCredential({ ...settings, objectStorageAzureAuth: auth }),
        ),
      ),
    );
    const delegationKey = createAzureUserDelegationKeySource(async (startsOn, expiresOn) => {
      const key = await client.getUserDelegationKey(startsOn, expiresOn);
      return {
        signedObjectId: key.signedObjectId,
        signedTenantId: key.signedTenantId,
        signedStartsOn: key.signedStartsOn,
        signedExpiresOn: key.signedExpiresOn,
        signedService: key.signedService,
        signedVersion: key.signedVersion,
        ...(key.signedDelegatedUserTenantId
          ? { signedDelegatedUserTenantId: key.signedDelegatedUserTenantId }
          : {}),
        value: key.value,
      };
    });
    return {
      requestServiceClient: client,
      presignServiceClient: client,
      async signSas(values) {
        return generateBlobSASQueryParameters(
          values,
          await delegationKey(values.expiresOn),
          accountName,
        ).toString();
      },
    };
  }
  const sharedKey = azureSharedKeyCredential(settings);
  const requestServiceClient = settings.objectStorageAzureConnectionString
    ? BlobServiceClient.fromConnectionString(settings.objectStorageAzureConnectionString)
    : new BlobServiceClient(azureBlobServiceUrl(settings), sharedKey);
  return {
    requestServiceClient,
    presignServiceClient: settings.objectStorageAzureEndpoint
      ? new BlobServiceClient(azureBlobServiceUrl(settings), sharedKey)
      : requestServiceClient,
    async signSas(values) {
      return generateBlobSASQueryParameters(values, sharedKey).toString();
    },
  };
}

function azureSharedKeyCredential(settings: ObjectStorageSettings): StorageSharedKeyCredential {
  const { StorageSharedKeyCredential } = azureSdk();
  if (settings.objectStorageAzureConnectionString) {
    const parsed = parseConnectionString(settings.objectStorageAzureConnectionString);
    if (parsed.AccountName && parsed.AccountKey) {
      return new StorageSharedKeyCredential(parsed.AccountName, parsed.AccountKey);
    }
    throw new Error(
      "Azure Blob connection string must include AccountName and AccountKey to create presigned URLs",
    );
  }
  if (!settings.objectStorageAzureAccountName || !settings.objectStorageAzureAccountKey) {
    throw new Error("Azure Blob storage requires account name and account key");
  }
  return new StorageSharedKeyCredential(
    settings.objectStorageAzureAccountName,
    settings.objectStorageAzureAccountKey,
  );
}

function azureBlobServiceUrl(settings: ObjectStorageSettings): string {
  if (settings.objectStorageAzureEndpoint) {
    return settings.objectStorageAzureEndpoint.replace(/\/+$/, "");
  }
  if (!settings.objectStorageAzureAccountName) {
    throw new Error("Azure Blob storage requires account name");
  }
  return `https://${settings.objectStorageAzureAccountName}.blob.core.windows.net`;
}

function parseConnectionString(value: string): Record<string, string> {
  return Object.fromEntries(
    value
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const index = part.indexOf("=");
        return index === -1 ? [part, ""] : [part.slice(0, index), part.slice(index + 1)];
      }),
  );
}

function gcsClientOptions(settings: ObjectStorageSettings): StorageOptions {
  const options: StorageOptions = {
    ...(settings.objectStorageGcsProjectId
      ? { projectId: settings.objectStorageGcsProjectId }
      : {}),
    ...(settings.objectStorageGcsKeyFilename
      ? { keyFilename: settings.objectStorageGcsKeyFilename }
      : {}),
    ...(settings.objectStorageGcsApiEndpoint
      ? { apiEndpoint: settings.objectStorageGcsApiEndpoint }
      : {}),
  };
  if (settings.objectStorageGcsCredentialsJson) {
    options.credentials = parseGcsCredentials(settings.objectStorageGcsCredentialsJson);
  }
  return options;
}

function parseGcsCredentials(raw: string): Record<string, string> {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("GCS credentials JSON must be an object");
  }
  return parsed as Record<string, string>;
}

function parseContentLength(value: string | number | undefined): number | undefined {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function stringMetadata(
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

function azureHeadToObjectHead(head: BlobGetPropertiesResponse): ObjectHead {
  return objectHead({
    contentLength: head.contentLength,
    contentType: head.contentType,
    metadata: head.metadata,
    versionToken: head.etag,
  });
}

function gcsGenerationToken(generation: unknown): string | undefined {
  return generation === undefined || generation === null ? undefined : String(generation);
}

async function azureDownloadToBytes(download: BlobDownloadResponseParsed): Promise<Uint8Array> {
  if (!download.readableStreamBody) {
    throw new Error("Azure Blob download response did not include a readable body");
  }
  const chunks: Uint8Array[] = [];
  for await (const chunk of download.readableStreamBody as AsyncIterable<
    Uint8Array | Buffer | string
  >) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function azureDownloadToBoundedBytes(
  download: BlobDownloadResponseParsed,
  objectKey: string,
  expectedBytes: number,
): Promise<Uint8Array> {
  if (!download.readableStreamBody) {
    throw new Error("Azure Blob download response did not include a readable body");
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of download.readableStreamBody as AsyncIterable<
    Uint8Array | Buffer | string
  >) {
    const normalized = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    bytes += normalized.byteLength;
    if (bytes > expectedBytes) {
      throw new Error(`Object range exceeded requested length: ${objectKey}`);
    }
    chunks.push(normalized);
  }
  if (bytes !== expectedBytes) {
    throw new Error(
      `Object range length mismatch for ${objectKey}: expected ${expectedBytes}, received ${bytes}`,
    );
  }
  return Buffer.concat(chunks, bytes);
}

function assertFileByteRange(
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

function assertRawObjectByteRange(key: string, start: number, endInclusive: number): number {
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

function exactRangeBytes(bytes: Uint8Array, objectKey: string, expectedBytes: number): Uint8Array {
  if (bytes.byteLength !== expectedBytes) {
    throw new Error(
      `Object range length mismatch for ${objectKey}: expected ${expectedBytes}, received ${bytes.byteLength}`,
    );
  }
  return bytes;
}

function objectHead(input: {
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
