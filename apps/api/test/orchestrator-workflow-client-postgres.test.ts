import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDb, type DbClient } from "@opengeni/db";
import { orchestratorJobsSchema } from "@opengeni/db/orchestrator-jobs";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  createOrchestratorApiWorkflowClient,
  type ApiWorkflowClientBundle,
} from "../src/orchestrator/workflow-client";

// The API's engine composition (docs/postgres-orchestrator.md §2.3, §3) on
// real PostgreSQL: the default returns the Temporal client untouched, and a
// Postgres primary starts non-session work as pg-boss jobs. The transitional
// cases also reach a real Temporal server (session signal routing).

const temporalAddress = process.env.OPENGENI_TEST_TEMPORAL_ADDRESS;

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
      withDeadline: async <T,>(_deadline: number, work: () => Promise<T>) => await work(),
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

  test("a Postgres primary starts non-session work as jobs and keeps session methods on Temporal", async () => {
    if (!shared || !temporalAddress) return;
    const calls: string[] = [];
    const composed = await createOrchestratorApiWorkflowClient({
      settings: transitionalSettings(),
      db: client!.db,
      temporal: async () => fakeTemporal(calls),
      engines: engines.postgresPrimary,
      handoverSweepIntervalMs: 0,
    });
    try {
      // No Postgres-owned session row: the signal goes to Temporal.
      await composed.client.signalUserMessage({
        sessionId: "22222222-2222-4222-8222-222222222222",
        eventId: "33333333-3333-4333-8333-333333333333",
        workflowId: "session-22222222-2222-4222-8222-222222222222",
      } as never);
      const keys = ["b", "a", "b"];
      await composed.client.scheduleTransientObjectDeletion({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        objectKeys: keys,
        deleteAfter: new Date(Date.now() + 60_000),
      });
      // Same keys again while the first run waits: deduplicated, not an error.
      await composed.client.scheduleTransientObjectDeletion({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        objectKeys: ["a", "b"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
      await composed.client.check?.();
      expect(calls).toEqual(["signalUserMessage", "temporal:check"]);
      const jobs = await shared.admin.unsafe<
        { workflowType: string; delayed: boolean; input: unknown }[]
      >(
        `select data->>'workflowType' as "workflowType", start_after > now() + interval '30 seconds' as delayed,
           data->'input' as input
         from ${orchestratorJobsSchema(shared.schema)}.job`,
      );
      expect(Array.from(jobs)).toEqual([
        {
          workflowType: "transientObjectDeletionWorkflow",
          delayed: true,
          input: { workspaceId: "11111111-1111-4111-8111-111111111111", objectKeys: ["a", "b"] },
        },
      ]);
    } finally {
      await composed.close();
    }
    expect(calls).toContain("temporal:close");
  });

  test("a Temporal primary with Postgres draining keeps every start on Temporal", async () => {
    if (!shared || !temporalAddress) return;
    const calls: string[] = [];
    const composed = await createOrchestratorApiWorkflowClient({
      settings: transitionalSettings(),
      db: client!.db,
      temporal: async () => fakeTemporal(calls),
      engines: engines.temporalPrimaryPostgresDraining,
      handoverSweepIntervalMs: 0,
    });
    try {
      await shared.admin.unsafe(`delete from ${orchestratorJobsSchema(shared.schema)}.job`);
      await composed.client.scheduleTransientObjectDeletion({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        objectKeys: ["c"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
      expect(calls).toEqual(["temporal:scheduleTransientObjectDeletion"]);
      const [jobs] = await shared.admin.unsafe<{ count: number }[]>(
        `select count(*)::int as count from ${orchestratorJobsSchema(shared.schema)}.job`,
      );
      expect(jobs).toEqual({ count: 0 });
      // Schedules go through the orchestrated synchronizer, which hands
      // Postgres-owned tasks back to Temporal.
      expect(composed.client.syncScheduledTask).toBeFunction();
    } finally {
      await composed.close();
    }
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
      expect(composed.documentIndexer).toBeDefined();
      expect(composed.startOrgAgentPublishMove).toBeFunction();
    } finally {
      await composed.close();
    }
    expect(created).toEqual([]);
  });
});

function transitionalSettings() {
  return testSettings({
    dbSchema: shared!.schema,
    orchestrator: "postgres",
    ...(temporalAddress ? { temporalHost: temporalAddress } : {}),
  });
}
