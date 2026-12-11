import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createH2cServer, type Http2Server } from "node:http2";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type Server as TlsServer } from "node:tls";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, firefox, webkit, type Browser } from "playwright";

const engine = process.env.OPENGENI_ACCOUNT_BROWSER_ENGINE ?? "chromium";
let browser: Browser;
let web: StartedProcess;
let baseUrl: string;
let noContent: Server;
let noContentUrl: string;
let openNoContent: TlsServer;
let openNoContentBackend: Http2Server;
let openNoContentUrl: string;

beforeAll(async () => {
  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  web = await startProcess(
    [
      "bun",
      "run",
      "vite",
      "dev",
      ".",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--strictPort",
    ],
    {
      cwd: `${new URL("../..", import.meta.url).pathname}/apps/web`,
      ready: async () =>
        (await fetch(`${baseUrl}/test/managed-actor-response.html`).catch(() => null))?.ok === true,
      timeoutMs: 45_000,
    },
  );
  if (engine !== "chromium" && engine !== "firefox" && engine !== "webkit") {
    throw new Error(`Unsupported browser: ${engine}`);
  }
  browser = await { chromium, firefox, webkit }[engine].launch();
  // A cross-origin API that answers DELETE with 204 No Content.
  noContent = createServer((request, response) => {
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-methods", "DELETE, OPTIONS");
    response.writeHead(request.method === "DELETE" ? 204 : 200);
    response.end();
  });
  await new Promise<void>((resolve) => noContent.listen(0, "127.0.0.1", resolve));
  const address = noContent.address();
  if (!address || typeof address === "string") throw new Error("No-content server has no port");
  noContentUrl = `http://127.0.0.1:${address.port}/items/1`;
  // An HTTP/2 API that sends 204 headers and never ends the stream. HTTP/2
  // servers end a 204 stream themselves, so a TLS front strips END_STREAM from
  // every HEADERS frame the h2c backend sends. The preflight still ends: its
  // body's DATA frame carries the flag.
  const backend = createH2cServer();
  backend.on("stream", (stream, requestHeaders) => {
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "DELETE, OPTIONS",
    };
    if (requestHeaders[":method"] === "DELETE") stream.respond({ ":status": 204, ...cors });
    else {
      stream.respond({ ":status": 200, ...cors });
      stream.end("ok");
    }
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const backendAddress = backend.address();
  if (!backendAddress || typeof backendAddress === "string") throw new Error("h2c has no port");
  const certDir = mkdtempSync(join(tmpdir(), "managed-actor-h2-"));
  try {
    const generated = spawnSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
        "-keyout",
        join(certDir, "key.pem"),
        "-out",
        join(certDir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    if (generated.status !== 0) throw new Error("openssl could not create a test certificate");
    openNoContent = createTlsServer(
      {
        key: readFileSync(join(certDir, "key.pem")),
        cert: readFileSync(join(certDir, "cert.pem")),
        ALPNProtocols: ["h2"],
      },
      (client) => {
        const upstream = connect(backendAddress.port, "127.0.0.1");
        client.pipe(upstream);
        let pending = Buffer.alloc(0);
        upstream.on("data", (chunk: Buffer) => {
          pending = Buffer.concat([pending, chunk]);
          let offset = 0;
          while (pending.length - offset >= 9) {
            const length = pending.readUIntBE(offset, 3);
            if (pending.length - offset < 9 + length) break;
            // HEADERS frame (type 1): clear END_STREAM (flag 1).
            if (pending[offset + 3] === 1) pending[offset + 4] &= ~1;
            offset += 9 + length;
          }
          client.write(pending.subarray(0, offset));
          pending = pending.subarray(offset);
        });
        const close = () => {
          client.destroy();
          upstream.destroy();
        };
        client.on("error", close).on("close", close);
        upstream.on("error", close).on("close", close);
      },
    );
    openNoContentBackend = backend;
  } finally {
    rmSync(certDir, { recursive: true, force: true });
  }
  await new Promise<void>((resolve) => openNoContent.listen(0, "127.0.0.1", resolve));
  const h2Address = openNoContent.address();
  if (!h2Address || typeof h2Address === "string") throw new Error("HTTP/2 front has no port");
  openNoContentUrl = `https://127.0.0.1:${h2Address.port}/items/1`;
}, 60_000);

afterAll(async () => {
  await Promise.allSettled([
    browser?.close(),
    web?.stop(),
    new Promise<void>((resolve) => (noContent ? noContent.close(() => resolve()) : resolve())),
    new Promise<void>((resolve) =>
      openNoContent ? openNoContent.close(() => resolve()) : resolve(),
    ),
    new Promise<void>((resolve) =>
      openNoContentBackend ? openNoContentBackend.close(() => resolve()) : resolve(),
    ),
  ]);
}, 30_000);

test(`an answered no-content request finishes without a ${engine} network failure`, async () => {
  const page = await browser.newPage();
  const failed: string[] = [];
  const finished: string[] = [];
  page.on("requestfailed", (request) => {
    if (request.method() === "DELETE")
      failed.push(`${request.url()} ${request.failure()?.errorText ?? ""}`);
  });
  page.on("requestfinished", (request) => {
    if (request.method() === "DELETE") finished.push(request.url());
  });
  try {
    await page.goto(
      `${baseUrl}/test/managed-actor-response.html?noContent=${encodeURIComponent(noContentUrl)}`,
    );
    await page.getByRole("button", { name: "Read response" }).click();
    await page.waitForFunction(() => document.querySelector("#result")?.textContent !== "");
    expect(JSON.parse((await page.locator("#result").textContent())!)).toEqual({
      outcome: { status: 204 },
    });
    // Network events follow the response on a separate task.
    await page.waitForTimeout(200);
    // A cancelled 204 body made Chromium report net::ERR_ABORTED here.
    expect(failed).toEqual([]);
    expect(finished).toEqual([noContentUrl]);
  } finally {
    await page.close();
  }
}, 15_000);

// Firefox resolves fetch() for this response only when the stream ends, so it
// never hands managedActorFetch a response to bound.
test.skipIf(engine === "firefox")(
  `an HTTP/2 no-content response that never ends its stream still settles in ${engine}`,
  async () => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    try {
      await page.goto(
        `${baseUrl}/test/managed-actor-response.html?noContent=${encodeURIComponent(openNoContentUrl)}`,
      );
      await page.getByRole("button", { name: "Read response" }).click();
      // Without a bound, reading the empty body waited forever and kept the
      // account-scoped mutation counter raised.
      await page.waitForFunction(
        () => document.querySelector("#result")?.textContent !== "",
        null,
        {
          timeout: 5_000,
        },
      );
      expect(JSON.parse((await page.locator("#result").textContent())!)).toEqual({
        outcome: { status: 204 },
      });
    } finally {
      await context.close();
    }
  },
  15_000,
);

test.each(["json", "text"])(
  `managed actor %s cancellation rejects without a native ${engine} console error`,
  async (method) => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(`${baseUrl}/test/managed-actor-response.html?method=${method}`);
      await page.getByRole("button", { name: "Read response" }).click();
      await page.waitForFunction(() => document.querySelector("#result")?.textContent !== "");
      const result = JSON.parse((await page.locator("#result").textContent())!);
      expect(result).toEqual({
        outcome: { name: "AbortError" },
        events: ["read", "abort", "cleanup", "cancel"],
        bodyUsed: true,
        sourceLocked: false,
      });
      // Console notifications follow the body's rejection on a separate task.
      await page.waitForTimeout(100);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  },
  15_000,
);
