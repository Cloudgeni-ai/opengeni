import type { GetObjectCommandOutput, S3ClientConfig } from "@aws-sdk/client-s3";
import type { ObjectStorageSettings } from "@opengeni/config";
import { Readable } from "node:stream";
import {
  DOWNLOAD_URL_TTL_SECONDS,
  type ListedObject,
  MAX_SINGLE_PUT_SIZE_BYTES,
  type ObjectStorage,
  UPLOAD_URL_TTL_SECONDS,
} from "./contract";
import { type ResolvedMultipartOptions, fixedSizeParts, planObjectUpload } from "./multipart";
import {
  type CompleteObjectUploadArgs,
  ObjectUploadIncompleteError,
  S3_MAX_OBJECT_BYTES,
  S3_MULTIPART_LIMITS,
  planMultipartUpload,
  recordedPartsMatch,
} from "./object-upload";
import {
  INTERNAL_STREAM_BUFFER_BYTES,
  assertFileByteRange,
  assertRawObjectByteRange,
  completeObjectBody,
  listedDate,
  listingPageSize,
  objectHead,
  parseContentLength,
} from "./object-values";
import { s3Sdk } from "./provider-sdks";
import { discardResponseBody } from "@opengeni/network/stalled-read";
import {
  S3MetadataProbeError,
  S3_METADATA_PROBE_PREFIX,
  S3_METADATA_PROBE_RETRY_MS,
  S3_METADATA_PROBE_TIMEOUT_MS,
  S3_SHA256_METADATA_HEADER,
  probeErrorSummary,
  s3MetadataProbes,
} from "./s3-metadata-probe";
import { OBJECT_READ_STALL_MS, type ObjectRead, failWhenObjectReadStalls } from "./stalled-read";

const S3_SHA256_CHECKSUM_HEADER = "x-amz-checksum-sha256";

export function createS3CompatibleObjectStorage(
  settings: ObjectStorageSettings,
  multipart: ResolvedMultipartOptions,
  readStallMs: number = OBJECT_READ_STALL_MS,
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
  // The SDK never gives up on a store that stops answering, so every read
  // stops once nothing has arrived for a while. A slow read that still moves
  // may take as long as it needs.
  const reading = <T>(work: (read: ObjectRead) => Promise<T>): Promise<T> =>
    failWhenObjectReadStalls(readStallMs, work);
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
      // S3 compares the body with a signed checksum header and refuses other
      // content; a store without that check ignores the header.
      const checksum =
        args.verifySha256 && args.sha256
          ? Buffer.from(args.sha256, "hex").toString("base64")
          : null;
      const signedHeaders = new Set([
        ...(signedHeader ? [S3_SHA256_METADATA_HEADER] : []),
        ...(checksum ? [S3_SHA256_CHECKSUM_HEADER] : []),
      ]);
      const requiredHeaders: Record<string, string> = {
        "content-type": args.contentType,
        ...(checksum ? { [S3_SHA256_CHECKSUM_HEADER]: checksum } : {}),
        // Azure and GCS sign their metadata headers and return them here the
        // same way.
        ...(signedHeader ? { [S3_SHA256_METADATA_HEADER]: args.sha256! } : {}),
      };
      const command = new PutObjectCommand({
        Bucket: settings.objectStorageBucket,
        Key: args.key,
        ContentType: args.contentType,
        Metadata: args.sha256 ? { sha256: args.sha256 } : undefined,
        ...(checksum ? { ChecksumSHA256: checksum } : {}),
      });
      return {
        url: await getSignedUrl(
          args.audience === "sandbox" ? sandboxPresignClient : presignClient,
          command,
          {
            expiresIn,
            ...(signedHeaders.size > 0 ? { unhoistableHeaders: signedHeaders } : {}),
          },
        ),
        requiredHeaders,
        expiresAt: new Date(Date.now() + expiresIn * 1000),
      };
    }
  };
  const s3ObjectSize = async (key: string): Promise<number | null> => {
    try {
      const head = await reading((read) =>
        requestClient.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }), {
          abortSignal: read.signal,
        }),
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
      const page = await reading((read) =>
        requestClient.send(
          new ListPartsCommand({
            Bucket: bucketName,
            Key: key,
            UploadId: uploadId,
            ...(marker ? { PartNumberMarker: marker } : {}),
          }),
          { abortSignal: read.signal },
        ),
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
        // Awaited above or after the loop; until then the source may still be
        // producing, or fail first, and the part's failure must stay handled.
        inFlight.catch(() => undefined);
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
            ...(args.verifySha256 ? { verifySha256: true } : {}),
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
      const head = await reading((read) =>
        requestClient.send(
          new HeadObjectCommand({
            Bucket: file.bucket,
            Key: file.objectKey,
          }),
          { abortSignal: read.signal },
        ),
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
        await reading((read) =>
          requestClient.send(
            new HeadObjectCommand({
              Bucket: file.bucket,
              Key: file.objectKey,
            }),
            { abortSignal: read.signal },
          ),
        );
        return true;
      } catch (error) {
        if (isS3NotFound(error)) return false;
        throw error;
      }
    },
    async getFileBytes(file) {
      return await reading(async (read) => {
        const result = await requestClient.send(
          new GetObjectCommand({
            Bucket: file.bucket,
            Key: file.objectKey,
          }),
          { abortSignal: read.signal },
        );
        return await s3BodyToBytes(result.Body, file.objectKey, read);
      });
    },
    async getFileRange(file, range) {
      const length = assertFileByteRange(file, range);
      try {
        return await reading(async (read) => {
          const result = await requestClient.send(
            new GetObjectCommand({
              Bucket: file.bucket,
              Key: file.objectKey,
              Range: `bytes=${range.start}-${range.end}`,
            }),
            { abortSignal: read.signal },
          );
          return await s3BodyToBoundedBytes(result.Body, file.objectKey, length, read);
        });
      } catch (error) {
        if (isS3NotFound(error)) return null;
        throw error;
      }
    },
    async headObject(key) {
      try {
        const head = await reading((read) =>
          requestClient.send(
            new HeadObjectCommand({ Bucket: settings.objectStorageBucket, Key: key }),
            { abortSignal: read.signal },
          ),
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
        return await reading(async (read) => {
          const result = await requestClient.send(
            new GetObjectCommand({
              Bucket: settings.objectStorageBucket,
              Key: args.key,
              Range: `bytes=${args.start}-${args.endInclusive}`,
              IfMatch: args.expectedVersionToken,
            }),
            { abortSignal: read.signal },
          );
          if (!result.ETag || result.ETag !== args.expectedVersionToken) return null;
          return {
            bytes: await s3BodyToBoundedBytes(result.Body, args.key, length, read),
            versionToken: result.ETag,
          };
        });
      } catch (error) {
        if (isS3NotFound(error) || isS3VersionMismatch(error)) return null;
        throw error;
      }
    },
    async getObjectBytes(key) {
      let result: GetObjectCommandOutput;
      try {
        result = await reading((read) =>
          requestClient.send(
            new GetObjectCommand({
              Bucket: settings.objectStorageBucket,
              Key: key,
            }),
            { abortSignal: read.signal },
          ),
        );
      } catch (error) {
        if (isS3NotFound(error)) {
          return null;
        }
        throw error;
      }
      const bytes = await completeObjectBody(key, result.ContentLength, () =>
        reading((read) => s3BodyToBytes(result.Body, key, read)),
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
      const response = await reading((read) =>
        requestClient.send(
          new ListObjectsV2Command({
            Bucket: settings.objectStorageBucket,
            Prefix: args.prefix,
            MaxKeys: listingPageSize(args.pageSize),
            ...(args.continuationToken ? { ContinuationToken: args.continuationToken } : {}),
          }),
          { abortSignal: read.signal },
        ),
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

async function s3BodyToBytes(
  body: unknown,
  objectKey: string,
  read: ObjectRead,
): Promise<Uint8Array> {
  if (!body) {
    throw new Error(`Object body is empty: ${objectKey}`);
  }
  // Chunk by chunk, so a read that still moves is told from a stalled one.
  if (typeof body === "object" && Symbol.asyncIterator in body) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of read.follow(body as AsyncIterable<Uint8Array | string>)) {
      const normalized = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += normalized.byteLength;
      chunks.push(normalized);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
  return await (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
}

async function s3BodyToBoundedBytes(
  body: unknown,
  objectKey: string,
  expectedBytes: number,
  read: ObjectRead,
): Promise<Uint8Array> {
  if (!body) {
    throw new Error(`Object body is empty: ${objectKey}`);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of read.follow(body as AsyncIterable<Uint8Array | string>)) {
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
