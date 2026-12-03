import { afterAll, beforeAll, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { freePort } from "@opengeni/testing/compose";
import { startProcess, type StartedProcess } from "@opengeni/testing/process";
import { chromium, firefox, webkit, type Browser } from "playwright";

const engine = process.env.OPENGENI_ACCOUNT_BROWSER_ENGINE ?? "chromium";
let browser: Browser;
let web: StartedProcess;
let baseUrl: string;
let noContent: Server;
let noContentUrl: string;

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
}, 60_000);

afterAll(async () => {
  await Promise.allSettled([
    browser?.close(),
    web?.stop(),
    new Promise<void>((resolve) => (noContent ? noContent.close(() => resolve()) : resolve())),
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
