/**
 * Integration: the self-hosted app runtime (docs/self-hosted-app-runtime.md).
 * The gateway runs with `ENVIRONMENT=self-hosted` and no Worker Loader; the
 * separate runner (`src/runner.ts`) loads app server code, and its
 * `RunnerHost` passes the code's calls back through the gateway's relay,
 * which signs them for the API. The API reaches the gateway over plain HTTP
 * on its cluster-local Service name. A hosted gateway keeps refusing all of
 * that.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  APP_SERVER_RUN_TOKEN_HEADER,
  SITE_GATEWAY_SIGNATURE_HEADER,
  SITE_GATEWAY_TIMESTAMP_HEADER,
  appServerInternalPath,
  siteGatewayCanonicalString,
  type AppServerGatewayRunResult,
} from "@opengeni/contracts";
import { Miniflare } from "miniflare";
import {
  APP_SERVER_RUNNER_TOKEN_HEADER,
  runOnRunner,
  type AppServerCodeRunRequest,
} from "../src/app-server";
import type { FetcherLike } from "../src/env";
import { TEST_SECRET, verifyGatewayHeaders } from "./helpers";

const CLUSTER_ORIGIN = "http://opengeni-app-runtime.opengeni.svc:8080";
const SITE = "33333333-3333-4333-8333-333333333333";
const VERSION = "55555555-5555-4555-8555-555555555555";
const RUNNER_TOKEN = "runner-token-for-tests";

type HostCall = { path: string; token: string | null; signed: boolean };
const hostCalls: HostCall[] = [];
let api: ReturnType<typeof Bun.serve> | null = null;
let selfHosted: Miniflare | null = null;
let hosted: Miniflare | null = null;
let buildDir = "";

function runRequest(modules: Record<string, string>): AppServerCodeRunRequest {
  return {
    requestId: crypto.randomUUID(),
    versionId: VERSION,
    digest: createHash("sha256").update(JSON.stringify(modules)).digest("hex"),
    main: "index.js",
    modules: Object.fromEntries(
      Object.entries(modules).map(([path, source]) => [
        path,
        Buffer.from(source).toString("base64"),
      ]),
    ),
    context: {
      runId: crypto.randomUUID(),
      appId: SITE,
      versionId: VERSION,
      trigger: "request",
      viewer: { id: "user:user-1", email: "a@example.com", name: "A", kind: "member" },
      token: `token-for-${SITE}`,
      hostCallLimit: 3,
      logLimit: 200,
    },
    request: { method: "GET", path: "/hello", headers: [], bodyBase64: "" },
    limits: { timeoutMs: 3000, cpuMs: 1000, responseBytes: 4096 },
  };
}

/** A request signed the way the API signs it, for `origin` (the host is signed). */
async function signed(
  instance: Miniflare,
  origin: string,
  path: string,
  payload: unknown,
  headers: Record<string, string> = {},
) {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const canonical = siteGatewayCanonicalString({
    method: "POST",
    pathWithQuery: path,
    timestamp,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    host: new URL(origin).host,
    session: "",
    visitor: "",
    clientIp: "",
    human: "",
  });
  const url = `${origin}${path}`;
  return await instance.dispatchFetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [SITE_GATEWAY_TIMESTAMP_HEADER]: String(timestamp),
      [SITE_GATEWAY_SIGNATURE_HEADER]: `v1=${createHmac("sha256", TEST_SECRET).update(canonical).digest("base64url")}`,
      "MF-Original-URL": url,
      ...headers,
    },
    body,
  });
}

const text = (result: AppServerGatewayRunResult) =>
  Buffer.from(result.bodyBase64, "base64").toString("utf8");

beforeAll(async () => {
  api = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      await request.arrayBuffer();
      hostCalls.push({
        path: url.pathname,
        token: request.headers.get(APP_SERVER_RUN_TOKEN_HEADER),
        signed: verifyGatewayHeaders(TEST_SECRET, request),
      });
      return Response.json({ result: { from: "api" } });
    },
  });
  buildDir = mkdtempSync(join(tmpdir(), "site-gateway-self-hosted-test-"));
  const build = await Bun.build({
    entrypoints: [
      resolve(import.meta.dir, "../src/index.ts"),
      resolve(import.meta.dir, "../src/runner.ts"),
    ],
    outdir: buildDir,
    target: "browser",
    format: "esm",
    naming: "[name].js",
  });
  if (!build.success) throw new AggregateError(build.logs, "Worker build failed");
  const gatewayVars = {
    SITES_DOMAIN: "sites.test",
    API_ORIGIN: `http://127.0.0.1:${api.port}`,
    APP_ORIGIN: "https://app.test",
    GATEWAY_SECRET: TEST_SECRET,
  };
  selfHosted = new Miniflare({
    workers: [
      {
        name: "gateway",
        modules: true,
        scriptPath: join(buildDir, "index.js"),
        modulesRoot: buildDir,
        compatibilityDate: "2026-07-01",
        bindings: {
          ...gatewayVars,
          ENVIRONMENT: "self-hosted",
          APP_SERVER_RUNNER_TOKEN: RUNNER_TOKEN,
        },
        durableObjects: { SITE_DB: { className: "SiteDatabase", useSQLite: true } },
        serviceBindings: { APP_SERVER_RUNNER: "runner" },
      },
      {
        name: "runner",
        modules: true,
        scriptPath: join(buildDir, "runner.js"),
        modulesRoot: buildDir,
        compatibilityDate: "2026-07-01",
        bindings: { GATEWAY_HOST: new URL(CLUSTER_ORIGIN).host, RUNNER_TOKEN },
        workerLoaders: { LOADER: {} },
        serviceBindings: { GATEWAY: "gateway" },
      },
    ],
  });
  hosted = new Miniflare({
    modules: true,
    scriptPath: join(buildDir, "index.js"),
    modulesRoot: buildDir,
    compatibilityDate: "2026-07-01",
    bindings: { ...gatewayVars, ENVIRONMENT: "production" },
    durableObjects: { SITE_DB: { className: "SiteDatabase", useSQLite: true } },
    workerLoaders: { LOADER: {} },
  });
  await Promise.all([selfHosted.ready, hosted.ready]);
}, 60_000);

afterAll(async () => {
  await selfHosted?.dispose();
  await hosted?.dispose();
  api?.stop(true);
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

describe("self-hosted app runtime", () => {
  test("runs app server code on the runner and signs its calls back through the gateway", async () => {
    hostCalls.length = 0;
    const response = await signed(
      selfHosted!,
      CLUSTER_ORIGIN,
      appServerInternalPath(SITE),
      runRequest({
        "index.js":
          "export default { async fetch(request, env) { const got = await env.data.get('things', 'k'); return Response.json({ got, app: env.app.id }); } };",
      }),
    );
    expect(response.status).toBe(200);
    const result = (await response.json()) as AppServerGatewayRunResult;
    expect(result.error).toBeNull();
    expect(JSON.parse(text(result))).toEqual({ got: { from: "api" }, app: SITE });
    expect(hostCalls).toEqual([
      {
        path: `/v1/site-runtime/app-server/${SITE}/${VERSION}/host`,
        token: `token-for-${SITE}`,
        signed: true,
      },
    ]);
  });

  test("hands the runner a run without its code with the code it kept, and asks for code it doesn't hold", async () => {
    const withCode = runRequest({
      "index.js": "export default { async fetch() { return new Response('runner kept'); } };",
    });
    const { modules: _code, ...withoutCode } = withCode;
    const send = async (payload: unknown) =>
      await signed(selfHosted!, CLUSTER_ORIGIN, appServerInternalPath(SITE), payload);
    expect((await send({ ...withoutCode, requestId: crypto.randomUUID() })).status).toBe(409);
    const first = await send(withCode);
    expect(first.status).toBe(200);
    expect(text((await first.json()) as AppServerGatewayRunResult)).toBe("runner kept");
    const again = await send({ ...withoutCode, requestId: crypto.randomUUID() });
    expect(again.status).toBe(200);
    const result = (await again.json()) as AppServerGatewayRunResult;
    expect(result.error).toBeNull();
    expect(text(result)).toBe("runner kept");
  });

  test("serves Site SQL over plain HTTP only on the cluster-local Service name", async () => {
    const path = `/_og/internal/site-db/${SITE}/inspect`;
    const payload = () => ({ requestId: crypto.randomUUID() });
    const inCluster = await signed(selfHosted!, CLUSTER_ORIGIN, path, payload());
    expect(inCluster.status).toBe(200);
    await inCluster.arrayBuffer();
    const plainPublic = await signed(selfHosted!, "http://og.sites.test", path, payload());
    expect(plainPublic.status).toBe(400);
    expect(await plainPublic.json()).toMatchObject({ error: { code: "https_required" } });
  });

  test("the relay answers only the runner, on the cluster-local name", async () => {
    const relay = `/_og/internal/app-server/${SITE}/host/${VERSION}`;
    const headers = { [APP_SERVER_RUN_TOKEN_HEADER]: "token" };
    for (const origin of ["https://og.sites.test", "http://og.sites.test"]) {
      const response = await selfHosted!.dispatchFetch(`${origin}${relay}`, {
        method: "POST",
        headers: { ...headers, "MF-Original-URL": `${origin}${relay}` },
        body: "{}",
      });
      expect(response.status).toBe(404);
      await response.arrayBuffer();
    }
  });

  test("answers the supervisor's health probe", async () => {
    const response = await selfHosted!.dispatchFetch(`${CLUSTER_ORIGIN}/_og/health`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok\n");
  });

  test("a hosted gateway refuses plain HTTP, the relay and the health path", async () => {
    const run = await signed(
      hosted!,
      CLUSTER_ORIGIN,
      appServerInternalPath(SITE),
      runRequest({ "index.js": "export default { fetch: () => new Response('x') };" }),
    );
    expect(run.status).toBe(400);
    expect(await run.json()).toMatchObject({ error: { code: "https_required" } });
    const sql = await signed(hosted!, CLUSTER_ORIGIN, `/_og/internal/site-db/${SITE}/inspect`, {
      requestId: crypto.randomUUID(),
    });
    expect(sql.status).toBe(400);
    await sql.arrayBuffer();
    const relayPath = `/_og/internal/app-server/${SITE}/host/${VERSION}`;
    const relay = await hosted!.dispatchFetch(`${CLUSTER_ORIGIN}${relayPath}`, {
      method: "POST",
      headers: {
        [APP_SERVER_RUN_TOKEN_HEADER]: "token",
        "MF-Original-URL": `${CLUSTER_ORIGIN}${relayPath}`,
      },
      body: "{}",
    });
    expect(relay.status).toBe(400);
    await relay.arrayBuffer();
    const health = await hosted!.dispatchFetch(`${CLUSTER_ORIGIN}/_og/health`);
    expect(health.status).toBe(404);
    await health.arrayBuffer();
  });
});

describe("the runner", () => {
  const runDirect = async (token: string | null, siteRun: AppServerCodeRunRequest) => {
    const runner = (await selfHosted!.getWorker("runner")) as unknown as FetcherLike;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== null) headers[APP_SERVER_RUNNER_TOKEN_HEADER] = token;
    return await runner.fetch("http://app-server-runner.internal/run", {
      method: "POST",
      headers,
      body: JSON.stringify({ siteId: SITE, run: siteRun }),
    });
  };
  const app = (body: string) =>
    runRequest({
      "index.js": `export default { fetch: () => new Response(${JSON.stringify(body)}) };`,
    });

  test("refuses runs without the gateway's token", async () => {
    for (const token of [null, "", "wrong", `${RUNNER_TOKEN}x`]) {
      const response = await runDirect(token, app("mine"));
      expect(response.status).toBe(401);
      await response.arrayBuffer();
    }
  });

  test("caches loaded code by its own digest, not the one the run names", async () => {
    const first = app("first");
    const response = await runDirect(RUNNER_TOKEN, first);
    expect(JSON.parse((await response.text()).trim())).toMatchObject({ error: null });
    // Same app, version and claimed digest, different code: the runner must run the new code.
    const second = { ...app("second"), digest: first.digest };
    const again = await runDirect(RUNNER_TOKEN, second);
    const result = JSON.parse((await again.text()).trim()) as AppServerGatewayRunResult;
    expect(text(result)).toBe("second");
  });

  test("reports the runs in progress on its health path", async () => {
    const runner = (await selfHosted!.getWorker("runner")) as unknown as FetcherLike;
    const health = await runner.fetch("http://app-server-runner.internal/healthz");
    expect(await health.json()).toEqual({ ok: true, active: 0 });
  });
});

describe("waiting for the runner", () => {
  const run = () => {
    const request = runRequest({
      "index.js": "export default { fetch: () => new Response('x') };",
    });
    return { ...request, limits: { ...request.limits, timeoutMs: 400 } };
  };
  /** A fake runner whose health path answers; `answer` answers its run path. */
  const healthy = (answer: (url: string, init?: RequestInit) => Promise<Response>) => ({
    fetch: async (url: string, init?: RequestInit) =>
      url.endsWith("/healthz") ? Response.json({ ok: true, active: 0 }) : await answer(url, init),
  });
  const isRun = (url: string) => !url.endsWith("/healthz");

  test("stops waiting for a runner that hasn't answered, well before the run's deadline", async () => {
    // A connection opened while the runner's pod is out of the Service is dropped: it never answers.
    const unreachable = { fetch: () => new Promise<Response>(() => {}) };
    const started = performance.now();
    const result = await runOnRunner(unreachable, SITE, run(), { answerMs: 50 });
    expect(performance.now() - started).toBeLessThan(300);
    expect(result).toMatchObject({ status: 500, error: expect.stringContaining("unavailable") });
  });

  test("retries a runner that refuses connections while it restarts", async () => {
    let checks = 0;
    let runs = 0;
    const restarting = {
      fetch: async (url: string) => {
        if (isRun(url)) runs += 1;
        else checks += 1;
        // How workerd reports a refused connection to JavaScript.
        if (checks < 3) throw new Error("Network connection lost.");
        if (!isRun(url)) return Response.json({ ok: true, active: 0 });
        const result: AppServerGatewayRunResult = {
          status: 200,
          headers: [],
          bodyBase64: Buffer.from("back").toString("base64"),
          logs: "",
          error: null,
        };
        return new Response(JSON.stringify(result));
      },
    };
    const result = await runOnRunner(restarting, SITE, run(), { answerMs: 50 });
    expect(checks).toBe(3);
    expect(runs).toBe(1);
    expect(text(result)).toBe("back");
  });

  test("gives up on a runner that keeps refusing, as unavailable", async () => {
    const down = {
      fetch: async () => {
        throw new Error("Network connection lost.");
      },
    };
    const result = await runOnRunner(down, SITE, run(), { answerMs: 50, connectRetryMs: 300 });
    expect(result).toMatchObject({ status: 500, error: expect.stringContaining("unavailable") });
  });

  test("waits for a busy runner's health answer past the retry window", async () => {
    let runs = 0;
    const busy = {
      fetch: async (url: string) => {
        if (!isRun(url)) {
          await Bun.sleep(300);
          return Response.json({ ok: true, active: 1 });
        }
        runs += 1;
        return new Response(
          JSON.stringify({
            status: 200,
            headers: [],
            bodyBase64: Buffer.from("queued").toString("base64"),
            logs: "",
            error: null,
          }),
        );
      },
    };
    const result = await runOnRunner(busy, SITE, run(), { answerMs: 1_000, connectRetryMs: 100 });
    expect(runs).toBe(1);
    expect(text(result)).toBe("queued");
  });

  test("retries a runner that turned the run away before starting it, but no other 503", async () => {
    let attempts = 0;
    const draining = healthy(async () => {
      attempts += 1;
      if (attempts < 3)
        return new Response(JSON.stringify({ error: { code: "unavailable" } }), { status: 503 });
      const result: AppServerGatewayRunResult = {
        status: 200,
        headers: [],
        bodyBase64: Buffer.from("restarted").toString("base64"),
        logs: "",
        error: null,
      };
      return new Response(JSON.stringify(result));
    });
    expect(text(await runOnRunner(draining, SITE, run(), { answerMs: 50 }))).toBe("restarted");
    expect(attempts).toBe(3);
    let misconfiguredAttempts = 0;
    const misconfigured = healthy(async () => {
      misconfiguredAttempts += 1;
      return new Response(JSON.stringify({ error: { code: "misconfigured" } }), { status: 503 });
    });
    const result = await runOnRunner(misconfigured, SITE, run(), { answerMs: 50 });
    expect(misconfiguredAttempts).toBe(1);
    expect(result).toMatchObject({ status: 500, error: expect.stringContaining("unavailable") });
  });

  test("never sends a run again whose call failed, even at once: its answer may be lost after it ran", async () => {
    let attempts = 0;
    const lost = healthy(async () => {
      attempts += 1;
      throw new Error("Network connection lost.");
    });
    const result = await runOnRunner(lost, SITE, run(), { answerMs: 5_000 });
    expect(attempts).toBe(1);
    expect(result).toMatchObject({ status: 500, error: expect.stringContaining("stopped") });
  });

  test("sends the token and the run as the API signed it", async () => {
    let seen: { token: string | null; body: string } | undefined;
    const raw = JSON.stringify(run());
    const recorder = healthy(async (_url, init) => {
      seen = {
        token: new Headers(init?.headers).get(APP_SERVER_RUNNER_TOKEN_HEADER),
        body: String(init?.body),
      };
      return new Response(
        JSON.stringify({ status: 200, headers: [], bodyBase64: "", logs: "", error: null }),
      );
    });
    await runOnRunner(recorder, SITE, run(), { token: "t", rawRun: raw });
    expect(seen).toEqual({ token: "t", body: `{"siteId":"${SITE}","run":${raw}}` });
  });

  test("stops waiting for a runner that went silent mid-run", async () => {
    // A sandboxed runner killed for memory never closes the connection.
    const died = healthy(
      async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })),
    );
    const started = performance.now();
    const result = await runOnRunner(died, SITE, run(), { answerMs: 50 });
    expect(performance.now() - started).toBeLessThan(300);
    expect(result).toMatchObject({ status: 500, error: expect.stringContaining("stopped") });
  });

  const beating = (finish: (controller: ReadableStreamDefaultController) => void) =>
    healthy(async () => {
      let timer: ReturnType<typeof setInterval> | undefined;
      return new Response(
        new ReadableStream({
          start(controller) {
            timer = setInterval(() => controller.enqueue(new TextEncoder().encode(" ")), 20);
            setTimeout(() => {
              clearInterval(timer);
              finish(controller);
            }, 300);
          },
          cancel: () => clearInterval(timer),
        }),
      );
    });

  test("heartbeats keep a long run going until its result", async () => {
    const done = beating((controller) => {
      const result: AppServerGatewayRunResult = {
        status: 201,
        headers: [],
        bodyBase64: Buffer.from("done").toString("base64"),
        logs: "",
        error: null,
      };
      controller.enqueue(new TextEncoder().encode(JSON.stringify(result)));
      controller.close();
    });
    const result = await runOnRunner(done, SITE, run(), { answerMs: 50 });
    expect(result).toMatchObject({ status: 201, error: null });
    expect(text(result)).toBe("done");
  });

  test("a runner that keeps beating but never finishes still ends at the run's deadline", async () => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const forever = healthy(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              timer = setInterval(() => controller.enqueue(new TextEncoder().encode(" ")), 20);
            },
            cancel: () => clearInterval(timer),
          }),
        ),
    );
    const started = performance.now();
    const result = await runOnRunner(forever, SITE, run(), { answerMs: 50 });
    clearInterval(timer);
    expect(performance.now() - started).toBeGreaterThanOrEqual(2_300);
    expect(result).toMatchObject({ status: 504 });
  });
});
