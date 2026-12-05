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
  type AppServerGatewayRunRequest,
  type AppServerGatewayRunResult,
} from "@opengeni/contracts";
import { Miniflare } from "miniflare";
import { runOnRunner } from "../src/app-server";
import { TEST_SECRET, verifyGatewayHeaders } from "./helpers";

const CLUSTER_ORIGIN = "http://opengeni-app-runtime.opengeni.svc:8080";
const SITE = "33333333-3333-4333-8333-333333333333";
const VERSION = "55555555-5555-4555-8555-555555555555";

type HostCall = { path: string; token: string | null; signed: boolean };
const hostCalls: HostCall[] = [];
let api: ReturnType<typeof Bun.serve> | null = null;
let selfHosted: Miniflare | null = null;
let hosted: Miniflare | null = null;
let buildDir = "";

function runRequest(modules: Record<string, string>): AppServerGatewayRunRequest {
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
        bindings: { ...gatewayVars, ENVIRONMENT: "self-hosted" },
        durableObjects: { SITE_DB: { className: "SiteDatabase", useSQLite: true } },
        serviceBindings: { APP_SERVER_RUNNER: "runner" },
      },
      {
        name: "runner",
        modules: true,
        scriptPath: join(buildDir, "runner.js"),
        modulesRoot: buildDir,
        compatibilityDate: "2026-07-01",
        bindings: { GATEWAY_HOST: new URL(CLUSTER_ORIGIN).host },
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

describe("waiting for the runner", () => {
  const run = () => {
    const request = runRequest({
      "index.js": "export default { fetch: () => new Response('x') };",
    });
    return { ...request, limits: { ...request.limits, timeoutMs: 400 } };
  };

  test("stops waiting for a runner that hasn't answered, well before the run's deadline", async () => {
    // A connection opened while the runner's pod is out of the Service is dropped: it never answers.
    const unreachable = { fetch: () => new Promise<Response>(() => {}) };
    const started = performance.now();
    const result = await runOnRunner(unreachable, SITE, run(), 50);
    expect(performance.now() - started).toBeLessThan(300);
    expect(result).toMatchObject({ status: 500, error: expect.stringContaining("unavailable") });
  });

  test("stops waiting for a runner that went silent mid-run", async () => {
    // A sandboxed runner killed for memory never closes the connection.
    const died = {
      fetch: async () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })),
    };
    const started = performance.now();
    const result = await runOnRunner(died, SITE, run(), 50);
    expect(performance.now() - started).toBeLessThan(300);
    expect(result).toMatchObject({ status: 500, error: expect.stringContaining("stopped") });
  });

  const beating = (finish: (controller: ReadableStreamDefaultController) => void) => ({
    fetch: async () => {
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
    },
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
    const result = await runOnRunner(done, SITE, run(), 50);
    expect(result).toMatchObject({ status: 201, error: null });
    expect(text(result)).toBe("done");
  });

  test("a runner that keeps beating but never finishes still ends at the run's deadline", async () => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const forever = {
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              timer = setInterval(() => controller.enqueue(new TextEncoder().encode(" ")), 20);
            },
            cancel: () => clearInterval(timer),
          }),
        ),
    };
    const started = performance.now();
    const result = await runOnRunner(forever, SITE, run(), 50);
    clearInterval(timer);
    expect(performance.now() - started).toBeGreaterThanOrEqual(2_300);
    expect(result).toMatchObject({ status: 504 });
  });
});
