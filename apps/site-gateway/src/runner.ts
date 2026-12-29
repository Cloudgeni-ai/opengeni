/**
 * Self-hosted app server runner (docs/self-hosted-app-runtime.md): a second
 * workerd process, in its own pod, that loads and runs app server code for
 * the self-hosted gateway. Hosted Opengeni never runs this file; there the
 * gateway's own Worker Loader runs the code (`src/app-server.ts`).
 *
 * Why apart from the gateway: open-source workerd neither enforces a loaded
 * isolate's CPU limit nor runs it off the process's one thread, so code that
 * never yields would stop Site SQL and live hints with it. Here it stops
 * only this runner, which its supervisor restarts (`runtime/supervisor.ts`),
 * and the runner holds nothing worth taking: no secrets, no service account
 * token, no data, and no network but the gateway.
 *
 * - `GET /healthz`: answers `{ ok, active }` while the runner's thread is
 *   free; `active` counts the runs in progress, so the supervisor can wait
 *   for them before restarting.
 * - `POST /_control/arm` and `/_control/drain`, with the per-process key
 *   its supervisor passed (`CONTROL_KEY`): with a key, the runner takes runs
 *   only once the supervisor has capped its memory (`arm`), and stops taking
 *   new ones before a memory restart (`drain`). It refuses runs meanwhile
 *   with 503 `unavailable`, which the gateway retries like a refused
 *   connection: the code never started.
 * - `POST /run`: `{ siteId, run }` from the gateway, which has verified the
 *   API's signature, with the gateway's token (`RUNNER_TOKEN`) so nothing
 *   else in the cluster can run code here; runs it exactly like the hosted
 *   gateway does, caching the loaded code by its own digest of it.
 * - `RunnerHost`: what each loaded isolate's `HOST` reaches. It passes the
 *   call, with the run's token, to the gateway's relay route, which signs it
 *   and forwards it to the API.
 */
import { APP_SERVER_RUN_TOKEN_HEADER } from "@opengeni/contracts";
import {
  APP_SERVER_RUNNER_TOKEN_HEADER,
  APP_SERVER_RUNNER_RUN_PATH,
  RUNNER_CONTROL_KEY_HEADER,
  RUNNER_HEARTBEAT_MS,
  RUNNER_RETRY_CODE,
  appServerCodeDigest,
  appServerRelayPath,
  hasAppServerCode,
  isAppServerRunRequest,
  runAppServerCode,
  type AppServerHostProps,
  type AppServerRunnerRequest,
  type WorkerLoaderLike,
} from "./app-server";
import type { FetcherLike } from "./env";

export interface RunnerEnv {
  /** The Worker Loader binding. */
  LOADER?: unknown;
  /** The gateway's cluster-local HTTP service (an external service binding). */
  GATEWAY?: FetcherLike;
  /** The gateway's cluster-local `<service>.<namespace>.svc[:port]`, its relay's host. */
  GATEWAY_HOST?: string;
  /** The token the gateway sends with each run (the `appRuntime` chart Secret). */
  RUNNER_TOKEN?: string;
  /** This process's key for its supervisor's control calls; none: always takes runs. */
  CONTROL_KEY?: string;
}

type RunnerExports = {
  RunnerHost?: (options: { props: AppServerHostProps }) => unknown;
};

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** Runs in progress in this process. */
let active = 0;
/** Whether the supervisor has capped this process's memory (needed only with a control key). */
let armed = false;
/** Whether a memory restart is waiting for the runs in progress. */
let draining = false;

const CONTROL_PREFIX = "/_control/";
/** A little above the largest run the gateway sends (4 MiB). */
const DISCARD_MAX_BYTES = 5 * 1024 * 1024;

/** Compares in time that depends only on the expected token's length. */
function tokenMatches(given: string | null, expected: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(given ?? "");
  const b = encoder.encode(expected);
  let difference = a.length ^ b.length;
  for (let index = 0; index < b.length; index += 1) difference |= (a[index] ?? 0) ^ b[index]!;
  return difference === 0;
}

/**
 * Reads and drops a refused request's body (up to a bound), so the caller's
 * connection stays usable: answering without reading it makes the next
 * request on the same connection fail with a reset.
 */
async function refuse(request: Request, status: number, code: string): Promise<Response> {
  const reader = request.body?.getReader();
  if (reader) {
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > DISCARD_MAX_BYTES) {
          await reader.cancel();
          break;
        }
      }
    } catch {
      // The caller went away.
    }
  }
  return json(status, { error: { code } });
}

export async function handleRunnerRequest(
  request: Request,
  env: RunnerEnv,
  exports: RunnerExports | undefined,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz") return json(200, { ok: true, active });
  if (url.pathname.startsWith(CONTROL_PREFIX) && env.CONTROL_KEY) {
    if (request.method !== "POST") return await refuse(request, 405, "method_not_allowed");
    if (!tokenMatches(request.headers.get(RUNNER_CONTROL_KEY_HEADER), env.CONTROL_KEY))
      return await refuse(request, 401, "unauthorized");
    const action = url.pathname.slice(CONTROL_PREFIX.length);
    if (action === "arm") armed = true;
    else if (action === "drain") draining = true;
    else return await refuse(request, 404, "not_found");
    return json(200, { ok: true, active });
  }
  if (url.pathname !== APP_SERVER_RUNNER_RUN_PATH) return await refuse(request, 404, "not_found");
  if (request.method !== "POST") return await refuse(request, 405, "method_not_allowed");
  const loader = env.LOADER as WorkerLoaderLike | undefined;
  const makeHost = exports?.RunnerHost;
  if (!loader || !makeHost || !env.RUNNER_TOKEN) return await refuse(request, 503, "misconfigured");
  if (!tokenMatches(request.headers.get(APP_SERVER_RUNNER_TOKEN_HEADER), env.RUNNER_TOKEN))
    return await refuse(request, 401, "unauthorized");
  // Not yet memory-capped, or about to restart for memory: the gateway retries.
  if (env.CONTROL_KEY && (!armed || draining)) return await refuse(request, 503, RUNNER_RETRY_CODE);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const { siteId, run } = (body ?? {}) as Partial<Record<keyof AppServerRunnerRequest, unknown>>;
  if (
    typeof siteId !== "string" ||
    !UUID.test(siteId) ||
    !isAppServerRunRequest(run, siteId) ||
    !hasAppServerCode(run)
  )
    return json(400, { error: { code: "invalid_request" } });
  // Answer at once, then send a space each second until the result, so the
  // gateway can tell a runner that is running code from one that died.
  active += 1;
  const result = appServerCodeDigest(run)
    .then((digest) => runAppServerCode(loader, (props) => makeHost({ props }), siteId, run, digest))
    .finally(() => {
      active -= 1;
    });
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const answer = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        try {
          controller.enqueue(new TextEncoder().encode(text));
        } catch {
          clearInterval(heartbeat);
        }
      };
      heartbeat = setInterval(() => send(" "), RUNNER_HEARTBEAT_MS);
      void result.then((value) => {
        clearInterval(heartbeat);
        send(JSON.stringify(value));
        try {
          controller.close();
        } catch {
          // The gateway stopped reading.
        }
      });
    },
    cancel() {
      clearInterval(heartbeat);
    },
  });
  return new Response(answer, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** `HOST` of one loaded isolate: its app and version were fixed when the runner loaded it. */
export const RunnerHost = {
  async fetch(
    request: Request,
    env: RunnerEnv,
    ctx: { props?: Partial<AppServerHostProps> },
  ): Promise<Response> {
    const props = ctx.props ?? {};
    if (!props.siteId || !props.versionId || !env.GATEWAY || !env.GATEWAY_HOST)
      return json(500, {
        error: { code: "misconfigured", message: "This server code has no app" },
      });
    if (request.method !== "POST")
      return json(405, { error: { code: "method_not_allowed", message: "Use POST" } });
    const relay = appServerRelayPath({ siteId: props.siteId, versionId: props.versionId });
    try {
      const response = await env.GATEWAY.fetch(`http://${env.GATEWAY_HOST}${relay}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [APP_SERVER_RUN_TOKEN_HEADER]: request.headers.get(APP_SERVER_RUN_TOKEN_HEADER) ?? "",
        },
        body: request.body,
      });
      return new Response(response.body, {
        status: response.status,
        headers: { "content-type": "application/json" },
      });
    } catch {
      return json(502, {
        error: { code: "unavailable", message: "Opengeni could not be reached. Try again shortly" },
      });
    }
  },
};

export default {
  async fetch(
    request: Request,
    env: RunnerEnv,
    ctx: { exports?: RunnerExports },
  ): Promise<Response> {
    try {
      return await handleRunnerRequest(request, env, ctx.exports);
    } catch (error) {
      console.error("app-server-runner: unexpected error", error);
      return json(500, { error: { code: "runner_error" } });
    }
  },
};
