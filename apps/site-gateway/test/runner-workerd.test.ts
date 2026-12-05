/**
 * The self-hosted runner on the real workerd binary and its real config
 * (`runtime/runner.capnp`), which miniflare can't show: it batches a
 * streamed answer, so it hides whether the runner's headers and heartbeats
 * reach the gateway while code runs. Also checks the config itself loads
 * (its V8 flag and token binding).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AppServerGatewayRunRequest } from "@opengeni/contracts";
import { APP_SERVER_RUNNER_TOKEN_HEADER, RUNNER_CONTROL_KEY_HEADER } from "../src/app-server";

const SITE = "33333333-3333-4333-8333-333333333333";
const VERSION = "55555555-5555-4555-8555-555555555555";
const TOKEN = "runner-token-for-workerd-test";
const CONTROL_KEY = "control-key-for-workerd-test";

let dir = "";
let binary = "";
const processes: Array<ReturnType<typeof Bun.spawn>> = [];
let port = 0;

const freePort = () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const free = probe.port!;
  probe.stop(true);
  return free;
};

function run(source: string): AppServerGatewayRunRequest {
  return {
    requestId: crypto.randomUUID(),
    versionId: VERSION,
    digest: "0".repeat(64),
    main: "index.js",
    modules: { "index.js": Buffer.from(source).toString("base64") },
    context: {
      runId: crypto.randomUUID(),
      appId: SITE,
      versionId: VERSION,
      trigger: "request",
      viewer: { id: "user:user-1", email: "a@example.com", name: "A", kind: "member" },
      token: "run-token",
      hostCallLimit: 3,
      logLimit: 200,
    },
    request: { method: "GET", path: "/", headers: [], bodyBase64: "" },
    limits: { timeoutMs: 10_000, cpuMs: 1000, responseBytes: 4096 },
  };
}

const post = (body: unknown, token: string | null = TOKEN, at = port) =>
  fetch(`http://127.0.0.1:${at}/run`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { [APP_SERVER_RUNNER_TOKEN_HEADER]: token }),
    },
    body: JSON.stringify(body),
  });

/** Starts the runner on workerd and returns its port once it answers. */
async function startRunner(env: Record<string, string>): Promise<number> {
  const at = freePort();
  processes.push(
    Bun.spawn(
      [
        binary,
        "serve",
        "--experimental",
        `--socket-addr=http=127.0.0.1:${at}`,
        `--external-addr=gateway=127.0.0.1:${freePort()}`,
        join(dir, "runner.capnp"),
      ],
      {
        env: { ...process.env, APP_RUNNER_TOKEN: TOKEN, GATEWAY_HOST: "gw.ns.svc:8080", ...env },
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  for (let attempt = 0; ; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${at}/healthz`)).ok) return at;
    } catch {
      if (attempt > 100) throw new Error("workerd did not start");
      await Bun.sleep(100);
    }
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "runner-workerd-"));
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../src/runner.ts")],
    outdir: dir,
    target: "browser",
    format: "esm",
    naming: "[name].js",
  });
  if (!build.success) throw new AggregateError(build.logs, "runner build failed");
  copyFileSync(resolve(import.meta.dir, "../runtime/runner.capnp"), join(dir, "runner.capnp"));
  binary = (await import(import.meta.resolve("workerd", import.meta.resolve("miniflare"))))
    .default as string;
  port = await startRunner({});
}, 30_000);

afterAll(async () => {
  for (const child of processes) {
    child.kill("SIGKILL");
    await child.exited;
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("the runner on workerd", () => {
  test("refuses runs without the gateway's token", async () => {
    // Several on one kept-alive connection: a refusal must leave it usable.
    for (const token of [null, "", "wrong", `${TOKEN}x`]) {
      const response = await post({ siteId: SITE, run: run("export default {}") }, token);
      expect(response.status).toBe(401);
      await response.arrayBuffer();
    }
  });

  test("with a control key, takes runs only once armed and none once draining", async () => {
    const at = await startRunner({ APP_RUNNER_CONTROL_KEY: CONTROL_KEY });
    const hello = run("export default { fetch: () => new Response('hi') };");
    const control = (action: string, key: string) =>
      fetch(`http://127.0.0.1:${at}/_control/${action}`, {
        method: "POST",
        headers: { [RUNNER_CONTROL_KEY_HEADER]: key },
      });
    const before = await post({ siteId: SITE, run: hello }, TOKEN, at);
    expect(before.status).toBe(503);
    expect(await before.json()).toEqual({ error: { code: "unavailable" } });
    // The token still comes first: no hint to a caller without it.
    expect((await post({ siteId: SITE, run: hello }, "wrong", at)).status).toBe(401);
    expect((await control("arm", "wrong")).status).toBe(401);
    expect((await control("arm", CONTROL_KEY)).status).toBe(200);
    const armed = await post({ siteId: SITE, run: hello }, TOKEN, at);
    expect(armed.status).toBe(200);
    const result = JSON.parse(await armed.text()) as { bodyBase64: string; error: unknown };
    expect(result.error).toBeNull();
    expect(Buffer.from(result.bodyBase64, "base64").toString()).toBe("hi");
    expect((await control("drain", CONTROL_KEY)).status).toBe(200);
    const drained = await post({ siteId: SITE, run: hello }, TOKEN, at);
    expect(drained.status).toBe(503);
    expect(await drained.json()).toEqual({ error: { code: "unavailable" } });
    // Without a control key (the runner above) there is no control path at all.
    const noControl = await fetch(`http://127.0.0.1:${port}/_control/drain`, { method: "POST" });
    expect(noControl.status).toBe(404);
  }, 30_000);

  test("answers at once and beats each second while code runs", async () => {
    const started = performance.now();
    const response = await post({
      siteId: SITE,
      run: run(
        "export default { async fetch() { await new Promise((r) => setTimeout(r, 2600)); return new Response('slow'); } };",
      ),
    });
    const headersAfter = performance.now() - started;
    expect(response.status).toBe(200);
    expect(headersAfter).toBeLessThan(500);
    const reader = response.body!.getReader();
    const arrivals: number[] = [];
    let text = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      arrivals.push(performance.now());
      text += new TextDecoder().decode(next.value);
    }
    const gaps = arrivals.map((at, index) => at - (index ? arrivals[index - 1]! : started));
    expect(Math.max(...gaps)).toBeLessThan(1_500);
    expect(text.match(/^ +/u)?.[0].length).toBeGreaterThanOrEqual(2);
    const result = JSON.parse(text) as { status: number; bodyBase64: string; error: unknown };
    expect(result.error).toBeNull();
    expect(Buffer.from(result.bodyBase64, "base64").toString()).toBe("slow");
  });

  test("reports runs in progress", async () => {
    const pending = post({
      siteId: SITE,
      run: run(
        "export default { async fetch() { await new Promise((r) => setTimeout(r, 800)); return new Response('x'); } };",
      ),
    });
    await Bun.sleep(300);
    expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).toEqual({
      ok: true,
      active: 1,
    });
    await (await pending).text();
    expect(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json()).toEqual({
      ok: true,
      active: 0,
    });
  });
});
