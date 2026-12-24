// A turn's claim starts its post-claim reads together, in a few root-pool
// transactions, so they need that many connections at once. The turn
// worker keeps a floor of connections open between turns for exactly this:
// a read that finds none idle waits for a new connection (TLS and login, 50 to
// 100 ms in production) before its first statement, and the read that waits is
// on the path to `turn.started`. Real worker turn path and real PostgreSQL in
// the production RLS posture, on a pool warmed the way the turn worker warms
// its own. The session is started the way the API starts one (turn execution
// policy frozen at acceptance) with connected apps on, so the claim runs the
// reads a production claim runs.

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { resolveTurnExecutionPolicyV1, type Settings } from "@opengeni/config";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  type Database,
  type DatabasePoolObservation,
} from "@opengeni/db";
import type { SessionEvent } from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, assistantMessage } from "@opengeni/testing/scripted-model";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { createActivityTestHarness } from "../src/activities";
import {
  TURN_WORKER_DATABASE_WARM_CONNECTIONS,
  workerDatabaseWarmConnections,
} from "../src/database-pool";

setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("claim-warm-pool");
  if (!acquired) throw new Error("Native PostgreSQL required for claim warm pool tests");
  shared = acquired;
}, 600_000);
afterAll(async () => {
  await shared?.release();
}, 60_000);

/** The pool's own counts: idle connections, and those opening or in use. */
function poolStats(db: Database): { idle: number; active: number } {
  return (
    db as unknown as { $client: { poolStats(): { idle: number; active: number } } }
  ).$client.poolStats();
}

/** Wait until nothing is opening or in use and `idle` connections are open. */
async function settledAt(db: Database, idle: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  const settled = () => {
    const stats = poolStats(db);
    return stats.active === 0 && stats.idle === idle;
  };
  while (!settled() && Date.now() < deadline) await Bun.sleep(10);
  expect(poolStats(db)).toEqual({ idle, active: 0 });
}

/**
 * A pool like the turn worker's, with `warmConnections` open. The timers are
 * off so the count is exact: the first warm ping opens the floor, and nothing
 * closes or pings a connection while the turn runs.
 */
function turnWorkerPool(warmConnections: number, max?: number) {
  const observations: DatabasePoolObservation[] = [];
  const pool = createDb(shared.appUrl, {
    searchPath: shared.schema,
    idleTimeoutSeconds: 0,
    maxLifetimeSeconds: 0,
    warmConnections,
    ...(max === undefined ? {} : { max }),
    poolObserver: (observation) => {
      observations.push(observation);
    },
  });
  return {
    ...pool,
    opened: () => observations.filter((o) => o.kind === "connection_opened").length,
  };
}

function turnSettings(): Settings {
  return testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
    codexConnectedAppsEnabled: true,
  });
}

async function startSession(db: Database, settings: Settings) {
  const subjectId = `user:claim-warm-pool:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "claim-warm-pool",
    accountExternalId: crypto.randomUUID(),
    accountName: "Claim warm pool",
    workspaceExternalSource: "claim-warm-pool",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Claim warm pool",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const ctx = { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
  const session = await createSession(db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "Answer",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    turnExecutionPolicy: resolveTurnExecutionPolicyV1(settings, {
      modelId: "scripted-model",
      requestedModelId: null,
      modelSource: "session",
      reasoningEffort: "medium",
      reasoningSource: "session",
    }),
    createdEventPayload: {},
    goal: null,
  });
  return { ...ctx, sessionId: session.id };
}

function scriptedRuntime(scripted: ScriptedModel): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model: scripted });
  return {
    ...production,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model: scripted,
      configured: {
        id: "scripted-model",
        label: "Offline",
        providerId: "test-chat",
        providerLabel: "Offline",
        api: "chat",
        contextWindowTokens: 250_000,
        effectiveContextWindowTokens: 250_000,
        autoCompactTokenLimit: 225_000,
        reasoningEffort: false,
        hostedWebSearch: false,
      },
    }),
  };
}

/** Calls `onTurnStarted` when the claim publishes the turn's `turn.started`. */
class TurnStartBus extends MemoryEventBus {
  constructor(private readonly onTurnStarted: () => void) {
    super();
  }
  override async publish(
    workspaceId: string,
    sessionId: string,
    events: SessionEvent[],
  ): Promise<void> {
    if (events.some((event) => event.type === "turn.started")) this.onTurnStarted();
    await super.publish(workspaceId, sessionId, events);
  }
}

/**
 * Run one turn on a pool holding `warmConnections` idle connections and count
 * the connections the pool opened between the activity's start and the
 * claim's `turn.started`. `max` limits the pool (OPENGENI_WORKER_DATABASE_POOL_MAX).
 */
async function connectionsOpenedBeforeTurnStarted(warmConnections: number, max?: number) {
  const pool = turnWorkerPool(warmConnections, max);
  try {
    // The first warm ping opens the floor; the sequential setup below reuses
    // the most recently idle connection and opens none.
    await settledAt(pool.db, warmConnections);
    const settings = turnSettings();
    const ctx = await startSession(pool.db, settings);
    await settledAt(pool.db, warmConnections);
    const openedAtActivityStart = pool.opened();
    let openedAtTurnStarted: number | null = null;
    const scripted = new ScriptedModel([{ inputTokens: 10, output: [assistantMessage("ok")] }]);
    const activities = createActivityTestHarness({
      settings,
      db: pool.db,
      bus: new TurnStartBus(() => {
        openedAtTurnStarted ??= pool.opened();
      }),
      runtime: scriptedRuntime(scripted),
    });
    const result = await activities.runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      workflowId: `session-${ctx.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(result.status).toBe("idle");
    expect(scripted.calls).toBe(1);
    if (openedAtTurnStarted === null) throw new Error("the claim published no turn.started");
    return openedAtTurnStarted - openedAtActivityStart;
  } finally {
    await pool.close();
  }
}

test("a claim on the turn worker's warm pool opens no connection before turn.started", async () => {
  const warm = workerDatabaseWarmConnections("turn", {});
  expect(warm).toBe(TURN_WORKER_DATABASE_WARM_CONNECTIONS);
  expect(await connectionsOpenedBeforeTurnStarted(warm)).toBe(0);
});

test("the claim's own reads run on four connections at once", async () => {
  // Reads of the same scope share a transaction; this many are open at once.
  // If four stops being enough, the claim gained a read of its own: let it share
  // one, or start it on a connection another read has finished with. The floor
  // in apps/worker/src/database-pool.ts leaves room for the entitlement read a
  // Codex subscription turn starts beside them.
  expect(await connectionsOpenedBeforeTurnStarted(4)).toBe(0);
  // One fewer is not enough: a read waits for a new connection.
  expect(await connectionsOpenedBeforeTurnStarted(3)).toBeGreaterThan(0);
});

test("a turn finishes on a worker pool of one connection", async () => {
  // Nothing on the turn path may wait for a second connection while it holds
  // the first: a small OPENGENI_WORKER_DATABASE_POOL_MAX would then stop a full
  // worker for good, not just make it slower.
  expect(await connectionsOpenedBeforeTurnStarted(1, 1)).toBe(0);
});
