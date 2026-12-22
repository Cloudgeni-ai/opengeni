import { and, eq, getTableColumns, inArray } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import { lockSiteRuntimeAdmission } from "../site-runtime-admission";
import { anyOf } from "../sql-arrays";
import { SessionControlInvariantError } from "./errors";
import type { WorkspaceControlLockMode, WorkspaceControlRow } from "./types";
import { lockWorkspaceInferenceControl } from "./workspace-lock";

export type SessionEventWriteLockInput = {
  workspaceId: string;
  /**
   * Control-aware writes take this lock first. Callers that already hold the
   * workspace control row (for example a Pause mutation under FOR UPDATE) say
   * `already_locked`; ordinary audit/title appends explicitly use `none`.
   */
  controlLock: WorkspaceControlLockMode | "already_locked" | "none";
  /** Used only when a staged caller already established the workspace prefix. */
  workspaceLock?: "key_share" | "already_locked";
  /**
   * Semantic writers retain FOR NO KEY UPDATE. Cursor-authoritative raw-only
   * appends need only the FK-compatible identity hold; KEY SHARE is compatible
   * with semantic NO KEY UPDATE and therefore removes the wide session row as
   * their serialization mutex without inverting the rolling lock order.
   *
   * `share` is the read-only admission fence for transactions that write no
   * session event and no session, cursor, turn or attempt row (Codemode
   * submit, claim and execution start). It takes the session, exact turn and
   * exact attempt FOR SHARE and leaves the event cursor unlocked: every
   * semantic writer of those rows still waits for the admission, but
   * concurrent admissions of one session no longer queue behind each other on
   * the session row and the cursor.
   */
  sessionLock?: "no_key_update" | "key_share" | "share";
  sessionIds?: string[];
  turnIds?: string[];
  attemptIds?: string[];
};

/**
 * A session row with its event cursor's `last_sequence`, the only sequence
 * authority: the next event of the session is `lastSequence + 1`. The wide
 * `sessions.last_sequence` column is a compatibility projection: the event
 * cursor trigger advances it for semantic events only, raw appends leave it
 * behind, and no allocator of this release reads it.
 */
export type SequencedSessionRow<Row = typeof schema.sessions.$inferSelect> = Row & {
  lastSequence: number;
};

/**
 * Read session rows with their event cursor's sequence. Inside a transaction
 * that holds the cursor lock (every event writer does), the sequence is exact;
 * use it to re-read a session after appending events to it.
 */
export async function selectSequencedSessionRows(
  db: Pick<Database, "select">,
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<SequencedSessionRow[]> {
  if (sessionIds.length === 0) return [];
  return await db
    .select({
      ...getTableColumns(schema.sessions),
      lastSequence: schema.sessionEventCursors.lastSequence,
    })
    .from(schema.sessions)
    .innerJoin(
      schema.sessionEventCursors,
      and(
        eq(schema.sessionEventCursors.workspaceId, schema.sessions.workspaceId),
        eq(schema.sessionEventCursors.sessionId, schema.sessions.id),
      ),
    )
    .where(
      and(
        eq(schema.sessions.workspaceId, workspaceId),
        anyOf(schema.sessions.id, [...new Set(sessionIds)]),
      ),
    )
    .orderBy(schema.sessions.id);
}

export type SessionEventWriteLocks = {
  control: WorkspaceControlRow | null;
  workspace: typeof schema.workspaces.$inferSelect | null;
  sessions: Array<SequencedSessionRow>;
  cursors: Array<typeof schema.sessionEventCursors.$inferSelect>;
  turns: Array<typeof schema.sessionTurns.$inferSelect>;
  attempts: Array<typeof schema.sessionTurnAttempts.$inferSelect>;
};

type SessionEventWriteProjectionInput = SessionEventWriteLockInput & {
  /** Event-only appenders need identity, ownership and projection fields, not frozen inputs. */
  rowProjection?: "full" | "event";
  /**
   * Also read whether this exact attempt has an open (pending, delivered or
   * acknowledged) interruption, after every row lock is requested. It is sent
   * with the last lock statements instead of waiting a round trip after them.
   */
  pendingInterruptionProbe?: { sessionId: string; attemptId: string };
};

const eventWorkspaceColumns = {
  id: schema.workspaces.id,
  accountId: schema.workspaces.accountId,
};

const eventSessionColumns = {
  id: schema.sessions.id,
  accountId: schema.sessions.accountId,
  workspaceId: schema.sessions.workspaceId,
  activeTurnId: schema.sessions.activeTurnId,
  authorityEpoch: schema.sessions.authorityEpoch,
  executionAuthorityEpoch: schema.sessions.executionAuthorityEpoch,
  visibility: schema.sessions.visibility,
  ownerOrganizationMembershipId: schema.sessions.ownerOrganizationMembershipId,
  parentSessionId: schema.sessions.parentSessionId,
  directControlState: schema.sessions.directControlState,
  directPauseRevision: schema.sessions.directPauseRevision,
  subtreeRunOverrideRevision: schema.sessions.subtreeRunOverrideRevision,
  controlVersion: schema.sessions.controlVersion,
};

const eventTurnColumns = {
  id: schema.sessionTurns.id,
  accountId: schema.sessionTurns.accountId,
  workspaceId: schema.sessionTurns.workspaceId,
  sessionId: schema.sessionTurns.sessionId,
  executionGeneration: schema.sessionTurns.executionGeneration,
  activeAttemptId: schema.sessionTurns.activeAttemptId,
  status: schema.sessionTurns.status,
  metadata: schema.sessionTurns.metadata,
  createdAt: schema.sessionTurns.createdAt,
  version: schema.sessionTurns.version,
};

const eventAttemptColumns = {
  id: schema.sessionTurnAttempts.id,
  accountId: schema.sessionTurnAttempts.accountId,
  workspaceId: schema.sessionTurnAttempts.workspaceId,
  sessionId: schema.sessionTurnAttempts.sessionId,
  turnId: schema.sessionTurnAttempts.turnId,
  executionGeneration: schema.sessionTurnAttempts.executionGeneration,
  state: schema.sessionTurnAttempts.state,
  authorityEpoch: schema.sessionTurnAttempts.authorityEpoch,
  authorityVisibility: schema.sessionTurnAttempts.authorityVisibility,
  authorityOwnerOrganizationMembershipId:
    schema.sessionTurnAttempts.authorityOwnerOrganizationMembershipId,
};

export type SessionEventWriteFenceLocks = {
  control: WorkspaceControlRow | null;
  workspace: Pick<typeof schema.workspaces.$inferSelect, keyof typeof eventWorkspaceColumns> | null;
  sessions: Array<
    SequencedSessionRow<Pick<typeof schema.sessions.$inferSelect, keyof typeof eventSessionColumns>>
  >;
  cursors: SessionEventWriteLocks["cursors"];
  turns: Array<Pick<typeof schema.sessionTurns.$inferSelect, keyof typeof eventTurnColumns>>;
  attempts: Array<
    Pick<typeof schema.sessionTurnAttempts.$inferSelect, keyof typeof eventAttemptColumns>
  >;
  /** Set only for `pendingInterruptionProbe`: the open interruption's id, or null. */
  pendingInterruptionId?: string | null;
};

/**
 * The read-only admission form (`sessionLock: "share"`) reads no event cursor,
 * so its session rows carry no sequence: it allocates none.
 */
export type SessionEventWriteAdmissionLocks = Omit<SessionEventWriteLocks, "sessions"> & {
  sessions: Array<typeof schema.sessions.$inferSelect>;
  pendingInterruptionId?: string | null;
};

/**
 * Establish the one canonical lock prefix for every `session_events` writer:
 *
 *   workspace-control advisory lock + workspace_inference_controls row
 *     (when control-aware; see `lockWorkspaceInferenceControl`)
 *     -> actual workspaces row FOR KEY SHARE
 *     -> session rows FOR NO KEY UPDATE (semantic) or KEY SHARE (raw), UUID ordered
 *     -> session event cursor rows FOR UPDATE, UUID ordered
 *     -> exact turn rows FOR UPDATE, UUID ordered
 *     -> exact attempt rows FOR UPDATE, UUID ordered
 *
 * Control-aware writers that do not mutate the control row take it `share`;
 * only genuine control mutations (Pause/Resume/Cancel, workspace control,
 * auto-resume, settings narrowing, quiescent tree deletion) take `update`.
 * Prompt admission declares whether it may resume a paused branch through
 * `lockWorkspaceInferenceControlForAdmission`.
 *
 * `FOR KEY SHARE` is deliberate. Event inserts need the workspace key to remain
 * stable for their FK, but they do not mutate the workspace. The old generic
 * `FOR UPDATE` lock serialized unrelated sessions and inverted the activity
 * path's session -> implicit workspace-FK edge.
 *
 * `FOR NO KEY UPDATE` is equally deliberate for semantic session writers.
 * Cursor-authoritative raw-only writers use `FOR KEY SHARE`: it preserves the
 * session identity against deletion while remaining compatible with semantic
 * `FOR NO KEY UPDATE`. Keeping this rolling session-before-cursor order avoids
 * an inversion with old binaries and quiescent cascade deletion; the compact
 * cursor row, not the wide session row, is the raw ordering mutex.
 *
 * Complex lifecycle transactions may acquire allocator/control locks before
 * this helper and may discover exact turn IDs only after locking the session.
 * They use the explicit `already_locked` stages, while retaining the same
 * monotonic table order. New event writers should prefer one complete call.
 *
 * Retained-screenshot and generated-image prepare are not event writers, but
 * their INSERTs KEY SHARE the turn and attempt through FKs. They take this prefix
 * first: PostgreSQL fires those FK checks in catalog name/OID order, which can
 * be attempt-then-turn and otherwise deadlocks against this helper.
 */
export function lockSessionEventWriteRows(
  db: Database,
  input: SessionEventWriteProjectionInput & { sessionLock: "share"; rowProjection: "full" },
): Promise<SessionEventWriteAdmissionLocks>;

export function lockSessionEventWriteRows(
  db: Database,
  input: SessionEventWriteLockInput & { rowProjection: "event" },
): Promise<SessionEventWriteFenceLocks>;

export function lockSessionEventWriteRows(
  db: Database,
  input: SessionEventWriteLockInput & { rowProjection?: "full" },
): Promise<SessionEventWriteLocks>;

export function lockSessionEventWriteRows(
  db: Database,
  input: SessionEventWriteProjectionInput,
): Promise<SessionEventWriteFenceLocks>;

export async function lockSessionEventWriteRows(
  db: Database,
  input: SessionEventWriteProjectionInput,
): Promise<SessionEventWriteFenceLocks | SessionEventWriteAdmissionLocks> {
  await lockSiteRuntimeAdmission(db, input.workspaceId, input.sessionIds ?? []);
  const controlLock = input.controlLock;
  const control =
    controlLock === "share" || controlLock === "update"
      ? await lockWorkspaceInferenceControl(db, input.workspaceId, controlLock)
      : null;

  const eventOnly = input.rowProjection === "event";
  const sessionColumns = eventOnly ? eventSessionColumns : getTableColumns(schema.sessions);
  const sessionIds = [...new Set(input.sessionIds ?? [])].sort();
  const sessionLock = input.sessionLock ?? "no_key_update";
  // Submit in canonical lock order on the transaction-pinned connection. The
  // server still executes separate statements with fresh READ COMMITTED
  // snapshots; only the client waits overlap. Cursor-dependent work stays below.
  const [workspaces, lockedSessions] = await Promise.all([
    (input.workspaceLock ?? "key_share") === "key_share"
      ? db
          .select(eventOnly ? eventWorkspaceColumns : getTableColumns(schema.workspaces))
          .from(schema.workspaces)
          .where(eq(schema.workspaces.id, input.workspaceId))
          .for("key share")
          .limit(1)
      : [],
    sessionIds.length > 0
      ? db
          .select(sessionColumns)
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              anyOf(schema.sessions.id, sessionIds),
            ),
          )
          .orderBy(schema.sessions.id)
          .for(
            sessionLock === "key_share"
              ? "key share"
              : sessionLock === "share"
                ? "share"
                : "no key update",
          )
      : [],
  ]);
  const workspace = workspaces[0] ?? null;
  let sessions = lockedSessions;

  const turnIds = [...new Set(input.turnIds ?? [])].sort();
  const attemptIds = [...new Set(input.attemptIds ?? [])].sort();
  const turnAttemptLock = sessionLock === "share" ? "share" : "update";
  const lockTurns = () =>
    turnIds.length > 0
      ? db
          .select(eventOnly ? eventTurnColumns : getTableColumns(schema.sessionTurns))
          .from(schema.sessionTurns)
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              anyOf(schema.sessionTurns.id, turnIds),
            ),
          )
          .orderBy(schema.sessionTurns.id)
          .for(turnAttemptLock)
      : [];
  const lockAttempts = () =>
    attemptIds.length > 0
      ? db
          .select(eventOnly ? eventAttemptColumns : getTableColumns(schema.sessionTurnAttempts))
          .from(schema.sessionTurnAttempts)
          .where(
            and(
              eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
              anyOf(schema.sessionTurnAttempts.id, attemptIds),
            ),
          )
          .orderBy(schema.sessionTurnAttempts.id)
          .for(turnAttemptLock)
      : [];
  const probe = input.pendingInterruptionProbe;
  // Sent last in the same flight, so it runs after every lock above is held.
  const readPendingInterruption = () =>
    probe
      ? db
          .select({ id: schema.sessionAttemptInterruptions.id })
          .from(schema.sessionAttemptInterruptions)
          .where(
            and(
              eq(schema.sessionAttemptInterruptions.workspaceId, input.workspaceId),
              eq(schema.sessionAttemptInterruptions.sessionId, probe.sessionId),
              eq(schema.sessionAttemptInterruptions.attemptId, probe.attemptId),
              inArray(schema.sessionAttemptInterruptions.state, [
                "pending",
                "delivered",
                "acknowledged",
              ]),
            ),
          )
          .limit(1)
      : [];
  const probeResult = (rows: Array<{ id: string }>) =>
    probe ? { pendingInterruptionId: rows[0]?.id ?? null } : {};

  if (sessionLock === "share") {
    // A read-only admission allocates no sequence, so it neither locks nor
    // reads the cursor. FOR SHARE on the session, turn and attempt is what it
    // needs: none of them can change until it commits, while other
    // admissions of the same session proceed concurrently.
    const [turns, attempts, interruptions] = await Promise.all([
      lockTurns(),
      lockAttempts(),
      readPendingInterruption(),
    ]);
    // The admission overload requires the full row projection.
    return {
      control,
      workspace,
      sessions,
      cursors: [],
      turns,
      attempts,
      ...probeResult(interruptions),
    } as SessionEventWriteAdmissionLocks;
  }

  // Submit the cursor, the KEY SHARE session re-read, the turn and attempt
  // locks and the probe in canonical order on the transaction-pinned
  // connection, without waiting a round trip between them. The server runs
  // them in this order, each with a fresh READ COMMITTED snapshot, so every
  // lock is requested only after the previous one is held, exactly as when
  // they were awaited one by one. The cursor lock is keyed by the requested
  // session ids rather than the rows just locked; a cursor whose session was
  // not locked is left out of the checks below, as before.
  const lockCursors = () =>
    sessionIds.length > 0
      ? db
          .select()
          .from(schema.sessionEventCursors)
          .where(
            and(
              eq(schema.sessionEventCursors.workspaceId, input.workspaceId),
              inArray(schema.sessionEventCursors.sessionId, sessionIds),
            ),
          )
          .orderBy(schema.sessionEventCursors.sessionId)
          .for("update")
      : [];
  // KEY SHARE is intentionally compatible with a semantic writer's NO KEY
  // UPDATE. If that writer reached the cursor first it may have committed a
  // control/authority/session-state change after our initial identity read.
  // Re-read only after owning the cursor so the attempt fence evaluates the
  // latest committed session state while later semantic writers wait here.
  const rereadSessions = () =>
    sessionLock === "key_share" && sessions.length > 0
      ? db
          .select(sessionColumns)
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              anyOf(schema.sessions.id, sessionIds),
            ),
          )
          .orderBy(schema.sessions.id)
          .for("key share")
      : null;
  const [lockedCursors, rereadRows, turns, attempts, interruptions] = await Promise.all([
    lockCursors(),
    rereadSessions(),
    lockTurns(),
    lockAttempts(),
    readPendingInterruption(),
  ]);
  if (rereadRows) sessions = rereadRows;
  const lockedSessionIds = new Set(lockedSessions.map((session) => session.id));
  const cursors = lockedCursors.filter((cursor) => lockedSessionIds.has(cursor.sessionId));
  if (cursors.length !== sessions.length) {
    throw new SessionControlInvariantError(
      `Session event cursor lock set was incomplete for workspace ${input.workspaceId}`,
    );
  }
  const canonicalSessions = sessions.map((session, index) => {
    const cursor = cursors[index]!;
    if (
      cursor.sessionId !== session.id ||
      cursor.accountId !== session.accountId ||
      cursor.workspaceId !== session.workspaceId
    ) {
      throw new SessionControlInvariantError(
        `Session event cursor identity failed for session ${session.id}`,
      );
    }
    // The cursor is the only allocation authority; the wide session row
    // carries no sequence.
    return { ...session, lastSequence: cursor.lastSequence };
  });

  return {
    control,
    workspace,
    sessions: canonicalSessions,
    cursors,
    turns,
    attempts,
    ...probeResult(interruptions),
  };
}
