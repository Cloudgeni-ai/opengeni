import {
  APP_SERVER_CODE_REQUIRED_CODE,
  APP_SERVER_CONTEXT_HEADER,
  APP_SERVER_GATEWAY_BODY_MAX_BYTES,
  APP_SERVER_GATEWAY_RESULT_MAX_BYTES,
  APP_SERVER_HOST_BODY_MAX_BYTES,
  APP_SERVER_INTERNAL_PREFIX,
  APP_SERVER_RUN_TOKEN_HEADER,
  appServerHostSuffix,
  isClusterLocalServiceHostname,
  isAppServerModulePath,
  type AppServerGatewayRunRequest,
  type AppServerGatewayRunResult,
} from "@opengeni/contracts";
import { readBodyCapped } from "./api";
import {
  gatewayConfig,
  internalTransportAllowed,
  type FetcherLike,
  type GatewayConfig,
  type GatewayEnv,
} from "./env";
import { jsonError } from "./headers";
import { signedApiRequest } from "./signing";
import { precheckSiteDbSignature, verifySiteDbSignature } from "./site-db";

/**
 * App server code (docs/app-server-code.md): the gateway runs an app
 * version's server code in its own Cloudflare Dynamic Worker isolate.
 *
 * `POST /_og/internal/app-server/<siteId>/run`, signed by the API exactly
 * like the internal Site database route (no viewer fields, the gateway's
 * host, the body digest, within 30 s). The API has already checked who may
 * call the app; the gateway only loads and runs the code.
 *
 * - `LOADER.get("<siteId>:<versionId>:<digest>")` loads the code once per
 *   isolate and caches it; each app version is its own isolate, so one
 *   app's code never shares memory with another's.
 * - The API leaves the code out of a run when this gateway may still hold
 *   it. The gateway keeps the code of runs that carried it (bounded, least
 *   recently used first out) and answers a run without code that it doesn't
 *   hold with 409 `code_required`, running nothing; the API then sends the
 *   run again with its code. A Worker Loader entry whose load failed stays
 *   failed, so the gateway never asks the loader for code it doesn't have.
 * - The limits inside the isolate (calls, logs, response size) are
 *   advisory: the app's own code runs there. The API counts each call back
 *   on the live run, and the gateway and the API read the result bounded.
 * - The isolate has no network (`globalOutbound: null`). Its only binding is
 *   `HOST`, a loopback to this Worker's `AppServerHost` entrypoint whose
 *   props (the app and version) the gateway fixes when it loads the code.
 *   Everything the code reaches goes through `HOST` to the API, signed by
 *   the gateway with the app and version in the signed path, carrying the
 *   run's token, which the API checks names the same app and version.
 * - Without the `LOADER` binding the route answers 404.
 *
 * Self-hosted (docs/self-hosted-app-runtime.md), the gateway has no
 * `LOADER`: open-source workerd neither enforces an isolate's CPU limit nor
 * runs it apart from the gateway's own thread. A separate runner
 * (`src/runner.ts`, bound as `APP_SERVER_RUNNER`) loads the code the same
 * way (`runAppServerCode`), in its own pod with no secrets and no network
 * but this gateway, and is restarted when code overruns. Its `RunnerHost`
 * passes the code's calls back through this gateway's relay route, which
 * signs them like `AppServerHost`. Without `LOADER` or `APP_SERVER_RUNNER`
 * the route answers 404.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const COMPATIBILITY_DATE = "2026-07-01";
/** The wrapper module the loaded isolate starts in; the app's own modules live under `app/`. */
const WRAPPER_MODULE = "__opengeni_app_server.js";
/**
 * Set up before any of the app's modules load (the wrapper imports it
 * first, and ES modules evaluate in import order), so a library that keeps
 * a reference to `fetch` or `console` at load time gets the routed ones.
 */
const SETUP_MODULE = "__opengeni_app_server_setup.js";

/** The slice of the Worker Loader binding the gateway uses. */
export type WorkerLoaderLike = {
  get(
    id: string,
    load: () => Promise<WorkerLoaderCode>,
  ): { getEntrypoint(): { fetch(request: Request): Promise<Response> } };
};

export type WorkerLoaderCode = {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  mainModule: string;
  modules: Record<string, string>;
  env: Record<string, unknown>;
  globalOutbound: null;
  limits?: { cpuMs?: number };
};

/** The Worker's own loopback entrypoints (`ctx.exports`), available at compatibility date 2026-07-01. */
export type LoopbackExports = {
  AppServerHost?: (options: { props: AppServerHostProps }) => unknown;
};

export type AppServerHostProps = { siteId: string; versionId: string };

/** The self-hosted runner's run route (`src/runner.ts`). */
export const APP_SERVER_RUNNER_RUN_PATH = "/run";

/** A run request carrying its code. */
export type AppServerCodeRunRequest = AppServerGatewayRunRequest & {
  modules: Record<string, string>;
};

/** Gateway -> runner: one run request the gateway already verified, with its code. */
export type AppServerRunnerRequest = { siteId: string; run: AppServerCodeRunRequest };

export function isAppServerInternalPath(pathname: string): boolean {
  return (
    pathname === APP_SERVER_INTERNAL_PREFIX || pathname.startsWith(`${APP_SERVER_INTERNAL_PREFIX}/`)
  );
}

/** `<siteId>` from `/_og/internal/app-server/<siteId>/run`, or null. */
export function parseAppServerPath(pathname: string): string | null {
  const match = /^\/_og\/internal\/app-server\/([^/]+)\/run$/u.exec(pathname);
  return match && UUID.test(match[1]!) ? match[1]! : null;
}

/** The app and version from `/_og/internal/app-server/<siteId>/host/<versionId>`, or null. */
export function parseAppServerRelayPath(pathname: string): AppServerHostProps | null {
  const match = /^\/_og\/internal\/app-server\/([^/]+)\/host\/([^/]+)$/u.exec(pathname);
  return match && UUID.test(match[1]!) && UUID.test(match[2]!)
    ? { siteId: match[1]!, versionId: match[2]! }
    : null;
}

/** The runner's relay path for one app version (`parseAppServerRelayPath`). */
export function appServerRelayPath(props: AppServerHostProps): string {
  return `/_og/internal/app-server/${props.siteId}/host/${props.versionId}`;
}

/**
 * The first module the isolate evaluates: it routes `console` and the global
 * `fetch` to the request being served (AsyncLocalStorage, so concurrent
 * requests never see each other's logs or token).
 */
export const APP_SERVER_SETUP_SOURCE = `import { AsyncLocalStorage } from "node:async_hooks";
export const runs = new AsyncLocalStorage();
export const text = (value) => {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
};
export const parseJson = JSON.parse;
for (const level of ["log", "info", "warn", "error", "debug"]) {
  console[level] = (...args) => { const run = runs.getStore(); if (run) run.log(level, args.map(text).join(" ")); };
}
globalThis.fetch = (input, init) => {
  const run = runs.getStore();
  if (!run) return Promise.reject(new Error("fetch works only while the app's server code handles a request"));
  return run.fetch(input, init);
};
`;

/**
 * The wrapper the isolate starts in. It hands the app's code a fresh `env`
 * per request (viewer, app, tools, data, fetch), keeps the request's logs,
 * stops waiting at the run's deadline (answering with the logs so far), and
 * answers the gateway with one JSON envelope.
 */
export function appServerWrapperSource(main: string): string {
  if (!isAppServerModulePath(main)) throw new Error("Invalid main module");
  return `import { runs, text, parseJson } from ${JSON.stringify(`./${SETUP_MODULE}`)};
import * as appModule from ${JSON.stringify(`./app/${main}`)};
const CONTEXT_HEADER = ${JSON.stringify(APP_SERVER_CONTEXT_HEADER)};
const TOKEN_HEADER = ${JSON.stringify(APP_SERVER_RUN_TOKEN_HEADER)};
const toBase64 = (bytes) => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
};
const fromBase64 = (value) => Uint8Array.from(atob(value || ""), (char) => char.charCodeAt(0));
function newRun(context, host) {
  let logs = "";
  const run = {
    log(level, line) {
      if (logs.length >= context.logLimit) return;
      logs += (level === "log" || level === "info" ? "" : level + ": ") + line + "\\n";
      if (logs.length > context.logLimit) logs = logs.slice(0, context.logLimit);
    },
    logs: () => logs,
    async call(op, input) {
      const response = await host.fetch("https://host.internal/", {
        method: "POST",
        headers: { "content-type": "application/json", [TOKEN_HEADER]: context.token },
        body: JSON.stringify({ op, input }),
      });
      let value = null;
      try { value = await response.json(); } catch {}
      if (response.ok && value && "result" in value) return value.result;
      const error = value && value.error ? value.error : {};
      const failure = new Error(error.message || "Opengeni refused the call (HTTP " + response.status + ")");
      failure.code = (error.details && error.details.reason) || error.code || "failed";
      failure.status = response.status;
      throw failure;
    },
    async fetch(input, init) {
      const request = new Request(input, init);
      const body = request.method === "GET" || request.method === "HEAD" ? null : new Uint8Array(await request.arrayBuffer());
      const result = await run.call("fetch", {
        url: request.url,
        method: request.method,
        headers: [...request.headers],
        bodyBase64: body && body.byteLength > 0 ? toBase64(body) : null,
      });
      return new Response(request.method === "HEAD" || [101, 204, 205, 304].includes(result.status) ? null : fromBase64(result.bodyBase64), {
        status: result.status,
        headers: result.headers,
      });
    },
  };
  return run;
}
function appEnv(context, run) {
  const data = Object.freeze({
    query: (collection, query = {}) => run.call("data.query", { ...query, collection }),
    get: (collection, idOrKey) => run.call("data.get", { collection, ...(typeof idOrKey === "string" ? { id: idOrKey } : idOrKey) }),
    write: (operations) => run.call("data.write", { operations }),
    put: (collection, key, value) => run.call("data.write", { operations: [{ op: "put", collection, key, data: value }] }),
    insert: (collection, value) => run.call("data.write", { operations: [{ op: "insert", collection, data: value }] }),
    delete: (collection, id) => run.call("data.write", { operations: [{ op: "delete", collection, id }] }),
  });
  return Object.freeze({
    viewer: context.viewer,
    app: Object.freeze({ id: context.appId, versionId: context.versionId }),
    trigger: context.trigger,
    runId: context.runId,
    ...(context.trigger === "sync" && context.syncRunId ? { syncRunId: context.syncRunId } : {}),
    tools: Object.freeze({
      call: (tool, args = {}, options = {}) =>
        run.call("tools.call", { tool, arguments: args, ...(options && options.raw === true ? { raw: true } : {}) }),
    }),
    data,
    fetch: (input, init) => run.fetch(input, init),
  });
}
async function handle(request, context, run, limits) {
  const app = appModule.default;
  if (!app || typeof app.fetch !== "function")
    throw new Error("The main module must export default { async fetch(request, env) { ... } }");
  const headers = new Headers(request.headers);
  headers.delete(CONTEXT_HEADER);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const inner = new Request(request.url, { method: request.method, headers, body: hasBody ? await request.arrayBuffer() : null });
  const response = await app.fetch(inner, appEnv(context, run), { waitUntil(promise) { Promise.resolve(promise).catch(() => {}); }, passThroughOnException() {} });
  if (!(response instanceof Response)) throw new Error("fetch must return a Response");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > limits.responseBytes)
    throw new Error("The response is over " + limits.responseBytes + " bytes");
  return { status: response.status, headers: [...response.headers], bodyBase64: toBase64(bytes), logs: run.logs(), error: null };
}
export default {
  async fetch(request, env) {
    const { context, limits } = parseJson(request.headers.get(CONTEXT_HEADER));
    const run = newRun(context, env.HOST);
    const failed = (message) => ({ status: 500, headers: [], bodyBase64: "", logs: run.logs(), error: message });
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(
        () => resolve(failed("The server code did not answer within " + Math.round(limits.timeoutMs / 1000) + " seconds")),
        Math.max(1000, limits.timeoutMs - 1500),
      );
    });
    const envelope = await Promise.race([
      runs.run(run, async () => {
        try {
          return await handle(request, context, run, limits);
        } catch (error) {
          run.log("error", text(error));
          return failed((error && error.message) || String(error));
        }
      }),
      deadline,
    ]);
    clearTimeout(timer);
    return new Response(JSON.stringify(envelope), { headers: { "content-type": "application/json" } });
  },
};
`;
}

/** What the gateway loads for one version: the wrapper, the app's modules under `app/`, only `HOST`. */
export function appServerWorkerCode(
  run: Pick<AppServerCodeRunRequest, "main" | "modules" | "limits">,
  host: unknown,
): WorkerLoaderCode {
  const modules: Record<string, string> = {
    [WRAPPER_MODULE]: appServerWrapperSource(run.main),
    [SETUP_MODULE]: APP_SERVER_SETUP_SOURCE,
  };
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  for (const [path, source] of Object.entries(run.modules)) {
    if (!isAppServerModulePath(path)) throw new Error(`Invalid module path ${path}`);
    modules[`app/${path}`] = utf8.decode(decodeBase64(source));
  }
  if (!modules[`app/${run.main}`]) throw new Error("The main module is missing");
  return {
    compatibilityDate: COMPATIBILITY_DATE,
    compatibilityFlags: ["nodejs_als"],
    mainModule: WRAPPER_MODULE,
    modules,
    env: { HOST: host },
    globalOutbound: null,
    limits: { cpuMs: run.limits.cpuMs },
  };
}

/** A well-formed run request for `siteId` (its context names the same app and version). */
export function isAppServerRunRequest(
  value: unknown,
  siteId: string,
): value is AppServerGatewayRunRequest {
  if (!value || typeof value !== "object") return false;
  const run = value as Partial<AppServerGatewayRunRequest>;
  return (
    typeof run.versionId === "string" &&
    UUID.test(run.versionId) &&
    typeof run.digest === "string" &&
    DIGEST.test(run.digest) &&
    typeof run.main === "string" &&
    isAppServerModulePath(run.main) &&
    (run.modules === undefined || isModuleMap(run.modules)) &&
    !!run.context &&
    typeof run.context === "object" &&
    !!run.request &&
    typeof run.request.path === "string" &&
    run.request.path.startsWith("/") &&
    typeof run.request.method === "string" &&
    Array.isArray(run.request.headers) &&
    typeof run.request.bodyBase64 === "string" &&
    !!run.limits &&
    Number.isFinite(run.limits.timeoutMs) &&
    Number.isFinite(run.limits.cpuMs) &&
    Number.isFinite(run.limits.responseBytes) &&
    run.context.appId === siteId &&
    run.context.versionId === run.versionId
  );
}

function isModuleMap(value: unknown): value is Record<string, string> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((source) => typeof source === "string")
  );
}

/** A run request that carries its code. */
export function hasAppServerCode(run: AppServerGatewayRunRequest): run is AppServerCodeRunRequest {
  return run.modules !== undefined && isModuleMap(run.modules);
}

// --- the code of recent runs -------------------------------------------------------

/** How much code (base64 characters) the gateway keeps for runs that leave it out. */
export const APP_SERVER_CODE_CACHE_MAX_CHARS = 16 * 1024 * 1024;

const codeCache = new Map<string, { modules: Record<string, string>; chars: number }>();
let codeCacheChars = 0;

/** What names a version's code: the app, the version and the API's digest of the code. */
export function appServerCodeKey(siteId: string, run: AppServerGatewayRunRequest): string {
  return `${siteId}:${run.versionId}:${run.digest}`;
}

/** Keep the code of a run that carried it (bounded; least recently used first out). */
export function rememberAppServerCode(key: string, modules: Record<string, string>): void {
  const chars = Object.entries(modules).reduce(
    (total, [path, source]) => total + path.length + source.length,
    0,
  );
  const previous = codeCache.get(key);
  if (previous) {
    codeCache.delete(key);
    codeCacheChars -= previous.chars;
  }
  if (chars > APP_SERVER_CODE_CACHE_MAX_CHARS) return;
  for (const [oldest, entry] of codeCache) {
    if (codeCacheChars + chars <= APP_SERVER_CODE_CACHE_MAX_CHARS) break;
    codeCache.delete(oldest);
    codeCacheChars -= entry.chars;
  }
  codeCache.set(key, { modules, chars });
  codeCacheChars += chars;
}

/** The kept code of a version, or null (and marks it recently used). */
export function recalledAppServerCode(key: string): Record<string, string> | null {
  const entry = codeCache.get(key);
  if (!entry) return null;
  codeCache.delete(key);
  codeCache.set(key, entry);
  return entry.modules;
}

/** Forget all kept code (tests). */
export function resetAppServerCodeCache(): void {
  codeCache.clear();
  codeCacheChars = 0;
}

/**
 * The run with its code: what it carried (kept for later runs), or what the
 * gateway kept from an earlier run of the same version; null when it left
 * the code out and the gateway doesn't hold it.
 */
export function withAppServerCode(
  siteId: string,
  run: AppServerGatewayRunRequest,
): AppServerCodeRunRequest | null {
  const key = appServerCodeKey(siteId, run);
  if (hasAppServerCode(run)) {
    rememberAppServerCode(key, run.modules);
    return run;
  }
  const modules = recalledAppServerCode(key);
  return modules ? { ...run, modules } : null;
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.fromBase64(value);
}

function timeoutResult(timeoutMs: number): AppServerGatewayRunResult {
  return {
    status: 504,
    headers: [],
    bodyBase64: "",
    logs: "",
    error: `The server code did not answer within ${Math.round(timeoutMs / 1000)} seconds (its logs are lost when it overruns this way)`,
  };
}

/** Run one validated request's code in its own isolate from `loader`. Never throws. */
export async function runAppServerCode(
  loader: WorkerLoaderLike,
  makeHost: (props: AppServerHostProps) => unknown,
  siteId: string,
  runRequest: AppServerCodeRunRequest,
  /** What names the loaded code in the cache; the self-hosted runner passes its own. */
  codeDigest: string = runRequest.digest,
): Promise<AppServerGatewayRunResult> {
  try {
    // The cache key names the app, the version and the code itself.
    const worker = loader.get(`${siteId}:${runRequest.versionId}:${codeDigest}`, async () =>
      appServerWorkerCode(runRequest, makeHost({ siteId, versionId: runRequest.versionId })),
    );
    const headers = new Headers();
    for (const [name, value] of runRequest.request.headers)
      if (name.toLowerCase() !== APP_SERVER_CONTEXT_HEADER) headers.append(name, value);
    headers.set(
      APP_SERVER_CONTEXT_HEADER,
      JSON.stringify({ context: runRequest.context, limits: runRequest.limits }),
    );
    const method = runRequest.request.method.toUpperCase();
    const inner = new Request(`https://app.internal${runRequest.request.path}`, {
      method,
      headers,
      ...(method === "GET" || method === "HEAD"
        ? {}
        : { body: decodeBase64(runRequest.request.bodyBase64) }),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), runRequest.limits.timeoutMs);
    });
    try {
      const response = await Promise.race([worker.getEntrypoint().fetch(inner), timedOut]);
      if (response === null) return timeoutResult(runRequest.limits.timeoutMs);
      // Bounded: the isolate's own limits are advisory, since the app's code runs there.
      return await readRunResult(response);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } catch (error) {
    // The code would not load (a syntax error, a missing import) or its isolate failed.
    return failedResult(
      error instanceof Error ? error.message.slice(0, 2000) : "The server code failed",
    );
  }
}

function failedResult(error: string): AppServerGatewayRunResult {
  return { status: 500, headers: [], bodyBase64: "", logs: "", error };
}

/**
 * SHA-256 over everything `appServerWorkerCode` loads: the self-hosted
 * runner's cache key. The run's own `digest` comes from whoever sent the run,
 * so a runner that cached by it would serve one sender's code for another's
 * runs of the same version.
 */
export async function appServerCodeDigest(
  run: Pick<AppServerCodeRunRequest, "main" | "modules" | "limits">,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([run.main, run.limits.cpuMs, Object.entries(run.modules)]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return digest.toHex();
}

async function readRunResult(response: Response): Promise<AppServerGatewayRunResult> {
  const answer = await readBodyCapped(response, APP_SERVER_GATEWAY_RESULT_MAX_BYTES);
  return answer === "too_large"
    ? failedResult("The server code answered more than it may")
    : (JSON.parse(new TextDecoder().decode(answer)) as AppServerGatewayRunResult);
}

/** How long past the run's own deadline the gateway waits for the self-hosted runner. */
const RUNNER_GRACE_MS = 2_000;

/**
 * How long the gateway waits for the runner to say anything: to answer a run
 * at all, and then between its heartbeats. The runner answers at once and
 * sends a space every `RUNNER_HEARTBEAT_MS` until the result, except while
 * code holds its one thread (its supervisor restarts it after
 * `appRuntime.serverCode.stallSeconds`, at most 8). A runner that died
 * without closing the connection (a sandboxed pod killed for memory) or a
 * connection opened while its pod was out of the Service (dropped, not
 * refused) would otherwise keep a run waiting until its deadline.
 */
export const RUNNER_ANSWER_MS = 10_000;

/** How often the runner tells the gateway a run is still going. */
export const RUNNER_HEARTBEAT_MS = 1_000;

/** The header that carries the gateway's token to the runner (`appRuntime` chart Secret). */
export const APP_SERVER_RUNNER_TOKEN_HEADER = "x-opengeni-runner-token";

/**
 * How long the gateway keeps retrying a runner it couldn't reach or that
 * answered 503 `unavailable` (`RUNNER_RETRY_CODE`): one restarting after a
 * runaway run, waiting up to 3 s for its runs before a memory restart, or
 * draining for a rollout. Before each attempt the gateway checks the runner
 * answers its health path, which runs no code; only a failed check or that
 * 503 is retried. A run whose own call fails is never sent again: its
 * answer may have been lost after the code ran (and wrote data).
 */
const RUNNER_CONNECT_RETRY_MS = 6_000;
const RUNNER_CONNECT_RETRY_DELAY_MS = 250;
/** The runner's health path (`src/runner.ts`); it runs no app code. */
const RUNNER_HEALTH_PATH = "/healthz";

/** The header that carries a runner supervisor's per-process control key (`src/runner.ts`). */
export const RUNNER_CONTROL_KEY_HEADER = "x-opengeni-runner-control";

/** The error code of a runner's 503 for a run it didn't start and the gateway may retry. */
export const RUNNER_RETRY_CODE = "unavailable";

/** Whether a runner's answer refused the run before starting it, so it may be retried. */
async function runnerAskedToRetry(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  try {
    const body = (await response.clone().json()) as { error?: { code?: unknown } };
    return body.error?.code === RUNNER_RETRY_CODE;
  } catch {
    return false;
  }
}

const RUNNER_UNAVAILABLE = "The server code runtime is unavailable. Try again shortly";
const RUNNER_STOPPED =
  "The server code stopped: it used more CPU time or memory than it may, or its runtime restarted";

export type RunOnRunnerOptions = {
  /** The gateway's token for the runner. */
  token?: string | undefined;
  /** The run request exactly as the API signed it, forwarded without serialising it again. */
  rawRun?: string;
  /** How long the runner may stay silent; see `RUNNER_ANSWER_MS`. */
  answerMs?: number;
  /** How long to keep retrying a runner that didn't take the run; see `RUNNER_CONNECT_RETRY_MS`. */
  connectRetryMs?: number;
};

/**
 * Self-hosted: hand a validated run to the separate app server runner
 * (`src/runner.ts`), which loads the code exactly as above. The runner may
 * restart mid-run when code overruns its CPU time or memory
 * (docs/self-hosted-app-runtime.md); the run then fails like code whose
 * isolate failed.
 */
export async function runOnRunner(
  runner: FetcherLike,
  siteId: string,
  runRequest: AppServerCodeRunRequest,
  options: RunOnRunnerOptions = {},
): Promise<AppServerGatewayRunResult> {
  const answerMs = options.answerMs ?? RUNNER_ANSWER_MS;
  const connectRetryMs = options.connectRetryMs ?? RUNNER_CONNECT_RETRY_MS;
  const deadlineMs = runRequest.limits.timeoutMs + RUNNER_GRACE_MS;
  const silentMs = Math.min(answerMs, deadlineMs);
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = <T>(ms: number, value: T) =>
    new Promise<T>((resolve) => {
      timers.push(setTimeout(() => resolve(value), ms));
    });
  const deadline = after(deadlineMs, "deadline" as const);
  const abort = new AbortController();
  const body = `{"siteId":${JSON.stringify(siteId)},"run":${options.rawRun ?? JSON.stringify(runRequest)}}`;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.token) headers[APP_SERVER_RUNNER_TOKEN_HEADER] = options.token;
  const started = Date.now();
  let answered = false;
  let finished = false;
  try {
    let response: Response | "deadline" | "silent" | "lost";
    for (;;) {
      // workerd reports a refused connection and an answer lost after the
      // code ran alike ("Network connection lost."), so only this check,
      // which runs no code, is retried when it fails.
      const probe = new AbortController();
      const reachable = await Promise.race([
        runner
          .fetch(`http://app-server-runner.internal${RUNNER_HEALTH_PATH}`, {
            signal: probe.signal,
          })
          .then(async (health) => {
            await health.body?.cancel();
            return health.ok ? ("reachable" as const) : ("refused" as const);
          })
          .catch(() => "refused" as const),
        deadline,
        // A busy runner answers late but still takes the run, as before.
        after(silentMs, "silent" as const),
      ]);
      probe.abort();
      if (reachable === "deadline") return timeoutResult(runRequest.limits.timeoutMs);
      if (reachable === "silent") return failedResult(RUNNER_UNAVAILABLE);
      if (reachable === "reachable") {
        response = await Promise.race([
          runner
            .fetch(`http://app-server-runner.internal${APP_SERVER_RUNNER_RUN_PATH}`, {
              method: "POST",
              headers,
              body,
              signal: abort.signal,
            })
            .catch(() => "lost" as const),
          deadline,
          after(silentMs, "silent" as const),
        ]);
        if (typeof response === "string" || !(await runnerAskedToRetry(response))) break;
        await response.body?.cancel();
      }
      if (Date.now() - started + RUNNER_CONNECT_RETRY_DELAY_MS > connectRetryMs)
        return failedResult(RUNNER_UNAVAILABLE);
      if (
        (await Promise.race([after(RUNNER_CONNECT_RETRY_DELAY_MS, "retry" as const), deadline])) ===
        "deadline"
      )
        return timeoutResult(runRequest.limits.timeoutMs);
    }
    if (response === "deadline") return timeoutResult(runRequest.limits.timeoutMs);
    if (response === "silent") return failedResult(RUNNER_UNAVAILABLE);
    // The code may have run: say it stopped rather than inviting a retry.
    if (response === "lost") return failedResult(RUNNER_STOPPED);
    answered = true;
    if (!response.ok || !response.body) {
      console.error("app-server-runner: the runner refused the run", response.status);
      await response.body?.cancel();
      return failedResult(RUNNER_UNAVAILABLE);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      let idle: ReturnType<typeof setTimeout> | undefined;
      const silent = new Promise<"silent">((resolve) => {
        idle = setTimeout(() => resolve("silent"), silentMs);
      });
      const next = await Promise.race([reader.read(), silent, deadline]).finally(() =>
        clearTimeout(idle),
      );
      if (next === "silent" || next === "deadline") {
        void reader.cancel().catch(() => undefined);
        return next === "silent"
          ? failedResult(RUNNER_STOPPED)
          : timeoutResult(runRequest.limits.timeoutMs);
      }
      if (next.done) break;
      total += next.value.byteLength;
      if (total > APP_SERVER_GATEWAY_RESULT_MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        return failedResult("The server code answered more than it may");
      }
      chunks.push(next.value);
    }
    finished = true;
    const answer = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      answer.set(chunk, offset);
      offset += chunk.byteLength;
    }
    // The heartbeats are leading whitespace, which JSON allows.
    return JSON.parse(new TextDecoder().decode(answer)) as AppServerGatewayRunResult;
  } catch {
    // Before an answer the runner never took the run; after one, it stopped mid-run.
    return failedResult(answered ? RUNNER_STOPPED : RUNNER_UNAVAILABLE);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    if (!finished) abort.abort();
  }
}

export async function handleAppServerInternal(
  request: Request,
  url: URL,
  env: GatewayEnv,
  config: GatewayConfig,
  exports: LoopbackExports | undefined,
): Promise<Response> {
  const security = { noindex: true, hsts: !config.development };
  const notFound = () => jsonError(404, { code: "not_found", message: "Not found" }, security);
  const loader = env.LOADER as WorkerLoaderLike | undefined;
  const makeHost = exports?.AppServerHost;
  // Self-hosted: no Worker Loader here; the runner loads the code.
  const runner = loader ? undefined : env.APP_SERVER_RUNNER;
  if (loader ? !makeHost : !runner) return notFound();
  if (runner) {
    const relay = parseAppServerRelayPath(url.pathname);
    if (relay) return await handleRunnerRelay(request, url, env, config, relay);
  }
  if (!internalTransportAllowed(config, url))
    return jsonError(400, { code: "https_required", message: "Use https" }, security);
  const siteId = parseAppServerPath(url.pathname);
  if (!siteId || url.search) return notFound();
  if (request.method !== "POST")
    return jsonError(405, { code: "method_not_allowed", message: "Use POST" }, security);
  const unauthorized = () =>
    jsonError(401, { code: "unauthorized", message: "Invalid or expired signature" }, security);
  if (precheckSiteDbSignature(request) === null) return unauthorized();
  const body = await readBodyCapped(request, APP_SERVER_GATEWAY_BODY_MAX_BYTES);
  if (body === "too_large")
    return jsonError(
      413,
      { code: "too_large", message: "The request body is too large" },
      security,
    );
  const secrets = [config.secret, ...(config.previousSecret ? [config.previousSecret] : [])];
  if (!(await verifySiteDbSignature(secrets, request, url, body))) return unauthorized();
  let run: unknown;
  try {
    run = JSON.parse(new TextDecoder().decode(body));
  } catch {
    run = null;
  }
  if (!isAppServerRunRequest(run, siteId))
    return jsonError(400, { code: "invalid_request", message: "Invalid run request" }, security);
  const complete = withAppServerCode(siteId, run);
  if (!complete)
    return jsonError(
      409,
      {
        code: APP_SERVER_CODE_REQUIRED_CODE,
        message: "This gateway doesn't hold the run's code; send it with the code",
      },
      security,
    );
  const result =
    loader && makeHost
      ? await runAppServerCode(loader, (props) => makeHost({ props }), siteId, complete)
      : await runOnRunner(runner!, siteId, complete, {
          token: env.APP_SERVER_RUNNER_TOKEN,
          // Forwarded as signed when it carried its code; otherwise with the kept code.
          ...(complete === run ? { rawRun: new TextDecoder().decode(body) } : {}),
        });
  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * Self-hosted: `POST /_og/internal/app-server/<siteId>/host/<versionId>`,
 * the runner's `RunnerHost` passing on one call from loaded code, which the
 * gateway signs and forwards exactly like `AppServerHost`. The runner holds
 * no secret; the call carries the run's token, which the API checks names
 * this app and version. Served only on the gateway's cluster-local Service
 * name over plain HTTP, never through the ingress.
 */
async function handleRunnerRelay(
  request: Request,
  url: URL,
  env: GatewayEnv,
  config: GatewayConfig,
  props: AppServerHostProps,
): Promise<Response> {
  const security = { noindex: true, hsts: false };
  if (
    !config.selfHosted ||
    url.protocol !== "http:" ||
    !isClusterLocalServiceHostname(url.hostname) ||
    url.search
  )
    return jsonError(404, { code: "not_found", message: "Not found" }, security);
  return await forwardHostCall(request, env, props);
}

/**
 * The loopback entrypoint each loaded isolate's `HOST` binding reaches. Its
 * props (app and version) were fixed by the gateway when it loaded the code;
 * the code cannot choose them. It forwards one call back to Opengeni, signed
 * on the Sites domain apex with the app and version in the signed path.
 */
export const AppServerHost = {
  async fetch(
    request: Request,
    env: GatewayEnv,
    ctx: { props?: Partial<AppServerHostProps> },
  ): Promise<Response> {
    return await forwardHostCall(request, env, ctx.props ?? {});
  },
};

/** Sign and forward one call from loaded code (its app and version fixed by `props`) to the API. */
async function forwardHostCall(
  request: Request,
  env: GatewayEnv,
  props: Partial<AppServerHostProps>,
): Promise<Response> {
  const refuse = (status: number, code: string, message: string) =>
    new Response(JSON.stringify({ error: { code, message } }), {
      status,
      headers: { "content-type": "application/json" },
    });
  if (!props.siteId || !props.versionId || !UUID.test(props.siteId) || !UUID.test(props.versionId))
    return refuse(500, "misconfigured", "This server code has no app");
  if (request.method !== "POST") return refuse(405, "method_not_allowed", "Use POST");
  const token = request.headers.get(APP_SERVER_RUN_TOKEN_HEADER) ?? "";
  if (!token) return refuse(401, "unauthorized", "Missing run token");
  const body = await readBodyCapped(request, APP_SERVER_HOST_BODY_MAX_BYTES);
  if (body === "too_large") return refuse(413, "too_large", "The call is too large");
  let config: GatewayConfig;
  try {
    config = gatewayConfig(env);
  } catch {
    return refuse(500, "misconfigured", "The app gateway is not configured");
  }
  try {
    const response = await fetch(
      await signedApiRequest(
        config,
        { host: config.sitesDomain, session: "", visitor: "", clientIp: "", human: false },
        {
          method: "POST",
          suffix: appServerHostSuffix(props.siteId, props.versionId),
          body,
          headers: new Headers({
            "content-type": "application/json",
            [APP_SERVER_RUN_TOKEN_HEADER]: token,
          }),
        },
      ),
    );
    return new Response(response.body, {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  } catch {
    return refuse(502, "unavailable", "Opengeni could not be reached. Try again shortly");
  }
}
