import { describe, expect, test } from "bun:test";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { getSettings } from "@opengeni/config";
import type { FileAsset } from "@opengeni/contracts";
import { classifyObjectStorageFailure, ObjectBodyIncompleteError } from "../src";
import { createS3CompatibleObjectStorage } from "../src/s3";

const LIMIT_MS = 400;
const BODY = Buffer.from("0123456789");

const file: FileAsset = {
  id: "33333333-3333-4333-8333-333333333333",
  workspaceId: "11111111-1111-4111-8111-111111111111",
  status: "ready",
  filename: "report.txt",
  safeFilename: "report.txt",
  contentType: "text/plain",
  sizeBytes: BODY.byteLength,
  sha256: null,
  bucket: "test-bucket",
  objectKey: "workspaces/w/files/f/original/report.txt",
  createdAt: "2026-10-10T00:00:00.000Z",
  updatedAt: "2026-10-10T00:00:00.000Z",
};

async function withStore(
  answer: RequestListener,
  run: (store: {
    storage: NonNullable<ReturnType<typeof createS3CompatibleObjectStorage>>;
    closed: () => number;
  }) => Promise<void>,
): Promise<void> {
  let closed = 0;
  const server = createServer((request, response) => {
    response.on("close", () => {
      if (!response.writableFinished) closed += 1;
    });
    answer(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const storage = createS3CompatibleObjectStorage(
      {
        ...getSettings({}),
        objectStorageBackend: "s3-compatible",
        objectStorageEndpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        objectStorageBucket: "test-bucket",
        objectStorageForcePathStyle: true,
        objectStorageAccessKeyId: "test",
        objectStorageSecretAccessKey: "test",
      },
      { thresholdBytes: 1, partBytes: 1, streamThresholdBytes: 1 },
      LIMIT_MS,
    )!;
    await run({ storage, closed: () => closed });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** The error, or a note that the read was still going well past its limit. */
async function outcome(read: Promise<unknown>): Promise<unknown> {
  return await Promise.race([
    read.then(
      (value) => ({ value }),
      (error: unknown) => error,
    ),
    Bun.sleep(LIMIT_MS * 5).then(() => "still reading"),
  ]);
}

const headers = {
  "content-length": String(BODY.byteLength),
  "content-type": "text/plain",
  etag: '"v1"',
};

describe("a store that stops answering", () => {
  test("every read gives up when no answer comes", async () => {
    await withStore(
      () => {},
      async ({ storage, closed }) => {
        const range = {
          key: file.objectKey,
          start: 0,
          endInclusive: 9,
          expectedVersionToken: '"v1"',
        };
        const reads = {
          headFile: storage.headFile(file),
          fileExists: storage.fileExists!(file),
          getFileBytes: storage.getFileBytes(file),
          getFileRange: storage.getFileRange!(file, { start: 0, end: 9 }),
          headObject: storage.headObject!(file.objectKey),
          getObjectRange: storage.getObjectRange!(range),
          getObjectBytes: storage.getObjectBytes(file.objectKey),
          listObjects: storage.listObjects!({ prefix: "workspaces/", pageSize: 10 }),
          completeUpload: storage.completeUpload!({
            key: file.objectKey,
            sizeBytes: 10,
            partUploadId: "upload-1",
          } as never),
        };
        const results = await Promise.all(
          Object.entries(reads).map(async ([name, read]) => [name, await outcome(read)] as const),
        );
        for (const [name, error] of results) {
          expect([name, error]).toEqual([name, expect.any(Error)]);
          expect([name, classifyObjectStorageFailure(error)]).toEqual([name, "unreachable"]);
          expect((error as Error).message).not.toContain("workspaces/");
        }
        await Bun.sleep(50);
        expect(closed()).toBe(results.length);
      },
    );
  });

  test("a body that stops midway ends the read and its connection", async () => {
    await withStore(
      (_request, response) => {
        response.writeHead(200, headers);
        response.write(BODY.subarray(0, 4));
      },
      async ({ storage, closed }) => {
        const bytes = await outcome(storage.getFileBytes(file));
        expect(classifyObjectStorageFailure(bytes)).toBe("unreachable");
        const range = await outcome(storage.getFileRange!(file, { start: 0, end: 9 }));
        expect(classifyObjectStorageFailure(range)).toBe("unreachable");
        // The store found the object, so this stays an incomplete body.
        const object = await outcome(storage.getObjectBytes(file.objectKey));
        expect(object).toBeInstanceOf(ObjectBodyIncompleteError);
        await Bun.sleep(50);
        expect(closed()).toBe(3);
      },
    );
  });

  test("a slow body that keeps moving may take longer than the limit", async () => {
    await withStore(
      (_request, response) => {
        response.writeHead(200, headers);
        void (async () => {
          for (const byte of BODY) {
            await Bun.sleep(LIMIT_MS / 4);
            response.write(Buffer.from([byte]));
          }
          response.end();
        })();
      },
      async ({ storage }) => {
        const started = Date.now();
        const [bytes, range, object] = await Promise.all([
          storage.getFileBytes(file),
          storage.getFileRange!(file, { start: 0, end: 9 }),
          storage.getObjectBytes(file.objectKey),
        ]);
        expect(Date.now() - started).toBeGreaterThan(LIMIT_MS * 2);
        expect(Buffer.from(bytes)).toEqual(BODY);
        expect(Buffer.from(range!)).toEqual(BODY);
        expect(Buffer.from(object!.bytes)).toEqual(BODY);
        // A plain array of its own bytes, not a view into a shared pool.
        expect(Buffer.isBuffer(bytes)).toBe(false);
        expect(bytes.buffer.byteLength).toBe(BODY.byteLength);
      },
    );
  });

  test("a process too busy to receive does not end a healthy read", async () => {
    await withStore(
      (_request, response) => {
        response.writeHead(200, headers);
        response.write(BODY.subarray(0, 4));
        setTimeout(() => response.end(BODY.subarray(4)), LIMIT_MS / 8);
      },
      async ({ storage }) => {
        const read = storage.getFileBytes(file);
        await Bun.sleep(LIMIT_MS / 16);
        Bun.sleepSync(LIMIT_MS * 2);
        expect(Buffer.from(await read)).toEqual(BODY);
      },
    );
  });
});
