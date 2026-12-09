import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDb, type DbClient } from "@opengeni/db";
import { recordOrchestratorCutoverMarker } from "@opengeni/orchestrator";
import { orchestratorDbosSchema } from "@opengeni/orchestrator/testing";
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
// Postgres-only API starts non-session work as DBOS job runs. The transitional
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
      settings: testSettings({
        databaseUrl: shared.appUrl,
        dbSchema: shared.schema,
        orchestrator: "postgres",
      }),
      db: client!.db,
      temporal: async () => {
        created.push("temporal");
        return fakeTemporal([]);
      },
      engines: engines.postgresOnly,
      handoverSweepIntervalMs: 0,
    });
    try {
      await shared.admin.unsafe(
        `delete from ${orchestratorDbosSchema(shared.schema)}.workflow_status`,
      );
      await composed.client.scheduleTransientObjectDeletion({
        workspaceId: "11111111-1111-4111-8111-111111111111",
        objectKeys: ["d"],
        deleteAfter: new Date(Date.now() + 60_000),
      });
      await composed.client.check?.();
      const [jobs] = await shared.admin.unsafe<{ count: number }[]>(
        `select count(*)::int as count from ${orchestratorDbosSchema(shared.schema)}.workflow_status`,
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

  test("a Temporal-only API keeps serving through its own Temporal client when starting the Postgres engine in place fails", async () => {
    if (!shared) return;
    const calls: string[] = [];
    const warnings: string[] = [];
    const composed = await createOrchestratorApiWorkflowClient({
      // Invalid TLS material: the in-place start fails at its own Temporal
      // connection, after the API's existing bundle was lent to it.
      settings: testSettings({
        databaseUrl: shared.appUrl,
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
});
