import { type AppDependencies, resolveCatalogSettings } from "@opengeni/core";
import { dbSql, RUNTIME_DATABASE_READINESS_TTL_MS } from "@opengeni/db";
import { requireSessionEventDurableFanoutCapability } from "@opengeni/events";

type ReadinessCheck = () => Promise<void> | void;

// `temporal` is absent only in Postgres-only mode, `orchestrator` present only
// when the Postgres orchestrator runs: default-mode output is unchanged.
type ReadinessChecks = Record<"db" | "nats", ReadinessCheck> &
  Partial<Record<"temporal" | "orchestrator", ReadinessCheck>>;

type ReadinessCheckResult = { ok: boolean; error?: string };

/** How long one probe waits for its checks. */
export const READINESS_PROBE_TIMEOUT_MS = 2_000;

/**
 * The catalog is the same for every probe until it changes: a pass stands as
 * long as the runtime posture's does, and a failure is never kept. Built once
 * per app; it reads `deps` only when a probe runs.
 */
export function readinessCatalogCheck(deps: AppDependencies): () => Promise<void> {
  const cached = (read: () => Promise<unknown>) =>
    passCachedReadinessCheck(read, RUNTIME_DATABASE_READINESS_TTL_MS);
  let check: (() => Promise<void>) | undefined;
  return async () => {
    check ??= deps.readinessPool
      ? // In a transaction, so an abandoned read is cancelled on the server too.
        deps.readinessPool.check((db) =>
          cached(() => db.transaction((tx) => resolveCatalogSettings(tx, deps.settings))),
        )
      : cached(() => resolveCatalogSettings(deps.readinessDb ?? deps.db, deps.settings));
    await check();
  };
}

export function readinessChecks(
  deps: AppDependencies,
  catalogReady: () => Promise<void>,
): ReadinessChecks {
  const configuredNatsCheck = deps.readinessChecks?.nats;
  // Probes read on their own pool when the host gives one (see
  // AppDependencies.readinessDb), never queued behind the requests they judge.
  const database = deps.readinessDb ?? deps.db;
  return {
    db: async () => {
      if (deps.readinessChecks?.db) {
        await deps.readinessChecks.db();
      } else if (deps.readinessPool) {
        await deps.readinessPool.ping();
      } else {
        await database.execute(dbSql`select 1`);
      }
      await catalogReady();
    },
    nats: async () => {
      requireSessionEventDurableFanoutCapability(deps.bus);
      if (configuredNatsCheck) {
        await configuredNatsCheck();
      } else {
        if (deps.bus.isConnected && !deps.bus.isConnected()) {
          throw new Error("NATS is not connected");
        }
      }
    },
    ...readinessWorkflowChecks(deps),
  };
}

function readinessWorkflowChecks(
  deps: AppDependencies,
): Partial<Record<"temporal" | "orchestrator", ReadinessCheck>> {
  const client = deps.workflowClient;
  const unavailable = () => {
    throw new Error("Temporal readiness check unavailable");
  };
  if (!client.orchestratorCheck) {
    return { temporal: deps.readinessChecks?.temporal ?? client.check ?? unavailable };
  }
  // The Postgres orchestrator runs: report it on its own, and Temporal only
  // when this process uses Temporal.
  const temporal = deps.readinessChecks?.temporal ?? client.temporalCheck;
  return {
    ...(temporal ? { temporal } : {}),
    orchestrator: client.orchestratorCheck,
  };
}

/**
 * A readiness check whose pass stands for `ttlMs` from when it started.
 * A failure is never kept: every probe after one runs the check again.
 * Concurrent probes share one run, so a slow answer can't pile up reads.
 */
export function passCachedReadinessCheck(
  check: () => Promise<unknown>,
  ttlMs: number,
  now: () => number = Date.now,
): () => Promise<void> {
  let passedAt: number | undefined;
  let inFlight: Promise<void> | undefined;
  return () => {
    const startedAt = now();
    if (passedAt !== undefined && startedAt >= passedAt && startedAt - passedAt < ttlMs) {
      return Promise.resolve();
    }
    if (inFlight) return inFlight;
    passedAt = undefined;
    inFlight = Promise.resolve()
      .then(check)
      .then(() => {
        passedAt = startedAt;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}

export async function runReadinessChecks<
  const Checks extends Readonly<Record<string, ReadinessCheck>>,
>(
  checks: Checks,
  timeoutMs: number,
): Promise<{
  ok: boolean;
  checks: { [Name in keyof Checks]: ReadinessCheckResult };
}> {
  const entries = await Promise.all(
    (Object.entries(checks) as Array<[keyof Checks, ReadinessCheck]>).map(async ([name, check]) => {
      try {
        await withTimeout(Promise.resolve().then(check), timeoutMs);
        return [name, { ok: true }] as const;
      } catch {
        return [
          name,
          {
            ok: false,
            error: "dependency_unavailable",
          },
        ] as const;
      }
    }),
  );
  const result = Object.fromEntries(entries) as {
    [Name in keyof Checks]: ReadinessCheckResult;
  };
  return {
    ok: Object.values(result).every((check) => check.ok),
    checks: result,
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
