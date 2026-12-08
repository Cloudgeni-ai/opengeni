import {
  deleteWorkspaceIfQuiescent,
  listAppPackageExportKeys,
  nestedPostgresSqlState,
  safeDatabaseErrorFacts,
  type Database,
} from "@opengeni/db";
import type { ApiRouteDeps } from "@opengeni/core";
import { HTTPException } from "hono/http-exception";

import { dropSiteSqlDatabases, siteSqlSitesOfWorkspace } from "./site-sql/service";
import {
  processTemporalScheduleCleanupClaims,
  scheduleCleanupDeleteInput,
} from "./temporal-schedule-cleanup";
import { workspaceDeleteObserver } from "./workspace-delete-observability";

export async function deleteWorkspaceForRequest(
  deps: ApiRouteDeps,
  input: {
    accountId: string;
    workspaceId: string;
    organizationAdministratorSubjectId?: string;
    accountDeletionRequestId?: string;
    beforeClosureCascade?: (tx: Database) => Promise<unknown>;
  },
): Promise<void> {
  const observer = workspaceDeleteObserver(deps.observability, input);
  // Site SQL rows in Postgres cascade with the workspace; the Durable Objects
  // holding the data do not, so note them first and drop them after.
  const siteSqlSites = input.beforeClosureCascade ? [] : await siteSqlSitesOfWorkspace(deps, input);
  // Stored app package files: their rows cascade too, so note the objects.
  const packageExports = input.beforeClosureCascade
    ? []
    : await listAppPackageExportKeys(deps.db, input.workspaceId).catch(() => [] as string[]);
  let deleted;
  try {
    deleted = await deleteWorkspaceIfQuiescent(deps.db, {
      ...input,
      ...(observer ? { observer } : {}),
    });
  } catch (error) {
    const state = nestedPostgresSqlState(error);
    if (state === "42501") {
      throw new HTTPException(403, { message: "organization administration is not authorized" });
    }
    if (state === "P0002") {
      throw new HTTPException(404, { message: "workspace not found" });
    }
    if (state === "23503" && !input.accountDeletionRequestId) {
      // Retention and linked-record FKs are intentional deletion boundaries.
      // The failed transaction has rolled back: do not erase history, retry
      // the cascade, or dispatch any external schedule cleanup.
      // Editable documents, spreadsheets, and presentations keep immutable
      // version history that only the organization retention lifecycle may
      // erase, so name that cause without exposing the constraint itself.
      const constraint = safeDatabaseErrorFacts(error).constraint ?? "";
      const retainedRecords = constraint.startsWith("editable_artifact")
        ? "the workspace's editable documents, spreadsheets, or presentations, whose version history is retained"
        : "retained or linked records";
      throw new HTTPException(409, {
        message: `workspace deletion is blocked by ${retainedRecords}; keep the workspace, revoke access, and disable scheduled work instead`,
      });
    }
    throw error;
  }

  if (deleted.status === "not_found") {
    throw new HTTPException(404, { message: "workspace not found" });
  }
  const conflicts = {
    only_workspace: "cannot delete the account's only workspace",
    active_sessions: "stop the workspace's running sessions before deleting it",
    active_video_generations:
      "wait for the workspace's active video generations to finish before deleting it",
    active_background_commands:
      "pause or cancel the workspace's background commands before deleting it",
    live_sandboxes:
      "wait for the workspace's active sandboxes to finish draining before deleting it",
  } as const;
  if (deleted.status in conflicts) {
    throw new HTTPException(409, { message: conflicts[deleted.status as keyof typeof conflicts] });
  }
  if (deleted.status !== "deleted") {
    throw new Error(`Unhandled workspace deletion outcome: ${deleted.status}`);
  }

  await processTemporalScheduleCleanupClaims(
    {
      db: deps.db,
      deleteSchedule: async (temporalScheduleId, claim) => {
        await deps.workflowClient.deleteScheduledTaskSchedule(
          scheduleCleanupDeleteInput(temporalScheduleId, claim),
        );
      },
      ...(deps.observability ? { observability: deps.observability } : {}),
    },
    deleted.temporalScheduleCleanups,
  );
  await dropSiteSqlDatabases(deps, siteSqlSites, { workspaceId: input.workspaceId });
  await Promise.all(
    packageExports.map((key) =>
      deps.objectStorage?.deleteObject(key).catch((error: unknown) => {
        deps.observability?.warn?.("A deleted workspace's app package file wasn't removed", {
          workspaceId: input.workspaceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }),
    ),
  );
}
