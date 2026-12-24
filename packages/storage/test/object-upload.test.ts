import { createHash } from "node:crypto";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { BlockBlobClient } from "@azure/storage-blob";
import { getSettings } from "@opengeni/config";
import {
  AZURE_MAX_OBJECT_BYTES,
  AZURE_MAX_SINGLE_PUT_BYTES,
  AZURE_MULTIPART_LIMITS,
  azureBlockId,
  azureBlockPartNumber,
  createObjectStorage,
  abortObjectUpload,
  completeObjectUpload,
  createObjectUpload,
  GCS_MAX_OBJECT_BYTES,
  MAX_SIGNED_URL_TTL_SECONDS,
  MAX_SINGLE_PUT_SIZE_BYTES,
  objectStorageMaxObjectBytes,
  ObjectTooLargeError,
  ObjectUploadIncompleteError,
  objectUploadRecord,
  planMultipartUpload,
  recordedPartsMatch,
  S3_MAX_OBJECT_BYTES,
  S3_MAX_SINGLE_PUT_BYTES,
  S3_MIN_PART_BYTES,
  S3_MULTIPART_LIMITS,
  signedUploadTarget,
  signedUploadTtlSeconds,
  type ObjectStorage,
} from "../src";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

function s3Storage(options: Parameters<typeof createObjectStorage>[1] = {}): ObjectStorage {
  return createObjectStorage(
    {
      ...getSettings(),
      objectStorageBackend: "s3-compatible",
      objectStorageBucket: "test-bucket",
      objectStorageEndpoint: "http://127.0.0.1:1",
      objectStorageInternalEndpoint: undefined,
      objectStorageSandboxEndpoint: undefined,
      objectStorageAccessKeyId: "synthetic-test",
      objectStorageSecretAccessKey: "synthetic-test",
      objectStorageForcePathStyle: true,
    },
    options,
  )!;
}

describe("upload plans", () => {
  test("split an object into equal parts within the backend's limits", () => {
    const plan = planMultipartUpload(12 * MiB + 3, S3_MULTIPART_LIMITS, S3_MIN_PART_BYTES);
    expect(plan.partSizeBytes).toBe(5 * MiB);
    expect(plan.parts).toEqual([
      { partNumber: 1, offset: 0, sizeBytes: 5 * MiB },
      { partNumber: 2, offset: 5 * MiB, sizeBytes: 5 * MiB },
      { partNumber: 3, offset: 10 * MiB, sizeBytes: 2 * MiB + 3 },
    ]);
    // S3 parts are at least 5 MiB, whatever the preference.
    expect(planMultipartUpload(11 * MiB, S3_MULTIPART_LIMITS, 1).partSizeBytes).toBe(5 * MiB);
  });

  test("grow parts for very large objects and refuse only what the backend cannot store", () => {
    const plan = planMultipartUpload(S3_MAX_OBJECT_BYTES, S3_MULTIPART_LIMITS);
    expect(plan.parts.length).toBeLessThanOrEqual(10_000);
    expect(plan.parts.at(-1)!.offset + plan.parts.at(-1)!.sizeBytes).toBe(S3_MAX_OBJECT_BYTES);
    expect(plan.parts.every((part) => part.sizeBytes <= 5 * GiB)).toBe(true);
    const azure = planMultipartUpload(100 * 1024 * GiB, AZURE_MULTIPART_LIMITS);
    expect(azure.parts.length).toBeLessThanOrEqual(50_000);
    expect(() =>
      planMultipartUpload(
        S3_MULTIPART_LIMITS.maxParts * S3_MULTIPART_LIMITS.maxPartBytes + 1,
        S3_MULTIPART_LIMITS,
      ),
    ).toThrow(ObjectTooLargeError);
  });

  test("recorded parts must cover the object exactly", () => {
    const parts = (sizes: number[]) =>
      sizes.map((sizeBytes, i) => ({ partNumber: i + 1, sizeBytes }));
    expect(recordedPartsMatch(parts([5, 5, 2]), 12)).toEqual({ ok: true });
    expect(recordedPartsMatch(parts([5, 5]), 12)).toEqual({
      ok: false,
      reason: "2 of 3 parts were uploaded",
    });
    expect(
      recordedPartsMatch(
        [
          { partNumber: 1, sizeBytes: 5 },
          { partNumber: 3, sizeBytes: 2 },
        ],
        12,
      ),
    ).toEqual({ ok: false, reason: "part 2 is missing" });
    expect(recordedPartsMatch(parts([5, 4, 3]), 12).ok).toBe(false);
    expect(recordedPartsMatch([], 12)).toEqual({ ok: false, reason: "no parts were uploaded" });
  });

  test("signed upload lifetimes cover a slow connection, at most a week", () => {
    expect(signedUploadTtlSeconds(0, 900)).toBe(900);
    expect(signedUploadTtlSeconds(256 * 1024 * 100, 900)).toBe(1_000);
    expect(signedUploadTtlSeconds(5 * 1024 * GiB, 900)).toBe(MAX_SIGNED_URL_TTL_SECONDS);
  });

  test("Azure block ids have one length and map back to their part", () => {
    expect(azureBlockId(1).length).toBe(azureBlockId(50_000).length);
    expect(azureBlockPartNumber(azureBlockId(42))).toBe(42);
  });
});

describe("S3 uploads in parts (SDK stubs, no provider)", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("a small file is one signed PUT and a large one gets signed parts", async () => {
    const commands: string[] = [];
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        commands.push((command as object).constructor.name);
        if (command instanceof CreateMultipartUploadCommand) return { UploadId: "upload-1" };
        throw new Error(`unexpected ${(command as object).constructor.name}`);
      }) as never),
    );
    const storage = s3Storage({
      multipartThresholdBytes: 6 * MiB,
      multipartPartSizeBytes: 5 * MiB,
    });
    const small = await createObjectUpload(storage, {
      key: "files/small.bin",
      contentType: "application/octet-stream",
      sizeBytes: 6 * MiB,
      allowMultipart: true,
    });
    expect(small.kind).toBe("single");
    expect(objectUploadRecord(small)).toEqual({ kind: "single" });
    expect(commands).toEqual([]);

    const large = await createObjectUpload(storage, {
      key: "files/large.bin",
      contentType: "application/octet-stream",
      sha256: "a".repeat(64),
      sizeBytes: 12 * MiB,
      allowMultipart: true,
    });
    expect(large.kind).toBe("multipart");
    if (large.kind !== "multipart") throw new Error("expected parts");
    expect(large.parts.map((part) => [part.partNumber, part.offset, part.sizeBytes])).toEqual([
      [1, 0, 5 * MiB],
      [2, 5 * MiB, 5 * MiB],
      [3, 10 * MiB, 2 * MiB],
    ]);
    for (const part of large.parts) {
      const url = new URL(part.url);
      expect(url.searchParams.get("uploadId")).toBe("upload-1");
      expect(url.searchParams.get("partNumber")).toBe(String(part.partNumber));
    }
    // No bucket-wide listing: the upload id goes on the row instead.
    expect(commands).toEqual(["CreateMultipartUploadCommand"]);
    expect(objectUploadRecord(large)).toEqual({ kind: "parts", partUploadId: "upload-1" });
    const target = signedUploadTarget(large);
    expect("parts" in target && target.parts.length).toBe(3);
  });

  test("a planned upload's sha256 reaches S3 wherever the store keeps it, and parts carry none", async () => {
    // A single PUT is signed exactly as createPutUrl signs one: a store that
    // drops x-amz-meta-* from the query string (Cloudflare R2; and any store
    // until its probe succeeds, as here, where it cannot be reached) gets the
    // sha256 as a signed header the uploader must send, and AWS S3 keeps it
    // in the signed URL. Parts never carry it: it is set on the server's own
    // CreateMultipartUpload request, so part PUTs need no metadata at all.
    const created: unknown[] = [];
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        if (command instanceof CreateMultipartUploadCommand) {
          created.push(command.input);
          return { UploadId: "upload-1" };
        }
        throw new Error(`unexpected ${(command as object).constructor.name}`);
      }) as never),
    );
    const storage = s3Storage({
      multipartThresholdBytes: 6 * MiB,
      multipartPartSizeBytes: 5 * MiB,
    });
    const sha256 = "a".repeat(64);
    const noMetadataQuery = (signed: string) =>
      expect(
        [...new URL(signed).searchParams.keys()].filter((name) =>
          name.toLowerCase().startsWith("x-amz-meta-"),
        ),
      ).toEqual([]);

    const single = await createObjectUpload(storage, {
      key: "files/small.bin",
      contentType: "application/octet-stream",
      sha256,
      sizeBytes: 6 * MiB,
      allowMultipart: true,
    });
    if (single.kind !== "single") throw new Error("expected one PUT");
    expect(single.requiredHeaders).toEqual({
      "content-type": "application/octet-stream",
      "x-amz-meta-sha256": sha256,
    });
    noMetadataQuery(single.url);
    expect(new URL(single.url).searchParams.get("X-Amz-SignedHeaders")?.split(";")).toContain(
      "x-amz-meta-sha256",
    );

    const parts = await createObjectUpload(storage, {
      key: "files/large.bin",
      contentType: "application/octet-stream",
      sha256,
      sizeBytes: 12 * MiB,
      allowMultipart: true,
      audience: "sandbox",
    });
    if (parts.kind !== "multipart") throw new Error("expected parts");
    expect(created).toEqual([expect.objectContaining({ Metadata: { sha256 } })]);
    for (const part of parts.parts) {
      expect(part.requiredHeaders).toEqual({});
      noMetadataQuery(part.url);
    }

    const aws = createObjectStorage(
      {
        ...getSettings(),
        objectStorageBackend: "aws-s3",
        objectStorageBucket: "test-bucket",
        objectStorageEndpoint: undefined,
        objectStorageInternalEndpoint: undefined,
        objectStorageSandboxEndpoint: undefined,
        objectStorageAccessKeyId: "synthetic-test",
        objectStorageSecretAccessKey: "synthetic-test",
      },
      { multipartThresholdBytes: 6 * MiB, multipartPartSizeBytes: 5 * MiB },
    )!;
    const awsSingle = await createObjectUpload(aws, {
      key: "files/small.bin",
      contentType: "application/octet-stream",
      sha256,
      sizeBytes: 6 * MiB,
      allowMultipart: true,
    });
    if (awsSingle.kind !== "single") throw new Error("expected one PUT");
    expect(awsSingle.requiredHeaders).toEqual({ "content-type": "application/octet-stream" });
    expect(new URL(awsSingle.url).searchParams.get("x-amz-meta-sha256")).toBe(sha256);
    const awsParts = await createObjectUpload(aws, {
      key: "files/large.bin",
      contentType: "application/octet-stream",
      sha256,
      sizeBytes: 12 * MiB,
      allowMultipart: true,
    });
    if (awsParts.kind !== "multipart") throw new Error("expected parts");
    expect(created).toHaveLength(2);
    expect(created[1]).toMatchObject({ Metadata: { sha256 } });
    for (const part of awsParts.parts) {
      expect(part.requiredHeaders).toEqual({});
      noMetadataQuery(part.url);
    }
  });

  test("an uploader that cannot send parts is refused above one PUT", async () => {
    const storage = s3Storage();
    await expect(
      createObjectUpload(storage, {
        key: "files/huge.bin",
        contentType: "application/octet-stream",
        sizeBytes: S3_MAX_SINGLE_PUT_BYTES + 1,
      }),
    ).rejects.toMatchObject({ reason: "single_put_limit" });
    await expect(
      createObjectUpload(storage, {
        key: "files/too-large.bin",
        contentType: "application/octet-stream",
        sizeBytes: S3_MAX_OBJECT_BYTES + 1,
        allowMultipart: true,
      }),
    ).rejects.toMatchObject({ reason: "backend_object_limit" });
    expect(storage.maxObjectSizeBytes).toBe(S3_MAX_OBJECT_BYTES);
  });

  test("planning again reuses the recorded part upload while S3 still has it", async () => {
    const commands: string[] = [];
    let earlierExists = true;
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        commands.push((command as object).constructor.name);
        if (command instanceof ListPartsCommand) {
          expect(command.input.UploadId).toBe("upload-earlier");
          if (!earlierExists) {
            throw Object.assign(new Error("gone"), {
              name: "NoSuchUpload",
              $metadata: { httpStatusCode: 404 },
            });
          }
          return { Parts: [{ PartNumber: 1, Size: 5 * MiB, ETag: '"one"' }] };
        }
        if (command instanceof CreateMultipartUploadCommand) return { UploadId: "upload-new" };
        throw new Error(`unexpected ${(command as object).constructor.name}`);
      }) as never),
    );
    const storage = s3Storage({ multipartThresholdBytes: 0, multipartPartSizeBytes: 5 * MiB });
    const plan = (resume: Parameters<typeof createObjectUpload>[1]["resume"]) =>
      createObjectUpload(storage, {
        key: "files/large.bin",
        contentType: "application/octet-stream",
        sizeBytes: 12 * MiB,
        allowMultipart: true,
        resume,
      });
    const resumed = await plan({ kind: "parts", partUploadId: "upload-earlier" });
    if (resumed.kind !== "multipart") throw new Error("expected parts");
    expect(resumed.partUploadId).toBe("upload-earlier");
    // Every part is signed again; a part sent again replaces the earlier copy.
    expect(resumed.parts.map((part) => part.partNumber)).toEqual([1, 2, 3]);
    expect(new URL(resumed.parts[0]!.url).searchParams.get("uploadId")).toBe("upload-earlier");
    expect(commands).toEqual(["ListPartsCommand"]);

    commands.length = 0;
    earlierExists = false;
    const fresh = await plan({ kind: "parts", partUploadId: "upload-earlier" });
    if (fresh.kind !== "multipart") throw new Error("expected parts");
    expect(fresh.partUploadId).toBe("upload-new");
    expect(commands).toEqual(["ListPartsCommand", "CreateMultipartUploadCommand"]);

    // A row whose earlier plan was one PUT starts a part upload of its own.
    commands.length = 0;
    const fromSingle = await plan({ kind: "single" });
    expect(fromSingle.kind === "multipart" && fromSingle.partUploadId).toBe("upload-new");
    expect(commands).toEqual(["CreateMultipartUploadCommand"]);
  });

  test("completing uses the recorded upload id, reports missing parts and joins a whole upload", async () => {
    let recorded = [
      { PartNumber: 1, Size: 5 * MiB, ETag: '"one"' },
      { PartNumber: 3, Size: 2 * MiB, ETag: '"three"' },
    ];
    let objectSize: number | null = null;
    const commands: string[] = [];
    const completed: unknown[] = [];
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        commands.push((command as object).constructor.name);
        if (command instanceof ListPartsCommand) {
          expect(command.input.UploadId).toBe("current");
          if (objectSize !== null) {
            throw Object.assign(new Error("gone"), {
              name: "NoSuchUpload",
              $metadata: { httpStatusCode: 404 },
            });
          }
          return { Parts: recorded };
        }
        if (command instanceof HeadObjectCommand) {
          if (objectSize === null) {
            throw Object.assign(new Error("missing"), {
              name: "NotFound",
              $metadata: { httpStatusCode: 404 },
            });
          }
          return { ContentLength: objectSize };
        }
        if (command instanceof CompleteMultipartUploadCommand) {
          completed.push(command.input);
          return {};
        }
        throw new Error(`unexpected ${(command as object).constructor.name}`);
      }) as never),
    );
    const storage = s3Storage();
    const args = {
      key: "files/large.bin",
      contentType: "application/octet-stream",
      sizeBytes: 12 * MiB,
      upload: { kind: "parts", partUploadId: "current" } as const,
    };
    const incomplete = completeObjectUpload(storage, args);
    await expect(incomplete).rejects.toBeInstanceOf(ObjectUploadIncompleteError);
    await expect(incomplete).rejects.toThrow("the file upload is incomplete: part 2 is missing");
    expect(completed).toEqual([]);

    recorded = [
      { PartNumber: 1, Size: 5 * MiB, ETag: '"one"' },
      { PartNumber: 2, Size: 5 * MiB, ETag: '"two"' },
      { PartNumber: 3, Size: 2 * MiB, ETag: '"three"' },
    ];
    await completeObjectUpload(storage, args);
    expect(completed).toEqual([
      {
        Bucket: "test-bucket",
        Key: "files/large.bin",
        UploadId: "current",
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: '"one"' },
            { PartNumber: 2, ETag: '"two"' },
            { PartNumber: 3, ETag: '"three"' },
          ],
        },
      },
    ]);
    expect(commands).not.toContain("ListMultipartUploadsCommand");

    // Completing again after the join finds the upload gone and the object whole.
    objectSize = 12 * MiB;
    await completeObjectUpload(storage, args);
    objectSize = 3;
    await expect(completeObjectUpload(storage, args)).rejects.toThrow("its parts were discarded");
  });

  test("one PUT completes and aborts without calling S3", async () => {
    const commands: string[] = [];
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        commands.push((command as object).constructor.name);
        return {};
      }) as never),
    );
    const storage = s3Storage();
    const args = { key: "files/small.bin", contentType: "text/plain", sizeBytes: 4 };
    await completeObjectUpload(storage, { ...args, upload: { kind: "single" } });
    await completeObjectUpload(storage, { ...args, upload: null });
    await abortObjectUpload(storage, "files/small.bin", { kind: "single" });
    await abortObjectUpload(storage, "files/small.bin", null);
    expect(commands).toEqual([]);
    await abortObjectUpload(storage, "files/large.bin", { kind: "parts", partUploadId: "u-1" });
    expect(commands).toEqual(["AbortMultipartUploadCommand"]);
  });
});

describe("S3 streams (SDK stubs, no provider)", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });
  async function* stream(sizeBytes: number, chunkBytes: number) {
    for (let offset = 0; offset < sizeBytes; offset += chunkBytes) {
      yield objectBytes(offset, Math.min(chunkBytes, sizeBytes - offset));
    }
  }

  test("a stream within one PUT is one PUT, whatever the signed-upload threshold", async () => {
    const commands: string[] = [];
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        commands.push((command as object).constructor.name);
        if (command instanceof PutObjectCommand) {
          for await (const _ of command.input.Body as AsyncIterable<unknown>) void _;
        }
        return {};
      }) as never),
    );
    // A low threshold for signed uploads does not split streams.
    const storage = s3Storage({ multipartThresholdBytes: 0, multipartPartSizeBytes: 5 * MiB });
    await storage.putObjectStream!({
      key: "files/stream.bin",
      contentType: "application/octet-stream",
      chunks: stream(11 * MiB, MiB),
      byteSize: 11 * MiB,
    });
    expect(commands).toEqual(["PutObjectCommand"]);
  });

  test("the stream threshold cannot rise above what one PUT carries", async () => {
    const first: string[] = [];
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        first.push((command as object).constructor.name);
        throw new Error("stop after the first request");
      }) as never),
    );
    const storage = s3Storage({ streamMultipartThresholdBytes: 10 * MAX_SINGLE_PUT_SIZE_BYTES });
    await expect(
      storage.putObjectStream!({
        key: "files/huge.bin",
        contentType: "application/octet-stream",
        chunks: stream(MiB, MiB),
        byteSize: MAX_SINGLE_PUT_SIZE_BYTES + 1,
      }),
    ).rejects.toThrow("stop after the first request");
    expect(first[0]).toBe("CreateMultipartUploadCommand");
  });

  test("a stream above the threshold goes in parts through two reused buffers", async () => {
    const commands: string[] = [];
    const bodies: Buffer[] = [];
    const sent = createHash("sha256");
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        commands.push((command as object).constructor.name);
        if (command instanceof CreateMultipartUploadCommand) return { UploadId: "stream-1" };
        if (command instanceof UploadPartCommand) {
          const body = command.input.Body as Buffer;
          bodies.push(body);
          // The part is read before the call settles, as the SDK does.
          sent.update(body);
          return { ETag: `"${command.input.PartNumber}"` };
        }
        if (command instanceof CompleteMultipartUploadCommand) {
          expect(command.input.MultipartUpload?.Parts?.map((part) => part.PartNumber)).toEqual([
            1, 2, 3, 4, 5,
          ]);
          return {};
        }
        throw new Error(`unexpected ${(command as object).constructor.name}`);
      }) as never),
    );
    const storage = s3Storage({
      streamMultipartThresholdBytes: 6 * MiB,
      multipartPartSizeBytes: 5 * MiB,
    });
    const sizeBytes = 21 * MiB + 3;
    const expected = createHash("sha256");
    for await (const chunk of stream(sizeBytes, 3 * MiB + 1)) expected.update(chunk);
    await storage.putObjectStream!({
      key: "files/stream.bin",
      contentType: "application/octet-stream",
      chunks: stream(sizeBytes, 3 * MiB + 1),
      byteSize: sizeBytes,
    });
    expect(commands[0]).toBe("CreateMultipartUploadCommand");
    expect(commands.at(-1)).toBe("CompleteMultipartUploadCommand");
    expect(bodies.map((body) => body.byteLength)).toEqual([
      5 * MiB,
      5 * MiB,
      5 * MiB,
      5 * MiB,
      MiB + 3,
    ]);
    // Memory stays flat with size: every part reuses one of two buffers.
    expect(new Set(bodies.map((body) => body.buffer)).size).toBe(2);
    expect(sent.digest("hex")).toBe(expected.digest("hex"));
  });

  test("a stream that ends short of its length discards its parts", async () => {
    const commands: string[] = [];
    spies.push(
      spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
        commands.push((command as object).constructor.name);
        if (command instanceof CreateMultipartUploadCommand) return { UploadId: "stream-2" };
        if (command instanceof UploadPartCommand) return { ETag: '"x"' };
        return {};
      }) as never),
    );
    const storage = s3Storage({
      streamMultipartThresholdBytes: 6 * MiB,
      multipartPartSizeBytes: 5 * MiB,
    });
    await expect(
      storage.putObjectStream!({
        key: "files/short.bin",
        contentType: "application/octet-stream",
        chunks: stream(8 * MiB, MiB),
        byteSize: 12 * MiB,
      }),
    ).rejects.toThrow("the upload stream ended before its declared length");
    expect(commands.at(-1)).toBe("AbortMultipartUploadCommand");
    expect(commands).not.toContain("CompleteMultipartUploadCommand");
  });

  test("a part that fails while the source is still producing only fails its upload", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      spies.push(
        spyOn(S3Client.prototype, "send").mockImplementation((async (command: unknown) => {
          if (command instanceof CreateMultipartUploadCommand) return { UploadId: "stream-3" };
          if (command instanceof UploadPartCommand) throw new Error("the part was refused");
          return {};
        }) as never),
      );
      const storage = s3Storage({
        streamMultipartThresholdBytes: 6 * MiB,
        multipartPartSizeBytes: 5 * MiB,
      });
      async function* slowSource() {
        for await (const chunk of stream(12 * MiB, MiB)) {
          yield chunk;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      await expect(
        storage.putObjectStream!({
          key: "files/refused.bin",
          contentType: "application/octet-stream",
          chunks: slowSource(),
          byteSize: 12 * MiB,
        }),
      ).rejects.toThrow("the part was refused");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("the largest object each backend stores", () => {
  test("is the backend's own maximum: parts on S3 and Azure, one PUT on GCS", () => {
    const s3 = s3Storage();
    expect([s3.maxSinglePutSizeBytes, objectStorageMaxObjectBytes(s3)]).toEqual([
      MAX_SINGLE_PUT_SIZE_BYTES,
      S3_MAX_OBJECT_BYTES,
    ]);
    const azure = createObjectStorage({
      ...getSettings(),
      objectStorageBackend: "azure-blob",
      objectStorageBucket: "test-container",
      objectStorageEndpoint: "http://127.0.0.1:1",
      objectStorageInternalEndpoint: undefined,
      objectStorageAzureConnectionString: undefined,
      objectStorageAzureAccountName: "synthetic",
      objectStorageAzureAccountKey: Buffer.from("synthetic-key").toString("base64"),
    })!;
    expect([azure.maxSinglePutSizeBytes, objectStorageMaxObjectBytes(azure)]).toEqual([
      AZURE_MAX_SINGLE_PUT_BYTES,
      AZURE_MAX_OBJECT_BYTES,
    ]);
    const gcs = createObjectStorage({
      ...getSettings({}),
      objectStorageBackend: "gcs",
      objectStorageBucket: "test-bucket",
      objectStorageGcsProjectId: "synthetic",
    })!;
    expect([gcs.maxSinglePutSizeBytes, objectStorageMaxObjectBytes(gcs)]).toEqual([
      GCS_MAX_OBJECT_BYTES,
      GCS_MAX_OBJECT_BYTES,
    ]);
    // A storage double without parts stores what one PUT takes.
    expect(objectStorageMaxObjectBytes({ maxSinglePutSizeBytes: 123 })).toBe(123);
  });
});

describe("Azure uploads in blocks (SDK stubs, no provider)", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });
  const azure = () =>
    createObjectStorage(
      {
        ...getSettings(),
        objectStorageBackend: "azure-blob",
        objectStorageBucket: "test-container",
        objectStorageEndpoint: "http://127.0.0.1:1",
        objectStorageInternalEndpoint: undefined,
        objectStorageAzureConnectionString: undefined,
        objectStorageAzureAccountName: "synthetic",
        objectStorageAzureAccountKey: Buffer.from("synthetic-key").toString("base64"),
      },
      { multipartThresholdBytes: 0, multipartPartSizeBytes: 4 * MiB },
    )!;

  test("a large blob gets Put Block URLs and completes by committing the blocks in order", async () => {
    const storage = azure();
    expect(storage.maxSinglePutSizeBytes).toBe(5000 * MiB);
    const upload = await createObjectUpload(storage, {
      key: "files/large.bin",
      contentType: "application/octet-stream",
      sha256: "b".repeat(64),
      sizeBytes: 10 * MiB,
      allowMultipart: true,
    });
    if (upload.kind !== "multipart") throw new Error("expected blocks");
    expect(upload.parts.map((part) => part.sizeBytes)).toEqual([4 * MiB, 4 * MiB, 2 * MiB]);
    for (const part of upload.parts) {
      const url = new URL(part.url);
      expect(url.searchParams.get("comp")).toBe("block");
      expect(url.searchParams.get("blockid")).toBe(azureBlockId(part.partNumber));
      expect(url.searchParams.get("sig")).toBeString();
    }
    let blocks = [
      { name: azureBlockId(2), size: 4 * MiB },
      { name: azureBlockId(1), size: 4 * MiB },
    ];
    const commits: unknown[] = [];
    spies.push(
      spyOn(BlockBlobClient.prototype, "getBlockList").mockImplementation((async () => ({
        uncommittedBlocks: blocks,
      })) as never),
      spyOn(BlockBlobClient.prototype, "getProperties").mockImplementation((async () => {
        throw Object.assign(new Error("missing"), { statusCode: 404 });
      }) as never),
      spyOn(BlockBlobClient.prototype, "commitBlockList").mockImplementation((async (
        ids: string[],
        options: unknown,
      ) => {
        commits.push({ ids, options });
        return {};
      }) as never),
    );
    const args = {
      key: "files/large.bin",
      contentType: "application/octet-stream",
      sha256: "b".repeat(64),
      sizeBytes: 10 * MiB,
    };
    await expect(storage.completeUpload!(args)).rejects.toThrow("2 of 3 parts were uploaded");
    blocks = [...blocks, { name: azureBlockId(3), size: 2 * MiB }];
    await storage.completeUpload!(args);
    expect(commits).toEqual([
      {
        ids: [azureBlockId(1), azureBlockId(2), azureBlockId(3)],
        options: {
          blobHTTPHeaders: { blobContentType: "application/octet-stream" },
          metadata: { sha256: "b".repeat(64) },
        },
      },
    ]);
  });
});

const endpoint = process.env.OPENGENI_TEST_OBJECT_STORAGE_ENDPOINT;
const accessKeyId = process.env.OPENGENI_TEST_OBJECT_STORAGE_ACCESS_KEY_ID;
const secretAccessKey = process.env.OPENGENI_TEST_OBJECT_STORAGE_SECRET_ACCESS_KEY;
const bucket = process.env.OPENGENI_TEST_OBJECT_STORAGE_BUCKET;
const live = Boolean(endpoint && accessKeyId && secretAccessKey && bucket);

function liveStorage(options: Parameters<typeof createObjectStorage>[1]): ObjectStorage {
  return createObjectStorage(
    {
      ...getSettings(),
      objectStorageBackend: "s3-compatible",
      objectStorageBucket: bucket!,
      objectStorageEndpoint: endpoint!,
      objectStorageInternalEndpoint: undefined,
      objectStorageSandboxEndpoint: undefined,
      objectStorageAccessKeyId: accessKeyId!,
      objectStorageSecretAccessKey: secretAccessKey!,
      objectStorageRegion: process.env.OPENGENI_TEST_OBJECT_STORAGE_REGION ?? "us-east-1",
      objectStorageForcePathStyle: true,
    },
    options,
  )!;
}

/** Deterministic bytes of the object, generated where they are needed. */
function objectBytes(offset: number, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) bytes[index] = ((offset + index) * 31) % 251;
  return bytes;
}

describe.skipIf(!live)("real S3-compatible uploads in parts", () => {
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
