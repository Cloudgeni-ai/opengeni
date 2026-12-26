import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database } from "./database";

/**
 * Objects outside Postgres that a deleted workspace still owns (migration
 * 1908, docs/site-data.md "Workspace deletion"): its Site SQL databases in
 * Durable Objects and its stored files. The deletion transaction records one
 * row per object next to the cascade. The Site SQL databases, app package and
 * Site Data files are pre-claimed by the request that deletes the workspace;
 * `complete_workspace_temporal_connector_cleanups` records the rest unclaimed,
 * as the owner (migration 2172). A file a person deletes from Artifacts is
 * recorded unclaimed too, while its workspace lives on (migration 2218). The
 * row is deleted once its object is gone,
 * and released with a backoff when removing it fails. Rows are read and written
 * under their own workspace's row-level security, except
 * `listDueWorkspaceDeletionCleanups`, which lists due rows across workspaces
 * through a read-only policy outside any workspace context.
 */

export type WorkspaceDeletionCleanupKind = "site_sql" | "object";

export type WorkspaceDeletionCleanupClaim = {
  id: string;
  accountId: string;
  workspaceId: string;
  kind: WorkspaceDeletionCleanupKind;
  /** The Site id of a Site SQL database, or the object key of a stored file. */
  targetKey: string;
  /**
   * The object storage bucket of a stored file, or null when object storage
   * was not configured when the workspace was deleted (the file is in the
   * deployment's bucket, as its row addressed it); null for Site SQL.
   */
  bucket: string | null;
  claimId: string;
  attemptCount: number;
};

/** How long a claim holds its rows. Removing one object is bounded well below this. */
export const WORKSPACE_DELETION_CLEANUP_CLAIM_SECONDS = 120;
/** A failed removal waits this long, doubling per attempt up to an hour. */
const RETRY_BASE_SECONDS = 30;
const RETRY_MAX_SECONDS = 60 * 60;

type CleanupRow = {
  id: string;
  account_id: string;
  workspace_id: string;
  kind: WorkspaceDeletionCleanupKind;
  target_key: string;
  bucket: string | null;
  attempt_count: number;
};

function claimFrom(row: CleanupRow, claimId: string): WorkspaceDeletionCleanupClaim {
  return {
    id: row.id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    kind: row.kind,
    targetKey: row.target_key,
    bucket: row.bucket,
    claimId,
    attemptCount: Number(row.attempt_count),
  };
}

/**
 * Inside the workspace deletion transaction, after the workspace row is
 * locked against new children and before the cascade: record the external
 * objects that the request removes itself, claimed by `claimId`. The database
 * records the others (`complete_workspace_temporal_connector_cleanups`). Stored
 * files are recorded even while object storage is not configured
 * (`objectBucket` null): their rows are the only record of them, and the
 * cascade deletes those.
 */
export async function recordWorkspaceDeletionCleanups(
  tx: Database,
  input: { accountId: string; workspaceId: string; objectBucket: string | null; claimId: string },
): Promise<WorkspaceDeletionCleanupClaim[]> {
  const rows = await rawRows<CleanupRow>(
    tx,
    sql`insert into workspace_deletion_cleanup_outbox
        (account_id, workspace_id, kind, target_key, bucket, claim_id, claim_until, attempt_count)
      select distinct ${input.accountId}::uuid, ${input.workspaceId}::uuid, source.kind,
        source.target_key, source.bucket, ${input.claimId}::uuid,
        now() + make_interval(secs => ${WORKSPACE_DELETION_CLEANUP_CLAIM_SECONDS}), 1
      from (
        select 'site_sql'::text as kind, site_id::text as target_key, null::text as bucket
        from site_sql_databases
        where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid
        union all
        select 'object', object_key, ${input.objectBucket}::text
        from app_package_exports
        where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid
        union all
        select 'object', object_key, ${input.objectBucket}::text
        from site_data_files
        where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid
      ) source
      where octet_length(source.target_key) between 1 and 4096
      on conflict (workspace_id, kind, target_key) do nothing
      returning id, account_id, workspace_id, kind, target_key, bucket, attempt_count`,
  );
  return rows.map((row) => claimFrom(row, input.claimId));
}

export type DueWorkspaceDeletionCleanup = { id: string; accountId: string; workspaceId: string };

/** Unclaimed cleanups whose next attempt is due, across workspaces (ids only). */
export async function listDueWorkspaceDeletionCleanups(
  db: Database,
  limit = 64,
): Promise<DueWorkspaceDeletionCleanup[]> {
  const rows = await rawRows<{ id: string; account_id: string; workspace_id: string }>(
    db,
    sql`select id, account_id, workspace_id from workspace_deletion_cleanup_outbox
      where next_attempt_at <= now() and (claim_until is null or claim_until <= now())
      order by next_attempt_at, id
      limit ${Math.max(1, Math.min(200, Math.trunc(limit)))}`,
  );
  return rows.map((row) => ({
    id: row.id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
  }));
}

/**
 * Claim due rows of one deleted workspace. Rows another claim holds, or that
 * are gone or no longer due, are left out.
 */
export async function claimWorkspaceDeletionCleanups(
  db: Database,
  input: { accountId: string; workspaceId: string; ids: readonly string[]; claimId: string },
): Promise<WorkspaceDeletionCleanupClaim[]> {
  if (input.ids.length === 0) return [];
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const rows = await rawRows<CleanupRow>(
        tx,
        sql`update workspace_deletion_cleanup_outbox
          set claim_id = ${input.claimId}::uuid,
            claim_until = now() + make_interval(secs => ${WORKSPACE_DELETION_CLEANUP_CLAIM_SECONDS}),
            attempt_count = attempt_count + 1, updated_at = now()
          where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid
            and id = any(${`{${input.ids.join(",")}}`}::uuid[])
            and next_attempt_at <= now() and (claim_until is null or claim_until <= now())
          returning id, account_id, workspace_id, kind, target_key, bucket, attempt_count`,
      );
      return rows.map((row) => claimFrom(row, input.claimId));
    },
    undefined,
    "none",
  );
}

export type WorkspaceDeletionCleanupSettlement = {
  accountId: string;
  workspaceId: string;
  claimId: string;
  /** Objects that are gone: their rows are deleted. */
  removed: readonly string[];
  /** Objects whose removal failed: released with a backoff and the error. */
  failed: readonly { id: string; error: string }[];
  /** Objects not tried: released for the next pass at once. */
  released: readonly string[];
};

/**
 * Settle rows of one workspace that `claimId` still holds; a row whose claim
 * expired and was taken again is left to its new holder. Returns how many
 * rows were settled.
 */
export async function settleWorkspaceDeletionCleanups(
  db: Database,
  input: WorkspaceDeletionCleanupSettlement,
): Promise<number> {
  if (input.removed.length + input.failed.length + input.released.length === 0) return 0;
  const ids = (values: readonly string[]) => `{${values.join(",")}}`;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const scope = sql`account_id = ${input.accountId}::uuid
        and workspace_id = ${input.workspaceId}::uuid and claim_id = ${input.claimId}::uuid`;
      let settled = 0;
      if (input.removed.length > 0) {
        const rows = await rawRows<{ id: string }>(
          tx,
          sql`delete from workspace_deletion_cleanup_outbox
            where ${scope} and id = any(${ids(input.removed)}::uuid[]) returning id`,
        );
        settled += rows.length;
      }
      if (input.failed.length > 0) {
        const rows = await rawRows<{ id: string }>(
          tx,
          sql`update workspace_deletion_cleanup_outbox cleanup
            set claim_id = null, claim_until = null, updated_at = now(),
              last_error = left(failure.error, 2000),
              next_attempt_at = now() + make_interval(secs => least(${RETRY_MAX_SECONDS},
                ${RETRY_BASE_SECONDS} * power(2, least(greatest(cleanup.attempt_count - 1, 0), 20))))
            from jsonb_to_recordset(${JSON.stringify(input.failed)}::jsonb)
              as failure(id uuid, error text)
            where cleanup.id = failure.id and cleanup.account_id = ${input.accountId}::uuid
              and cleanup.workspace_id = ${input.workspaceId}::uuid
              and cleanup.claim_id = ${input.claimId}::uuid
            returning cleanup.id`,
        );
        settled += rows.length;
      }
      if (input.released.length > 0) {
        const rows = await rawRows<{ id: string }>(
          tx,
          sql`update workspace_deletion_cleanup_outbox
            set claim_id = null, claim_until = null, updated_at = now(), next_attempt_at = now(),
              attempt_count = greatest(attempt_count - 1, 0)
            where ${scope} and id = any(${ids(input.released)}::uuid[]) returning id`,
        );
        settled += rows.length;
      }
      return settled;
    },
    undefined,
    "none",
  );
}
