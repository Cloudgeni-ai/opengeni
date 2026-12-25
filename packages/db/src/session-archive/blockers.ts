import { type SessionStatus, sessionActivity } from "@opengeni/contracts";
import {
  PROMPT_PREVIEW_SCAN_MAX_CODE_UNITS,
  deriveSessionDisplayTitle,
} from "@opengeni/contracts/session-titles";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { cardsTurnedOn } from "../decision-cards/read";
import { fromPostgresLosslessText, toPostgresLosslessText } from "../lossless-json";
import * as schema from "../schema";
import { visibleBackgroundCommandAs } from "../session-background-commands/commands";
import { evaluateSessionControls } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";

/**
 * Days a person's own message keeps a sub-chat "in use": a sub-chat someone
 * talks to directly is a chat they rely on (for example a long-running owner
 * an agent started), not a finished worker.
 */
export const SESSION_ARCHIVE_SUB_CHAT_IN_USE_DAYS = 14;

/** Why a sub-chat counts as in use (see {@link SessionArchiveBlocker}). */
export type SessionArchiveActiveReason =
  | "running"
  | "waiting"
  | "goal"
  | "messaged"
  | "paused"
  | "blocked";

/**
 * What keeps a chat live, so Archive refuses. A repeating automation, a site
 * sign-in and an import are on purpose and must be removed first. `keep_live`
 * is a chat marked "Never archive automatically": the mark only stops idle
 * archiving, so a person's Archive takes it once the caller confirms its id;
 * the mark stays. `active_sub_chat` is a sub-chat still in use (running,
 * waiting for input, working on an active goal, holding paused work for
 * Resume, or messaged by a person in the last
 * {@link SESSION_ARCHIVE_SUB_CHAT_IN_USE_DAYS} days): Archive would stop it,
 * so the caller must confirm each one by id. `title` is the name the chat
 * list shows.
 */
export type SessionArchiveBlocker =
  | {
      kind: "scheduled_task" | "site_sign_in" | "imported";
      sessionId: string;
    }
  | { kind: "keep_live"; sessionId: string; title: string | null }
  | {
      kind: "active_sub_chat";
      sessionId: string;
      title: string | null;
      reason: SessionArchiveActiveReason;
    };

export class SessionArchiveBlockedError extends Error {
  readonly code = "session_archive_blocked";
  constructor(readonly blockers: SessionArchiveBlocker[]) {
    super(sessionArchiveBlockedMessage(blockers));
    this.name = "SessionArchiveBlockedError";
  }
}

const ACTIVE_REASON_TEXT: Record<SessionArchiveActiveReason, string> = {
  running: "running",
  waiting: "waiting for input",
  goal: "working on a goal",
  messaged: "messaged by a person recently",
  paused: "paused",
  blocked: "blocked",
};

/** How many chats of one kind the refusal names one by one. */
const CHATS_NAMED = 20;

/** `"Title" (id, why)` for each chat, at most {@link CHATS_NAMED}, then how many more. */
function nameChats(
  blockers: readonly {
    sessionId: string;
    title: string | null;
    reason?: SessionArchiveActiveReason;
  }[],
): string {
  const named = blockers.slice(0, CHATS_NAMED).map((blocker) => {
    const why = blocker.reason ? `, ${ACTIVE_REASON_TEXT[blocker.reason]}` : "";
    return `${blocker.title?.trim() ? `"${blocker.title.trim()}"` : "Untitled chat"} (${blocker.sessionId}${why})`;
  });
  const more = blockers.length > CHATS_NAMED ? `, and ${blockers.length - CHATS_NAMED} more` : "";
  return `${named.join("; ")}${more}`;
}

/** One plain sentence per kind of blocker, saying what to change. */
export function sessionArchiveBlockedMessage(blockers: SessionArchiveBlocker[]): string {
  const active = blockers.filter((blocker) => blocker.kind === "active_sub_chat");
  const kinds = new Set(blockers.map((blocker) => blocker.kind));
  const reasons: string[] = [];
  if (kinds.has("keep_live"))
    reasons.push(
      `"Never archive automatically" is on for ${nameChats(blockers.filter((blocker) => blocker.kind === "keep_live"))}. ` +
        "Archive anyway only if a person asked for these chats to be archived: repeat the request " +
        "with confirmKeepLive listing their ids. Otherwise leave them as they are.",
    );
  if (kinds.has("scheduled_task"))
    reasons.push(
      "A scheduled task runs in this chat. Delete the task or let it start new chats first.",
    );
  if (kinds.has("site_sign_in"))
    reasons.push("A site sign-in keeps itself signed in through this chat. Remove it first.");
  if (kinds.has("imported")) reasons.push("Imported chats are already stored read-only.");
  if (active.length > 0) {
    reasons.push(
      `${active.length} ${active.length === 1 ? "sub-chat is" : "sub-chats are"} still in use: ${nameChats(active)}. ` +
        "Archiving would stop them along with this chat. To archive them too, repeat the request " +
        "with confirmActiveSubChats listing their ids; otherwise leave this chat as it is.",
    );
  }
  return `This chat can't be archived. ${reasons.join(" ")}`;
}

export class SessionArchiveFinalError extends Error {
  readonly code = "session_archive_final";
  constructor() {
    super(
      "This chat is archived and can no longer be restored. Start a new chat to continue its work.",
    );
    this.name = "SessionArchiveFinalError";
  }
}

/**
 * The chat is being moved to long-term storage right now, or the work its
 * Archive stopped is still settling; restoring waits for that.
 */
export class SessionArchiveBusyError extends Error {
  readonly code = "session_archive_busy";
  constructor(
    message = "This chat is being moved to long-term storage right now. Try restoring it again in a minute.",
  ) {
    super(message);
    this.name = "SessionArchiveBusyError";
  }
}

/** A sub-chat is restored with the archived chat that started it. */
export class SessionArchiveRestoreRootError extends Error {
  readonly code = "session_archive_restore_root";
  constructor(readonly rootSessionId: string) {
    super(
      `This chat was archived with the chat that started it. Restore that chat (${rootSessionId}) instead.`,
    );
    this.name = "SessionArchiveRestoreRootError";
  }
}

export type SessionArchiveRequest = {
  /** The chat and every sub-chat it started, all archived together. */
  sessionIds: string[];
  archivedAt: Date;
  /** Undo returns the chat as it was until this moment. */
  undoUntil: Date;
  /** Storing may start at this moment, once Undo is no longer accepted. */
  storeAfter: Date;
  /** The chat was archived already; nothing changed. */
  alreadyArchived: boolean;
};

export async function lockSessionTree(
  tx: Database,
  scope: { workspaceId: string; sessionId: string },
): Promise<string[]> {
  const tree = await rawRows<{ id: string }>(
    tx,
    sql`with recursive tree(id) as (
        select ${scope.sessionId}::uuid
        union
        select child.id from sessions child join tree on child.parent_session_id = tree.id
        where child.workspace_id = ${scope.workspaceId}::uuid
      )
      select id from tree order by id`,
  );
  const sessionIds = tree.map((row) => row.id);
  await lockSessionEventWriteRows(tx, {
    rowProjection: "event",
    workspaceId: scope.workspaceId,
    controlLock: "share",
    sessionIds,
  });
  return sessionIds;
}

/** The blockers with each chat's name as the chat list shows it. */
export async function nameBlockers(
  tx: Database,
  workspaceId: string,
  blockers: readonly SessionArchiveBlocker[],
): Promise<SessionArchiveBlocker[]> {
  const ids = blockers.flatMap((blocker) => ("title" in blocker ? [blocker.sessionId] : []));
  if (ids.length === 0) return [...blockers];
  const rows = await tx
    .select({
      id: schema.sessions.id,
      title: schema.sessions.title,
      titleSource: schema.sessions.titleSource,
      // Only what the derived name reads: the opening message can be large.
      initialMessage: sql<string>`left(${schema.sessions.initialMessage},
        case when ${schema.sessions.initialMessageCodecVersion} = 1
          then ${PROMPT_PREVIEW_SCAN_MAX_CODE_UNITS * toPostgresLosslessText("\0").length}::integer
          else ${PROMPT_PREVIEW_SCAN_MAX_CODE_UNITS}::integer end)`,
      initialMessageCodecVersion: schema.sessions.initialMessageCodecVersion,
    })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.workspaceId, workspaceId), inArray(schema.sessions.id, ids)));
  const names = new Map(
    rows.map((row) => [
      row.id,
      deriveSessionDisplayTitle({
        id: row.id,
        title: row.title,
        titleSource: row.titleSource as "user" | "agent" | null,
        initialMessage: fromPostgresLosslessText(
          row.initialMessage,
          row.initialMessageCodecVersion,
        ),
      }),
    ]),
  );
  return blockers.map((blocker) =>
    "title" in blocker
      ? { ...blocker, title: names.get(blocker.sessionId) ?? blocker.title }
      : blocker,
  );
}

/**
 * The sub-chats among `sessionIds` that are still in use, in a stable order:
 * running or holding running commands, waiting for input or an answer (to a
 * question or a decision card), working on an active goal, or messaged directly
 * by a person recently.
 * A failed sub-chat is not working on its goal: an active goal there reads as
 * paused until a message revives the chat (projectGoalStoppedBySessionFailure).
 * A paused sub-chat (its `sessionActivity` is `paused`) is not running, even
 * with a turn parked for Resume. Its held work (a parked turn, an active goal
 * or a timer wait) still counts, as `paused`, since Archive would drop it;
 * work that was Stopped holds nothing. A person's recent message counts too.
 */
export async function readActiveSubChats(
  tx: Database,
  scope: { workspaceId: string; sessionIds: string[]; now: Date },
): Promise<Extract<SessionArchiveBlocker, { kind: "active_sub_chat" }>[]> {
  if (scope.sessionIds.length === 0) return [];
  const controls = await evaluateSessionControls(tx, scope.workspaceId, scope.sessionIds);
  const ids = sql.join(
    scope.sessionIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const messagedSince = new Date(
    scope.now.getTime() - SESSION_ARCHIVE_SUB_CHAT_IN_USE_DAYS * 24 * 60 * 60 * 1_000,
  );
  const rows = await rawRows<{
    session_id: string;
    title: string | null;
    status: SessionStatus;
    input_wait_until: Date | string | null;
    blocked: boolean;
    messaged: boolean;
    reason: SessionArchiveActiveReason | null;
  }>(
    tx,
    sql`select s.id as session_id, s.title, s.status, s.input_wait_until,
        s.admission_block is not null as blocked,
        -- A prompt a person sent directly (the same predicate as
        -- sessionTurnHumanPromptSql): not an agent, schedule or automation.
        exists (select 1 from session_turns t
          where t.workspace_id = s.workspace_id and t.session_id = s.id
            and t.initiator_kind = 'subject' and t.source in ('user', 'api')
            and t.surface is distinct from 'agent'
            and t.created_at >= ${messagedSince.toISOString()}::timestamptz) as messaged,
        case
          when s.status not in ('idle', 'failed', 'cancelled') or s.active_turn_id is not null
            or exists (select 1 from session_turns t
              where t.workspace_id = s.workspace_id and t.session_id = s.id
                and t.status in ('queued', 'running', 'requires_action', 'recovering', 'waiting_capacity'))
            or exists (select 1 from session_background_commands b
              where b.workspace_id = s.workspace_id and b.session_id = s.id
                and b.state in ('running', 'stopping')
                and ${visibleBackgroundCommandAs("b")})
            then 'running'
          when s.input_wait_until is not null
            or exists (select 1 from session_human_input_requests h
              where h.workspace_id = s.workspace_id and h.session_id = s.id and h.status = 'pending')
            or exists (select 1 from decision_cards d
              join workspaces on workspaces.id = d.workspace_id
              where d.workspace_id = s.workspace_id and d.session_id = s.id
                and d.kind = 'decision' and d.state = 'waiting' and ${cardsTurnedOn})
            then 'waiting'
          when exists (select 1 from session_goals g
              where g.workspace_id = s.workspace_id and g.session_id = s.id and g.status = 'active')
            and s.status <> 'failed'
            then 'goal'
        end as reason
      from sessions s
      where s.workspace_id = ${scope.workspaceId}::uuid and s.id in (${ids})
      order by s.created_at, s.id`,
  );
  return rows.flatMap((row) => {
    const activity = sessionActivity({
      status: row.status,
      effectiveControl: controls.get(row.session_id) ?? null,
      inputWait: row.input_wait_until,
      admissionBlock: row.blocked || null,
    });
    const messaged = row.messaged ? ("messaged" as const) : null;
    // A question or approval reads as waiting, as everywhere else.
    const reason: SessionArchiveActiveReason | null =
      activity === "paused"
        ? row.reason !== null
          ? "paused"
          : messaged
        : activity === "waiting" && row.status === "requires_action"
          ? row.blocked
            ? "blocked"
            : "waiting"
          : (row.reason ?? messaged);
    return reason === null
      ? []
      : [{ kind: "active_sub_chat" as const, sessionId: row.session_id, title: row.title, reason }];
  });
}
