import type { BlobDownloadResponseParsed, BlobGetPropertiesResponse } from "@azure/storage-blob";
import type { ObjectStorageSettings } from "@opengeni/config";
import { Readable } from "node:stream";
import { azureBlobAccess } from "./azure-access";
import {
  DOWNLOAD_URL_TTL_SECONDS,
  type ListedObject,
  type ObjectHead,
  type ObjectStorage,
  UPLOAD_URL_TTL_SECONDS,
} from "./contract";
import { type ResolvedMultipartOptions, planObjectUpload } from "./multipart";
import {
  AZURE_MAX_OBJECT_BYTES,
  AZURE_MAX_SINGLE_PUT_BYTES,
  AZURE_MULTIPART_LIMITS,
  ObjectUploadIncompleteError,
  azureBlockId,
  azureBlockPartNumber,
  recordedPartsMatch,
} from "./object-upload";
import {
  INTERNAL_STREAM_BUFFER_BYTES,
  INTERNAL_STREAM_CONCURRENCY,
  assertFileByteRange,
  assertRawObjectByteRange,
  completeObjectBody,
  listedDate,
  listingPageSize,
  objectHead,
  parseContentLength,
} from "./object-values";
import { azureSdk } from "./provider-sdks";

export function createAzureBlobObjectStorage(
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

function azureHeadToObjectHead(head: BlobGetPropertiesResponse): ObjectHead {
  return objectHead({
    contentLength: head.contentLength,
    contentType: head.contentType,
    metadata: head.metadata,
    versionToken: head.etag,
  });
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
