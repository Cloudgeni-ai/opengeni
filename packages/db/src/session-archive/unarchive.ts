import { SESSION_ARCHIVE_STOP_REASON } from "@opengeni/contracts";
import { type SQL, and, eq, inArray, isNull, sql } from "drizzle-orm";
import { setDecisionCardsArchivedInTransaction } from "../decision-cards/write";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  withSessionActivityRlsContext,
  withWorkspaceSessionActivityRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { undoSessionArchive } from "./archive";
import {
  SessionArchiveBusyError,
  SessionArchiveFinalError,
  SessionArchiveRestoreRootError,
  lockSessionTree,
} from "./blockers";
import type { SessionArchiveScope } from "./lifecycle";

export type SessionUnarchiveResult = {
  /**
   * `undone`: within the undo window, exactly as before the Archive.
   * `restored`: nothing was stored yet, and the chats are live again.
   * `restoring`: some chats were in long-term storage; their content is put
   * back by {@link restoreArchivedSessionContent} (the others are live
   * already). `not_archived`: nothing to do.
   */
  outcome: "not_archived" | "undone" | "restored" | "restoring";
  /** The stored chats whose content is being restored. */
  restoringSessionIds: string[];
};

/**
 * Bring an archived chat back, at any time: within the undo window this is
 * the exact undo; after it, the chat and the sub-chats archived with it are
 * live again, and those already in long-term storage are queued for their
 * content to be restored from the stored bundle. Throws
 * {@link SessionArchiveBusyError} while one of them is being stored, and
 * {@link SessionArchiveRestoreRootError} for a sub-chat of an archived chat.
 * Callers authorize session control first and start the restore.
 */
export async function unarchiveSession(
  db: Database,
  scope: SessionArchiveScope,
  now: Date = new Date(),
): Promise<SessionUnarchiveResult | null> {
  try {
    const undone = await undoSessionArchive(db, scope, now);
    if (undone === null) return null;
    if (undone) return { outcome: "undone", restoringSessionIds: [] };
  } catch (error) {
    if (!(error instanceof SessionArchiveFinalError)) throw error;
  }
  return await withSessionActivityRlsContext(
    db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    async (scoped) =>
      await scoped.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const sessionIds = await lockSessionTree(tx, scope);
        // Row locks too: the archiver's begin step locks the row before it
        // rechecks, so a chat is never stored and restored at once.
        const rows = await rawRows<{
          id: string;
          parent_session_id: string | null;
          root_session_id: string;
          archived: boolean;
          archived_with_root: boolean;
          content_archive_state: "archiving" | "archived" | null;
          stop_settling: boolean;
        }>(
          tx,
          sql`select s.id, s.parent_session_id, s.root_session_id,
              (s.archived_at is not null or s.content_archive_state is not null) as archived,
              s.archived_at is not null and s.archived_at = (
                select r.archived_at from sessions r
                where r.workspace_id = s.workspace_id and r.id = ${scope.sessionId}::uuid
              ) as archived_with_root,
              s.content_archive_state,
              s.status = 'cancelled' and s.active_turn_id is not null
                and s.direct_control_reason = ${SESSION_ARCHIVE_STOP_REASON} as stop_settling
            from sessions s
            where s.workspace_id = ${scope.workspaceId}::uuid
              and s.id in (${sql.join(
                sessionIds.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})
            order by s.id
            for no key update of s`,
        );
        const root = rows.find((row) => row.id === scope.sessionId);
        if (!root) return null;
        if (root.parent_session_id !== null) {
          const [top] = await rawRows<{ archived: boolean }>(
            tx,
            sql`select (archived_at is not null or content_archive_state is not null) as archived
              from sessions
              where workspace_id = ${scope.workspaceId}::uuid and id = ${root.root_session_id}::uuid`,
          );
          if (top?.archived) throw new SessionArchiveRestoreRootError(root.root_session_id);
        }
        if (!root.archived) return { outcome: "not_archived" as const, restoringSessionIds: [] };
        // The chat, and the sub-chats this same Archive took: a sub-chat
        // stored on its own earlier stays stored.
        const targets = rows.filter((row) => row.id === root.id || row.archived_with_root);
        if (targets.some((row) => row.content_archive_state === "archiving")) {
          throw new SessionArchiveBusyError();
        }
        // The work the Archive stopped is still settling: restoring now would
        // leave that chat cancelled. It settles within moments.
        if (targets.some((row) => row.stop_settling)) {
          throw new SessionArchiveBusyError(
            "This chat's work is still stopping. Try restoring it again in a moment.",
          );
        }
        const live = targets.filter((row) => row.content_archive_state === null).map((r) => r.id);
        const stored = targets
          .filter((row) => row.content_archive_state === "archived")
          .map((row) => row.id);
        if (live.length > 0) {
          await tx
            .update(schema.sessions)
            // Past Undo, the Archive has ended the chat's keep-live mark.
            .set({ archivedAt: null, archiveRequestedBy: null, keepLive: false })
            .where(
              and(
                eq(schema.sessions.workspaceId, scope.workspaceId),
                inArray(schema.sessions.id, live),
                isNull(schema.sessions.contentArchiveState),
              ),
            );
          await setDecisionCardsArchivedInTransaction(tx, {
            workspaceId: scope.workspaceId,
            sessionIds: live,
            archived: false,
          });
        }
        if (stored.length > 0) {
          await tx
            .update(schema.sessions)
            .set({ contentRestoreRequestedAt: now })
            .where(
              and(
                eq(schema.sessions.workspaceId, scope.workspaceId),
                inArray(schema.sessions.id, stored),
                eq(schema.sessions.contentArchiveState, "archived"),
              ),
            );
        }
        return {
          outcome: stored.length > 0 ? ("restoring" as const) : ("restored" as const),
          restoringSessionIds: stored,
        };
      }),
  );
}

/**
 * The chats in this chat's tree (itself included) that its Archive stopped
 * and that are live again. Archiving stops running work the way Cancel does,
 * with the archive as the reason: the chat and its sub-chats become
 * `cancelled`. Such a chat is cancelled only because it was archived, which
 * its last status change records. A chat still archived, or cancelled for
 * any other reason, is not one of them.
 */
function archiveStoppedSessionsSql(scope: SessionArchiveScope, onlyIds?: readonly string[]): SQL {
  return sql`with recursive tree(id) as (
      select id from sessions
      where workspace_id = ${scope.workspaceId}::uuid and id = ${scope.sessionId}::uuid
      union
      select child.id from sessions child join tree on child.parent_session_id = tree.id
      where child.workspace_id = ${scope.workspaceId}::uuid
    )
    select s.id, s.active_turn_id is not null as settling
    from sessions s join tree on tree.id = s.id
    where s.workspace_id = ${scope.workspaceId}::uuid
      and s.status = 'cancelled'
      and s.archived_at is null and s.content_archive_state is null
      and s.direct_control_reason = ${SESSION_ARCHIVE_STOP_REASON}
      ${
        onlyIds
          ? sql`and s.id in (${sql.join(
              onlyIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`
          : sql``
      }
      and (
        select e.payload ->> 'reason' from session_events e
        where e.workspace_id = s.workspace_id and e.session_id = s.id
          and e.type = 'session.status.changed'
        order by e.sequence desc
        limit 1
      ) = ${SESSION_ARCHIVE_STOP_REASON}
    order by s.id`;
}

/**
 * Put the chats an Archive stopped back to idle once they are live again
 * (restored, or the Archive undone after it stopped them), so they take new
 * messages: each records an `idle` status change. The turn the Archive cut
 * off stays as it ended, which reads as interrupted. A chat whose stopped
 * turn is still settling is left for a later call and counted in `settling`.
 * The pause the Archive left is lifted separately, by a Resume (see
 * {@link listArchivePausedSessions}). Repeating a call changes nothing.
 */
export async function reopenArchiveStoppedSessions(
  db: Database,
  scope: SessionArchiveScope,
): Promise<{ reopened: Array<{ sessionId: string; eventIds: string[] }>; settling: number }> {
  return await withWorkspaceSessionActivityRls(db, scope.workspaceId, async (scoped) =>
    (scoped as unknown as Database).transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      const found = await rawRows<{ id: string; settling: boolean }>(
        tx,
        archiveStoppedSessionsSql(scope),
      );
      const ready = found.filter((row) => !row.settling).map((row) => row.id);
      const settling = found.length - ready.length;
      if (ready.length === 0) return { reopened: [], settling };
      const locks = await lockSessionEventWriteRows(tx, {
        rowProjection: "event",
        workspaceId: scope.workspaceId,
        controlLock: "none",
        sessionIds: ready,
      });
      // Checked again under the lock: only what is still true is changed.
      const confirmed = new Set(
        (
          await rawRows<{ id: string; settling: boolean }>(
            tx,
            archiveStoppedSessionsSql(scope, ready),
          )
        )
          .filter((row) => !row.settling)
          .map((row) => row.id),
      );
      const now = new Date();
      const reopened: Array<{ sessionId: string; eventIds: string[] }> = [];
      for (const session of locks.sessions) {
        if (!confirmed.has(session.id)) continue;
        const sequence = session.lastSequence + 1;
        const inserted = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              withBoundSessionEventPayloads([
                {
                  accountId: session.accountId,
                  workspaceId: scope.workspaceId,
                  sessionId: session.id,
                  sequence,
                  type: "session.status.changed",
                  payload: { status: "idle", reason: "restored" },
                  occurredAt: now,
                },
              ]),
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning({ id: schema.sessionEvents.id });
        await tx
          .update(schema.sessions)
          .set({ status: "idle", updatedAt: now })
          .where(
            and(
              eq(schema.sessions.workspaceId, scope.workspaceId),
              eq(schema.sessions.id, session.id),
            ),
          );
        reopened.push({ sessionId: session.id, eventIds: inserted.map((row) => row.id) });
      }
      return { reopened, settling };
    }),
  );
}

/**
 * The chats in this chat's tree still paused by an Archive although they are
 * live and no longer cancelled, topmost first: a Resume of each one (which
 * also lifts the pause below it) lets them run again. `pauseRevision` names
 * the pause, so a repeated Resume of the same one is recognised.
 */
export async function listArchivePausedSessions(
  db: Database,
  scope: SessionArchiveScope,
): Promise<Array<{ sessionId: string; pauseRevision: number }>> {
  const rows = await withWorkspaceSessionActivityRls(db, scope.workspaceId, async (scoped) =>
    rawRows<{ id: string; direct_pause_revision: string | number }>(
      scoped as unknown as Database,
      sql`with recursive tree(id) as (
          select id from sessions
          where workspace_id = ${scope.workspaceId}::uuid and id = ${scope.sessionId}::uuid
          union
          select child.id from sessions child join tree on child.parent_session_id = tree.id
          where child.workspace_id = ${scope.workspaceId}::uuid
        ),
        paused as (
          select s.id, s.parent_session_id, s.direct_pause_revision
          from sessions s join tree on tree.id = s.id
          where s.workspace_id = ${scope.workspaceId}::uuid
            and s.direct_control_state = 'paused'
            and s.direct_pause_revision is not null
            and s.direct_control_reason = ${SESSION_ARCHIVE_STOP_REASON}
            and s.status <> 'cancelled'
            and s.archived_at is null and s.content_archive_state is null
        )
        select p.id, p.direct_pause_revision from paused p
        where p.parent_session_id is null
          or p.parent_session_id not in (select id from paused)
        order by p.id`,
    ),
  );
  return rows.map((row) => ({
    sessionId: row.id,
    pauseRevision: Number(row.direct_pause_revision),
  }));
}
