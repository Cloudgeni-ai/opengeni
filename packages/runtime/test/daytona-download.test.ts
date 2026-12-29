import { describe, expect, test } from "bun:test";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Daytona, type FileSystem } from "@daytonaio/sdk";
import type {
  DaytonaSandboxClient,
  DaytonaSandboxSession,
} from "@openai/agents-extensions/sandbox/daytona";
import { Manifest } from "@openai/agents/sandbox";
import { daytonaProvider } from "../src/sandbox/providers/daytona";
import { downloadDaytonaFile } from "../src/sandbox/providers/daytona-download";

const LIMIT_MS = 400;
const HOME = ["", "home", "daytona"].join("/");
const PATH = `${HOME}/archive.tar`;
const ROOT = `${HOME}/workspace`;
const head = (path: string) =>
  `--part\r\nContent-Disposition: form-data; name="file"; filename="${path}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
const TAIL = "\r\n--part--\r\n";

function start(response: ServerResponse, first = "", path = PATH) {
  response.writeHead(200, { "content-type": "multipart/form-data; boundary=part" });
  response.write(head(path) + first);
}

/** A local stand-in for the Daytona API and its sandbox proxy. */
async function withDaytona(
  download: (response: ServerResponse, count: number, path: string) => void,
  run: (stub: {
    url: string;
    files: FileSystem;
    downloads: () => number;
    closed: () => number;
    lookups: () => number;
  }) => Promise<void>,
) {
  let downloads = 0;
  let closed = 0;
  let lookups = 0;
  const server = createServer(async (request, response) => {
    const url = request.url ?? "";
    if (url.includes("/files/bulk-download")) {
      response.on("close", () => {
        if (!response.writableFinished) closed++;
      });
      const count = ++downloads;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      download(response, count, JSON.parse(Buffer.concat(chunks).toString()).paths[0]);
      return;
    }
    request.resume();
    response.setHeader("content-type", "application/json");
    if (url.includes("/process/execute"))
      return void response.end(JSON.stringify({ exitCode: 0, result: ROOT }));
    if (request.method === "GET" && url.endsWith("/sandbox/sb")) lookups++;
    const { port } = server.address() as AddressInfo;
    response.end(
      JSON.stringify({
        id: "sb",
        state: "started",
        target: "local",
        labels: {},
        toolboxProxyUrl: `http://127.0.0.1:${port}/toolbox`,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const sandbox = await new Daytona({ apiKey: "made-up", apiUrl: url, target: "local" }).get(
      "sb",
    );
    lookups = 0;
    await run({
      url,
      files: sandbox.fs,
      downloads: () => downloads,
      closed: () => closed,
      lookups: () => lookups,
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const read = (files: FileSystem, limitMs = LIMIT_MS) =>
  downloadDaytonaFile(async () => files, PATH, undefined, limitMs);

/** The bytes or the error, or a note that it was still going well past its limit. */
async function outcome(work: Promise<Uint8Array>, waitMs = LIMIT_MS * 5): Promise<unknown> {
  return await Promise.race([
    work.then(
      (bytes) => Buffer.from(bytes).toString(),
      (error: unknown) => error,
    ),
    Bun.sleep(waitMs).then(() => "still reading"),
  ]);
}

describe("Daytona file download", () => {
  test("a body that stops midway ends the download and its connection, without a second request", async () => {
    await withDaytona(
      (response) => start(response, "0123"),
      async ({ files, downloads, closed }) => {
        const error = await outcome(read(files));
        expect(error).toMatchObject({ name: "TimeoutError" });
        expect((error as Error).message).not.toContain(PATH);
        await Bun.sleep(50);
        expect([downloads(), closed()]).toEqual([1, 1]);
      },
    );
  });

  test("no answer at all ends the download and its connection", async () => {
    await withDaytona(
      () => {},
      async ({ files, downloads, closed }) => {
        expect(await outcome(read(files))).toMatchObject({ name: "TimeoutError" });
        await Bun.sleep(50);
        expect([downloads(), closed()]).toEqual([1, 1]);
      },
    );
  });

  test("a body that breaks off fails at once and never counts as a file", async () => {
    await withDaytona(
      (response) => {
        start(response, "0123");
        setTimeout(() => response.destroy(), 20);
      },
      async ({ files, downloads }) => {
        const error = await outcome(read(files, 60_000), 2_000);
        expect(error).toBeInstanceOf(Error);
        expect(downloads()).toBe(1);
      },
    );
  });

  test("a body that ends early but cleanly never counts as a file", async () => {
    await withDaytona(
      (response) => {
        start(response, "0123");
        response.end();
      },
      async ({ files }) => {
        expect(await outcome(read(files, 60_000), 2_000)).toBeInstanceOf(Error);
      },
    );
  });

  test("a slow download that keeps moving may take longer than the limit", async () => {
    await withDaytona(
      (response) => {
        start(response);
        void (async () => {
          for (const byte of "0123456789") {
            await Bun.sleep(LIMIT_MS / 4);
            response.write(byte);
          }
          response.end(TAIL);
        })();
      },
      async ({ files }) => {
        const started = Date.now();
        expect(await outcome(read(files), LIMIT_MS * 20)).toBe("0123456789");
        expect(Date.now() - started).toBeGreaterThan(LIMIT_MS * 2);
      },
    );
  });

  test("a stalled download leaves others on the same sandbox alone", async () => {
    await withDaytona(
      (response, count) => {
        start(response, `${count}`);
        if (count !== 2) setTimeout(() => response.end(TAIL), LIMIT_MS / 2);
      },
      async ({ files, closed }) => {
        const results = await Promise.all([1, 2, 3].map(() => outcome(read(files))));
        expect(results.filter((result) => typeof result === "string").sort()).toEqual(["1", "3"]);
        expect(results.filter((result) => result instanceof Error)).toHaveLength(1);
        await Bun.sleep(50);
        expect(closed()).toBe(1);
      },
    );
  });

  test("binary content of several megabytes arrives unchanged", async () => {
    const content = Buffer.from(crypto.getRandomValues(new Uint8Array(65_536)));
    const whole = Buffer.concat(Array.from({ length: 80 }, () => content));
    await withDaytona(
      (response) => {
        start(response);
        response.write(whole);
        response.end(TAIL);
      },
      async ({ files }) => {
        expect(Buffer.compare(await read(files, 10_000), whole)).toBe(0);
      },
    );
  });

  test("a file the sandbox can't read keeps the SDK's error", async () => {
    await withDaytona(
      (response) => {
        response.writeHead(200, { "content-type": "multipart/form-data; boundary=part" });
        response.end(
          `--part\r\nContent-Disposition: form-data; name="error"; filename="${PATH}"\r\n\r\nno such file${TAIL}`,
        );
      },
      async ({ files }) => {
        const plain = await outcome(files.downloadFile(PATH));
        const guarded = await outcome(read(files));
        expect((guarded as Error).message).toContain("no such file");
        expect([(guarded as Error).message, (guarded as Error).constructor]).toEqual([
          (plain as Error).message,
          (plain as Error).constructor,
        ]);
      },
    );
  });
});

describe("a workspace save", () => {
  const cut = (response: ServerResponse, _count: number, path: string) => {
    start(response, "0123", path);
    setTimeout(() => response.destroy(), 20);
  };
  const open = async (url: string, how: "create" | "resume" | "resumeExact") => {
    const client = daytonaProvider.build({
      settings: {
        daytonaApiKey: "made-up",
        daytonaApiUrl: url,
        daytonaTarget: "local",
      } as unknown as Parameters<typeof daytonaProvider.build>[0]["settings"],
      environment: {},
      exposedPorts: [],
    }) as DaytonaSandboxClient & {
      resumeExact(state: DaytonaSandboxSession["state"]): Promise<DaytonaSandboxSession>;
    };
    const created = await client.create(new Manifest({ root: ROOT }));
    return how === "create" ? created : await client[how](created.state);
  };

  // A broken body takes the same path as a stalled one, without the full wait.
  for (const how of ["create", "resume", "resumeExact"] as const) {
    test(`fails instead of hanging when its download breaks off (${how})`, async () => {
      await withDaytona(cut, async ({ url, downloads }) => {
        const session = await open(url, how);
        const error = await outcome(session.persistWorkspace(), 3_000);
        expect((error as Error).message).toContain("failed to persist the workspace archive");
        expect(downloads()).toBe(1);
      });
    });
  }

  test("returns the archive the sandbox sent", async () => {
    const archive = await new Bun.Archive({ "note.txt": "kept" }).bytes();
    await withDaytona(
      (response, _count, path) => {
        start(response, "", path);
        response.write(archive);
        response.end(TAIL);
      },
      async ({ url }) => {
        const session = await open(url, "create");
        expect(
          Buffer.compare(Buffer.from(await session.persistWorkspace()), Buffer.from(archive)),
        ).toBe(0);
      },
    );
  });

  test("looks the sandbox up once for several saves", async () => {
    await withDaytona(cut, async ({ url, downloads, lookups }) => {
      const session = await open(url, "create");
      const before = lookups();
      await outcome(session.persistWorkspace(), 3_000);
      await outcome(session.persistWorkspace(), 3_000);
      expect([downloads(), lookups() - before]).toEqual([2, 1]);
    });
  });
});
