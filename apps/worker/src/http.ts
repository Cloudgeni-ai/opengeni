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

export type ReadinessCheckName = "db" | "nats" | "temporal";
export type ReadinessChecks = Record<ReadinessCheckName, () => Promise<void> | void>;

export type ReadinessResult = {
  ok: boolean;
  state?: WorkerLifecycleState;
  checks: Record<ReadinessCheckName, { ok: boolean; error?: string }>;
  /** Features that are off without failing readiness (for example a withheld database grant). */
  degraded?: string[];
};

export type WorkerLifecycleState = "starting" | "ready" | "draining" | "stopped" | "failed";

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
  /**
   * Features this process runs degraded, reported on /readyz and /healthz
   * without failing them (as the runtime database posture reports a missing
   * EXECUTE grant). Absent: the responses are unchanged.
   */
  degraded?: () => string[];
};

export function createWorkerHttpHandler(
  input: WorkerHttpServerInput,
): (request: Request) => Promise<Response> {
  const { settings, observability, checks, lifecycle } = input;
  const timeoutMs = input.timeoutMs ?? 2_000;
  const degradedFields = (): { degraded?: string[] } => {
    const degraded = input.degraded?.() ?? [];
    return degraded.length > 0 ? { degraded } : {};
  };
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
          ...degradedFields(),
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
          : {
              ...(await runReadinessChecks(checks, timeoutMs)),
              ...(state ? { state } : {}),
              ...degradedFields(),
            };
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
  timeoutMs = 2_000,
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

export function natsReadyCheck(bus: EventBus): () => void {
  return () => {
    requireSessionEventDurableFanoutCapability(bus);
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
