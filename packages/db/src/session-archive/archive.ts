import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { setDecisionCardsArchivedInTransaction } from "../decision-cards/write";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  withSessionActivityRlsContext,
  withWorkspaceSessionActivityRls,
} from "../database";
import {
  SessionArchiveBlockedError,
  type SessionArchiveBlocker,
  SessionArchiveFinalError,
  type SessionArchiveRequest,
  lockSessionTree,
  nameBlockers,
  readActiveSubChats,
} from "./blockers";
import {
  type SessionArchiveScope,
  type SessionRetention,
  sessionRetentionFromRow,
} from "./lifecycle";

/**
 * A control-worker proof that the session's execution is closed: its content
 * is archived (or being archived) or it is an imported read-only copy. The
 * database refuses every turn, attempt, history and wake write for such a
 * session, so a control activity that failed against it can never succeed by
 * retrying. Read in the session's own worker scope; a hidden or missing row is
 * not read-only (deletion has its own proof), and read errors propagate.
 */
export async function isSessionExecutionReadOnly(
  db: Database,
  scope: SessionArchiveScope,
): Promise<boolean> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) => {
      const [row] = await scoped
        .select({
          contentArchiveState: schema.sessions.contentArchiveState,
          importedArchiveImportId: schema.sessions.importedArchiveImportId,
        })
        .from(schema.sessions)
        .where(
          and(
            eq(schema.sessions.workspaceId, scope.workspaceId),
            eq(schema.sessions.id, scope.sessionId),
          ),
        )
        .limit(1);
      return (
        row !== undefined &&
        (row.contentArchiveState !== null || row.importedArchiveImportId !== null)
      );
    },
  );
}

export type SetSessionKeepLiveResult =
  | { status: "updated"; retention: SessionRetention }
  | { status: "not_found" }
  | { status: "archived" };

/**
 * Set or clear the per-session keep-live exemption. Callers authorize the
 * session first (`session.retention.write`); this is the workspace-scoped write.
 */
export async function setSessionKeepLive(
  db: Database,
  input: { workspaceId: string; sessionId: string; keepLive: boolean },
): Promise<SetSessionKeepLiveResult> {
  return await withWorkspaceSessionActivityRls(
    db,
    input.workspaceId,
    async (scoped) =>
      await scoped.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [row] = await tx
          .select({
            keepLive: schema.sessions.keepLive,
            contentArchiveState: schema.sessions.contentArchiveState,
            contentArchivedAt: schema.sessions.contentArchivedAt,
            archivedAt: schema.sessions.archivedAt,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .for("no key update")
          .limit(1);
        if (!row) return { status: "not_found" as const };
        if (row.contentArchiveState !== null || row.archivedAt !== null)
          return { status: "archived" as const };
        if (row.keepLive !== input.keepLive) {
          await tx
            .update(schema.sessions)
            .set({ keepLive: input.keepLive })
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, input.sessionId),
              ),
            );
        }
        return {
          status: "updated" as const,
          retention: sessionRetentionFromRow({ ...row, keepLive: input.keepLive }),
        };
      }),
  );
}

/**
 * Seconds after Archive during which Undo returns the chat exactly as it was.
 */
export const SESSION_ARCHIVE_UNDO_SECONDS = 10;

/** Undo is accepted a little past the window, for the request's own latency. */
const SESSION_ARCHIVE_UNDO_GRACE_SECONDS = 3;

/**
 * Seconds after Archive when storing may start: only once Undo is no longer
 * accepted, so a late Undo never races the store. session_archive_candidates
 * in migration 1213 uses the same thirteen seconds.
 */
export const SESSION_ARCHIVE_STORE_AFTER_SECONDS =
  SESSION_ARCHIVE_UNDO_SECONDS + SESSION_ARCHIVE_UNDO_GRACE_SECONDS;

/**
 * Seconds a chat's sandbox is kept after the Archive action, so a chat
 * restored within a day still has its files. Well past the Undo window
 * ({@link SESSION_ARCHIVE_STORE_AFTER_SECONDS}), so an Undo never races the
 * sandbox's end. A chat stored by the idle archiver was already unused for
 * weeks and waits no longer.
 */
export const ARCHIVED_CHAT_SANDBOX_KEPT_SECONDS = 24 * 60 * 60;

/**
 * Archive a chat and its sub-chats for everyone: from now on they are listed
 * as archived, and once the undo window has passed and nothing runs in them,
 * the archiver moves their content to long-term storage and they become
 * read-only for good. Refuses with {@link SessionArchiveBlockedError} when
 * something keeps the chat live on purpose. Callers authorize session control
 * first; stopping the chat's running work is theirs too.
 */
export async function requestSessionArchive(
  db: Database,
  scope: SessionArchiveScope & {
    subjectId: string;
    /**
     * Sub-chats in use that the caller saw and chose to archive too. Archive
     * refuses while any sub-chat in use is not listed here.
     */
    confirmActiveSubChats?: readonly string[];
    /**
     * Chats marked keep-live that a person asked to archive anyway. The mark
     * stays until someone turns it off. Archive refuses while any other one
     * is marked.
     */
    confirmKeepLive?: readonly string[];
  },
  now: Date = new Date(),
): Promise<SessionArchiveRequest | null> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      await scoped.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const sessionIds = await lockSessionTree(tx, scope);
        const rows = await tx
          .select({
            id: schema.sessions.id,
            title: schema.sessions.title,
            keepLive: schema.sessions.keepLive,
            imported: schema.sessions.importedArchiveImportId,
            archivedAt: schema.sessions.archivedAt,
            contentArchiveState: schema.sessions.contentArchiveState,
            parentSessionId: schema.sessions.parentSessionId,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              inArray(schema.sessions.id, sessionIds),
            ),
          );
        const root = rows.find((row) => row.id === scope.sessionId);
        // Sub-chats are archived with the chat that started them.
        if (!root || root.parentSessionId !== null) return null;
        if (root.archivedAt !== null || root.contentArchiveState !== null) {
          const archivedAt = root.archivedAt ?? now;
          return {
            sessionIds,
            archivedAt,
            undoUntil: new Date(archivedAt.getTime() + SESSION_ARCHIVE_UNDO_SECONDS * 1_000),
            storeAfter: new Date(
              archivedAt.getTime() + SESSION_ARCHIVE_STORE_AFTER_SECONDS * 1_000,
            ),
            alreadyArchived: true,
          };
        }
        const live = rows.filter((row) => row.contentArchiveState === null);
        const blockers: SessionArchiveBlocker[] = [];
        const confirmedKeepLive = new Set(scope.confirmKeepLive ?? []);
        for (const row of live) {
          if (row.keepLive && !confirmedKeepLive.has(row.id))
            blockers.push({ kind: "keep_live", sessionId: row.id, title: row.title });
          if (row.imported !== null) blockers.push({ kind: "imported", sessionId: row.id });
        }
        const liveIds = live.map((row) => row.id);
        if (liveIds.length > 0) {
          // The archiver's own rule, except one-time automations ("wake me
          // when", run or not), which are retired when the undo window ends
          // (see retireArchivedChatWaits). A private schedule another member
          // owns is not visible here; the archiver then waits for it instead.
          const ids = sql.join(
            liveIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          );
          const bound = await rawRows<{
            session_id: string;
            kind: "scheduled_task" | "site_sign_in";
          }>(
            tx,
            sql`select distinct task.reusable_session_id as session_id, 'scheduled_task' as kind
                from scheduled_tasks task
                left join scheduled_task_event_settings settings on settings.task_id = task.id
                where task.workspace_id = ${scope.workspaceId}::uuid and task.deleted_at is null
                  and task.reusable_session_id in (${ids})
                  and not (task.run_mode = 'existing_session' and (
                    coalesce(settings.once, false)
                    or (settings.task_id is null and task.schedule ->> 'type' = 'once')))
              union
              select distinct maintenance_session_id, 'site_sign_in'
                from site_auth_connections
                where workspace_id = ${scope.workspaceId}::uuid
                  and maintenance_session_id in (${ids})`,
          );
          for (const row of bound) blockers.push({ kind: row.kind, sessionId: row.session_id });
        }
        if (blockers.length === 0) {
          // Sub-chats still in use: stopping them must be a choice the
          // caller made after seeing which they are, not a side effect.
          const confirmed = new Set(scope.confirmActiveSubChats ?? []);
          const active = await readActiveSubChats(tx, {
            workspaceId: scope.workspaceId,
            sessionIds: liveIds.filter((id) => id !== scope.sessionId),
            now,
          });
          // Every one is named again, so one confirmation can cover them all.
          if (active.some((row) => !confirmed.has(row.sessionId))) blockers.push(...active);
        }
        if (blockers.length > 0)
          throw new SessionArchiveBlockedError(await nameBlockers(tx, scope.workspaceId, blockers));
        await tx
          .update(schema.sessions)
          .set({ archivedAt: now, archiveRequestedBy: scope.subjectId })
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              inArray(schema.sessions.id, liveIds),
              isNull(schema.sessions.archivedAt),
            ),
          );
        await setDecisionCardsArchivedInTransaction(tx, {
          workspaceId: scope.workspaceId,
          sessionIds: liveIds,
          archived: true,
        });
        return {
          sessionIds,
          archivedAt: now,
          undoUntil: new Date(now.getTime() + SESSION_ARCHIVE_UNDO_SECONDS * 1_000),
          storeAfter: new Date(now.getTime() + SESSION_ARCHIVE_STORE_AFTER_SECONDS * 1_000),
          alreadyArchived: false,
        };
      }),
  );
}

/**
 * Undo an Archive within its window: the chat and its sub-chats are live and
 * listed again, exactly as before. Throws {@link SessionArchiveFinalError}
 * once the window has passed or storing has begun. Returns false when the
 * chat was not archived (nothing to undo).
 */
export async function undoSessionArchive(
  db: Database,
  scope: SessionArchiveScope,
  now: Date = new Date(),
): Promise<boolean | null> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      await scoped.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const sessionIds = await lockSessionTree(tx, scope);
        const [root] = await tx
          .select({
            archivedAt: schema.sessions.archivedAt,
            contentArchiveState: schema.sessions.contentArchiveState,
          })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              eq(schema.sessions.id, scope.sessionId),
            ),
          )
          .limit(1);
        if (!root) return null;
        if (root.contentArchiveState !== null) throw new SessionArchiveFinalError();
        if (root.archivedAt === null) return false;
        const windowEnds = root.archivedAt.getTime() + SESSION_ARCHIVE_STORE_AFTER_SECONDS * 1_000;
        if (now.getTime() > windowEnds) throw new SessionArchiveFinalError();
        // Only what this Archive marked: a sub-chat stored on its own stays so.
        const restored = await tx
          .update(schema.sessions)
          .set({ archivedAt: null, archiveRequestedBy: null })
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              inArray(schema.sessions.id, sessionIds),
              eq(schema.sessions.archivedAt, root.archivedAt),
              isNull(schema.sessions.contentArchiveState),
            ),
          )
          .returning({ id: schema.sessions.id });
        await setDecisionCardsArchivedInTransaction(tx, {
          workspaceId: scope.workspaceId,
          sessionIds: restored.map((session) => session.id),
          archived: false,
        });
        return true;
      }),
  );
}
