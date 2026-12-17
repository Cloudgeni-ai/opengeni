import { afterEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { ContainerClient } from "@azure/storage-blob";
import { getSettings } from "@opengeni/config";
import { Bucket } from "@google-cloud/storage";
import { createObjectStorage, OBJECT_LISTING_MAX_PAGE_SIZE } from "../src";

// The sandbox archive retirement sweep pages through a prefix with
// listObjects. Every backend must return the same shape: raw keys, sizes,
// last-modified times and a continuation token only while more pages remain.

const prefix = "sandbox-archives/v1/";
const spies: Mock<(...args: never[]) => unknown>[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function s3ListXml(input: {
  keys: { key: string; size: number; lastModified: string }[];
  next?: string;
}): string {
  const contents = input.keys
    .map(
      (entry) =>
        `<Contents><Key>${entry.key}</Key><LastModified>${entry.lastModified}</LastModified><ETag>"e"</ETag><Size>${entry.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>test-bucket</Name><Prefix>${prefix}</Prefix><KeyCount>${input.keys.length}</KeyCount><MaxKeys>2</MaxKeys><IsTruncated>${input.next ? "true" : "false"}</IsTruncated>${contents}${input.next ? `<NextContinuationToken>${input.next}</NextContinuationToken>` : ""}</ListBucketResult>`;
}

describe("listObjects", () => {
  test("S3-compatible pages with ListObjectsV2 and its continuation token", async () => {
    const requests: URL[] = [];
    const fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        requests.push(url);
        const token = url.searchParams.get("continuation-token");
        const body = token
          ? s3ListXml({
              keys: [{ key: `${prefix}c.tar`, size: 3, lastModified: "2026-12-03T00:00:00.000Z" }],
            })
          : s3ListXml({
              keys: [
                { key: `${prefix}a.tar`, size: 1, lastModified: "2026-12-01T00:00:00.000Z" },
                { key: `${prefix}b.tar`, size: 2, lastModified: "2026-12-02T00:00:00.000Z" },
              ],
              next: "page-2",
            });
        return new Response(body, { status: 200, headers: { "content-type": "application/xml" } });
      },
    });
    try {
      const storage = createObjectStorage({
        ...getSettings({}),
        objectStorageBackend: "s3-compatible",
        objectStorageEndpoint: `http://127.0.0.1:${fake.port}`,
        objectStorageBucket: "test-bucket",
        objectStorageForcePathStyle: true,
        objectStorageAccessKeyId: "test",
        objectStorageSecretAccessKey: "test",
      })!;
      const first = await storage.listObjects!({ prefix, pageSize: 2 });
      expect(first).toEqual({
        objects: [
          { key: `${prefix}a.tar`, bytes: 1, lastModified: new Date("2026-12-01T00:00:00.000Z") },
          { key: `${prefix}b.tar`, bytes: 2, lastModified: new Date("2026-12-02T00:00:00.000Z") },
        ],
        nextContinuationToken: "page-2",
      });
      const second = await storage.listObjects!({
        prefix,
        pageSize: 2,
        continuationToken: first.nextContinuationToken!,
      });
      expect(second).toEqual({
        objects: [
          { key: `${prefix}c.tar`, bytes: 3, lastModified: new Date("2026-12-03T00:00:00.000Z") },
        ],
      });
      expect(requests[0]!.searchParams.get("list-type")).toBe("2");
      expect(requests[0]!.searchParams.get("prefix")).toBe(prefix);
      expect(requests[0]!.searchParams.get("max-keys")).toBe("2");
      expect(requests[1]!.searchParams.get("continuation-token")).toBe("page-2");
    } finally {
      fake.stop(true);
    }
  });

  test("S3-compatible clamps the page size to the provider ceiling", async () => {
    let maxKeys: string | null = null;
    const fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        maxKeys = new URL(request.url).searchParams.get("max-keys");
        return new Response(s3ListXml({ keys: [] }), {
          status: 200,
          headers: { "content-type": "application/xml" },
        });
      },
    });
    try {
      const storage = createObjectStorage({
        ...getSettings({}),
        objectStorageBackend: "s3-compatible",
        objectStorageEndpoint: `http://127.0.0.1:${fake.port}`,
        objectStorageBucket: "test-bucket",
        objectStorageForcePathStyle: true,
        objectStorageAccessKeyId: "test",
        objectStorageSecretAccessKey: "test",
      })!;
      expect(await storage.listObjects!({ prefix, pageSize: 50_000 })).toEqual({ objects: [] });
      expect(maxKeys).toBe(String(OBJECT_LISTING_MAX_PAGE_SIZE));
    } finally {
      fake.stop(true);
    }
  });

  test("Azure Blob lists one flat page and returns its continuation token", async () => {
    const calls: { prefix?: string; settings: unknown }[] = [];
    spies.push(
      spyOn(ContainerClient.prototype, "listBlobsFlat").mockImplementation(((options?: {
        prefix?: string;
      }) => ({
        byPage(settings: { continuationToken?: string; maxPageSize?: number }) {
          calls.push({ prefix: options?.prefix, settings });
          const first = !settings.continuationToken;
          return {
            async next() {
              return {
                done: false,
                value: {
                  segment: {
                    blobItems: first
                      ? [
                          {
                            name: `${prefix}a.tar`,
                            properties: {
                              contentLength: 10,
                              lastModified: new Date("2026-12-01T00:00:00.000Z"),
                            },
                          },
                          // No usable size: left out.
                          {
                            name: `${prefix}broken.tar`,
                            properties: { lastModified: new Date("2026-12-01T00:00:00.000Z") },
                          },
                        ]
                      : [
                          {
                            name: `${prefix}b.tar`,
                            properties: {
                              contentLength: 20,
                              lastModified: new Date("2026-12-02T00:00:00.000Z"),
                            },
                          },
                        ],
                  },
                  continuationToken: first ? "azure-2" : "",
                },
              };
            },
          };
        },
      })) as never) as never,
    );
    const storage = createObjectStorage({
      ...getSettings({}),
      objectStorageBackend: "azure-blob",
      objectStorageBucket: "test-bucket",
      objectStorageAzureConnectionString: undefined,
      objectStorageAzureAccountName: "synthetic",
      objectStorageAzureAccountKey: Buffer.from("synthetic-key").toString("base64"),
    })!;
    const first = await storage.listObjects!({ prefix, pageSize: 2 });
    expect(first).toEqual({
      objects: [
        { key: `${prefix}a.tar`, bytes: 10, lastModified: new Date("2026-12-01T00:00:00.000Z") },
      ],
      nextContinuationToken: "azure-2",
    });
    const second = await storage.listObjects!({ prefix, continuationToken: "azure-2" });
    expect(second).toEqual({
      objects: [
        { key: `${prefix}b.tar`, bytes: 20, lastModified: new Date("2026-12-02T00:00:00.000Z") },
      ],
    });
    expect(calls).toEqual([
      { prefix, settings: { maxPageSize: 2 } },
      {
        prefix,
        settings: { maxPageSize: OBJECT_LISTING_MAX_PAGE_SIZE, continuationToken: "azure-2" },
      },
    ]);
  });

  test("GCS lists one page without auto-pagination and returns the page token", async () => {
    const queries: unknown[] = [];
    spies.push(
      spyOn(Bucket.prototype, "getFiles").mockImplementation((async (query: {
        pageToken?: string;
      }) => {
        queries.push(query);
        return query.pageToken
          ? [
              [
                {
                  name: `${prefix}b.tar`,
                  metadata: { size: "20", updated: "2026-12-02T00:00:00.000Z" },
                },
              ],
              null,
            ]
          : [
              [
                {
                  name: `${prefix}a.tar`,
                  metadata: { size: "10", updated: "2026-12-01T00:00:00.000Z" },
                },
              ],
              { prefix, pageToken: "gcs-2" },
            ];
      }) as never) as never,
    );
    const storage = createObjectStorage({
      ...getSettings({}),
      objectStorageBackend: "gcs",
      objectStorageBucket: "test-bucket",
      objectStorageGcsProjectId: "synthetic",
    })!;
    const first = await storage.listObjects!({ prefix, pageSize: 5 });
    expect(first).toEqual({
      objects: [
        { key: `${prefix}a.tar`, bytes: 10, lastModified: new Date("2026-12-01T00:00:00.000Z") },
      ],
      nextContinuationToken: "gcs-2",
    });
    const second = await storage.listObjects!({ prefix, continuationToken: "gcs-2" });
    expect(second).toEqual({
      objects: [
        { key: `${prefix}b.tar`, bytes: 20, lastModified: new Date("2026-12-02T00:00:00.000Z") },
      ],
    });
    expect(queries).toEqual([
      { prefix, maxResults: 5, autoPaginate: false },
      { prefix, maxResults: OBJECT_LISTING_MAX_PAGE_SIZE, autoPaginate: false, pageToken: "gcs-2" },
    ]);
  });
});
