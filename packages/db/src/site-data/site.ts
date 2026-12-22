import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { SITE_DATA_MAX_BATCH } from "../site-data-policy";
import { UUID, num } from "./rows";
import type { SiteDataSite } from "./types";

/**
 * The Site as a Site Data caller sees it: visible to the viewer by audience
 * (workspace Sites, or their own Only me Sites), or null.
 */
export async function getSiteDataSite(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  viewer: { subjectId: string | null },
  siteId: string,
): Promise<SiteDataSite | null> {
  if (!UUID.test(siteId)) return null;
  return withRlsContext(db, scope, async (tx) => {
    const [row] = await rawRows<{
      id: string;
      title: string;
      status: "active" | "archived";
      visibility: "workspace_shared" | "user_private";
      owner_subject_id: string | null;
      created_by_subject_id: string | null;
    }>(
      tx,
      sql`select id, title, status, visibility, owner_subject_id, created_by_subject_id from workspace_artifacts
        where workspace_id = ${scope.workspaceId} and id = ${siteId}
          and (visibility = 'workspace_shared'
            ${viewer.subjectId === null ? sql`` : sql`or owner_subject_id = ${viewer.subjectId}`})`,
    );
    return row
      ? {
          id: row.id,
          title: row.title,
          status: row.status,
          visibility: row.visibility,
          ownerSubjectId: row.owner_subject_id,
          createdBySubjectId: row.created_by_subject_id,
        }
      : null;
  });
}

/** The scheduled task behind this session's Site Data principal, never caller metadata. */
export async function getSiteDataScheduledTaskId(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  sessionId: string,
): Promise<string | null> {
  return (await getSiteDataScheduledRun(db, scope, sessionId))?.taskId ?? null;
}

/**
 * The scheduled run that created this session, if any: its task (the Site
 * Data principal) and its automation chain depth (recorded on change events).
 */
export async function getSiteDataScheduledRun(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  sessionId: string,
): Promise<{ taskId: string; chainDepth: number } | null> {
  if (!UUID.test(sessionId)) return null;
  return withRlsContext(db, scope, async (tx) => {
    const [run] = await rawRows<{ task_id: string; chain_depth: number | string | null }>(
      tx,
      sql`select task_id, chain_depth from scheduled_task_runs
          where workspace_id = ${scope.workspaceId} and session_id = ${sessionId} limit 1`,
    );
    return run ? { taskId: run.task_id, chainDepth: num(run.chain_depth) } : null;
  });
}

export const SITE_DATA_MAX_BATCH_OPERATIONS = SITE_DATA_MAX_BATCH;
