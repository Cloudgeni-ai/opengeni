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
 * - `GET /healthz`: answers while the runner's thread is free.
 * - `POST /run`: `{ siteId, run }` from the gateway, which has verified the
 *   API's signature; runs it exactly like the hosted gateway does.
 * - `RunnerHost`: what each loaded isolate's `HOST` reaches. It passes the
 *   call, with the run's token, to the gateway's relay route, which signs it
 *   and forwards it to the API.
 */
import { APP_SERVER_RUN_TOKEN_HEADER } from "@opengeni/contracts";
import {
  APP_SERVER_RUNNER_RUN_PATH,
  RUNNER_HEARTBEAT_MS,
  appServerRelayPath,
  isAppServerRunRequest,
  runAppServerCode,
  type AppServerHostProps,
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

export async function handleRunnerRequest(
  request: Request,
  env: RunnerEnv,
  exports: RunnerExports | undefined,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz") return json(200, { ok: true });
  if (url.pathname !== APP_SERVER_RUNNER_RUN_PATH)
    return json(404, { error: { code: "not_found" } });
  if (request.method !== "POST") return json(405, { error: { code: "method_not_allowed" } });
  const loader = env.LOADER as WorkerLoaderLike | undefined;
  const makeHost = exports?.RunnerHost;
  if (!loader || !makeHost) return json(503, { error: { code: "misconfigured" } });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const { siteId, run } = (body ?? {}) as { siteId?: unknown; run?: unknown };
  if (typeof siteId !== "string" || !UUID.test(siteId) || !isAppServerRunRequest(run, siteId))
    return json(400, { error: { code: "invalid_request" } });
  // Answer at once, then send a space each second until the result, so the
  // gateway can tell a runner that is running code from one that died.
  const result = runAppServerCode(loader, (props) => makeHost({ props }), siteId, run);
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
