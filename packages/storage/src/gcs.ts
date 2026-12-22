import type { GetSignedUrlConfig, StorageOptions } from "@google-cloud/storage";
import type { ObjectStorageSettings } from "@opengeni/config";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DOWNLOAD_URL_TTL_SECONDS,
  type ListedObject,
  type ObjectStorage,
  UPLOAD_URL_TTL_SECONDS,
} from "./contract";
import { planObjectUpload } from "./multipart";
import { GCS_MAX_OBJECT_BYTES } from "./object-upload";
import {
  INTERNAL_STREAM_BUFFER_BYTES,
  assertFileByteRange,
  assertRawObjectByteRange,
  exactRangeBytes,
  listedDate,
  listingPageSize,
  objectHead,
  parseContentLength,
  stringMetadata,
} from "./object-values";
import { gcsSdk } from "./provider-sdks";

export function createGcsObjectStorage(settings: ObjectStorageSettings): ObjectStorage {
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

function gcsGenerationToken(generation: unknown): string | undefined {
  return generation === undefined || generation === null ? undefined : String(generation);
}
