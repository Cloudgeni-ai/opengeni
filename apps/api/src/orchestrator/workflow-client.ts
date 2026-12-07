import {
  resolveOrchestratorEngines,
  type OrchestratorEngines,
  type Settings,
} from "@opengeni/config";
import type { Database } from "@opengeni/db";
import type { SessionWorkflowClient } from "../app";
import type { ApiNonSessionWorkflowStarts } from "./workflow-starts";

/** What the API composes from its workflow engines (createTemporalWorkflowClient's shape). */
export type ApiWorkflowClient = Omit<ApiNonSessionWorkflowStarts, "client"> & {
  client: SessionWorkflowClient;
  close: () => Promise<void>;
};

/**
 * The API's workflow client for the configured engines
 * (docs/postgres-orchestrator.md §1, §2.3, §3).
 *
 * - Temporal only (the default): exactly `createTemporal()`; nothing of the
 *   Postgres orchestrator is imported or opened.
 * - Postgres primary: new non-session work starts as pg-boss jobs through a
 *   send-only pg-boss on the API's own pool; the Temporal engine, when it is
 *   still configured, keeps serving what it owns (drain).
 * - Temporal primary with the Postgres engine draining: starts stay on
 *   Temporal.
 *
 * Session methods (signals, wakes) come from `sessionClient` when the session
 * coordinator supplies them, otherwise from the Temporal client.
 */
export async function createOrchestratorWorkflowClient(input: {
  settings: Settings;
  db: Database;
  createTemporal: () => Promise<ApiWorkflowClient>;
  engines?: OrchestratorEngines;
  /** The session coordinator's session methods (Postgres engine), if any. */
  sessionClient?: (jobs: unknown) => Partial<SessionWorkflowClient>;
  /** Postgres-path scheduled-task schedule sync, if any (replaces the Temporal Schedule sync). */
  scheduledTasks?: (
    jobs: unknown,
  ) => Pick<SessionWorkflowClient, "syncScheduledTask" | "deleteScheduledTaskSchedule">;
}): Promise<ApiWorkflowClient> {
  const engines = input.engines ?? resolveOrchestratorEngines(input.settings);
  if (engines.primary === "temporal" && !engines.postgres) return await input.createTemporal();
  const base = engines.temporal ? await input.createTemporal() : undefined;
  try {
    if (engines.primary !== "postgres") {
      // Temporal stays primary: the Postgres engine only drains on workers.
      if (!base)
        throw new Error("The Temporal engine is the primary but no Temporal host is configured");
      return base;
    }
    const { openApiPostgresJobs } = await import("./postgres-jobs");
    const postgres = await openApiPostgresJobs({ settings: input.settings, db: input.db });
    const sessionMethods = input.sessionClient?.(postgres.jobs) ?? {};
    const scheduleMethods = input.scheduledTasks?.(postgres.jobs) ?? {};
    if (!base && !input.sessionClient) {
      await postgres.close();
      throw new Error(
        "A Postgres-only API needs the session coordinator's client; set OPENGENI_TEMPORAL_HOST to drain Temporal or wire sessionClient",
      );
    }
    const client = {
      ...base?.client,
      ...sessionMethods,
      ...postgres.starts.client,
      ...scheduleMethods,
      check: async () => {
        await Promise.all([base?.client.check?.(), postgres.check()]);
      },
    } as SessionWorkflowClient;
    return {
      client,
      documentIndexer: postgres.starts.documentIndexer,
      startScheduledTaskEventRun: postgres.starts.startScheduledTaskEventRun,
      startOrgAgentPublishMove: postgres.starts.startOrgAgentPublishMove,
      close: async () => {
        await Promise.allSettled([postgres.close(), base?.close()]);
      },
    };
  } catch (error) {
    await base?.close().catch(() => undefined);
    throw error;
  }
}
