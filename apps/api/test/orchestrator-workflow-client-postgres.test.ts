import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDb, type DbClient } from "@opengeni/db";
import {
  OrchestratorWorkspaceStartsNotReadyError,
  createOrchestratorStartsInFlight,
  orchestratorTemporalFallbackStarter,
  recordOrchestratorCutoverMarker,
  trackedOrchestratorStarter,
} from "@opengeni/orchestrator";
import { requestOrchestratorWorkspaceEngine } from "@opengeni/orchestrator/operator";
import { orchestratorJobsSchema } from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  createOrchestratorApiWorkflowClient,
  type ApiWorkflowClientBundle,
} from "../src/orchestrator/workflow-client";
import { createApiNonSessionWorkflowStarts } from "../src/orchestrator/workflow-starts";

// The API's engine composition (docs/postgres-orchestrator.md §2.3, §3) on
// real PostgreSQL: the default returns the Temporal client untouched, and a
// Postgres-only API starts non-session work as pg-boss jobs. The transitional
// cases, which reach a real Temporal server, are in
// test/integration/postgres-orchestrator-temporal.integration.ts.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-api-client", "og_api");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: shared.schema });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

function fakeTemporal(calls: string[]): ApiWorkflowClientBundle {
  const record =
    (name: string) =>
    async (..._args: unknown[]) =>
      void calls.push(name);
  return {
    client: {
      signalUserMessage: record("signalUserMessage"),
      scheduleTransientObjectDeletion: record("temporal:scheduleTransientObjectDeletion"),
      check: record("temporal:check"),
    } as never,
    documentIndexer: { start: record("temporal:documentIndexer") } as never,
    startScheduledTaskEventRun: record("temporal:startScheduledTaskEventRun"),
    startOrgAgentPublishMove: record("temporal:startOrgAgentPublishMove"),
    temporalSchedules: {
      synchronizer: { sync: record("temporal:sync"), remove: record("temporal:remove") },
      schedule: { getHandle: () => ({}) } as never,
      withDeadline: async <T>(_deadline: number, work: () => Promise<T>) => await work(),
      upsert: record("temporal:upsert"),
      remove: record("temporal:remove"),
    },
    close: record("temporal:close"),
  };
}

const engines = {
  temporalOnly: {
    primary: "temporal",
    temporal: true,
    postgres: false,
    postgresDrainNeedsMarker: false,
  },
  postgresPrimary: {
    primary: "postgres",
    temporal: true,
    postgres: true,
    postgresDrainNeedsMarker: false,
  },
  temporalPrimaryPostgresDraining: {
    primary: "temporal",
    temporal: true,
    postgres: true,
    postgresDrainNeedsMarker: false,
  },
  postgresOnly: {
    primary: "postgres",
    temporal: false,
    postgres: true,
    postgresDrainNeedsMarker: false,
  },
  temporalOnlyWatchingMarker: {
    primary: "temporal",
    temporal: true,
    postgres: false,
    postgresDrainNeedsMarker: true,
  },
} as const;

describe("API workflow client composition", () => {
  test("Temporal only (the default) is exactly the Temporal client", async () => {
    const temporal = fakeTemporal([]);
    const composed = await createOrchestratorApiWorkflowClient({
      settings: testSettings(),
      db: undefined as never,
      temporal: async () => temporal,
      engines: engines.temporalOnly,
    });
    expect(composed).toBe(temporal);
  });

  test("a Postgres-only API starts non-session work as jobs and never creates a Temporal client", async () => {
    if (!shared) return;
    const created: string[] = [];
    const composed = await createOrchestratorApiWorkflowClient({
      settings: testSettings({ dbSchema: shared.schema, orchestrator: "postgres" }),
      db: client!.db,
      temporal: async () => {
        created.push("temporal");
        return fakeTemporal([]);
      },
      engines: engines.postgresOnly,
      handoverSweepIntervalMs: 0,
    });
    try {
      await shared.admin.unsafe(`delete from ${orchestratorJobsSchema(shared.schema)}.job`);
      await composed.client.scheduleTransientObjectDeletion({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        objectKeys: ["d"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
      await composed.client.check?.();
      const [jobs] = await shared.admin.unsafe<{ count: number }[]>(
        `select count(*)::int as count from ${orchestratorJobsSchema(shared.schema)}.job`,
      );
      expect(jobs).toEqual({ count: 1 });
      // Written before anything was routed to Postgres, so Temporal-primary
      // processes start their Postgres engine (fence and drain).
      const [marker] = await shared.admin.unsafe<{ count: number }[]>(
        `select count(*)::int as count from ${shared.schema}.orchestrator_cutover_marker`,
      );
      expect(marker).toEqual({ count: 1 });
      expect(composed.documentIndexer).toBeDefined();
      expect(composed.startOrgAgentPublishMove).toBeFunction();
    } finally {
      await composed.close();
    }
    expect(created).toEqual([]);
  });

  test("a verification whose run failed can be started again; a running one is left alone", async () => {
    if (!shared) return;
    const composed = await createOrchestratorApiWorkflowClient({
      settings: testSettings({ dbSchema: shared.schema, orchestrator: "postgres" }),
      db: client!.db,
      temporal: async () => fakeTemporal([]),
      engines: engines.postgresOnly,
      handoverSweepIntervalMs: 0,
    });
    const jobs = `${orchestratorJobsSchema(shared.schema)}.job`;
    const count = async () => {
      const [row] = await shared!.admin.unsafe<{ count: number }[]>(
        `select count(*)::int as count from ${jobs}`,
      );
      return row!.count;
    };
    try {
      await shared.admin.unsafe(`delete from ${jobs}`);
      const changeId = crypto.randomUUID();
      const start = async () =>
        await composed.client.startRigVerification({
          workspaceId: "11111111-1111-4111-8111-111111111111",
          changeId,
          workflowId: `rig-verification-change-${changeId}-attempt-1`,
        });
      await start();
      await start();
      expect(await count()).toBe(1);
      await shared.admin.unsafe(
        `update ${jobs} set state = 'failed', started_on = now(), completed_on = now()`,
      );
      await start();
      expect(await count()).toBe(2);
    } finally {
      await composed.close();
    }
  });

  // Review (PR #8574 round 12, r4914518928): the dormant API's Temporal
  // starter did not look at the Postgres engine's retained runs, so a
  // manual trigger retried after its workspace moved back to Temporal (and
  // the move settled) started a second run there.
  test("a manual trigger retried after a settled move back is not started again on Temporal", async () => {
    if (!shared) return;
    const task = {
      id: crypto.randomUUID(),
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
    } as never;
    const trigger = (triggerWorkflowId: string) => ({
      task,
      agentRunUsageIdempotencyKey: `usage-${triggerWorkflowId}`,
      triggerWorkflowId,
      initiator: { kind: "system" } as never,
    });
    const triggerWorkflowId = `scheduled-task-trigger-${crypto.randomUUID()}`;
    // The first trigger ran on Postgres, while the workspace was there.
    const routed = await createOrchestratorApiWorkflowClient({
      settings: testSettings({ dbSchema: shared.schema, orchestrator: "postgres" }),
      db: client!.db,
      temporal: async () => fakeTemporal([]),
      engines: engines.postgresOnly,
      handoverSweepIntervalMs: 0,
    });
    try {
      await routed.client.triggerScheduledTask(trigger(triggerWorkflowId));
    } finally {
      await routed.close();
      await shared.admin.unsafe(`delete from ${shared.schema}.orchestrator_cutover_marker`);
    }
    // The Temporal client's starts, as createTemporalWorkflowClient builds
    // them, once nothing is listed any more and no engine runs here.
    const started: string[] = [];
    const starts = createApiNonSessionWorkflowStarts({
      settings: testSettings(),
      db: client!.db,
      workflow: orchestratorTemporalFallbackStarter(
        {
          start: async (_type: string, options: { workflowId: string }) => {
            started.push(options.workflowId);
          },
        } as never,
        { db: client!.db, dbSchema: shared.schema, held: () => false },
      ),
    });
    // The retry is the same run: refused as a duplicate, as on one engine.
    await starts.client.triggerScheduledTask(trigger(triggerWorkflowId));
    expect(started).toEqual([]);
    // A new trigger has no run on record: it starts on Temporal.
    const fresh = `scheduled-task-trigger-${crypto.randomUUID()}`;
    await starts.client.triggerScheduledTask(trigger(fresh));
    expect(started).toEqual([fresh]);
  });

  test("an agent publish move retried after a rollback from a Postgres primary is not started again on Temporal", async () => {
    if (!shared) return;
    // Work tied to no workspace (the publish move names only its account)
    // ran on Postgres while it was the deployment's primary.
    const move = {
      accountId: crypto.randomUUID(),
      agentId: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
    };
    const routed = await createOrchestratorApiWorkflowClient({
      settings: testSettings({ dbSchema: shared.schema, orchestrator: "postgres" }),
      db: client!.db,
      temporal: async () => fakeTemporal([]),
      engines: engines.postgresOnly,
      handoverSweepIntervalMs: 0,
    });
    try {
      await routed.startOrgAgentPublishMove(move);
    } finally {
      await routed.close();
      await shared.admin.unsafe(`delete from ${shared.schema}.orchestrator_cutover_marker`);
    }
    // Rolled back and the marker cleared: the Temporal client's starts, as
    // createTemporalWorkflowClient builds them, with no engine running here.
    const started: string[] = [];
    const starts = createApiNonSessionWorkflowStarts({
      settings: testSettings(),
      db: client!.db,
      workflow: orchestratorTemporalFallbackStarter(
        {
          start: async (_type: string, options: { workflowId: string }) => {
            started.push(options.workflowId);
          },
        } as never,
        { db: client!.db, dbSchema: shared.schema, held: () => false },
      ),
    });
    // The retried operation is the same run: refused as a duplicate.
    await starts.startOrgAgentPublishMove(move);
    expect(started).toEqual([]);
    // Another operation has no run on record: it starts on Temporal.
    const other = { ...move, operationId: crypto.randomUUID() };
    await starts.startOrgAgentPublishMove(other);
    expect(started).toEqual([`org-agent-publish-move-${other.operationId}`]);
  });

  test("a Temporal-only API keeps serving through its own Temporal client when starting the Postgres engine in place fails", async () => {
    if (!shared) return;
    const calls: string[] = [];
    const warnings: string[] = [];
    const composed = await createOrchestratorApiWorkflowClient({
      // Invalid TLS material: the in-place start fails at its own Temporal
      // connection, after the API's existing bundle was lent to it.
      settings: testSettings({
        dbSchema: shared.schema,
        temporalTlsClientCertificateBase64: "!not-base64!",
        temporalTlsClientPrivateKeyBase64: "!not-base64!",
      }),
      db: client!.db,
      temporal: async () => fakeTemporal(calls),
      engines: engines.temporalOnlyWatchingMarker,
      handoverSweepIntervalMs: 0,
      recheckMs: 25,
      logger: { warn: (message) => void warnings.push(message) },
    });
    try {
      await recordOrchestratorCutoverMarker(client!.db);
      const deadline = Date.now() + 10_000;
      while (
        warnings.filter((message) => message.includes("could not start in this API")).length < 2
      ) {
        if (Date.now() > deadline) throw new Error(`no failed start: ${warnings.join(" | ")}`);
        await Bun.sleep(20);
      }
      // The failed attempts closed only what they opened.
      expect(calls).not.toContain("temporal:close");
      await composed.client.signalUserMessage({} as never);
      expect(calls).toContain("signalUserMessage");
    } finally {
      await composed.close();
    }
    expect(calls.filter((call) => call === "temporal:close")).toEqual(["temporal:close"]);
  });

  // Review (PR #8574 round 9): while the dormant API's engine could not
  // start, its starts of a workspace on Postgres went to Temporal unrouted;
  // a move still waiting for acknowledgement must keep starting on Temporal.
  test("a dormant API whose engine cannot start refuses the starts of a workspace on Postgres, and starts a waiting move's on Temporal, tracked", async () => {
    if (!shared) return;
    const operator = createDb(shared.adminUrl, { max: 1, searchPath: shared.schema });
    await shared.admin.unsafe(
      `delete from ${shared.schema}.orchestrator_cutover_marker; delete from ${shared.schema}.orchestrator_workspace_engines`,
    );
    const started: string[] = [];
    const warnings: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    let holding = false;
    const inFlight = createOrchestratorStartsInFlight();
    // The Temporal client's non-session starts, as createTemporalWorkflowClient builds them.
    let held: ((workspaceId: string) => boolean) | undefined;
    const starts = createApiNonSessionWorkflowStarts({
      settings: testSettings(),
      db: client!.db,
      workflow: trackedOrchestratorStarter(
        {
          start: async (_type: string, options: { workflowId: string }) => {
            started.push(options.workflowId);
            if (holding) await blocked;
          },
        } as never,
        inFlight,
        (workspaceId) => held?.(workspaceId) ?? false,
      ),
    });
    const fake = fakeTemporal([]);
    const composed = await createOrchestratorApiWorkflowClient({
      settings: testSettings({
        dbSchema: shared.schema,
        temporalTlsClientCertificateBase64: "!not-base64!",
        temporalTlsClientPrivateKeyBase64: "!not-base64!",
      }),
      db: client!.db,
      temporal: async () => ({
        ...fake,
        client: { ...fake.client, ...starts.client },
        holdWorkspaceStarts: (hold) => {
          held = hold;
        },
      }),
      engines: engines.temporalOnlyWatchingMarker,
      handoverSweepIntervalMs: 0,
      recheckMs: 25,
      logger: { warn: (message) => void warnings.push(message) },
    });
    const effective = crypto.randomUUID();
    const waiting = crypto.randomUUID();
    const deletion = (workspaceId: string) =>
      composed.client.scheduleTransientObjectDeletion!({
        workspaceId,
        objectKeys: ["k"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
    const failures = () =>
      warnings.filter((message) => message.includes("could not start in this API")).length;
    try {
      for (const workspaceId of [effective, waiting]) {
        await requestOrchestratorWorkspaceEngine(operator.db, { workspaceId, engine: "postgres" });
      }
      // One move already switched (every process acknowledged it earlier).
      await shared.admin.unsafe(
        `update ${shared.schema}.orchestrator_workspace_engines set effective_at = now() - interval '1 millisecond' where workspace_id = $1`,
        [effective],
      );
      // Two failed starts after the switch: the checks before them saw it.
      const before = failures();
      const deadline = Date.now() + 10_000;
      while (failures() < before + 2) {
        if (Date.now() > deadline) throw new Error(`no failed start: ${warnings.join(" | ")}`);
        await Bun.sleep(20);
      }
      expect(await deletion(effective).catch((error: unknown) => error)).toBeInstanceOf(
        OrchestratorWorkspaceStartsNotReadyError,
      );
      expect(started).toEqual([]);
      // The waiting move cannot switch before this API acknowledges it, after
      // the starts it tracks: its start goes to Temporal, counted.
      holding = true;
      const waitingStart = deletion(waiting);
      while (started.length < 1) await Bun.sleep(10);
      expect(inFlight.count()).toBe(1);
      release();
      await waitingStart;
      expect(inFlight.count()).toBe(0);
      await deletion(crypto.randomUUID());
      expect(started).toHaveLength(2);
    } finally {
      release();
      await composed.close();
      await operator.close();
      await shared.admin.unsafe(`delete from ${shared.schema}.orchestrator_workspace_engines`);
    }
  });

  // P3 follow-up of PR #8574: an API with OPENGENI_ORCHESTRATOR_DRAIN=false
  // sent a workspace on Postgres's new work to Temporal unrouted.
  test("a DRAIN=false API refuses the starts of a workspace on Postgres and names it", async () => {
    if (!shared) return;
    const operator = createDb(shared!.adminUrl, { max: 1, searchPath: shared!.schema });
    await shared!.admin.unsafe(
      `delete from ${shared!.schema}.orchestrator_cutover_marker; delete from ${shared!.schema}.orchestrator_workspace_engines`,
    );
    const onPostgres = crypto.randomUUID();
    await requestOrchestratorWorkspaceEngine(operator.db, {
      workspaceId: onPostgres,
      engine: "postgres",
    });
    await shared!.admin.unsafe(
      `update ${shared!.schema}.orchestrator_workspace_engines set effective_at = now() - interval '1 millisecond' where workspace_id = $1`,
      [onPostgres],
    );
    const started: string[] = [];
    const errors: string[] = [];
    let held: ((workspaceId: string) => boolean) | undefined;
    const starts = createApiNonSessionWorkflowStarts({
      settings: testSettings(),
      db: client!.db,
      workflow: trackedOrchestratorStarter(
        {
          start: async (_type: string, options: { workflowId: string }) =>
            void started.push(options.workflowId),
        } as never,
        createOrchestratorStartsInFlight(),
        (workspaceId) => held?.(workspaceId) ?? false,
      ),
    });
    const fake = fakeTemporal([]);
    const composed = await createOrchestratorApiWorkflowClient({
      settings: testSettings({ dbSchema: shared!.schema, orchestratorDrain: "false" }),
      db: client!.db,
      temporal: async () => ({
        ...fake,
        client: { ...fake.client, ...starts.client },
        holdWorkspaceStarts: (hold) => {
          held = hold;
        },
      }),
      engines: engines.temporalOnly,
      handoverSweepIntervalMs: 0,
      recheckMs: 25,
      logger: { warn: () => undefined, error: (message) => void errors.push(message) } as never,
    });
    const deletion = (workspaceId: string) =>
      composed.client.scheduleTransientObjectDeletion!({
        workspaceId,
        objectKeys: ["k"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
    try {
      expect(await deletion(onPostgres).catch((error: unknown) => error)).toBeInstanceOf(
        OrchestratorWorkspaceStartsNotReadyError,
      );
      expect(started).toEqual([]);
      await deletion(crypto.randomUUID());
      expect(started).toHaveLength(1);
      expect(
        errors.some(
          (message) =>
            message.includes("OPENGENI_ORCHESTRATOR_DRAIN=false") && message.includes(onPostgres),
        ),
      ).toBe(true);
    } finally {
      await composed.close();
      await operator.close();
      await shared!.admin.unsafe(`delete from ${shared!.schema}.orchestrator_workspace_engines`);
    }
  });

  // Review of PR #8997: a DRAIN=false API must not serve before its first
  // check read which workspaces to hold, and the startup retry must not leave
  // the Temporal client of each failed attempt open.
  test("a DRAIN=false API whose first check cannot read fails its startup and closes its Temporal client", async () => {
    if (!shared) return;
    const closed = createDb(shared.appUrl, { max: 1, searchPath: shared.schema });
    await closed.close();
    const fake = fakeTemporal([]);
    let opened = 0;
    let closes = 0;
    const outcome = await createOrchestratorApiWorkflowClient({
      settings: testSettings({ dbSchema: shared.schema, orchestratorDrain: "false" }),
      db: closed.db,
      temporal: async () => {
        opened += 1;
        return {
          ...fake,
          close: async () => {
            closes += 1;
          },
        };
      },
      engines: engines.temporalOnly,
      handoverSweepIntervalMs: 0,
      recheckMs: 25,
    }).then(
      async (served) => {
        await served.close().catch(() => undefined);
        return "served";
      },
      () => "failed",
    );
    expect(outcome).toBe("failed");
    expect({ opened, closes }).toEqual({ opened: 1, closes: 1 });
  });
});
