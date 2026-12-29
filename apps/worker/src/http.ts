import type { Settings } from "@opengeni/config";
import {
  checkRuntimeDatabaseReadiness,
  createRuntimeDatabaseReadinessState,
  dbSql,
  type Database,
  type RuntimeDatabaseDegradedListener,
  type RuntimeDatabasePostureOptions,
  type RuntimeDatabaseReadinessCacheOptions,
} from "@opengeni/db";
import { requireSessionEventDurableFanoutCapability, type EventBus } from "@opengeni/events";
import { githubAppBotIdentityWarnings } from "@opengeni/github";
import type { Observability } from "@opengeni/observability";

export type ReadinessCheckName = "db" | "nats" | "temporal" | "orchestrator";
type ReadinessCheckFunction = () => Promise<void> | void;
// `temporal` is absent only in Postgres-only mode and `orchestrator` present
// only while the Postgres orchestrator runs, so default-mode output is unchanged.
export type ReadinessChecks = Record<"db" | "nats", ReadinessCheckFunction> &
  Partial<Record<"temporal" | "orchestrator", ReadinessCheckFunction>>;

export type ReadinessResult = {
  ok: boolean;
  state?: WorkerLifecycleState;
  checks: Partial<Record<ReadinessCheckName, { ok: boolean; error?: string }>>;
};

export type WorkerLifecycleState = "starting" | "ready" | "draining" | "stopped" | "failed";

/** How long one readiness probe waits for its checks. */
export const WORKER_READINESS_PROBE_TIMEOUT_MS = 2_000;

export type WorkerHttpLifecycle = {
  role: "control" | "turn";
  state: () => WorkerLifecycleState;
};

export type WorkerHttpServerInput = {
  settings: Settings;
  observability: Observability;
  checks: ReadinessChecks;
  timeoutMs?: number;
  lifecycle?: WorkerHttpLifecycle;
};

export function createWorkerHttpHandler(
  input: WorkerHttpServerInput,
): (request: Request) => Promise<Response> {
  const { settings, observability, checks, lifecycle } = input;
  const timeoutMs = input.timeoutMs ?? WORKER_READINESS_PROBE_TIMEOUT_MS;
  return async (request) => {
    const url = new URL(request.url);
    if (request.method !== "GET") {
      return Response.json({ error: "method_not_allowed" }, { status: 405 });
    }
    if (url.pathname === "/healthz") {
      const state = lifecycle?.state();
      const ok = state !== "failed" && state !== "stopped";
      const warnings = githubAppBotIdentityWarnings(settings);
      return Response.json(
        {
          service: settings.serviceName,
          environment: settings.environment,
          deploymentRevision: settings.deploymentRevision,
          ...(lifecycle ? { role: lifecycle.role, state } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          ok,
        },
        { status: ok ? 200 : 503 },
      );
    }
    if (url.pathname === "/metrics") {
      return new Response(await observability.prometheusMetrics(), {
        status: 200,
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    }
    if (url.pathname === "/readyz") {
      const state = lifecycle?.state();
      const result =
        state && state !== "ready"
          ? {
              ok: false,
              state,
              checks: Object.fromEntries(
                (Object.keys(checks) as ReadinessCheckName[]).map((name) => [
                  name,
                  { ok: false, error: "worker_not_ready" },
                ]),
              ) as ReadinessResult["checks"],
            }
          : { ...(await runReadinessChecks(checks, timeoutMs)), ...(state ? { state } : {}) };
      return Response.json(result, { status: result.ok ? 200 : 503 });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
}

export function startWorkerHttpServer(input: WorkerHttpServerInput): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "0.0.0.0",
    port: input.settings.workerHttpPort,
    fetch: createWorkerHttpHandler(input),
  });
}

export async function runReadinessChecks(
  checks: ReadinessChecks,
  timeoutMs = WORKER_READINESS_PROBE_TIMEOUT_MS,
): Promise<ReadinessResult> {
  const entries = await Promise.all(
    (Object.entries(checks) as Array<[ReadinessCheckName, () => Promise<void> | void]>).map(
      async ([name, check]) => {
        try {
          await withTimeout(Promise.resolve().then(check), timeoutMs);
          return [name, { ok: true }] as const;
        } catch {
          return [name, { ok: false, error: "dependency_unavailable" }] as const;
        }
      },
    ),
  );
  const result = Object.fromEntries(entries) as ReadinessResult["checks"];
  return {
    ok: Object.values(result).every((check) => check.ok),
    checks: result,
  };
}

export function dbReadyCheck(
  db: Database,
  posture?: RuntimeDatabasePostureOptions,
  afterDatabaseReady?: () => Promise<void>,
  onDegraded?: RuntimeDatabaseDegradedListener,
  cache?: RuntimeDatabaseReadinessCacheOptions,
): () => Promise<void> {
  let inFlight: Promise<void> | undefined;
  // A passing posture stands for RUNTIME_DATABASE_READINESS_TTL_MS (see its
  // freshness rule: any failed probe inspects in full again); full
  // inspections re-read the catalogs only when they changed.
  const state = createRuntimeDatabaseReadinessState();
  return () => {
    // The HTTP timeout cannot cancel a driver query. Reuse an outstanding
    // attempt so repeated kubelet probes cannot queue an unbounded tail behind
    // one slow or disconnected database connection.
    if (inFlight) return inFlight;
    inFlight = (async () => {
      if (posture) {
        await checkRuntimeDatabaseReadiness(db, posture, state, onDegraded, cache);
      } else {
        await db.execute(dbSql`select 1`);
      }
      await afterDatabaseReady?.();
    })().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}

/**
 * How long a worker stays ready while its NATS connection is reconnecting.
 *
 * Worker readiness routes no traffic: the worker Service serves only metrics,
 * workers pull their work from Temporal, and turns stay durable while NATS is
 * away. What readiness does gate is the worker PodDisruptionBudgets and
 * rollouts. Failing it for an ordinary broker restart (about a minute when the
 * NATS node drains) made every worker unready at once, so the drain of the
 * node they ran on stalled behind their PDBs. Readiness fails only once NATS
 * has been gone longer than a restart takes; a persistent outage still shows.
 */
export const NATS_READINESS_GRACE_MS = 120_000;

export function natsReadyCheck(
  bus: EventBus,
  graceMs: number = NATS_READINESS_GRACE_MS,
): () => void {
  return () => {
    requireSessionEventDurableFanoutCapability(bus);
    if (bus.disconnectedForMs) {
      const disconnectedForMs = bus.disconnectedForMs();
      if (disconnectedForMs > graceMs) {
        throw new Error(
          Number.isFinite(disconnectedForMs)
            ? `NATS has been disconnected for ${Math.round(disconnectedForMs / 1_000)}s`
            : "NATS is closed",
        );
      }
      return;
    }
    if (bus.isConnected && !bus.isConnected()) {
      throw new Error("NATS is not connected");
    }
  };
}

export function temporalReadyCheck(
  connection: Pick<
    import("@temporalio/worker").NativeConnection,
    "workflowService" | "withDeadline"
  >,
): () => Promise<void> {
  return async () => {
    await connection.withDeadline(Date.now() + 2_000, () =>
      connection.workflowService.getSystemInfo({}),
    );
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`readiness check timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
