import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { createDb, type Database, type DbClient } from "@opengeni/db";
import {
  ORCHESTRATOR_LIST_STALE_MS,
  acknowledgeOrchestratorWorkspaceMoves,
  createOrchestratorWorkspaceRouting,
  deregisterOrchestratorProcess,
  listLiveOrchestratorProcesses,
  orchestratorProcessAcknowledged,
  orchestratorProcessLeads,
  orchestratorTemporalPeekFence,
  type OrchestratorProcess,
  forgetSettledOrchestratorWorkspaces,
  listOrchestratorWorkspaceEngines,
  listPostgresOwnedOrchestratorSessions,
  orchestratorCoordinatorStatus,
  orchestratorEngineActivation,
  recordOrchestratorCutoverMarker,
  registerOrchestratorProcess,
  orchestratorWorkspaceWork,
  OrchestratorWorkspaceMoveSwitchPending,
  requestOrchestratorWorkspaceEngine,
  settleOrchestratorWorkspaceEngine,
  signalOrchestratorSession,
} from "../src/testing";
import { startOrchestratorActivation } from "../src/activation";

// Per-workspace engine selection (migration 2014, docs/postgres-orchestrator.md
// §3.1) on PostgreSQL with the production posture: FORCE RLS and the
// restricted runtime role, nothing granted beyond the migrations.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
/** The operator's connection: only it may start a move (the runtime role cannot insert). */
let operator: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "orchestrator-workspace-engines",
    "og_ws_engines",
  );
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
  operator = createDb(shared.adminUrl, { max: 2, searchPath: shared.schema });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await operator?.close();
  await shared?.release();
}, 120_000);

const clear = async () =>
  await shared!.admin.unsafe(
    `delete from ${shared!.schema}.orchestrator_workspace_engines;
     delete from ${shared!.schema}.orchestrator_processes`,
  );

/** Move a row's effective_at into the past, as if its 10 s had passed. */
const reachEffective = async (workspaceId: string) =>
  await shared!.admin.unsafe(
    `update ${shared!.schema}.orchestrator_workspace_engines
      set effective_at = now() - interval '1 millisecond' where workspace_id = $1`,
    [workspaceId],
  );

const proc = (role: OrchestratorProcess["role"], drain = "auto"): OrchestratorProcess => ({
  processId: crypto.randomUUID(),
  role,
  release: "test",
  drain,
});

describe("orchestrator workspace engines", () => {
  test("a move to Postgres takes effect 10 s after every live process acknowledged it; a move back 10 s after it is requested; repeats change nothing", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const workspaceId = crypto.randomUUID();
    const dormant = proc("turn");
    expect(await orchestratorEngineActivation(db, { process: dormant })).toEqual({
      marker: false,
      workspaceIds: [],
      heldWorkspaceIds: [],
    });
    const first = await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId,
      engine: "postgres",
    });
    expect(first).toMatchObject({ engine: "postgres", state: "moving", settledAtMs: null });
    expect(first.effectiveAtMs).toBe(Infinity);
    // The same target again is a no-op.
    const again = await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId,
      engine: "postgres",
    });
    expect(again).toEqual(first);
    // The dormant check registers the process (engine not running) and sees
    // the list. A move still waiting for acknowledgement is not held: it
    // cannot switch before this process acknowledges it.
    expect(await orchestratorEngineActivation(db, { process: dormant })).toEqual({
      marker: false,
      workspaceIds: [workspaceId],
      heldWorkspaceIds: [],
    });

    const api = proc("api");
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      process: api,
      refreshMs: 60_000,
    });
    try {
      // Listed and fenced, but the dormant process has not started its engine: still Temporal.
      expect(routing.primaryFor(workspaceId)).toBe("temporal");
      expect(routing.fences(workspaceId)).toBe(true);
      expect(routing.fences(crypto.randomUUID())).toBe(false);
      expect(routing.postgresWorkspaces()).toEqual([]);
      const live = await listLiveOrchestratorProcesses(db);
      expect(
        live
          .filter((row) => !orchestratorProcessAcknowledged(row, first.moveKey))
          .map((row) => row.processId),
      ).toEqual([dormant.processId]);
      expect(live.find((row) => row.processId === api.processId)).toMatchObject({
        engineRunning: true,
        role: "api",
      });

      // Its engine starts (its own routing registers): every live process
      // acknowledged. Every process switches at the same moment, two routing
      // refreshes ahead on the database clock (review finding 6).
      const started = await createOrchestratorWorkspaceRouting({
        db,
        primary: "temporal",
        process: dormant,
        refreshMs: 60_000,
      });
      started.close();
      expect(started.primaryFor(workspaceId)).toBe("temporal");
      const acknowledged = await listOrchestratorWorkspaceEngines(db);
      expect(acknowledged.rows[0]!.effectiveAtMs - acknowledged.nowMs).toBeGreaterThan(9_000);
      // Acknowledged to switch: held from now on.
      expect((await orchestratorEngineActivation(db)).heldWorkspaceIds).toEqual([workspaceId]);
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("temporal");
      await reachEffective(workspaceId);
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      expect(routing.primaryFor(crypto.randomUUID())).toBe("temporal");
      expect(routing.primaryFor(null)).toBe("temporal");
      expect(routing.postgresWorkspaces()).toEqual([workspaceId]);

      // Settling is a compare-and-set on the request time.
      expect(
        await settleOrchestratorWorkspaceEngine(db, {
          workspaceId,
          engine: "postgres",
          requestedAtMs: first.requestedAtMs + 5,
        }),
      ).toBe(false);
      expect(await settleOrchestratorWorkspaceEngine(db, { ...first })).toBe(true);
      expect(await settleOrchestratorWorkspaceEngine(db, { ...first })).toBe(false);

      // Back to Temporal: a new move, effective 10 s ahead; until then every
      // process still routes the workspace to Postgres.
      const back = await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId,
        engine: "temporal",
      });
      expect(back).toMatchObject({ engine: "temporal", state: "moving", settledAtMs: null });
      expect(back.effectiveAtMs - back.requestedAtMs).toBeCloseTo(10_000, -1);
      // Moving back and not switched yet: still held.
      expect((await orchestratorEngineActivation(db)).heldWorkspaceIds).toEqual([workspaceId]);
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      expect(routing.postgresWorkspaces()).toEqual([workspaceId]);
      await reachEffective(workspaceId);
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("temporal");
      expect(routing.postgresWorkspaces()).toEqual([]);
      // Switched back but not settled: its Postgres work may still run, so
      // still held (review round 10, r4909518469).
      expect((await orchestratorEngineActivation(db)).heldWorkspaceIds).toEqual([workspaceId]);
      // Forgotten only once settled and past the grace period.
      expect(await forgetSettledOrchestratorWorkspaces(db, 0)).toBe(0);
      expect(await settleOrchestratorWorkspaceEngine(db, back)).toBe(true);
      // Settled back on Temporal: listed until forgotten, no longer held.
      expect(await orchestratorEngineActivation(db)).toEqual({
        marker: false,
        workspaceIds: [workspaceId],
        heldWorkspaceIds: [],
      });
      expect(await forgetSettledOrchestratorWorkspaces(db, 60_000)).toBe(0);
      expect(await forgetSettledOrchestratorWorkspaces(db, 0)).toBe(1);
      expect((await listOrchestratorWorkspaceEngines(db)).rows).toEqual([]);
      expect((await orchestratorEngineActivation(db)).workspaceIds).toEqual([]);
      // A process that shuts down no longer counts.
      await deregisterOrchestratorProcess(db, dormant);
      expect((await listLiveOrchestratorProcesses(db)).map((row) => row.processId)).toEqual([
        api.processId,
      ]);
    } finally {
      routing.close();
    }
  });

  // Regression (system design re-review, PR #8574): a new target before the
  // current move's switch time used to apply at once (a cancel) or reset
  // effective_at to 'infinity', while processes that had read the move still
  // switched at the old time. It is refused until that time.
  test("a new target is refused until the current move has switched; the same target and an unacknowledged move are not", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const workspaceId = crypto.randomUUID();
    const refusal = async (engine: "postgres" | "temporal") => {
      const error = await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId,
        engine,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OrchestratorWorkspaceMoveSwitchPending);
      return (error as Error).message;
    };
    const row = async () => (await listOrchestratorWorkspaceEngines(db)).rows[0]!;

    // Not acknowledged yet ('infinity'): a move back cancels it at once.
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    const cancelled = await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId,
      engine: "temporal",
    });
    expect(cancelled.engine).toBe("temporal");
    expect(cancelled.effectiveAtMs).toBeLessThanOrEqual(
      (await listOrchestratorWorkspaceEngines(db)).nowMs,
    );

    // Acknowledged (switches in 10 s): a move back is refused until then.
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    const api = proc("api");
    const routing = await createOrchestratorWorkspaceRouting({
      db,
      primary: "temporal",
      process: api,
      refreshMs: 60_000,
    });
    routing.close();
    const listed = await listOrchestratorWorkspaceEngines(db);
    const acknowledged = listed.rows[0]!;
    expect(acknowledged.effectiveAtMs - listed.nowMs).toBeGreaterThan(9_000);
    const at = new Date(acknowledged.effectiveAtMs).toISOString();
    expect(await refusal("temporal")).toBe(
      `Workspace ${workspaceId} switches to Postgres at ${at}; retry after that.`,
    );
    expect(await row()).toEqual(acknowledged);
    // The same target changes nothing and is not refused.
    expect(
      await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" }),
    ).toEqual(acknowledged);

    // Once switched, the move back is accepted, and the move to Postgres again
    // is refused until that one switched too (it would reset effective_at to
    // 'infinity' and split routing).
    await reachEffective(workspaceId);
    const back = await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId,
      engine: "temporal",
    });
    expect(back.effectiveAtMs - back.requestedAtMs).toBeCloseTo(10_000, -1);
    expect(await refusal("postgres")).toBe(
      `Workspace ${workspaceId} switches to Temporal at ${new Date(back.effectiveAtMs).toISOString()}; retry after that.`,
    );
    expect(await row()).toEqual(back);
    await reachEffective(workspaceId);
    const again = await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId,
      engine: "postgres",
    });
    expect(again.effectiveAtMs).toBe(Infinity);
    await clear();
  });

  test("a process acknowledges a move only by having read it, not by the time of its read", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const workspaceId = crypto.randomUUID();
    const move = await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId,
      engine: "postgres",
    });
    // A read later than the request that did not contain the move (the
    // insert was not visible to it yet) does not count.
    const blind = proc("api");
    await registerOrchestratorProcess(db, blind, {
      engineRunning: true,
      listReadAtMs: Date.now() + 60_000,
      movesSeen: [],
    });
    expect(await acknowledgeOrchestratorWorkspaceMoves(db)).toEqual([]);
    // Nor does a read of an earlier move of the same workspace.
    await registerOrchestratorProcess(db, blind, {
      engineRunning: true,
      listReadAtMs: Date.now(),
      movesSeen: [`${workspaceId}@1`],
    });
    expect(await acknowledgeOrchestratorWorkspaceMoves(db)).toEqual([]);
    await registerOrchestratorProcess(db, blind, {
      engineRunning: true,
      listReadAtMs: Date.now(),
      movesSeen: [move.moveKey],
    });
    expect(await acknowledgeOrchestratorWorkspaceMoves(db)).toEqual([workspaceId]);
    await clear();
  });

  test("the runtime role can neither start a move nor change its target or request time", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const workspaceId = crypto.randomUUID();
    const denied = { cause: { code: "42501" } };
    await expect(
      requestOrchestratorWorkspaceEngine(db, { workspaceId, engine: "postgres" }),
    ).rejects.toMatchObject(denied);
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    for (const assignment of ["engine = 'temporal'", "requested_at = now()"]) {
      await expect(
        (async () =>
          await db.execute(sql.raw(`update orchestrator_workspace_engines set ${assignment}`)))(),
      ).rejects.toMatchObject(denied);
    }
    await db.execute(
      sql`update orchestrator_workspace_engines
        set state = state, effective_at = effective_at, settled_at = settled_at, updated_at = now()`,
    );
  });

  test("the activation check falls back while the runtime role lacks grants (42501), with a warning, except for the marker", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const table = `${shared!.schema}.orchestrator_processes`;
    const warnings: string[] = [];
    await shared!.admin.unsafe(`revoke all on ${table} from opengeni_app`);
    try {
      expect(
        await orchestratorEngineActivation(db, {
          process: proc("control"),
          warn: (message) => void warnings.push(message),
        }),
      ).toEqual({ marker: false, workspaceIds: [], heldWorkspaceIds: [] });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("permission denied");
      await shared!.admin.unsafe(
        `revoke all on ${shared!.schema}.orchestrator_workspace_engines from opengeni_app`,
      );
      expect(
        await orchestratorEngineActivation(db, {
          process: proc("control"),
          warn: (message) => void warnings.push(message),
        }),
      ).toEqual({ marker: false, workspaceIds: [], heldWorkspaceIds: [] });
      expect(warnings).toHaveLength(3);
      // The marker must be readable: no acknowledgement gates it, so a process
      // never settles on Temporal only while a marker it cannot read may exist.
      await shared!.admin.unsafe(
        `revoke all on ${shared!.schema}.orchestrator_cutover_marker from opengeni_app`,
      );
      await expect(
        orchestratorEngineActivation(db, {
          process: proc("control"),
          warn: (message) => void warnings.push(message),
        }),
      ).rejects.toThrow();
    } finally {
      await shared!.admin.unsafe(
        `grant select, insert, update, delete on ${table} to opengeni_app;
         grant select, delete on ${shared!.schema}.orchestrator_workspace_engines to opengeni_app;
         grant update (state, effective_at, settled_at, updated_at)
           on ${shared!.schema}.orchestrator_workspace_engines to opengeni_app;
         grant select, insert, update on ${shared!.schema}.orchestrator_cutover_marker to opengeni_app`,
      );
    }
  });

  test("the activation check names only a table it cannot read, and registers whenever the registry is readable", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const schema = shared!.schema;
    const warnings: string[] = [];
    const warn = (message: string) => void warnings.push(message);
    const registered = async (process: OrchestratorProcess) =>
      (await listLiveOrchestratorProcesses(db)).some((row) => row.processId === process.processId);
    try {
      // The marker is the unreadable table: the check fails with its cause,
      // blames neither the registry nor the list, and still registers.
      await shared!.admin.unsafe(
        `revoke all on ${schema}.orchestrator_cutover_marker from opengeni_app`,
      );
      const first = proc("control");
      await expect(orchestratorEngineActivation(db, { process: first, warn })).rejects.toThrow(
        "orchestrator_cutover_marker",
      );
      expect(warnings).toEqual([]);
      expect(await registered(first)).toBe(true);
      await shared!.admin.unsafe(
        `grant select, insert, update on ${schema}.orchestrator_cutover_marker to opengeni_app`,
      );
      // Only the list is unreadable: it alone is named, and the process registers.
      await shared!.admin.unsafe(
        `revoke all on ${schema}.orchestrator_workspace_engines from opengeni_app`,
      );
      const second = proc("control");
      expect(await orchestratorEngineActivation(db, { process: second, warn })).toEqual({
        marker: false,
        workspaceIds: [],
        heldWorkspaceIds: [],
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("cannot read the workspace list (migration 2014)");
      expect(await registered(second)).toBe(true);
    } finally {
      await shared!.admin.unsafe(
        `grant select, delete on ${schema}.orchestrator_workspace_engines to opengeni_app;
         grant update (state, effective_at, settled_at, updated_at)
           on ${schema}.orchestrator_workspace_engines to opengeni_app;
         grant select, insert, update on ${schema}.orchestrator_cutover_marker to opengeni_app`,
      );
    }
  });

  test("a check slower than the recheck interval starts the engine once", async () => {
    if (!client) return;
    await clear();
    await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId: crypto.randomUUID(),
      engine: "postgres",
    });
    // Every statement takes 300 ms; the check runs every 50 ms.
    const slow = {
      execute: async (query: never) => {
        await Bun.sleep(300);
        return await client!.db.execute(query);
      },
    } as unknown as Database;
    let opens = 0;
    const activation = await startOrchestratorActivation({
      db: slow,
      mode: "marker",
      recheckMs: 50,
      where: "this test",
      open: async () => {
        opens += 1;
        return { close: async () => undefined };
      },
    });
    try {
      const deadline = Date.now() + 5_000;
      while (!activation.active && Date.now() < deadline) await Bun.sleep(20);
      await Bun.sleep(1_000);
      expect(opens).toBe(1);
    } finally {
      await activation.close();
      await clear();
    }
  });

  // Regression (UX re-review, PR #8574): every restart while the marker
  // existed logged "cutover marker appeared" as a warning. Found at startup it
  // is the normal state (info); a marker that appears later still warns.
  test("the engine started for a marker found at startup logs at info; one that appears later warns", async () => {
    if (!client) return;
    await clear();
    const lines: string[] = [];
    const observability = {
      info: (message: string) => void lines.push(`info ${message}`),
      warn: (message: string) => void lines.push(`warn ${message}`),
    };
    const start = (marker: boolean) =>
      startOrchestratorActivation({
        db: client!.db,
        mode: "marker",
        recheckMs: 50,
        marker,
        where: "this test",
        observability,
        open: async () => ({ close: async () => undefined }),
      });
    const atStartup = await start(true);
    await atStartup.close();
    expect(lines).toEqual([
      "info Postgres orchestrator cutover marker present: started the Postgres engine in this test",
    ]);
    lines.length = 0;
    const later = await start(false);
    try {
      await recordOrchestratorCutoverMarker(client!.db);
      const deadline = Date.now() + 5_000;
      while (!later.active && Date.now() < deadline) await Bun.sleep(20);
      expect(lines).toContain(
        "warn Postgres orchestrator cutover marker appeared: started the Postgres engine in this test",
      );
    } finally {
      await later.close();
      await shared!.admin.unsafe(`delete from ${shared!.schema}.orchestrator_cutover_marker`);
      await clear();
    }
  });

  test("a dormant process re-reads a stale list before fencing, and fences every workspace only while that read fails", async () => {
    if (!client) return;
    await clear();
    const listedId = crypto.randomUUID();
    let failing = false;
    let reads = 0;
    const flaky = new Proxy(client.db, {
      get(target, property, receiver) {
        if (property === "execute") {
          return async (query: never) => {
            reads += 1;
            if (failing) throw new Error("connection lost");
            return await target.execute(query);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }) as Database;
    // DRAIN=auto, nothing listed: the engine never starts.
    const activation = await startOrchestratorActivation({
      db: flaky,
      mode: "marker",
      recheckMs: 3_600_000,
      where: "this test",
      open: async () => ({ close: async () => undefined }),
    });
    const now = performance.now.bind(performance);
    try {
      const other = crypto.randomUUID();
      expect(await activation.fences(other)).toBe(false);
      performance.now = () => now() + ORCHESTRATOR_LIST_STALE_MS + 1;
      // A blip: the re-read fails, every workspace is fenced.
      failing = true;
      expect(await activation.fences(other)).toBe(true);
      // Read again: the workspace listed since is fenced, others are not,
      // and concurrent callers share one read.
      failing = false;
      await requestOrchestratorWorkspaceEngine(operator!.db, {
        workspaceId: listedId,
        engine: "postgres",
      });
      reads = 0;
      const answers = await Promise.all([
        activation.fences(other),
        activation.fences(other),
        activation.fences(listedId),
      ]);
      expect(answers).toEqual([false, false, true]);
      expect(reads).toBe(1);
      expect(activation.listed().has(listedId)).toBe(true);
    } finally {
      performance.now = now;
      await activation.close();
      await clear();
    }
  });

  test("a dormant process whose engine failed to start fences every workspace while the cutover marker exists", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    await recordOrchestratorCutoverMarker(db);
    // The marker starts the engine at the first check; here it fails to start.
    const activation = await startOrchestratorActivation({
      db,
      mode: "marker",
      recheckMs: 50,
      where: "this test",
      open: async () => {
        throw new Error("engine failed to start");
      },
    });
    try {
      const deadline = Date.now() + 5_000;
      while (!activation.marker() && Date.now() < deadline) await Bun.sleep(20);
      expect(activation.active).toBeUndefined();
      expect(activation.listed().size).toBe(0);
      // Not listed, still fenced: the marker covers every workspace.
      expect(await activation.fences(crypto.randomUUID())).toBe(true);
    } finally {
      await activation.close();
      await shared!.admin.unsafe(`delete from ${shared!.schema}.orchestrator_cutover_marker`);
      await clear();
    }
  });

  test("a session coordinator is seen while a control process runs the engine, without the cutover marker", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const seen = async () =>
      (await orchestratorCoordinatorStatus(db, { taskQueue: "q", parked: false }))
        .coordinatorSeenAgeMs;
    expect(await orchestratorEngineActivation(db)).toMatchObject({ marker: false });
    expect(await seen()).toBeNull();
    // An API with the engine, or a control worker without it, runs no coordinator.
    const api = proc("api");
    const dormant = proc("control");
    await registerOrchestratorProcess(db, api, { engineRunning: true, listReadAtMs: "now" });
    await registerOrchestratorProcess(db, dormant, { engineRunning: false, listReadAtMs: null });
    expect(await seen()).toBeNull();
    const control = proc("control");
    await registerOrchestratorProcess(db, control, { engineRunning: true, listReadAtMs: "now" });
    expect(await seen()).toBeLessThan(5_000);
    await deregisterOrchestratorProcess(db, control);
    expect(await seen()).toBeNull();
    await clear();
  });

  test("the oldest live control process with the engine leads, and a newer one never takes over", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const first = proc("control");
    const second = proc("control");
    const api = proc("api");
    // Not registered (its registration failed): it does not report.
    expect(await orchestratorProcessLeads(db, first)).toBe(false);
    await registerOrchestratorProcess(db, first, { engineRunning: true, listReadAtMs: "now" });
    await Bun.sleep(20);
    await registerOrchestratorProcess(db, second, { engineRunning: true, listReadAtMs: "now" });
    await registerOrchestratorProcess(db, api, { engineRunning: true, listReadAtMs: "now" });
    // Re-registration keeps the start time.
    await registerOrchestratorProcess(db, first, { engineRunning: true, listReadAtMs: "now" });
    expect(await orchestratorProcessLeads(db, first)).toBe(true);
    expect(await orchestratorProcessLeads(db, second)).toBe(false);
    // Once the leader is gone, the next oldest takes over.
    await deregisterOrchestratorProcess(db, first);
    expect(await orchestratorProcessLeads(db, second)).toBe(true);
    await clear();
  });

  test("routing keeps its last view when the list cannot be read, and a Postgres primary reads nothing", async () => {
    if (!client) return;
    await clear();
    const workspaceId = crypto.randomUUID();
    // No live process: the first routing read makes the move effective.
    await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
    let failing = false;
    let reads = 0;
    const flaky = new Proxy(client.db, {
      get(target, property, receiver) {
        if (property === "execute") reads += 1;
        if (failing && property === "execute") {
          return async () => {
            throw new Error("connection lost");
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }) as Database;
    const warnings: string[] = [];
    const routing = await createOrchestratorWorkspaceRouting({
      db: flaky,
      primary: "temporal",
      refreshMs: 60_000,
      observability: { warn: (message: string) => void warnings.push(message) },
    });
    try {
      await reachEffective(workspaceId);
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      failing = true;
      await routing.refresh();
      await routing.refresh();
      expect(routing.primaryFor(workspaceId)).toBe("postgres");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("connection lost");
      // Unread for over a minute, it reads the list again first (one read
      // for every caller) and fails closed only while that read fails.
      const other = crypto.randomUUID();
      expect(await routing.fences(other)).toBe(false);
      const now = performance.now.bind(performance);
      performance.now = () => now() + ORCHESTRATOR_LIST_STALE_MS + 1;
      try {
        expect(await routing.fences(other)).toBe(true);
        failing = false;
        reads = 0;
        // A listed workspace is fenced without a read; the unlisted one is not.
        expect(await routing.fences(workspaceId)).toBe(true);
        expect(reads).toBe(0);
        const answers = await Promise.all([routing.fences(other), routing.fences(other)]);
        expect(answers).toEqual([false, false]);
        expect(reads).toBe(1);
      } finally {
        performance.now = now;
      }
    } finally {
      routing.close();
    }
    const fixed = await createOrchestratorWorkspaceRouting({ db: flaky, primary: "postgres" });
    expect(fixed.primaryFor(crypto.randomUUID())).toBe("postgres");
    expect(fixed.rows()).toEqual([]);
    expect(fixed.fences(crypto.randomUUID())).toBe(true);
    fixed.close();
    await clear();
  });

  test("an allowed Temporal peek is a HOT update: 2,000 peeks of one session", async () => {
    if (!client) return;
    // One connection, so its statistics can be flushed on demand.
    const single = createDb(shared!.appUrl, { max: 1, searchPath: shared!.schema });
    try {
      const db = single.db;
      const sessionId = crypto.randomUUID();
      const target = {
        sessionId,
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        workflowId: `session-${sessionId}`,
        taskQueue: `ws-engines-hot-${sessionId}`,
      };
      expect(await orchestratorTemporalPeekFence(db, target)).toBe(true);
      const stats = async () => {
        await single.db.execute(sql`select pg_stat_force_next_flush()`);
        await single.db.execute(sql`select 1`);
        const [row] = await shared!.admin.unsafe<{ upd: number; hot: number }[]>(
          `select n_tup_upd::int as upd, n_tup_hot_upd::int as hot from pg_stat_user_tables
            where schemaname = '${shared!.schema}' and relname = 'orchestrator_sessions'`,
        );
        return row!;
      };
      const before = await stats();
      for (let peek = 0; peek < 2_000; peek += 1) {
        expect(await orchestratorTemporalPeekFence(db, target)).toBe(true);
      }
      let after = await stats();
      for (let attempt = 0; attempt < 50 && after.upd < before.upd + 2_000; attempt += 1) {
        await Bun.sleep(100);
        after = await stats();
      }
      expect(after.upd - before.upd).toBe(2_000);
      // An update that changes an indexed column is never HOT (0 of 2,000).
      // A HOT-eligible one is not HOT only when its page is full and cannot be
      // pruned, as while another test in this shared database holds an older
      // snapshot: then about one update per page of versions (3.5% seen).
      expect(after.hot - before.hot).toBeGreaterThanOrEqual(1_800);
    } finally {
      await single.close();
    }
  }, 120_000);

  test("the rollback listing leaves workspaces on Postgres, and work is counted per workspace", async () => {
    if (!client) return;
    await clear();
    const db = client.db;
    const taskQueue = `ws-engines-${crypto.randomUUID()}`;
    const onPostgres = crypto.randomUUID();
    const other = crypto.randomUUID();
    for (const workspaceId of [onPostgres, other]) {
      const sessionId = crypto.randomUUID();
      await signalOrchestratorSession(db, {
        sessionId,
        accountId: crypto.randomUUID(),
        workspaceId,
        workflowId: `session-${sessionId}`,
        taskQueue,
        kind: "queueChanged",
        start: true,
      });
    }
    const listed = await listPostgresOwnedOrchestratorSessions(db, {
      taskQueue,
      limit: 10,
      excludeWorkspaceIds: [onPostgres],
    });
    expect(listed.map((row) => row.workspaceId)).toEqual([other]);
    expect((await listPostgresOwnedOrchestratorSessions(db, { taskQueue, limit: 10 })).length).toBe(
      2,
    );
    expect(await orchestratorWorkspaceWork(db, onPostgres)).toEqual({
      postgresSessions: 1,
      temporalHandovers: 0,
      dispatches: 0,
      postgresSchedules: 0,
      temporalSchedules: 0,
      jobs: 0,
      delayedJobs: 0,
      firstDelayedJobAtMs: null,
      handedJobs: 0,
    });
    expect((await orchestratorWorkspaceWork(db, other)).postgresSessions).toBe(1);
    expect((await orchestratorWorkspaceWork(db, crypto.randomUUID())).postgresSessions).toBe(0);
  });
});
