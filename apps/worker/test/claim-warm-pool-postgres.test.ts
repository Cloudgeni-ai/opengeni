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
import postgres from "postgres";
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
 * Holds single reads of the claim in place by locking a table only that read
 * uses, so a test decides which reads overlap instead of the machine's load.
 * The product code runs unchanged; it only sees a slow read.
 */
class ReadGates {
  private readonly admin = postgres(shared.adminUrl, {
    max: 6,
    connection: { search_path: shared.schema },
  });
  private readonly held = new Map<string, () => Promise<void>>();

  async hold(table: string): Promise<void> {
    const locked = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const transaction = this.admin.begin(async (tx) => {
      await tx`lock table ${tx(table)} in access exclusive mode`;
      locked.resolve();
      await released.promise;
    });
    transaction.catch(locked.reject);
    this.held.set(table, async () => {
      this.held.delete(table);
      released.resolve();
      await transaction;
    });
    await locked.promise;
  }

  async release(table: string): Promise<void> {
    await this.held.get(table)!();
  }

  /** True while a read waits for `table`. */
  async reached(table: string): Promise<boolean> {
    const [row] = await this.admin<{ waiting: boolean }[]>`
      select exists (
        select 1 from pg_locks
        where not granted and relation = ${table}::regclass
          and database = (select oid from pg_database where datname = current_database())
      ) as waiting`;
    return row!.waiting;
  }

  async close(): Promise<void> {
    await Promise.all([...this.held.values()].map((release) => release()));
    await this.admin.end();
  }
}

/** Wait until `condition` holds; fail with `what` when it never does. */
async function until(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`the claim never reached this point: ${what}`);
    await Bun.sleep(5);
  }
}

type ClaimOrder = {
  /** Take the first gates, before the turn starts. */
  before(gates: ReadGates): Promise<void>;
  /** Move the gates while the claim runs. */
  during(gates: ReadGates, claim: { active: () => number; opened: () => number }): Promise<void>;
};

/**
 * Run one turn on a pool holding `warmConnections` idle connections and count
 * the connections the pool opened between the activity's start and the
 * claim's `turn.started`. `max` limits the pool (OPENGENI_WORKER_DATABASE_POOL_MAX);
 * `order` controls which of the claim's reads overlap.
 */
async function connectionsOpenedBeforeTurnStarted(
  warmConnections: number,
  { max, order }: { max?: number; order?: ClaimOrder } = {},
) {
  const pool = turnWorkerPool(warmConnections, max);
  const gates = order ? new ReadGates() : null;
  try {
    // The first warm ping opens the floor; the sequential setup below reuses
    // the most recently idle connection and opens none.
    await settledAt(pool.db, warmConnections);
    const settings = turnSettings();
    const ctx = await startSession(pool.db, settings);
    await settledAt(pool.db, warmConnections);
    if (order && gates) await order.before(gates);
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
    const turn = activities.runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      workflowId: `session-${ctx.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (order && gates) {
      try {
        await order.during(gates, {
          active: () => poolStats(pool.db).active,
          opened: () => pool.opened() - openedAtActivityStart,
        });
      } finally {
        // Let the turn end before the pool closes, also when a step failed.
        await gates.close();
        await Promise.allSettled([turn]);
      }
    }
    const result = await turn;
    expect(result.status).toBe("idle");
    expect(scripted.calls).toBe(1);
    if (openedAtTurnStarted === null) throw new Error("the claim published no turn.started");
    return openedAtTurnStarted - openedAtActivityStart;
  } finally {
    await gates?.close();
    await pool.close();
  }
}

// Each of these tables is used by one of the claim's reads (SESSION_LATE_READ
// also by the claim itself and by the session read's rerun).
/** The shared read that loads the session, trigger event and capabilities. */
const SESSION_READ = "capability_catalog_items";
/** A later statement of that same read, for the session only. */
const SESSION_LATE_READ = "session_background_commands";
/** The provider inputs, which admission waits for. */
const PROVIDER_READ = "organization_deployment_model_list_prices";
/** Admission's first read. */
const ADMISSION_READ = "promotion_enforcement";

/** The session read and its rerun in its own transaction end before admission starts. */
const sessionReadEndsFirst: ClaimOrder = {
  async before(gates) {
    await gates.hold(SESSION_READ);
    await gates.hold(PROVIDER_READ);
  },
  async during(gates, claim) {
    await until(
      "only the session read and provider inputs are left of the first reads",
      async () =>
        (await gates.reached(SESSION_READ)) &&
        (await gates.reached(PROVIDER_READ)) &&
        claim.active() === 2,
    );
    await gates.release(SESSION_READ);
    await until("only the provider inputs are left", () => claim.active() === 1);
    await gates.release(PROVIDER_READ);
  },
};

/** The session read stays open until admission has finished its reads. */
const sessionReadOverlapsAdmission: ClaimOrder = {
  async before(gates) {
    await gates.hold(SESSION_READ);
    await gates.hold(PROVIDER_READ);
    await gates.hold(ADMISSION_READ);
  },
  async during(gates, claim) {
    await until(
      "only the session read and provider inputs are left of the first reads",
      async () =>
        (await gates.reached(SESSION_READ)) &&
        (await gates.reached(PROVIDER_READ)) &&
        claim.active() === 2,
    );
    await gates.hold(SESSION_LATE_READ);
    await gates.release(SESSION_READ);
    await until("the session read is held", () => gates.reached(SESSION_LATE_READ));
    // Past the 100 ms in which another read may still join the session read's
    // transaction. Longer changes nothing.
    await Bun.sleep(150);
    // The first reads ran together on the warm connections.
    expect(claim.opened()).toBe(0);
    await gates.release(PROVIDER_READ);
    await until("admission is reading", () => gates.reached(ADMISSION_READ));
    await gates.release(ADMISSION_READ);
    // The session read needs a nested transaction, which a shared read can't open,
    // so it then reruns in a transaction of its own. Ending it only now keeps that
    // rerun out of admission's way.
    await until("only the session read is left", () => claim.active() === 1);
    await gates.release(SESSION_LATE_READ);
  },
};

test("a claim on the turn worker's warm pool opens no connection before turn.started", async () => {
  const warm = workerDatabaseWarmConnections("turn", {});
  expect(warm).toBe(TURN_WORKER_DATABASE_WARM_CONNECTIONS);
  expect(await connectionsOpenedBeforeTurnStarted(warm)).toBe(0);
});

// If one of the next two fails, the claim gained a read of its own: let it share
// a transaction, or start it on a connection another read has finished with. The
// floor in apps/worker/src/database-pool.ts leaves room for the entitlement read
// a Codex subscription turn starts beside them.
test("the claim's own reads run on four connections at once", async () => {
  // Reads of the same scope share a transaction; four are open at once after the
  // claim commits, and four again in admission.
  expect(await connectionsOpenedBeforeTurnStarted(4, { order: sessionReadEndsFirst })).toBe(0);
  // One fewer is not enough: a read waits for a new connection.
  expect(await connectionsOpenedBeforeTurnStarted(3)).toBeGreaterThan(0);
});

test("a session read that is still open during admission takes one more connection", async () => {
  // Admission starts without waiting for the session read, and its four reads
  // can't join a transaction that old: five at once.
  expect(await connectionsOpenedBeforeTurnStarted(4, { order: sessionReadOverlapsAdmission })).toBe(
    1,
  );
});

test("a turn finishes on a worker pool of one connection", async () => {
  // Nothing on the turn path may wait for a second connection while it holds
  // the first: a small OPENGENI_WORKER_DATABASE_POOL_MAX would then stop a full
  // worker for good, not just make it slower.
  expect(await connectionsOpenedBeforeTurnStarted(1, { max: 1 })).toBe(0);
});
