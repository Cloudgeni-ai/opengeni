import { and, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withSessionActivityRlsContext } from "../database";
import { lockSessionEventWriteRows } from "../session-control/write-lock";

/**
 * Idle-session archive (see docs/session-storage-lifecycle.md).
 *
 * Lifecycle on the session row: live -> archiving -> archived. `archiving` is
 * entered under the session's write lock after re-checking eligibility; from
 * that moment the database refuses new turns, history and machine inputs, so a
 * message cannot race the archive. The worker exports the session to a bundle,
 * uploads and verifies it, records the manifest (`archived`), and only then
 * purges the bulky tables. Turns, attempts, goals and readable timeline events
 * stay, so readers and durable references are unchanged.
 */

export const SESSION_ARCHIVE_FORMAT = "opengeni.session-archive" as const;

export const SESSION_ARCHIVE_FORMAT_VERSION = 1 as const;

export type SessionArchiveScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
};

export type SessionArchiveObject = { key: string; bytes: number; sha256: string };

/**
 * Fresh object keys for one archive write. Every write uses a new archive id,
 * so a published key is never overwritten; the secret history scrub writes
 * its rewritten objects under new keys the same way.
 */
export function sessionArchiveObjectKeys(scope: SessionArchiveScope, archiveId: string) {
  const prefix = `session-archives/${scope.workspaceId}/${scope.sessionId}/${archiveId}`;
  return {
    bundle: `${prefix}/bundle.jsonl.zst`,
    transcript: `${prefix}/transcript.jsonl.zst`,
  };
}

export type SessionArchiveManifest = {
  format: typeof SESSION_ARCHIVE_FORMAT;
  version: typeof SESSION_ARCHIVE_FORMAT_VERSION;
  /** Every object this archive owns; deleted with the session. */
  objectKeys: string[];
  bundle: SessionArchiveObject;
  transcript: SessionArchiveObject & { events: number };
  /** Bundle digest, duplicated at top level for database invariants. */
  sha256: string;
  rowCounts: Record<string, number>;
  createdAt: string;
};

export type SessionRetention = {
  keepLive: boolean;
  archive: {
    state: "archiving" | "archived";
    archivedAt: string | null;
    /** Someone asked to restore it; its content is being put back. */
    restoring?: true | undefined;
  } | null;
};

export function sessionRetentionFromRow(row: {
  keepLive: boolean;
  contentArchiveState: string | null;
  contentArchivedAt: Date | null;
  contentRestoreRequestedAt?: Date | null;
}): SessionRetention {
  return {
    keepLive: row.keepLive,
    archive:
      row.contentArchiveState === "archiving" || row.contentArchiveState === "archived"
        ? {
            state: row.contentArchiveState,
            archivedAt: row.contentArchivedAt?.toISOString() ?? null,
            ...(row.contentArchiveState === "archived" && row.contentRestoreRequestedAt
              ? { restoring: true as const }
              : {}),
          }
        : null,
  };
}

/**
 * How long a chat may be idle before it is archived. Each chat follows its own
 * workspace's `sessionArchiveIdleDays`; `idleSeconds` is the deployment's
 * standard for workspaces without one, and `maxIdleSeconds` the longest time
 * the deployment allows now, whatever is stored (never below the standard).
 */
export type SessionArchiveIdlePolicy = { idleSeconds: number; maxIdleSeconds: number };

/** Tell session_archive_candidates the deployment's maximum, for this transaction. */
async function setSessionArchiveMaximum(tx: Database, input: SessionArchiveIdlePolicy) {
  const seconds = Math.floor(Math.max(input.maxIdleSeconds, input.idleSeconds));
  await tx.execute(
    sql`select set_config('opengeni.session_archive_max_idle_seconds', ${String(seconds)}, true)`,
  );
}

export async function listSessionArchiveCandidates(
  db: Database,
  input: SessionArchiveIdlePolicy & { limit: number },
): Promise<SessionArchiveScope[]> {
  const rows = await db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Database;
    await setSessionArchiveMaximum(tx, input);
    return await rawRows<{ account_id: string; workspace_id: string; session_id: string }>(
      tx,
      sql`select account_id, workspace_id, session_id
        from opengeni_private.session_archive_candidates(${Math.floor(input.idleSeconds)}, ${input.limit})`,
    );
  });
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
  }));
}

/**
 * `restoring`: a stored chat whose restore was requested a while ago and is
 * not done yet (its workflow may have been lost); the pass finishes it.
 */
export type UnfinishedSessionArchive = SessionArchiveScope & {
  state: "archiving" | "archived" | "restoring";
};

export async function listUnfinishedSessionArchives(
  db: Database,
  input: { staleSeconds: number; limit: number },
): Promise<UnfinishedSessionArchive[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    session_id: string;
    state: "archiving" | "archived" | "restoring";
  }>(
    db,
    sql`select account_id, workspace_id, session_id, state
      from opengeni_private.session_archive_unfinished(${Math.floor(input.staleSeconds)}, ${input.limit})`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    state: row.state,
  }));
}

/**
 * Enter `archiving` if the session is still eligible under its write lock.
 * Returns false (and changes nothing) when it became active or ineligible.
 */
export async function beginSessionArchive(
  db: Database,
  scope: SessionArchiveScope,
  input: SessionArchiveIdlePolicy & { objectKeys: string[] },
): Promise<boolean> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      await scoped.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockSessionEventWriteRows(tx, {
          rowProjection: "event",
          workspaceId: scope.workspaceId,
          controlLock: "share",
          sessionIds: [scope.sessionId],
        });
        // Locked before the recheck, so a restore or unarchive of this chat
        // either commits first (and the recheck sees it) or waits for us.
        await rawRows(
          tx,
          sql`select id from sessions
            where workspace_id = ${scope.workspaceId}::uuid and id = ${scope.sessionId}::uuid
            for no key update`,
        );
        await setSessionArchiveMaximum(tx, input);
        const eligible = await rawRows<{ session_id: string }>(
          tx,
          sql`select session_id from opengeni_private.session_archive_candidates(
            ${Math.floor(input.idleSeconds)}, 1, ${scope.sessionId}::uuid)`,
        );
        if (eligible.length !== 1) return false;
        // A wake still waiting to reach the chat's workflow (for example the
        // one cancelling its work) must be delivered first: once archiving
        // starts, the outbox row can no longer be updated, and the dispatcher
        // claims rows in batches, so one such row would hold back every wake.
        const [pendingWake] = await rawRows<{ pending: boolean }>(
          tx,
          sql`select exists (
            select 1 from ${schema.sessionWorkflowWakeOutbox}
            where workspace_id = ${scope.workspaceId}::uuid
              and session_id = ${scope.sessionId}::uuid
              and wake_revision > delivered_revision
          ) as pending`,
        );
        if (pendingWake?.pending) return false;
        const updated = await tx
          .update(schema.sessions)
          .set({
            contentArchiveState: "archiving",
            contentArchiveStartedAt: new Date(),
            // A restore marker only matters while the chat is live.
            contentRestoreRequestedAt: null,
            // Set here only on a chat a person archived: past Undo, their
            // Archive ends the mark, so a restored chat starts without it.
            keepLive: false,
            contentArchive: {
              format: SESSION_ARCHIVE_FORMAT,
              version: SESSION_ARCHIVE_FORMAT_VERSION,
              objectKeys: input.objectKeys,
            },
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              eq(schema.sessions.id, scope.sessionId),
              isNull(schema.sessions.contentArchiveState),
            ),
          )
          .returning({ id: schema.sessions.id });
        return updated.length === 1;
      }),
  );
}

/** The row still belongs to the archive attempt that planned these objects. */
function plannedByThisAttempt(objectKeys: string[]) {
  return sql`${schema.sessions.contentArchive}->'objectKeys' = ${JSON.stringify(objectKeys)}::text::jsonb`;
}

/**
 * Record a finished archive. False when this attempt no longer owns the
 * session, for example because it stalled, was abandoned and a newer attempt
 * is writing its own objects.
 */
export async function completeSessionArchive(
  db: Database,
  scope: SessionArchiveScope,
  manifest: SessionArchiveManifest,
): Promise<boolean> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) => {
      const updated = await scoped
        .update(schema.sessions)
        .set({
          contentArchiveState: "archived",
          contentArchivedAt: new Date(),
          contentArchive: manifest as unknown as Record<string, unknown>,
          // The idle archiver archives a chat for everyone as it stores it.
          archivedAt: sql`coalesce(${schema.sessions.archivedAt}, now())`,
        })
        .where(
          and(
            eq(schema.sessions.workspaceId, scope.workspaceId),
            eq(schema.sessions.id, scope.sessionId),
            eq(schema.sessions.contentArchiveState, "archiving"),
            plannedByThisAttempt(manifest.objectKeys),
          ),
        )
        .returning({ id: schema.sessions.id });
      return updated.length === 1;
    },
  );
}

async function abandonContentArchive(db: Database, scope: SessionArchiveScope): Promise<boolean> {
  const [row] = await rawRows<{ abandoned: boolean }>(
    db,
    sql`select opengeni_private.abandon_session_content_archive(
      ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid) as abandoned`,
  );
  return row?.abandoned === true;
}

/** Abandon an unfinished archive; its planned objects are queued for deletion. */
export async function abandonSessionArchive(
  db: Database,
  scope: SessionArchiveScope,
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) => await abandonContentArchive(scoped, scope),
  );
}

/**
 * Abandon the archive attempt that planned `objectKeys`. Changes nothing when
 * the session has moved on to another attempt, which stays valid.
 */
export async function abandonSessionArchiveAttempt(
  db: Database,
  scope: SessionArchiveScope,
  objectKeys: string[],
): Promise<boolean> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      await scoped.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockSessionEventWriteRows(tx, {
          rowProjection: "event",
          workspaceId: scope.workspaceId,
          controlLock: "share",
          sessionIds: [scope.sessionId],
        });
        const own = await tx
          .select({ id: schema.sessions.id })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              eq(schema.sessions.id, scope.sessionId),
              eq(schema.sessions.contentArchiveState, "archiving"),
              plannedByThisAttempt(objectKeys),
            ),
          );
        return own.length === 1 && (await abandonContentArchive(tx, scope));
      }),
  );
}

export type SessionArchiveObjectDeletion = {
  objectKey: string;
  workspaceId: string;
  sessionId: string;
};

export async function claimSessionArchiveObjectDeletions(
  db: Database,
  input: { claimTimeoutSeconds: number; limit: number },
): Promise<SessionArchiveObjectDeletion[]> {
  const rows = await rawRows<{ object_key: string; workspace_id: string; session_id: string }>(
    db,
    sql`select object_key, workspace_id, session_id
      from opengeni_private.claim_session_archive_object_deletions(
        ${input.claimTimeoutSeconds}, ${input.limit})`,
  );
  return rows.map((row) => ({
    objectKey: row.object_key,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
  }));
}

export async function completeSessionArchiveObjectDeletion(
  db: Database,
  objectKey: string,
): Promise<boolean> {
  const [row] = await rawRows<{ completed: boolean }>(
    db,
    sql`select opengeni_private.complete_session_archive_object_deletion(${objectKey}) as completed`,
  );
  return row?.completed === true;
}
