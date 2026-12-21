import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { BrowserWorkspaceFileStager } from "../src";

describe("browser workspace-file staging", () => {
  test("stages a file under its own name in any script, as the page shows it", async () => {
    const bytes = Buffer.from("drawing", "utf8");
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(bytes, { headers: { "content-length": String(bytes.length) } }),
    });
    const root = await mkdtemp("/tmp/ogb-workspace-files-");
    const operationId = randomUUID();
    const fileId = randomUUID();
    try {
      const stager = await BrowserWorkspaceFileStager.open({ rootDirectory: root });
      const request = authorityRequest({ operationId, fileId, url: server.url.toString(), bytes });
      const name = "Rørføring etg. 2 – rev A (SIM).pdf";
      await stager.stage({
        ...request,
        files: request.files.map((file) => ({ ...file, safeFilename: name })),
      });
      const [path] = await stager.resolve(operationId, [fileId]);
      expect(path).toEndWith(`/${name}`);
      expect(await readFile(path!)).toEqual(bytes);
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("materializes exact private bytes once and replays without retaining authority", async () => {
    const bytes = Buffer.from("workspace upload payload", "utf8");
    let downloads = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        downloads += 1;
        return new Response(bytes, {
          headers: { "content-length": String(bytes.byteLength) },
        });
      },
    });
    const root = await mkdtemp("/tmp/ogb-workspace-files-");
    const operationId = randomUUID();
    const fileId = randomUUID();
    try {
      const stager = await BrowserWorkspaceFileStager.open({ rootDirectory: root });
      const request = authorityRequest({
        operationId,
        fileId,
        url: `${server.url}/object?signature=never-persist-me`,
        bytes,
      });
      const [first, concurrentReplay] = await Promise.all([
        stager.stage(request),
        stager.stage(request),
      ]);
      // The second request joins the staging the first started.
      expect(first.replayed).toBe(false);
      expect(concurrentReplay).toEqual(first);
      expect(downloads).toBe(1);

      const [path] = await stager.resolve(operationId, [fileId]);
      expect(path).toEndWith("/report.txt");
      expect(await readFile(path!)).toEqual(bytes);
      expect((await stat(path!)).mode & 0o777).toBe(0o400);
      const manifest = await readFile(join(root, operationId, "manifest.json"), "utf8");
      expect(manifest).not.toContain("signature");
      expect(manifest).not.toContain(server.url.toString());

      const expiredReplay = await stager.stage({
        ...request,
        files: request.files.map((file) => ({
          ...file,
          download: { ...file.download, expiresAt: "2026-08-10T00:00:00.000Z" },
        })),
      });
      expect(expiredReplay.replayed).toBe(true);
      expect(downloads).toBe(1);

      const manifestPath = join(root, operationId, "manifest.json");
      const tampered = JSON.parse(await readFile(manifestPath, "utf8")) as {
        files: Array<{ safeFilename: string }>;
      };
      tampered.files[0]!.safeFilename = "tampered.txt";
      await writeFile(manifestPath, JSON.stringify(tampered));
      expect(await stager.resolve(operationId, [fileId])).toEqual([]);
      expect((await stager.stage(request)).replayed).toBe(false);
      expect(downloads).toBe(2);
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("binds one operation to one stable file envelope", async () => {
    const bytes = Buffer.from("same bytes", "utf8");
    const server = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
    const root = await mkdtemp("/tmp/ogb-workspace-files-conflict-");
    const operationId = randomUUID();
    const fileId = randomUUID();
    try {
      const stager = await BrowserWorkspaceFileStager.open({ rootDirectory: root });
      const request = authorityRequest({
        operationId,
        fileId,
        url: `${server.url}/object`,
        bytes,
      });
      await stager.stage(request);
      await expect(
        stager.stage({
          ...request,
          files: request.files.map((file) => ({ ...file, safeFilename: "other.txt" })),
        }),
      ).rejects.toMatchObject({
        code: "operation_conflict",
      });
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("has no byte budget: only a disk that cannot hold the files refuses them", async () => {
    const bytes = Buffer.from("12345", "utf8");
    const server = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
    const root = await mkdtemp("/tmp/ogb-workspace-files-capacity-");
    let free = 64 * 1024 * 1024 + 7;
    try {
      const stager = await BrowserWorkspaceFileStager.open({
        rootDirectory: root,
        freeDiskBytes: async () => free,
      });
      const firstOperationId = randomUUID();
      const firstFileId = randomUUID();
      await stager.stage(
        authorityRequest({
          operationId: firstOperationId,
          fileId: firstFileId,
          url: `${server.url}/first`,
          bytes,
        }),
      );
      free = 64 * 1024 * 1024 + 2;
      const refused = stager.stage(
        authorityRequest({
          operationId: randomUUID(),
          fileId: randomUUID(),
          url: `${server.url}/second`,
          bytes,
        }),
      );
      await expect(refused).rejects.toMatchObject({
        code: "resource_unavailable",
        retryable: false,
      });
      await expect(refused).rejects.toThrow("the files to upload need 5 bytes");
      expect(await stager.resolve(firstOperationId, [firstFileId])).toHaveLength(1);
      // Files far beyond the 5 GB that used to be the limit pass the check
      // on a disk that holds them.
      free = 64 * 1024 ** 4;
      const huge = authorityRequest({
        operationId: randomUUID(),
        fileId: randomUUID(),
        url: `${server.url}/huge`,
        bytes,
      });
      huge.files[0]!.sizeBytes = 12 * 1024 ** 3;
      huge.files[0]!.sha256 = null as never;
      // The authority parses and the fetch starts; it fails on the short body,
      // not on a size cap.
      await expect(stager.stage(huge)).rejects.toThrow("length does not match its authority");
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a staging stays while its page document lives and goes with it, then counts again", async () => {
    const bytes = Buffer.from("12345", "utf8");
    const server = Bun.serve({ port: 0, fetch: () => new Response(bytes) });
    const root = await mkdtemp("/tmp/ogb-workspace-files-documents-");
    const reserve = 64 * 1024 * 1024;
    let free = 64 * 1024 ** 3;
    let now = Date.now();
    try {
      const stager = await BrowserWorkspaceFileStager.open({
        rootDirectory: root,
        freeDiskBytes: async () => free,
        now: () => new Date(now),
      });
      const fileId = randomUUID();
      const stage = async (operationId: string) =>
        await stager.stage(
          authorityRequest({ operationId, fileId, url: `${server.url}/f`, bytes }),
        );
      const navigated = randomUUID();
      await stage(navigated);
      stager.given(navigated, { targetId: "tab-1", documentGeneration: "document-1" });
      expect(await stager.sweep([{ targetId: "tab-1", documentGeneration: "document-1" }])).toBe(0);
      // A tab whose document is not known keeps its staging.
      expect(await stager.sweep([{ targetId: "tab-1", documentGeneration: null }])).toBe(0);
      expect(await stager.resolve(navigated, [fileId])).toHaveLength(1);
      // The tab moved to another document: the File it held is gone.
      expect(await stager.sweep([{ targetId: "tab-1", documentGeneration: "document-2" }])).toBe(1);
      expect(await stager.resolve(navigated, [fileId])).toEqual([]);
      // The same file staged again is fetched and counted again: the disk
      // check no longer takes the deleted copy for one still on disk.
      free = reserve + 2;
      await expect(stage(randomUUID())).rejects.toThrow("the files to upload need 5 bytes");
      free = 64 * 1024 ** 3;

      const closed = randomUUID();
      await stage(closed);
      stager.given(closed, { targetId: "tab-2", documentGeneration: "document-3" });
      expect(await stager.sweep([{ targetId: "tab-1", documentGeneration: "document-2" }])).toBe(1);
      expect(await stager.resolve(closed, [fileId])).toEqual([]);

      // A staging no upload gave to a page goes after an hour.
      const unused = randomUUID();
      await stage(unused);
      expect(await stager.sweep([])).toBe(0);
      now += 60 * 60_000;
      expect(await stager.sweep([])).toBe(1);
      expect(await stager.resolve(unused, [fileId])).toEqual([]);
      now = Date.now();

      // A browser that stopped or restarted holds none of them.
      const kept = randomUUID();
      await stage(kept);
      stager.given(kept, { targetId: "tab-3", documentGeneration: "document-4" });
      await stager.discardAll();
      expect(await stager.resolve(kept, [fileId])).toEqual([]);
      expect(stager.holdsGivenFiles).toBe(false);
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the disk check counts copies under way and says what the agent can do", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = Buffer.from("0123456789", "utf8");
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        if (new URL(request.url).pathname !== "/slow") return new Response("x");
        return new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(slow.subarray(0, 2));
              await released;
              controller.enqueue(slow.subarray(2));
              controller.close();
            },
          }),
          { headers: { "content-length": String(slow.byteLength) } },
        );
      },
    });
    const root = await mkdtemp("/tmp/ogb-workspace-files-inflight-");
    const reserve = 64 * 1024 * 1024;
    let free = 64 * 1024 ** 3;
    try {
      const stager = await BrowserWorkspaceFileStager.open({
        rootDirectory: root,
        freeDiskBytes: async () => free,
      });
      const slowOperation = randomUUID();
      const slowRequest = authorityRequest({
        operationId: slowOperation,
        fileId: randomUUID(),
        url: `${server.url}/slow`,
        bytes: slow,
      });
      const first = await stager.staging(slowRequest, 200);
      expect(first).toMatchObject({ state: "staging", receivedBytes: 2, totalBytes: 10 });
      // 8 bytes of the slow copy are still to come, and the new file needs 1.
      free = reserve + 8;
      const refused = stager.stage(
        authorityRequest({
          operationId: randomUUID(),
          fileId: randomUUID(),
          url: `${server.url}/small`,
          bytes: Buffer.from("x"),
        }),
      );
      await expect(refused).rejects.toThrow("the files to upload need 9 bytes");
      await expect(refused).rejects.toThrow(
        "Upload fewer or smaller files at a time, or close or navigate away from tabs that received earlier uploads",
      );
      await expect(refused).rejects.not.toThrow("free space on that machine");
      free = 64 * 1024 ** 3;
      release();
      await expect(stager.stage(slowRequest)).resolves.toMatchObject({
        operationId: slowOperation,
      });
    } finally {
      release();
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a download that stops sending fails as stalled, while a slow one carries on", async () => {
    const root = await mkdtemp("/tmp/ogb-workspace-files-stall-");
    const bytes = Buffer.from("0123456789", "utf8");
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const stall = new URL(request.url).pathname === "/stall";
        // Sends one byte every 400 ms (slow but moving), or one byte and then
        // nothing at all.
        let sent = 0;
        let timer: ReturnType<typeof setInterval> | undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            timer = setInterval(() => {
              if (stall && sent === 1) return;
              controller.enqueue(bytes.subarray(sent, sent + 1));
              sent += 1;
              if (sent === bytes.length) {
                clearInterval(timer);
                controller.close();
              }
            }, 400);
          },
          cancel() {
            clearInterval(timer);
          },
        });
        return new Response(body, { headers: { "content-length": String(bytes.length) } });
      },
    });
    try {
      const stager = await BrowserWorkspaceFileStager.open({
        rootDirectory: root,
        stallTimeoutMs: 1_500,
      });
      const slow = authorityRequest({
        operationId: randomUUID(),
        fileId: randomUUID(),
        url: `${server.url}/slow`,
        bytes,
      });
      // Four seconds in all, well past the stall timeout, yet never stalled.
      expect((await stager.stage(slow)).replayed).toBe(false);
      const stalled = authorityRequest({
        operationId: randomUUID(),
        fileId: randomUUID(),
        url: `${server.url}/stall`,
        bytes,
      });
      await expect(stager.stage(stalled)).rejects.toThrow(
        "workspace file download stalled: no data arrived for 2 seconds",
      );
      expect(await stager.resolve(stalled.operationId, [stalled.files[0]!.fileId])).toEqual([]);
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("reports progress while large files copy, and a new upload of them joins the copy", async () => {
    const root = await mkdtemp("/tmp/ogb-workspace-files-progress-");
    const bytes = Buffer.alloc(64 * 1024, 7);
    const release = Promise.withResolvers<void>();
    let downloads = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        downloads += 1;
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(bytes.subarray(0, 1024));
            await release.promise;
            controller.enqueue(bytes.subarray(1024));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-length": String(bytes.length) } });
      },
    });
    try {
      const stager = await BrowserWorkspaceFileStager.open({ rootDirectory: root });
      const fileId = randomUUID();
      const first = authorityRequest({
        operationId: randomUUID(),
        fileId,
        url: `${server.url}/object`,
        bytes,
      });
      let status = await stager.staging(first, 10);
      for (let attempt = 0; status.receivedBytes === 0 && attempt < 50; attempt++) {
        status = await stager.staging(first, 20);
      }
      expect(status).toMatchObject({
        operationId: first.operationId,
        state: "staging",
        receivedBytes: 1024,
        totalBytes: bytes.length,
        response: null,
      });
      // The caller gave up; a new upload of the same file joins the copy.
      const second = { ...first, operationId: randomUUID() };
      const joined = stager.stage(second);
      release.resolve();
      expect(await joined).toMatchObject({ operationId: second.operationId, replayed: false });
      expect(await stager.staging(first, 5_000)).toMatchObject({
        state: "staged",
        receivedBytes: bytes.length,
        response: { operationId: first.operationId },
      });
      expect(downloads).toBe(1);
      const [firstPath] = await stager.resolve(first.operationId, [fileId]);
      const [secondPath] = await stager.resolve(second.operationId, [fileId]);
      expect(await readFile(firstPath!)).toEqual(bytes);
      expect(await readFile(secondPath!)).toEqual(bytes);
    } finally {
      release.resolve();
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects redirects, truncation, excess bytes, and checksum mismatch without residue", async () => {
    const root = await mkdtemp("/tmp/ogb-workspace-files-invalid-");
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/redirect") {
          return new Response(null, { status: 302, headers: { location: "/exact" } });
        }
        if (path === "/short") return new Response("12");
        if (path === "/long") return new Response("123456");
        return new Response("12345");
      },
    });
    try {
      const stager = await BrowserWorkspaceFileStager.open({ rootDirectory: root });
      for (const path of ["redirect", "short", "long", "wrong-hash"]) {
        const operationId = randomUUID();
        const request = authorityRequest({
          operationId,
          fileId: randomUUID(),
          url: `${server.url}/${path}`,
          bytes: Buffer.from("12345"),
        });
        if (path === "wrong-hash") request.files[0]!.sha256 = "0".repeat(64);
        await expect(stager.stage(request)).rejects.toMatchObject({
          code: "resource_unavailable",
        });
        expect(await stager.resolve(operationId, [request.files[0]!.fileId])).toEqual([]);
      }
    } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});

function authorityRequest(input: {
  operationId: string;
  fileId: string;
  url: string;
  bytes: Buffer;
}) {
  return {
    operationId: input.operationId,
    files: [
      {
        fileId: input.fileId,
        safeFilename: "report.txt",
        sizeBytes: input.bytes.byteLength,
        sha256: createHash("sha256").update(input.bytes).digest("hex"),
        download: {
          url: input.url,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    ],
  };
}
