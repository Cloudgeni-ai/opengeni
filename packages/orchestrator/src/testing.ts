/**
 * @opengeni/orchestrator/testing: the engine's internals, for tests that
 * drive or inspect it directly. Product code uses the main entry points.
 */

import type { Database } from "@opengeni/db";
import { sql } from "drizzle-orm";

export * from "./activity-context";
export * from "./sessions/cutover";
export * from "./sql/jobs";
export * from "./sql/schedules";
export * from "./sql/sessions";
export * from "./sql/workspaces";
export * from "./sessions/workspaces";
export * from "./sessions/workspace-starts";
export * from "./stuck/sql";
export * from "./wake/hints";
export * from "./schedules/calculator";
export * from "./schedules/fires";
export * from "./schedules/handover";
export * from "./schedules/state";
export * from "./schedules/sync";
export * from "./schedules/temporal-port";
export * from "./schedules/tick";

/**
 * Tests: reach a move's switch moment now, as if the
 * ORCHESTRATOR_MOVE_SWITCH_DELAY_MS after it became effective had passed. A
 * move to Postgres still waiting for acknowledgement stays waiting.
 */
export async function reachOrchestratorWorkspaceMoveSwitch(
  db: Database,
  workspaceId: string,
): Promise<void> {
  await db.execute(
    sql`update orchestrator_workspace_engines set effective_at = now() - interval '1 millisecond'
      where workspace_id = ${workspaceId}::uuid and effective_at > now()
        and effective_at <> 'infinity'`,
  );
}
