import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { getSettings } from "@opengeni/config";
import { RETAINED_OUTPUT_MAX_PAGE_BYTES, type FileAsset } from "@opengeni/contracts";
import { createObjectStorage, DOWNLOAD_URL_TTL_SECONDS, UPLOAD_URL_TTL_SECONDS } from "../src";

describe("signed-URL TTL policy", () => {
  test("the default TTLs are the revocation residual windows - change deliberately", () => {
    // A signed object-storage URL is a bearer capability with no provider-side
    // revocation: revocation prevents NEW mints immediately (route-time
    // authorization + issuance audit facts), while an already-issued URL
    // remains valid until expiry. These defaults ARE that residual exposure
    // window, and Modal/S3/GCS sandbox materialization budgets around the
    // download TTL - do not raise them casually, and never treat a longer TTL
    // as a convenience fix.
    expect(DOWNLOAD_URL_TTL_SECONDS).toBe(300);
    expect(UPLOAD_URL_TTL_SECONDS).toBe(900);
  });
});

describe("object storage adapters", () => {
  /** A store that keeps or drops x-amz-meta-sha256 sent in a presigned URL's
   * query, like Garage and AWS S3 (keep) or Cloudflare R2 and SeaweedFS (drop). */
  function startMetadataStore(
    behaviour:
      | "keeps-query-metadata"
      | "drops-query-metadata"
      | "down"
      | "head-denied"
      | "head-hangs",
    backend: "s3-compatible" | "aws-s3" = "s3-compatible",
  ) {
    const requests: Array<{ method: string; key: string }> = [];
    const metadata = new Map<string, string | null>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      // Never close a stalled request on the server side: the client's
      // deadline has to end it.
      idleTimeout: 0,
      fetch(request): Response | Promise<Response> {
        const url = new URL(request.url);
        const key = decodeURIComponent(url.pathname.replace(/^\/opengeni-files\//, ""));
        requests.push({ method: request.method, key });
        if (behaviour === "down") return new Response("refused", { status: 403 });
        if (behaviour === "head-denied" && request.method === "HEAD") {
          return new Response(null, { status: 403 });
        }
        if (behaviour === "head-hangs" && request.method !== "PUT") {
          return new Promise<Response>(() => undefined);
        }
        if (request.method === "PUT") {
          metadata.set(
            key,
            request.headers.get("x-amz-meta-sha256") ??
              (behaviour === "keeps-query-metadata"
                ? url.searchParams.get("x-amz-meta-sha256")
                : null),
          );
          return new Response(null, { status: 200 });
        }
        if (request.method === "HEAD") {
          const sha256 = metadata.get(key);
          return new Response(null, {
            status: sha256 === undefined ? 404 : 200,
            headers: {
              "content-length": "0",
              "content-type": "application/octet-stream",
              ...(sha256 ? { "x-amz-meta-sha256": sha256 } : {}),
            },
          });
        }
        if (request.method === "DELETE") {
          metadata.delete(key);
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 405 });
      },
    });
    const storage = withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: backend,
        OPENGENI_OBJECT_STORAGE_ENDPOINT: "https://storage.example.com",
        OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT: `http://127.0.0.1:${server.port}`,
        OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT: "https://sandbox-storage.example.com",
        OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE: "true",
        OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "test",
        OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "test",
      },
      () => createObjectStorage(getSettings()),
    )!;
    const probes = () =>
      requests.filter((request) =>
        request.key.startsWith(".opengeni/probes/presigned-query-metadata/"),
      );
    /** The probe deletes its object without making uploads wait for it. */
    const probeMethodsAfterCleanup = async () => {
      const count = (method: string) =>
        probes().filter((request) => request.method === method).length;
      for (let waited = 0; count("DELETE") < count("PUT") && waited < 2_000; waited += 10) {
        await Bun.sleep(10);
      }
      return probes().map((request) => request.method);
    };
    return { storage, requests, probes, probeMethodsAfterCleanup, stop: () => server.stop(true) };
  }

  function expectQueryChecksum(put: { url: string; requiredHeaders: Record<string, string> }) {
    expect(put.requiredHeaders).toEqual({ "content-type": "text/plain" });
    const signed = new URL(put.url);
    expect(signed.searchParams.get("x-amz-meta-sha256")).toBe("checksum");
    expect(signed.searchParams.get("X-Amz-SignedHeaders")?.split(";")).not.toContain(
      "x-amz-meta-sha256",
    );
  }

  function expectHeaderChecksum(put: { url: string; requiredHeaders: Record<string, string> }) {
    expect(put.requiredHeaders).toEqual({
      "content-type": "text/plain",
      "x-amz-meta-sha256": "checksum",
    });
    const signed = new URL(put.url);
    expect(signed.searchParams.get("x-amz-meta-sha256")).toBeNull();
    expect(signed.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toContain(
      "x-amz-meta-sha256",
    );
  }

  test("keeps the checksum in the URL on a store that stores query metadata, so uploaders send only content-type", async () => {
    const store = startMetadataStore("keeps-query-metadata");
    try {
      expect(store.storage.backend).toBe("s3-compatible");
      expect(store.storage.bucket).toBe("opengeni-files");
      // Concurrent first uploads share one probe.
      const puts = await Promise.all(
        (["public", "sandbox", "public"] as const).map((audience) =>
          store.storage.createPutUrl({
            key: "files/file-id/original/test.txt",
            contentType: "text/plain",
            sha256: "checksum",
            audience,
          }),
        ),
      );
      for (const put of puts) expectQueryChecksum(put);
      expect(new URL(puts[1]!.url).host).toBe("sandbox-storage.example.com");
      expectQueryChecksum(
        await store.storage.createPutUrl({
          key: "files/file-id/original/test.txt",
          contentType: "text/plain",
          sha256: "checksum",
        }),
      );
      expect(await store.probeMethodsAfterCleanup()).toEqual(["PUT", "HEAD", "DELETE"]);
      const unsummed = await store.storage.createPutUrl({
        key: "files/file-id/original/test.txt",
        contentType: "text/plain",
      });
      expect(unsummed.requiredHeaders).toEqual({ "content-type": "text/plain" });
      expect(new URL(unsummed.url).searchParams.get("x-amz-meta-sha256")).toBeNull();
    } finally {
      store.stop();
    }
  });

  test("signs the checksum as a header on a store that drops query metadata (Cloudflare R2, SeaweedFS)", async () => {
    const store = startMetadataStore("drops-query-metadata");
    try {
      for (const audience of ["public", "sandbox"] as const) {
        expectHeaderChecksum(
          await store.storage.createPutUrl({
            key: "files/file-id/original/test.txt",
            contentType: "text/plain",
            sha256: "checksum",
            audience,
          }),
        );
      }
      expect(await store.probeMethodsAfterCleanup()).toEqual(["PUT", "HEAD", "DELETE"]);
      // An upload without a checksum never needs the probe or the header.
      const unsummed = await store.storage.createPutUrl({
        key: "files/file-id/original/test.txt",
        contentType: "text/plain",
      });
      expect(unsummed.requiredHeaders).toEqual({ "content-type": "text/plain" });
    } finally {
      store.stop();
    }
  });

  test("signs the header while the store can't be probed, and probes again a minute later", async () => {
    const store = startMetadataStore("down");
    const start = new Date("2026-12-20T12:00:00.000Z");
    try {
      setSystemTime(start);
      const args = { key: "files/a.txt", contentType: "text/plain", sha256: "checksum" };
      expectHeaderChecksum(await store.storage.createPutUrl(args));
      expectHeaderChecksum(await store.storage.createPutUrl(args));
      const probePuts = () => store.probes().filter((request) => request.method === "PUT");
      expect(probePuts()).toHaveLength(1);
      setSystemTime(new Date(start.getTime() + 61_000));
      expectHeaderChecksum(await store.storage.createPutUrl(args));
      expect(probePuts()).toHaveLength(2);
    } finally {
      setSystemTime();
      store.stop();
    }
  });

  test("logs why the probe failed, without the signed URL, and signs the header", async () => {
    // For example a bucket policy that lets the app write but not read
    // `.opengeni/probes/`.
    const store = startMetadataStore("head-denied");
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expectHeaderChecksum(
        await store.storage.createPutUrl({
          key: "files/a.txt",
          contentType: "text/plain",
          sha256: "checksum",
        }),
      );
      expect(await store.probeMethodsAfterCleanup()).toEqual(["PUT", "HEAD", "DELETE"]);
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls[0]);
      expect(logged).toContain("metadata probe failed");
      expect(logged).toContain("HTTP 403");
      expect(logged).not.toContain("X-Amz-Signature");
    } finally {
      warn.mockRestore();
      store.stop();
    }
  });

  test("a store that stalls during the probe delays upload URLs by one deadline at most, then signs the header", async () => {
    // The store takes the probe PUT and then never answers, as when it is
    // overloaded. Before, the shared probe never settled and every
    // checksummed upload URL in the process waited on it forever.
    const store = startMetadataStore("head-hangs");
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const args = { key: "files/a.txt", contentType: "text/plain", sha256: "checksum" };
    try {
      const started = performance.now();
      expectHeaderChecksum(await store.storage.createPutUrl(args));
      expect(performance.now() - started).toBeLessThan(15_000);
      expect(warn).toHaveBeenCalledTimes(1);
      // Within the retry window the next upload URL is immediate.
      const again = performance.now();
      expectHeaderChecksum(await store.storage.createPutUrl(args));
      expect(performance.now() - again).toBeLessThan(1_000);
    } finally {
      warn.mockRestore();
      store.stop();
    }
  }, 30_000);

  test("probes on the storage client's network path, not through HTTP_PROXY", async () => {
    const store = startMetadataStore("keeps-query-metadata");
    let proxied = 0;
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        proxied += 1;
        return new Response("proxy refuses", { status: 502 });
      },
    });
    const proxyEnv = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"] as const;
    const bypassEnv = ["NO_PROXY", "no_proxy"] as const;
    const saved = Object.fromEntries(
      [...proxyEnv, ...bypassEnv].map((name) => [name, process.env[name]]),
    );
    try {
      for (const name of proxyEnv) process.env[name] = `http://127.0.0.1:${proxy.port}`;
      for (const name of bypassEnv) delete process.env[name];
      expectQueryChecksum(
        await store.storage.createPutUrl({
          key: "files/a.txt",
          contentType: "text/plain",
          sha256: "checksum",
        }),
      );
      expect(proxied).toBe(0);
      expect(await store.probeMethodsAfterCleanup()).toEqual(["PUT", "HEAD", "DELETE"]);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      proxy.stop(true);
      store.stop();
    }
  });

  test("AWS S3 keeps the checksum in the URL without probing", async () => {
    const storage = withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "aws-s3",
        OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
        OPENGENI_OBJECT_STORAGE_REGION: "eu-west-1",
        OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "test",
        OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "test",
      },
      () => createObjectStorage(getSettings()),
    )!;
    expectQueryChecksum(
      await storage.createPutUrl({
        key: "files/file-id/original/test.txt",
        contentType: "text/plain",
        sha256: "checksum",
      }),
    );
  });

  test("the aws-s3 backend pointed at another endpoint is probed like any S3-compatible store", async () => {
    const store = startMetadataStore("drops-query-metadata", "aws-s3");
    try {
      expectHeaderChecksum(
        await store.storage.createPutUrl({
          key: "files/a.txt",
          contentType: "text/plain",
          sha256: "checksum",
        }),
      );
      expect(await store.probeMethodsAfterCleanup()).toEqual(["PUT", "HEAD", "DELETE"]);
    } finally {
      store.stop();
    }
  });

  test("keeps signed URLs public while server requests use the internal endpoint", async () => {
    const requests: Array<{ method: string; pathname: string }> = [];
    const internal = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        requests.push({ method: request.method, pathname: url.pathname });
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": "4",
            "content-type": "image/png",
            "x-amz-meta-sha256": "a".repeat(64),
          },
        });
      },
    });
    try {
      const storage = withEnv(
        {
          OPENGENI_OBJECT_STORAGE_BACKEND: "s3-compatible",
          OPENGENI_OBJECT_STORAGE_ENDPOINT: "https://storage.example.com",
          OPENGENI_OBJECT_STORAGE_INTERNAL_ENDPOINT: `http://127.0.0.1:${internal.port}`,
          OPENGENI_OBJECT_STORAGE_SANDBOX_ENDPOINT: "https://sandbox-storage.example.com",
          OPENGENI_OBJECT_STORAGE_BUCKET: "test-bucket",
          OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE: "true",
          OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "test",
          OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "test",
        },
        () => createObjectStorage(getSettings()),
      )!;
      const put = await storage.createPutUrl({
        key: "files/file-id/original/image.png",
        contentType: "image/png",
      });
      const get = await storage.createGetUrl({ key: "files/file-id/original/image.png" });
      const sandboxPut = await storage.createPutUrl({
        key: "files/file-id/original/image.png",
        contentType: "image/png",
        audience: "sandbox",
      });
      const sandboxGet = await storage.createGetUrl({
        key: "files/file-id/original/image.png",
        audience: "sandbox",
      });
      expect(new URL(put.url).host).toBe("storage.example.com");
      expect(new URL(get.url).host).toBe("storage.example.com");
      expect(new URL(sandboxPut.url).host).toBe("sandbox-storage.example.com");
      expect(new URL(sandboxGet.url).host).toBe("sandbox-storage.example.com");

      const head = await storage.headFile({
        id: "33333333-3333-4333-8333-333333333333",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        status: "ready",
        filename: "image.png",
        safeFilename: "image.png",
        contentType: "image/png",
        sizeBytes: 4,
        sha256: "a".repeat(64),
        bucket: "test-bucket",
        objectKey: "files/file-id/original/image.png",
        createdAt: "2026-07-31T00:00:00.000Z",
        updatedAt: "2026-07-31T00:00:00.000Z",
      });
      expect(head.ContentLength).toBe(4);
      expect(requests).toEqual([
        {
          method: "HEAD",
          pathname: "/test-bucket/files/file-id/original/image.png",
        },
      ]);
    } finally {
      internal.stop(true);
    }
  });

  test("creates Azure Blob storage and signs upload/download URLs", async () => {
    const storage = withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
        OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
        OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME: "opengeni",
        OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY:
          Buffer.from("test-storage-key").toString("base64"),
      },
      () => createObjectStorage(getSettings()),
    );

    expect(storage?.backend).toBe("azure-blob");
    expect(storage?.bucket).toBe("opengeni-files");

    const put = await storage!.createPutUrl({
      key: "files/file-id/original/test.txt",
      contentType: "text/plain",
      sha256: "checksum",
    });
    expect(put.url).toContain(
      "https://opengeni.blob.core.windows.net/opengeni-files/files/file-id/original/test.txt?",
    );
    expect(put.url).toContain("sp=cw");
    expect(put.requiredHeaders).toMatchObject({
      "content-type": "text/plain",
      "x-ms-blob-type": "BlockBlob",
      "x-ms-meta-sha256": "checksum",
    });

    const get = await storage!.createGetUrl({ key: "files/file-id/original/test.txt" });
    expect(get.url).toContain("sp=r");
  });

  test("creates AWS S3 storage without requiring static credentials", () => {
    const storage = withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "aws-s3",
        OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
        OPENGENI_OBJECT_STORAGE_REGION: "us-east-1",
        OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE: "false",
      },
      () => createObjectStorage(getSettings()),
    );

    expect(storage?.backend).toBe("aws-s3");
    expect(storage?.bucket).toBe("opengeni-files");
  });

  test("signs a Content-Disposition response override only when one is requested", async () => {
    const disposition = "attachment; filename=\"_.html\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.html";
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const providers: Array<{
      env: NodeJS.ProcessEnv;
      parameter: string;
    }> = [
      {
        env: {
          OPENGENI_OBJECT_STORAGE_BACKEND: "s3-compatible",
          OPENGENI_OBJECT_STORAGE_ENDPOINT: "http://127.0.0.1:9000",
          OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "minioadmin",
          OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "minioadmin",
        },
        parameter: "response-content-disposition",
      },
      {
        env: {
          OPENGENI_OBJECT_STORAGE_BACKEND: "azure-blob",
          OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
          OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_NAME: "opengeni",
          OPENGENI_OBJECT_STORAGE_AZURE_ACCOUNT_KEY:
            Buffer.from("test-storage-key").toString("base64"),
        },
        parameter: "rscd",
      },
      {
        env: {
          OPENGENI_OBJECT_STORAGE_BACKEND: "gcs",
          OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
          OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID: "opengeni-test",
          OPENGENI_OBJECT_STORAGE_GCS_CREDENTIALS_JSON: JSON.stringify({
            type: "service_account",
            client_email: "signer@opengeni-test.iam.gserviceaccount.com",
            private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          }),
        },
        parameter: "response-content-disposition",
      },
    ];
    for (const { env, parameter } of providers) {
      const storage = withEnv(env, () => createObjectStorage(getSettings()))!;
      const forced = await storage.createGetUrl({
        key: "files/file-id/original/report.html",
        responseContentDisposition: disposition,
      });
      expect({
        backend: storage.backend,
        value: new URL(forced.url).searchParams.get(parameter),
      }).toEqual({ backend: storage.backend, value: disposition });
      const plain = await storage.createGetUrl({ key: "files/file-id/original/report.html" });
      expect({
        backend: storage.backend,
        value: new URL(plain.url).searchParams.get(parameter),
      }).toEqual({ backend: storage.backend, value: null });
    }
  });

  test("creates GCS storage from provider-neutral settings", () => {
    const storage = withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "gcs",
        OPENGENI_OBJECT_STORAGE_BUCKET: "opengeni-files",
        OPENGENI_OBJECT_STORAGE_GCS_PROJECT_ID: "opengeni-test",
      },
      () => createObjectStorage(getSettings()),
    );

    expect(storage?.backend).toBe("gcs");
    expect(storage?.bucket).toBe("opengeni-files");
  });
});

function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
  const original = process.env;
  process.env = { ...env };
  try {
    return fn();
  } finally {
    process.env = original;
  }
}

describe("getObjectBytes (S3-compatible)", () => {
  function startFakeS3(objects: Record<string, { body: string; contentType: string }>) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        const key = decodeURIComponent(url.pathname.replace(/^\/test-bucket\//, ""));
        const object = objects[key];
        if (!object) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>not found</Message><Key>${key}</Key><RequestId>req-1</RequestId></Error>`,
            { status: 404, headers: { "content-type": "application/xml" } },
          );
        }
        return new Response(object.body, {
          status: 200,
          headers: { "content-type": object.contentType },
        });
      },
    });
    return { url: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) };
  }

  test("returns bytes and content type for an existing object", async () => {
    const fake = startFakeS3({
      "catalog-assets/logos/example.com/abc.png": { body: "logo-bytes", contentType: "image/png" },
    });
    try {
      const storage = withEnv(
        {
          OPENGENI_OBJECT_STORAGE_BACKEND: "s3-compatible",
          OPENGENI_OBJECT_STORAGE_ENDPOINT: fake.url,
          OPENGENI_OBJECT_STORAGE_BUCKET: "test-bucket",
          OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE: "true",
          OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "test",
          OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "test",
        },
        () => createObjectStorage(getSettings()),
      );
      const result = await storage!.getObjectBytes("catalog-assets/logos/example.com/abc.png");
      expect(result).not.toBeNull();
      expect(Buffer.from(result!.bytes).toString("utf8")).toBe("logo-bytes");
      expect(result!.contentType).toBe("image/png");
    } finally {
      fake.close();
    }
  });

  test("returns null for a missing object instead of throwing", async () => {
    const fake = startFakeS3({});
    try {
      const storage = withEnv(
        {
          OPENGENI_OBJECT_STORAGE_BACKEND: "s3-compatible",
          OPENGENI_OBJECT_STORAGE_ENDPOINT: fake.url,
          OPENGENI_OBJECT_STORAGE_BUCKET: "test-bucket",
          OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE: "true",
          OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "test",
          OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "test",
        },
        () => createObjectStorage(getSettings()),
      );
      const result = await storage!.getObjectBytes("catalog-assets/logos/missing.com/zzz.png");
      expect(result).toBeNull();
    } finally {
      fake.close();
    }
  });
});

describe("fileExists (S3-compatible)", () => {
  test("distinguishes a present zero-byte object from missing storage", async () => {
    const fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const key = decodeURIComponent(
          new URL(request.url).pathname.replace(/^\/test-bucket\//, ""),
        );
        if (key !== "retained/empty.bin") return new Response(null, { status: 404 });
        return new Response(null, {
          status: 200,
          headers: { "content-length": "0" },
        });
      },
    });
    try {
      const storage = withEnv(
        {
          OPENGENI_OBJECT_STORAGE_BACKEND: "s3-compatible",
          OPENGENI_OBJECT_STORAGE_ENDPOINT: `http://127.0.0.1:${fake.port}`,
          OPENGENI_OBJECT_STORAGE_BUCKET: "test-bucket",
          OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE: "true",
          OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "test",
          OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "test",
        },
        () => createObjectStorage(getSettings()),
      );
      const file = (objectKey: string): FileAsset => ({
        id: "33333333-3333-4333-8333-333333333333",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        status: "ready",
        filename: "empty.bin",
        safeFilename: "empty.bin",
        contentType: "application/octet-stream",
        sizeBytes: 0,
        sha256: "a".repeat(64),
        bucket: "test-bucket",
        objectKey,
        createdAt: "2026-07-21T00:00:00.000Z",
        updatedAt: "2026-07-21T00:00:00.000Z",
      });

      expect(await storage!.fileExists(file("retained/empty.bin"))).toBe(true);
      expect(await storage!.fileExists(file("retained/missing.bin"))).toBe(false);
    } finally {
      fake.stop(true);
    }
  });
});

describe("getFileRange (S3-compatible)", () => {
  function startRangeS3(
    objects: Record<string, Uint8Array>,
    options: { shortResponse?: boolean } = {},
  ) {
    const ranges: Array<string | null> = [];
    let servedBytes = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        const key = decodeURIComponent(url.pathname.replace(/^\/test-bucket\//, ""));
        const object = objects[key];
        if (!object) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>not found</Message><Key>${key}</Key><RequestId>req-range</RequestId></Error>`,
            { status: 404, headers: { "content-type": "application/xml" } },
          );
        }
        const header = request.headers.get("range");
        ranges.push(header);
        const match = header ? /^bytes=(\d+)-(\d+)$/.exec(header) : null;
        if (!match) {
          servedBytes += object.byteLength;
          return new Response(object);
        }
        const start = Number(match[1]);
        const end = Number(match[2]);
        const responseEnd = options.shortResponse ? Math.max(start, end - 1) : end;
        const bytes = object.slice(start, responseEnd + 1);
        servedBytes += bytes.byteLength;
        return new Response(bytes, {
          status: 206,
          headers: {
            "content-range": `bytes ${start}-${responseEnd}/${object.byteLength}`,
            "content-type": "application/octet-stream",
          },
        });
      },
    });
    return {
      url: `http://127.0.0.1:${server.port}`,
      ranges,
      servedBytes: () => servedBytes,
      close: () => server.stop(true),
    };
  }

  function file(sizeBytes: number, objectKey = "retained/output.bin"): FileAsset {
    return {
      id: "33333333-3333-4333-8333-333333333333",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      status: "ready",
      filename: "output.bin",
      safeFilename: "output.bin",
      contentType: "application/octet-stream",
      sizeBytes,
      sha256: "a".repeat(64),
      bucket: "test-bucket",
      objectKey,
      createdAt: "2026-07-21T00:00:00.000Z",
      updatedAt: "2026-07-21T00:00:00.000Z",
    };
  }

  function storageAt(endpoint: string) {
    return withEnv(
      {
        OPENGENI_OBJECT_STORAGE_BACKEND: "s3-compatible",
        OPENGENI_OBJECT_STORAGE_ENDPOINT: endpoint,
        OPENGENI_OBJECT_STORAGE_BUCKET: "test-bucket",
        OPENGENI_OBJECT_STORAGE_FORCE_PATH_STYLE: "true",
        OPENGENI_OBJECT_STORAGE_ACCESS_KEY_ID: "test",
        OPENGENI_OBJECT_STORAGE_SECRET_ACCESS_KEY: "test",
      },
      () => createObjectStorage(getSettings()),
    )!;
  }

  test("requests and materializes only the selected range of a multi-megabyte object", async () => {
    const body = new Uint8Array(4 * 1024 * 1024);
    for (let index = 0; index < body.byteLength; index += 1) body[index] = index % 251;
    const fake = startRangeS3({ "retained/output.bin": body });
    try {
      const storage = storageAt(fake.url);
      const range = { start: 2_000_000, end: 2_000_999 };
      const bytes = await storage.getFileRange(file(body.byteLength), range);
      expect(bytes).toEqual(body.slice(range.start, range.end + 1));
      expect(fake.ranges).toEqual([`bytes=${range.start}-${range.end}`]);
      expect(fake.servedBytes()).toBe(1_000);
    } finally {
      fake.close();
    }
  });

  test("rejects an oversized range before any provider request", async () => {
    const body = new Uint8Array(RETAINED_OUTPUT_MAX_PAGE_BYTES + 2);
    const fake = startRangeS3({ "retained/output.bin": body });
    try {
      const storage = storageAt(fake.url);
      await expect(
        storage.getFileRange(file(body.byteLength), {
          start: 0,
          end: RETAINED_OUTPUT_MAX_PAGE_BYTES,
        }),
      ).rejects.toThrow("exceeds");
      expect(fake.ranges).toHaveLength(0);
      expect(fake.servedBytes()).toBe(0);
    } finally {
      fake.close();
    }
  });

  test("returns null for missing storage and rejects incomplete provider ranges", async () => {
    const body = new Uint8Array(1_024);
    const missing = startRangeS3({});
    try {
      expect(
        await storageAt(missing.url).getFileRange(file(body.byteLength), { start: 0, end: 9 }),
      ).toBeNull();
    } finally {
      missing.close();
    }

    const short = startRangeS3({ "retained/output.bin": body }, { shortResponse: true });
    try {
      await expect(
        storageAt(short.url).getFileRange(file(body.byteLength), { start: 100, end: 199 }),
      ).rejects.toThrow("length mismatch");
      expect(short.servedBytes()).toBe(99);
    } finally {
      short.close();
    }
  });
});
