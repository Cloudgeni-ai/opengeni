import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RETAINED_OUTPUT_MAX_PAGE_BYTES, type FileAsset } from "@opengeni/contracts";
import {
  completeObjectUpload,
  createObjectStorage,
  createObjectUpload,
  ObjectUploadIncompleteError,
  objectUploadRecord,
  retryWhileMissing,
  type ObjectStorage,
} from "@opengeni/storage";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { testSettings } from "@opengeni/testing/settings";

const BUCKET = "opengeni-files";
const MiB = 1024 * 1024;

describe("real S3-compatible object storage", () => {
  let services: TestServices;

  beforeAll(async () => {
    services = await startTestServices({ temporal: false, objectStorage: true });
  }, 180_000);

  afterAll(async () => {
    await services?.down();
  }, 60_000);

  function liveStorage(options?: Parameters<typeof createObjectStorage>[1]): ObjectStorage {
    return createObjectStorage(
      testSettings({
        objectStorageBackend: "s3-compatible",
        objectStorageBucket: BUCKET,
        objectStorageEndpoint: services.objectStorageEndpoint!,
        objectStorageAccessKeyId: services.objectStorageAccessKeyId!,
        objectStorageSecretAccessKey: services.objectStorageSecretAccessKey!,
        objectStorageForcePathStyle: true,
      }),
      options,
    )!;
  }

  test("reads exact bytes from a retained multi-megabyte object", async () => {
    const storage = liveStorage();

    const body = new Uint8Array(4 * 1024 * 1024);
    for (let index = 0; index < body.byteLength; index += 1) body[index] = index % 251;
    const sha256 = digest(body);
    const objectKey = `retained-output-integration/${crypto.randomUUID()}.bin`;
    const file = fileAsset(body.byteLength, objectKey, sha256);

    try {
      await storage.putObject({
        key: objectKey,
        contentType: file.contentType,
        body,
        sha256,
      });

      const head = await retryWhileMissing(async () => {
        if (!(await storage.fileExists(file))) return null;
        return await storage.headFile(file);
      });
      expect(head).not.toBeNull();
      expect(head.ContentLength).toBe(body.byteLength);
      expect(head.ContentType).toBe(file.contentType);
      expect(head.Metadata?.sha256).toBe(sha256);
      expect(head.VersionToken).toBeString();
      expect(head.VersionToken).toBe((await storage.headObject!(objectKey))?.VersionToken);

      const range = { start: 2_000_000, end: 2_123_456 };
      const expected = body.slice(range.start, range.end + 1);
      const selected = await storage.getFileRange(file, range);
      expect(selected?.byteLength).toBe(expected.byteLength);
      expect(selected).toEqual(expected);
      expect(digest(selected!)).toBe(digest(expected));

      const missing = fileAsset(body.byteLength, `${objectKey}.missing`, sha256);
      expect(await storage.getFileRange(missing, { start: 0, end: 63 })).toBeNull();

      await expect(
        storage.getFileRange(file, {
          start: 0,
          end: RETAINED_OUTPUT_MAX_PAGE_BYTES,
        }),
      ).rejects.toThrow("exceeds");
    } finally {
      await storage.deleteObject(objectKey);
    }
  }, 30_000);

  test("a presigned upload stores its checksum, and a changed checksum is refused", async () => {
    const storage = liveStorage();

    const body = new TextEncoder().encode("uploaded through a presigned URL\n");
    const sha256 = digest(body);
    const objectKey = `presigned-upload-integration/${crypto.randomUUID()}.txt`;
    const file = fileAsset(body.byteLength, objectKey, sha256);
    try {
      const put = await storage.createPutUrl({
        key: objectKey,
        contentType: "text/plain",
        sha256,
      });
      // The checksum is signed wherever it travels: in the URL on a store
      // that keeps query metadata, otherwise as a required header. Changing
      // it is refused either way.
      const forged = "0".repeat(64);
      const altered = put.requiredHeaders["x-amz-meta-sha256"]
        ? await fetch(put.url, {
            method: "PUT",
            headers: { ...put.requiredHeaders, "x-amz-meta-sha256": forged },
            body,
          })
        : await fetch(
            put.url.replace(`x-amz-meta-sha256=${sha256}`, `x-amz-meta-sha256=${forged}`),
            {
              method: "PUT",
              headers: put.requiredHeaders,
              body,
            },
          );
      expect(altered.ok).toBe(false);
      if (put.requiredHeaders["x-amz-meta-sha256"]) {
        const omitted = await fetch(put.url, {
          method: "PUT",
          headers: { "content-type": "text/plain" },
          body,
        });
        expect(omitted.ok).toBe(false);
      } else {
        expect(new URL(put.url).searchParams.get("x-amz-meta-sha256")).toBe(sha256);
      }

      const uploaded = await fetch(put.url, {
        method: "PUT",
        headers: put.requiredHeaders,
        body,
      });
      expect(uploaded.status).toBe(200);

      const head = await retryWhileMissing(async () => {
        if (!(await storage.fileExists(file))) return null;
        return await storage.headFile(file);
      });
      expect(head.ContentLength).toBe(body.byteLength);
      expect(head.Metadata?.sha256).toBe(sha256);
    } finally {
      await storage.deleteObject(objectKey);
    }
  }, 30_000);

  test("signed part PUTs, a resumed plan and completion make one verified object", async () => {
    const storage = liveStorage({ multipartThresholdBytes: 0, multipartPartSizeBytes: 5 * MiB });
    const sizeBytes = 12 * MiB + 7;
    const whole = objectBytes(0, sizeBytes);
    const sha256 = createHash("sha256").update(whole).digest("hex");
    const key = `multipart-integration/${crypto.randomUUID()}.bin`;
    const args = { key, contentType: "application/octet-stream", sha256, sizeBytes };
    try {
      const first = await createObjectUpload(storage, { ...args, allowMultipart: true });
      if (first.kind !== "multipart") throw new Error("expected parts");
      expect(first.parts).toHaveLength(3);
      const put = async (part: (typeof first.parts)[number]) => {
        const response = await fetch(part.url, {
          method: "PUT",
          headers: part.requiredHeaders,
          body: whole.subarray(part.offset, part.offset + part.sizeBytes),
        });
        expect(response.status).toBe(200);
      };
      // The uploader stops after one part; completing reports the rest missing.
      await put(first.parts[0]!);
      const record = objectUploadRecord(first);
      await expect(
        completeObjectUpload(storage, { ...args, upload: record }),
      ).rejects.toBeInstanceOf(ObjectUploadIncompleteError);
      // Planning again from the recorded plan reuses the same part upload;
      // the uploader sends the parts it has not sent yet.
      const resumed = await createObjectUpload(storage, {
        ...args,
        allowMultipart: true,
        resume: record,
      });
      if (resumed.kind !== "multipart") throw new Error("expected parts");
      expect(resumed.partUploadId).toBe(first.partUploadId);
      await Promise.all(resumed.parts.slice(1).map(put));
      await completeObjectUpload(storage, { ...args, upload: record });
      // Completing again is a no-op.
      await completeObjectUpload(storage, { ...args, upload: record });
      const head = await storage.headObject!(key);
      expect(head?.ContentLength).toBe(sizeBytes);
      expect(head?.ContentType).toBe("application/octet-stream");
      expect(head?.Metadata?.sha256).toBe(sha256);
      const stored = await storage.getObjectBytes(key);
      expect(createHash("sha256").update(stored!.bytes).digest("hex")).toBe(sha256);
    } finally {
      await storage.deleteObject(key).catch(() => undefined);
    }
  }, 60_000);

  test("a stream larger than the threshold is stored in parts", async () => {
    const storage = liveStorage({
      streamMultipartThresholdBytes: 5 * MiB,
      multipartPartSizeBytes: 5 * MiB,
    });
    const sizeBytes = 11 * MiB + 1;
    const key = `multipart-integration/${crypto.randomUUID()}.bin`;
    const hash = createHash("sha256");
    async function* chunks() {
      for (let offset = 0; offset < sizeBytes; offset += MiB) {
        const chunk = objectBytes(offset, Math.min(MiB, sizeBytes - offset));
        hash.update(chunk);
        yield chunk;
      }
    }
    try {
      await storage.putObjectStream!({
        key,
        contentType: "application/octet-stream",
        chunks: chunks(),
        byteSize: sizeBytes,
      });
      const head = await storage.headObject!(key);
      expect(head?.ContentLength).toBe(sizeBytes);
      // A multipart object's ETag names its part count.
      expect(String(head?.VersionToken ?? "")).toMatch(/-3"?$/u);
    } finally {
      await storage.deleteObject(key).catch(() => undefined);
    }
  }, 60_000);
});

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fileAsset(sizeBytes: number, objectKey: string, sha256: string): FileAsset {
  return {
    id: crypto.randomUUID(),
    workspaceId: "11111111-1111-4111-8111-111111111111",
    status: "ready",
    filename: "output.bin",
    safeFilename: "output.bin",
    contentType: "application/octet-stream",
    sizeBytes,
    sha256,
    bucket: BUCKET,
    objectKey,
    createdAt: "2026-07-23T00:00:00.000Z",
    updatedAt: "2026-07-23T00:00:00.000Z",
  };
}

/** Deterministic bytes of the object, generated where they are needed. */
function objectBytes(offset: number, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) bytes[index] = ((offset + index) * 31) % 251;
  return bytes;
}
