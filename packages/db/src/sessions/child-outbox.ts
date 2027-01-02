import {
  type ChildLifecycleSystemUpdateKind,
  type ChildRequiresActionResolvedOutcome,
  type ChildRequiresActionRespondedByKind,
  type ChildTerminalResultFinalAnswer,
  SESSION_SYSTEM_UPDATE_WAKE_CLASS,
  type SessionEvent,
  type SessionSystemUpdateKind,
  SessionSystemUpdatePayload,
  type SystemUpdateClassification,
  childTerminalResultFinalAnswer,
  childTerminalResultFinalAnswerWithGoalContinuations,
  isChildLifecycleSystemUpdateKind,
} from "@opengeni/contracts";
import {
  CLAUDE_REFUSAL_MESSAGE,
  PROVIDER_SAFETY_REFUSAL_CODE,
} from "@opengeni/contracts/provider-refusal";
import { type SQL, and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import { agentTaskAnswerText, settleAgentTasksWithAnswer } from "../agent-tasks/answer";
import {
  agentTaskDuties,
  endAgentTasksGoal,
  isAgentTasksGoal,
  startAgentTasksGoal,
} from "../agent-tasks/goal";
import {
  boundedChildProgressNote,
  childAdmissionBlockedDedupeKey,
  childAdmissionBlockedSummary,
  buildChildRequiresActionPayload,
  childLifecycleNoticesEnabled,
  childProgressDedupeKey,
  childProgressSummary,
  childRequiresActionDedupeKey,
  childRequiresActionResolvedDedupeKey,
  childRequiresActionResolvedSummary,
  childRequiresActionSummary,
  childWaitingCapacityDedupeKey,
  childWaitingCapacitySummary,
  humanInputQuestionIsPersonOnly,
} from "../child-lifecycle-notices";
import {
  type ChildRequiresActionRoute,
  childRequiresActionRouteTx,
  childTurnLimitTx,
  parentOutboxAuthorityTx,
  recordedChildNoticeTargetTx,
} from "../child-outbox-authority";
import { boundedChildLifecycleEvidence, logicalChildReadEvent } from "../child-read-reconciliation";
import { type Database, rawRows, retrySessionActivityRls, withWorkspaceRls } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { runnableQueuedTurnExists } from "../machine-owner-wait";
import type { StoredSessionAdmissionBlock } from "../session-admission-block";
import { SessionControlInvariantError } from "../session-control/errors";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { sessionInputHoldTx, systemUpdatePastHoldSql } from "../session-input-hold";
import {
  DELIVERED_AS_LINEAGE_KEY,
  childIdleResultDedupeKey,
  childLifecycleEvidenceCandidatesSql,
  childRecentTurnOutcomesSql,
  endedOnRefusedUpdateSql,
  reportedChildIdleEpisodeSql,
} from "../session-meaningful-events";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import type { CapacityWaiterProvider } from "../subscriptions/capacity-wait-vocabulary";
import { mapEvent } from "./event-rows";
import { FINISHED_SESSION_INPUT_WAIT, finishSessionInputWaitTx } from "./input-wait-finish";
import { sessionInputWaitStateTx } from "./input-wait-state";

/**
 * Child lifecycle transactions discover immutable parentage only after taking
 * the control/workspace prefix. They must then lock child and parent together,
 * UUID ordered, before exact turn/attempt rows or an outbox FK insert. This is
 * a staged use of the one canonical event-write helper, not a second lock order.
 *
 * `parentLock` says what the transaction needs of the parent:
 *
 * - `identity`: it writes the child and the outbox row, nothing of the parent,
 *   and decides nothing from the parent's current state. The parent is held
 *   FOR KEY SHARE, so many children of one chat settle side by side and the
 *   chat itself goes on. The later delivery takes the parent's own write lock.
 * - `write`: it writes the parent, or routes by the parent's status
 *   (`childRequiresActionRouteTx` without a recorded target), which must then
 *   not change before commit. Everyone else using the parent waits.
 */
export async function lockChildLifecycleOutboxWriteRowsTx(
  tx: Database,
  workspaceId: string,
  input: {
    sessionId: string;
    turnId?: string;
    attemptId?: string;
    parentLock: "identity" | "write";
  },
) {
  const prefix = await lockSessionEventWriteRows(tx, {
    workspaceId,
    controlLock: "share",
    sessionIds: [],
  });
  const [preview] = await tx
    .select({
      id: schema.sessions.id,
      parentSessionId: schema.sessions.parentSessionId,
    })
    .from(schema.sessions)
    .where(
      and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, input.sessionId)),
    )
    .limit(1);
  if (!preview) throw new Error(`Session not found: ${input.sessionId}`);

  const holdsIdentity = input.parentLock === "identity";
  const sessionLocks = await lockSessionEventWriteRows(tx, {
    workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    sessionIds: [
      input.sessionId,
      ...(preview.parentSessionId && !holdsIdentity ? [preview.parentSessionId] : []),
    ],
    ...(preview.parentSessionId && holdsIdentity
      ? { identitySessionId: preview.parentSessionId }
      : {}),
  });
  const session = sessionLocks.sessions.find((row) => row.id === input.sessionId);
  if (!session) throw new Error(`Session not found: ${input.sessionId}`);
  if (session.parentSessionId !== preview.parentSessionId) {
    throw new SessionControlInvariantError(
      `Session ${input.sessionId} parent changed while establishing lifecycle locks`,
    );
  }
  if (
    session.parentSessionId &&
    sessionLocks.identitySession?.id !== session.parentSessionId &&
    !sessionLocks.sessions.some((row) => row.id === session.parentSessionId)
  ) {
    throw new SessionControlInvariantError(
      `Parent session ${session.parentSessionId} was not locked with child ${input.sessionId}`,
    );
  }

  let turnId = input.turnId ?? null;
  if (!turnId && input.attemptId) {
    const [attemptPreview] = await tx
      .select({ turnId: schema.sessionTurnAttempts.turnId })
      .from(schema.sessionTurnAttempts)
      .where(
        and(
          eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
          eq(schema.sessionTurnAttempts.id, input.attemptId),
        ),
      )
      .limit(1);
    turnId = attemptPreview?.turnId ?? null;
  }
  const exactLocks = await lockSessionEventWriteRows(tx, {
    workspaceId,
    controlLock: "already_locked",
    workspaceLock: "already_locked",
    turnIds: turnId ? [turnId] : [],
    attemptIds: turnId && input.attemptId ? [input.attemptId] : [],
  });
  return {
    control: prefix.control,
    workspace: prefix.workspace,
    sessions: sessionLocks.sessions,
    turns: exactLocks.turns,
    attempts: exactLocks.attempts,
    session,
  };
}

const FAILED_CHILD_SUMMARY = "Child session failed; inspect the durable child timeline.";

// Claude judges the whole conversation, so a refused request left in it is
// often refused again.
const CLAUDE_REFUSED_CHILD_SUMMARY =
  "Claude refused this worker's request. Its finished work is still in its chat. Another try there is often refused too: narrow the task, or give what remains to a new worker.";

/** `failure` is the payload of the child's `turn.failed`, when a turn failed. */
function failedChildSummary(failure: unknown): string {
  const recorded = (failure ?? {}) as { code?: unknown; error?: unknown };
  return recorded.code === PROVIDER_SAFETY_REFUSAL_CODE && recorded.error === CLAUDE_REFUSAL_MESSAGE
    ? CLAUDE_REFUSED_CHILD_SUMMARY
    : FAILED_CHILD_SUMMARY;
}

/**
 * Commit the workflow's terminal-for-now idle decision and its parent delivery
 * source in one transaction. A crash after commit leaves a pending outbox row for
 * the global reconciler; a normal caller immediately enriches/delivers the same
 * dedupe identity through notifyParentOfChildIdle.
 */
export async function settleSessionIdleWithParentOutbox(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<
  | {
      action: "settled";
      changed: boolean;
      episodeKey: string;
      notifyParent: boolean;
      events: SessionEvent[];
    }
  | { action: "stale"; episodeKey: null; events: [] }
> {
  const persistence = {
    stage: "session_lifecycle_outbox.settle_idle",
    eventTypes: ["child_terminal_result", "session.status.changed", "session.wait.finished"],
    maxAttempts: 3,
  };
  return await retrySessionActivityRls(db, workspaceId, persistence, async (scopedDb) => {
    return await scopedDb.transaction(async (tx) => {
      const locks = await lockChildLifecycleOutboxWriteRowsTx(
        tx as unknown as Database,
        workspaceId,
        { sessionId, parentLock: "identity" },
      );
      let session = locks.session;
      const effectiveControl = await evaluateSessionControl(
        tx as unknown as Database,
        workspaceId,
        sessionId,
        { workspaceControl: locks.control ?? undefined },
      );
      if (
        !locks.workspace ||
        effectiveControl.state !== "active" ||
        session.activeTurnId !== null
      ) {
        return { action: "stale", episodeKey: null, events: [] } as const;
      }
      // A message waiting for the personal machine's owner does not keep the
      // chat busy: it is not work until the owner writes or the chat moves.
      const queued = await runnableQueuedTurnExists(tx as unknown as Database, {
        accountId: session.accountId,
        workspaceId,
        sessionId,
      });
      if (queued || !["queued", "running", "idle"].includes(session.status)) {
        return { action: "stale", episodeKey: null, events: [] } as const;
      }
      // Immediate machine input has no queued turn until claim. Its producer
      // takes this same session fence, so a post-peek arrival must win before
      // we publish the preceding episode's terminal result. Use the wake-class
      // contract, not every pending row: deferred notices and unwaited command
      // results do not reopen finished work. A late child notice likewise only
      // reserves new work when its producer queued the session; active goals
      // and held/due waits are independently protected below.
      // After a terminal compaction failure only input committed after that
      // failure is runnable (`compactionFailureHoldSequenceTx`); the held
      // backlog does not reopen the episode on its own.
      const inputHold = await sessionInputHoldTx(tx as unknown as Database, workspaceId, sessionId);
      const pendingInputs = await tx
        .selectDistinct({
          kind: schema.sessionSystemUpdates.kind,
          runnable:
            inputHold === null
              ? sql<boolean>`true`
              : sql<boolean>`${systemUpdatePastHoldSql(
                  tx as unknown as Database,
                  workspaceId,
                  sessionId,
                  inputHold,
                )}`,
        })
        .from(schema.sessionSystemUpdates)
        .where(
          and(
            eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
            eq(schema.sessionSystemUpdates.sessionId, sessionId),
            eq(schema.sessionSystemUpdates.state, "pending"),
          ),
        );
      // A Steer that a hold covers starts nothing, like the rest of the backlog.
      const pendingSteer = pendingInputs.some(
        ({ kind, runnable }) => runnable && kind === "agent_steer_instruction",
      );
      const pendingImmediate = pendingInputs.some(
        ({ kind, runnable }) =>
          runnable &&
          SESSION_SYSTEM_UPDATE_WAKE_CLASS[kind as SessionSystemUpdateKind] === "immediate" &&
          kind !== "background_command_result" &&
          (!isChildLifecycleSystemUpdateKind(kind as SessionSystemUpdateKind) ||
            session.status === "queued"),
      );
      if (pendingSteer || pendingImmediate) {
        return { action: "stale", episodeKey: null, events: [] } as const;
      }
      let sequence = session.lastSequence;
      const events: SessionEvent[] = [];
      // A finished turn already consumed the input a superseded wait was for.
      // Finishing that wait is a work boundary, so it precedes the episode key:
      // cleared later, it would give the same result a second key.
      const waitState = await sessionInputWaitStateTx(tx, workspaceId, sessionId, session);
      if (waitState.disposition === "superseded") {
        events.push(await finishSessionInputWaitTx(tx, session, "input", ++sequence));
        session = { ...session, ...FINISHED_SESSION_INPUT_WAIT };
      }
      let [goal] = await tx
        .select({
          id: schema.sessionGoals.id,
          status: schema.sessionGoals.status,
          metadata: schema.sessionGoals.metadata,
        })
        .from(schema.sessionGoals)
        .where(
          and(
            eq(schema.sessionGoals.workspaceId, workspaceId),
            eq(schema.sessionGoals.sessionId, sessionId),
          ),
        )
        .limit(1);
      if (goal?.status === "paused" && isAgentTasksGoal(goal)) {
        const paused = goal;
        const ended = await keepResultReportedTx(tx as unknown as Database, session, () =>
          endAgentTasksGoal(tx as unknown as Database, session, paused, sequence + 1),
        );
        if (ended) {
          sequence += 1;
          events.push(ended);
          goal = undefined;
        }
      }
      const [last] = await tx
        .select({ sequence: schema.sessionEvents.sequence, type: schema.sessionEvents.type })
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, workspaceId),
            eq(schema.sessionEvents.sessionId, sessionId),
            ne(schema.sessionEvents.type, "session.status.changed"),
          ),
        )
        .orderBy(desc(schema.sessionEvents.sequence))
        .limit(1);
      const episodeSequence = last?.sequence ?? 0;
      const now = new Date();
      if (session.status === "queued" || session.status === "running") {
        const [event] = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                sequence: ++sequence,
                type: "session.status.changed",
                payload: { status: "idle" },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (event) events.push(mapEvent(event));
        await tx
          .update(schema.sessions)
          .set({
            status: "idle",
            activeTurnId: null,
            updatedAt: now,
          })
          .where(
            and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)),
          );
      }
      // Status-only idle churn is not a new work episode. Key the parent
      // notification to the newest non-status event, not to the idle status
      // event this settlement just appended (or a prior identical idle event).
      const episodeKey = String(Number(episodeSequence));
      // Workflow closure is not work completion. Input waits (including a
      // due timeout not yet materialized) and active goals retain obligations
      // even while their workflow run truthfully parks the session as idle.
      let ongoingWork =
        waitState.disposition === "held" ||
        waitState.disposition === "timeout" ||
        goal?.status === "active";
      const duties = ongoingWork ? null : await agentTaskDuties(tx as unknown as Database, session);
      const startGoal = (answered: boolean) =>
        startAgentTasksGoal(tx as unknown as Database, session, sequence + 1, { answered });
      const isStarted = (event: SessionEvent | null) => {
        if (event) {
          sequence += 1;
          events.push(event);
        }
        return event !== null;
      };
      // A chat with a task left to work on goes on, and its parent hears later.
      if (duties?.ready)
        ongoingWork = isStarted(
          await keepResultReportedTx(tx as unknown as Database, session, () => startGoal(false)),
        );
      const answersTask = duties?.answers === true && !ongoingWork;
      if (ongoingWork || (!session.parentSessionId && !answersTask)) {
        return {
          action: "settled",
          changed: events.length > 0,
          episodeKey,
          notifyParent: false,
          events,
        } as const;
      }
      // An older turn worker may have died between committing the review and
      // moving the outbox. Reuse its exact obligation, even if it is pending.
      const reported =
        last && last.type !== "turn.completed"
          ? await reportedChildIdleEpisodeTx(tx as unknown as Database, session)
          : null;
      if (reported?.key !== episodeKey) {
        // Freeze the answer once. On legacy recovery reserve the latest key
        // for rollback without moving the original out from under an old
        // enricher or reaper. Only the original can deliver.
        // A child whose last input was refused did not do that work: its
        // parent gets the notice of a failed child. An answer it finished
        // before that and never reported comes first, as an ordinary result.
        const ended = reported
          ? null
          : await endedOnRefusedUpdateTx(tx as unknown as Database, session);
        const frozen =
          !ended || (ended.refused && !ended.unreported)
            ? null
            : await childFinalAnswerTx(tx as unknown as Database, workspaceId, session.id);
        const finalAnswer = frozen?.answer ?? null;
        const text = answersTask && frozen ? agentTaskAnswerText(session.id, frozen.all) : "";
        const { toldWithGroup } =
          text && frozen?.turnId
            ? await settleAgentTasksWithAnswer(tx as unknown as Database, session, {
                turnId: frozen.turnId,
                text,
                finished: !ended?.refused && goal?.status !== "paused",
              })
            : { toldWithGroup: false };
        const refused = ended?.refused === true && !finalAnswer;
        await enqueueChildLifecycleNoticeOutboxTx(tx as unknown as Database, workspaceId, session, {
          dedupeKey: childIdleResultDedupeKey(session.id, episodeKey),
          kind: "child_terminal_result",
          classification: refused ? "failure" : "success",
          summary: reported
            ? "Duplicate idle boundary after workspace review."
            : refused
              ? FAILED_CHILD_SUMMARY
              : "Child session reached a terminal idle boundary.",
          ...(reported ? { duplicateOfIdleEpisode: reported.original } : {}),
          toldWithGroup,
          payload: {
            type: "child_terminal_result",
            childSessionId: session.id,
            status: refused ? "failed" : "idle",
            ...(finalAnswer ? { finalAnswer } : {}),
          },
        });
      }
      // The answer didn't settle the task: its parent has it, and the chat goes on.
      if (duties?.readyToAnswer)
        isStarted(
          await keepResultReportedTx(tx as unknown as Database, session, () => startGoal(true)),
        );
      return {
        action: "settled",
        changed: events.length > 0,
        episodeKey: reported?.original ?? episodeKey,
        // An answer told with its group is written down as delivered.
        notifyParent: session.parentSessionId !== null,
        events,
      } as const;
    });
  });
}

type IdleEpisodeSession = { workspaceId: string; id: string };

// The idle fence has already excluded runnable inputs. Session metadata and
// command output are not new work, however many events they append. Stop at
// the work boundary rather than enumerating every possible diagnostic.
async function endedOnRefusedUpdateTx(tx: Database, session: IdleEpisodeSession) {
  const [row] = await tx.execute<{ refused: boolean; unreported: boolean }>(
    endedOnRefusedUpdateSql(sql`${session.workspaceId}::uuid`, sql`${session.id}::uuid`),
  );
  return { refused: row?.refused === true, unreported: row?.unreported === true };
}

async function reportedChildIdleEpisodeTx(tx: Database, session: IdleEpisodeSession) {
  const [row] = await tx.execute<{
    sequence: number;
    original: string | null;
    first: number;
    latest: number;
  }>(reportedChildIdleEpisodeSql(sql`${session.workspaceId}::uuid`, sql`${session.id}::uuid`));
  return row
    ? {
        key: String(row.sequence),
        original: row.original ?? String(row.sequence),
        first: row.first,
        latest: String(row.latest),
      }
    : null;
}

/**
 * The server makes and ends its goal for tasks without a turn in between. That is
 * no new work: what the parent has been told stays told, now with the event's key.
 */
export async function keepResultReportedTx(
  tx: Database,
  session: ChildOutboxSession & { workspaceId: string },
  change: () => Promise<SessionEvent | null>,
): Promise<SessionEvent | null> {
  const reported = session.parentSessionId ? await reportedChildIdleEpisodeTx(tx, session) : null;
  const event = await change();
  if (event && reported) {
    await enqueueChildLifecycleNoticeOutboxTx(tx, session.workspaceId, session, {
      dedupeKey: childIdleResultDedupeKey(session.id, event.sequence),
      kind: "child_terminal_result",
      classification: "success",
      summary: "The goal for its tasks changed without a turn.",
      duplicateOfIdleEpisode: reported.original,
      payload: { type: "child_terminal_result", childSessionId: session.id, status: "idle" },
    });
  }
  return event;
}

/** The lineage of a delivered row whose key moves. The parent's own update keeps
 * the first key, so that is how to find it, however often the row moves. */
function lineageOfMovedNoticeSql(): SQL {
  return sql`jsonb_build_object(${DELIVERED_AS_LINEAGE_KEY}::text, dedupe_key) || lineage`;
}

// The session event fence is held. Keep the legacy newest-non-status key
// visible to old control workers even if this turn worker never runs again.
// A delivered compatibility receipt can move too: its lineage still points
// to the original obligation, which stays at its own key.
export async function advanceChildIdleEpisodeTx(
  tx: Database,
  session: IdleEpisodeSession,
  sequence: number,
) {
  const prefix = `child-completion:${session.id}:`;
  const reported = reportedChildIdleEpisodeSql(
    sql`${session.workspaceId}::uuid`,
    sql`${session.id}::uuid`,
  );
  await tx.execute(sql`
    update session_system_update_outbox
    set dedupe_key = ${prefix + sequence}, lineage = ${lineageOfMovedNoticeSql()}
    where workspace_id = ${session.workspaceId} and source_session_id = ${session.id}
      and status = 'delivered'
      and dedupe_key = (
        select ${prefix} || r.sequence::text from (${reported}) r
        where r.sequence < ${sequence})`);
}

/**
 * A child's idle result can be settled at its turn's end, before that turn's
 * finalization appends its last events (the workspace revision it captured).
 * Those events move the episode key (`settleSessionIdleWithParentOutbox`), so
 * the workflow's own idle settlement would report the same episode again.
 * Move the row to the key that settlement now computes; it then finds the
 * row and sends nothing more. Returns the new key, or null when there was
 * nothing to move (same key, no such row, or the new key already taken).
 */
export async function moveChildIdleResultToCurrentEpisode(
  db: Database,
  workspaceId: string,
  sessionId: string,
  episodeKey: string,
): Promise<string | null> {
  const persistence = {
    stage: "session_lifecycle_outbox.move_idle_episode",
    eventTypes: ["child_terminal_result"],
    maxAttempts: 3,
  };
  return await retrySessionActivityRls(db, workspaceId, persistence, async (scopedDb) => {
    return await scopedDb.transaction(async (tx) => {
      // Capture may already have advanced the delivered key. Follow it
      // across passive events only, never across a new work boundary.
      const scopedTx = tx as unknown as Database;
      const child = { workspaceId, id: sessionId };
      const preview = await reportedChildIdleEpisodeTx(scopedTx, child);
      if (!preview || preview.key === preview.latest) return null;
      // Only a passive tail still needs a move. Serialize with settlement
      // before choosing which key to move: a newly committed receipt may
      // now point at the previewed row. Never orphan its original key.
      await lockSessionEventWriteRows(scopedTx, {
        workspaceId,
        controlLock: "share",
        sessionIds: [sessionId],
      });
      const reported = await reportedChildIdleEpisodeTx(scopedTx, child);
      if (!reported || reported.first > Number(episodeKey) || reported.key === reported.latest)
        return null;
      const currentKey = reported.latest;
      const from = `child-completion:${sessionId}:${reported.key}`;
      const to = `child-completion:${sessionId}:${currentKey}`;
      const moved = await tx
        .update(schema.sessionSystemUpdateOutbox)
        .set({ dedupeKey: to, lineage: lineageOfMovedNoticeSql() })
        .where(
          and(
            eq(schema.sessionSystemUpdateOutbox.workspaceId, workspaceId),
            eq(schema.sessionSystemUpdateOutbox.sourceSessionId, sessionId),
            eq(schema.sessionSystemUpdateOutbox.dedupeKey, from),
            eq(schema.sessionSystemUpdateOutbox.status, "delivered"),
            sql`not exists (
              select 1 from ${schema.sessionSystemUpdateOutbox} taken
              where taken.workspace_id = ${workspaceId} and taken.dedupe_key = ${to}
            )`,
          ),
        )
        .returning({ id: schema.sessionSystemUpdateOutbox.id });
      return moved.length > 0 ? currentKey : null;
    });
  });
}

/** The session's parent (null for a top-level or absent session) and the
 * turn whose input wait it still holds, if any. */
export async function sessionParentAndInputWait(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<{ parentSessionId: string | null; inputWaitTurnId: string | null }> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        parentSessionId: schema.sessions.parentSessionId,
        inputWaitTurnId: schema.sessions.inputWaitTurnId,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    return {
      parentSessionId: row?.parentSessionId ?? null,
      inputWaitTurnId: row?.inputWaitTurnId ?? null,
    };
  });
}

/** How many of the child's newest turn outcomes the final answer may walk
 * back through past goal-continuation turns before giving up. */
const CHILD_FINAL_ANSWER_OUTCOME_WINDOW = 16;

/**
 * The child's current final answer for its idle terminal result. Null when its
 * newest turn ended without an answer (including one that stopped at a segment
 * limit), when it has no answer text, or when a stored answer row is itself
 * only a retained preview: the parent then reads the child's events instead of
 * receiving an older answer or a partial copy presented as the result.
 *
 * A turn claimed only to continue the child's goal (typically to confirm and
 * complete it after the answer) does not replace the answer. The walk goes
 * back past such turns to the newest outcome that had any other input and
 * reports that answer, followed by the continuation output. It also stops, as
 * at such a turn, at an earlier outcome that is not a readable answer (a
 * failure, a cancellation, a segment limit) and at the child's newest goal
 * activation, so it never reaches output an earlier result reported. When the
 * window holds only continuations, the result is the newest answer alone, as
 * if no walk were made. A copy that cannot fit whole is the newest part,
 * marked truncated, pointing at every part (see
 * `childTerminalResultFinalAnswerWithGoalContinuations`).
 */
async function childFinalAnswerTx(
  tx: Database,
  workspaceId: string,
  childSessionId: string,
): Promise<{
  answer: ChildTerminalResultFinalAnswer;
  /** The answer uncut, and the event it comes after. */
  all: { text: string; after: number };
  turnId: string | null;
} | null> {
  const outcomes = await rawRows<{
    sequence: number;
    turnId: string | null;
    type: string;
    payload: unknown;
    payloadCodecVersion: number | null;
    goalContinuationOnly: boolean;
    goalActivatedAt: number | string;
  }>(
    tx,
    childRecentTurnOutcomesSql(
      sql`${workspaceId}::uuid`,
      sql`${childSessionId}::uuid`,
      CHILD_FINAL_ANSWER_OUTCOME_WINDOW,
    ),
  );
  const readable = (outcome: (typeof outcomes)[number]) =>
    outcome.type === "turn.completed" ? completedTurnAnswerOutput(outcome) : null;
  const [newest] = outcomes;
  const newestOutput = newest ? readable(newest) : null;
  if (!newest || newestOutput === null) return null;
  const { turnId } = newest;
  const uncut = (its: readonly { sequence: number; output: string }[]) => ({
    text: its.map((part) => part.output).join("\n\n"),
    after: its[0]!.sequence - 1,
  });
  const goalActivatedAt = Number(newest.goalActivatedAt);
  // Newest first; reversed into oldest-first parts below.
  const parts: { sequence: number; output: string }[] = [];
  let started = false;
  for (const [index, outcome] of outcomes.entries()) {
    const output = readable(outcome);
    // The run's first turn is behind this one: a non-answer outcome, or the
    // goal (re)activation that began the goal-continuation run.
    if (output === null || (index > 0 && Number(outcome.sequence) < goalActivatedAt)) {
      started = true;
      break;
    }
    if (output.length > 0) parts.push({ sequence: Number(outcome.sequence), output });
    if (!outcome.goalContinuationOnly) {
      started = true;
      break;
    }
  }
  // Fewer outcomes than the window: the walk reached the child's first turn.
  if (outcomes.length < CHILD_FINAL_ANSWER_OUTCOME_WINDOW) started = true;
  if (!started) {
    // Only goal continuations in the window: the run's first answer is not
    // proven here, so report the newest answer alone.
    return newestOutput.length > 0
      ? {
          turnId,
          all: uncut([{ sequence: Number(newest.sequence), output: newestOutput }]),
          answer: childTerminalResultFinalAnswer({
            childSessionId,
            sequence: Number(newest.sequence),
            output: newestOutput,
          }),
        }
      : null;
  }
  const [answer, ...goalContinuations] = parts.reverse();
  if (!answer) return null;
  return {
    turnId,
    all: uncut(parts),
    answer: childTerminalResultFinalAnswerWithGoalContinuations({
      childSessionId,
      sequence: answer.sequence,
      output: answer.output,
      goalContinuations,
    }),
  };
}

/** The whole answer a `turn.completed` carries ("" when it has none), or null
 * when the stored row cannot stand in for that turn's result: a retained
 * preview, or a turn that stopped at a segment limit. */
function completedTurnAnswerOutput(outcome: {
  payload: unknown;
  payloadCodecVersion: number | null;
}): string | null {
  const payload = logicalChildReadEvent(outcome).payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const truncation = record.truncation as { truncated?: unknown } | null | undefined;
  if (truncation?.truncated === true || record.sourceOmitted === true) return null;
  if (Object.hasOwn(record, "segmentLimit")) return null;
  if (typeof record.output === "string") return record.output;
  // No output at all is "no answer"; any other shape is not a readable copy.
  return (record.output ?? null) === null && (record.result ?? null) === null ? "" : null;
}

type ChildOutboxSession = Pick<
  typeof schema.sessions.$inferSelect,
  "id" | "accountId" | "parentSessionId" | "parentTurnId"
>;

export type ChildLifecycleOutboxPayload = Extract<
  SessionSystemUpdatePayload,
  { type: ChildLifecycleSystemUpdateKind }
>;

type ChildLifecycleNoticeInput = {
  [Kind in ChildLifecycleSystemUpdateKind]: {
    kind: Kind;
    payload: Extract<SessionSystemUpdatePayload, { type: Kind }>;
  };
}[ChildLifecycleSystemUpdateKind] & {
  dedupeKey: string;
  classification: SystemUpdateClassification;
  summary: string;
  lineage?: Record<string, unknown>;
  /** Compatibility receipt for a legacy idle boundary, never a new delivery. */
  duplicateOfIdleEpisode?: string;
  /** The parent hears this result with the other tasks of the child's group. */
  toldWithGroup?: boolean;
  /** A child's question routed past a parent that cannot act (childRequiresActionRouteTx). */
  route?: ChildRequiresActionRoute;
};

/**
 * The one child -> parent outbox writer. The caller must already hold the
 * child-lifecycle lock prefix (control FOR SHARE -> workspace FOR KEY SHARE ->
 * UUID-ordered child FOR NO KEY UPDATE + parent FOR KEY SHARE, or FOR NO KEY
 * UPDATE when its status decides the route -> exact turn/attempt)
 * or, for the generic-prefix human-input/approval producers, the UUID-ordered
 * child + parent session rows. The insert is dedupe-keyed and idempotent; a
 * session without a parent produces nothing. Returns whether a row was added.
 */
async function enqueueChildLifecycleNoticeOutboxTx(
  tx: Database,
  workspaceId: string,
  session: ChildOutboxSession,
  input: ChildLifecycleNoticeInput,
): Promise<boolean> {
  if (!session.parentSessionId) return false;
  const route = input.route ?? null;
  const targetSessionId = route?.targetSessionId ?? session.parentSessionId;
  // An escalated notice carries the target's own causal turn: the one that
  // started the branch the child is on.
  const authority = await parentOutboxAuthorityTx(tx, workspaceId, {
    ...(route?.via ?? session),
    parentSessionId: targetSessionId,
  });
  const routeLineage =
    route && route.targetSessionId !== session.parentSessionId
      ? {
          childSessionId: session.id,
          ...(route.escalatedFromSessionId
            ? { escalatedFromSessionId: route.escalatedFromSessionId }
            : {}),
        }
      : {};
  const limit = await childTurnLimitTx(tx, workspaceId, session, input.lineage?.turnId);
  // Freeze complete content at notice creation, never at parent claim time.
  // Oversized evidence is omitted, not truncated and then called consumed.
  // Bound index candidates before payload filters, and prefer the newest complete
  // result within the total budget. Explicit reads handle omitted evidence.
  // A terminal result that carries the child's final answer needs no second
  // copy: an untruncated answer is itself the consumption evidence.
  const carriesFinalAnswer =
    input.kind === "child_terminal_result" && input.payload.finalAnswer !== undefined;
  const candidates =
    carriesFinalAnswer || input.duplicateOfIdleEpisode
      ? []
      : await rawRows<{
          sequence: number;
          type: string;
          payload: unknown;
          payloadCodecVersion: number | null;
        }>(
          tx,
          childLifecycleEvidenceCandidatesSql(sql`${workspaceId}::uuid`, sql`${session.id}::uuid`),
        );
  const noticePayload = carriesFinalAnswer
    ? input.payload
    : { ...input.payload, childEventEvidence: boundedChildLifecycleEvidence(candidates) };
  const inserted = await tx
    .insert(schema.sessionSystemUpdateOutbox)
    .values(
      withLosslessContentWriteVersion(
        withLosslessContentWriteVersion(
          {
            accountId: session.accountId,
            workspaceId,
            sourceSessionId: session.id,
            targetSessionId,
            dedupeKey: input.dedupeKey,
            kind: input.kind,
            classification: input.classification,
            sourceId: session.id,
            summary: input.summary,
            payload: noticePayload,
            lineage: {
              ...authority.lineage,
              ...routeLineage,
              ...(input.lineage ?? {}),
              ...(input.duplicateOfIdleEpisode
                ? { duplicateOfIdleEpisode: input.duplicateOfIdleEpisode }
                : {}),
              ...limit,
            },
            ...(input.duplicateOfIdleEpisode || input.toldWithGroup
              ? { status: "delivered", deliveredAt: new Date() }
              : {}),
            personalConnectionDelegations: authority.personalConnectionDelegations,
            mcpAccountBindings: authority.mcpAccountBindings,
            xaiProviderAccountAuthoritySnapshot: authority.xaiProviderAccountAuthoritySnapshot,
            claudeProviderAccountAuthoritySnapshot:
              authority.claudeProviderAccountAuthoritySnapshot,
            subscriptionAuthority: authority.subscriptionAuthority,
          },
          "summary",
          "summaryCodecVersion",
        ),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .onConflictDoNothing({
      target: [
        schema.sessionSystemUpdateOutbox.workspaceId,
        schema.sessionSystemUpdateOutbox.dedupeKey,
      ],
    })
    .returning({ id: schema.sessionSystemUpdateOutbox.id });
  await copySubscriptionAuthorityCompatInTransaction(
    tx,
    inserted.map((row) => ({
      kind: "session_system_update_outbox" as const,
      workspaceId,
      id: row.id,
    })),
  );
  return inserted.length > 0;
}

async function enqueueFailedChildOutboxTx(
  tx: Database,
  workspaceId: string,
  session: ChildOutboxSession,
  input: { turnId: string | null; dedupeKey: string; failure?: unknown },
): Promise<void> {
  if (!session.parentSessionId) return;
  await enqueueChildLifecycleNoticeOutboxTx(tx, workspaceId, session, {
    dedupeKey: input.dedupeKey,
    kind: "child_terminal_result",
    classification: "failure",
    summary: failedChildSummary(input.failure),
    payload: {
      type: "child_terminal_result",
      childSessionId: session.id,
      status: "failed",
      ...(input.turnId ? { turnId: input.turnId } : {}),
    },
    ...(input.turnId ? { lineage: { turnId: input.turnId } } : {}),
  });
}

/**
 * Child-lifecycle notice producers below. Every one of them is gated by the
 * process-global rollout flag, takes the child-lifecycle lock prefix (the
 * parent session row is held with the child), and only inserts the durable
 * outbox row; the worker delivers it to the parent.
 */
export async function enqueueChildRequiresActionOutboxTx(
  tx: Database,
  workspaceId: string,
  session: ChildOutboxSession,
  input: {
    turnId: string;
    turnGeneration: number;
    humanInputRequests: Parameters<typeof buildChildRequiresActionPayload>[0]["humanInputRequests"];
    /** Requests this freeze created; only these can be held. */
    newHumanInputRequestIds: readonly string[];
    pendingApprovals: readonly unknown[];
  },
): Promise<boolean> {
  if (!session.parentSessionId || !childLifecycleNoticesEnabled()) return false;
  const payload = buildChildRequiresActionPayload({
    childSessionId: session.id,
    childTurnId: input.turnId,
    childTurnGeneration: input.turnGeneration,
    humanInputRequests: input.humanInputRequests,
    pendingApprovals: input.pendingApprovals,
  });
  if (payload.requests.length === 0 && !payload.truncated) return false;
  // A parent that cannot act (failed, or without session tools) does not
  // hold its child's question: the nearest ancestor that can gets it.
  const route = await childRequiresActionRouteTx(tx, workspaceId, {
    ...session,
    parentSessionId: session.parentSessionId,
  });
  const summary = childRequiresActionSummary(session.id, payload);
  const dedupeKey = childRequiresActionDedupeKey({
    childSessionId: session.id,
    turnId: input.turnId,
    turnGeneration: input.turnGeneration,
  });
  const enqueued = await enqueueChildLifecycleNoticeOutboxTx(tx, workspaceId, session, {
    dedupeKey,
    kind: "child_requires_action",
    classification: "action_required",
    summary: route.escalatedFromSessionId
      ? `${summary}\nIts parent session ${route.escalatedFromSessionId} can't act on it, so it came to you; answer it the same way.`
      : summary,
    payload,
    lineage: { turnId: input.turnId },
    route,
  });
  // The agent gets the whole pause or none of it.
  const hold =
    enqueued &&
    route.targetCanAct &&
    !payload.truncated &&
    payload.requests.length === input.humanInputRequests.length &&
    input.humanInputRequests.every((request) =>
      request.questions.every((question) => !humanInputQuestionIsPersonOnly(question)),
    );
  if (hold && input.newHumanInputRequestIds.length > 0) {
    // Before the pause's request events: the inbox and push triggers skip a
    // held question, and release it when the agent no longer has it (1553).
    await tx
      .update(schema.sessionHumanInputRequests)
      .set({ heldForAgent: true })
      .where(
        and(
          eq(schema.sessionHumanInputRequests.workspaceId, workspaceId),
          eq(schema.sessionHumanInputRequests.sessionId, session.id),
          inArray(schema.sessionHumanInputRequests.id, [...input.newHumanInputRequestIds]),
        ),
      );
  }
  return enqueued;
}

/**
 * A child whose next message can't start (`admission-blocks.ts`) has no turn
 * that could report, so its parent would wait for a result that never comes.
 * It is the same kind of notice as an open question, with nothing to answer: a
 * person removes the cause, and the message then starts by itself. Returns the
 * key of a new notice, so that the caller can deliver it at once.
 */
export async function enqueueChildAdmissionBlockedOutboxTx(
  tx: Database,
  workspaceId: string,
  session: ChildOutboxSession,
  input: {
    turnId: string;
    turnGeneration: number;
    reason: StoredSessionAdmissionBlock["reason"];
  },
): Promise<string | null> {
  if (!session.parentSessionId || !childLifecycleNoticesEnabled()) return null;
  const route = await childRequiresActionRouteTx(tx, workspaceId, {
    ...session,
    parentSessionId: session.parentSessionId,
  });
  const summary = childAdmissionBlockedSummary(session.id, input.reason);
  const dedupeKey = childAdmissionBlockedDedupeKey({ childSessionId: session.id, ...input });
  const enqueued = await enqueueChildLifecycleNoticeOutboxTx(tx, workspaceId, session, {
    dedupeKey,
    kind: "child_requires_action",
    classification: "action_required",
    summary: route.escalatedFromSessionId
      ? `${summary}\nIts parent session ${route.escalatedFromSessionId} can't act on it, so it came to you.`
      : summary,
    payload: {
      type: "child_requires_action",
      childSessionId: session.id,
      childTurnId: input.turnId,
      // A message that never started has no generation yet; the notice needs one.
      childTurnGeneration: Math.max(1, input.turnGeneration),
      requests: [],
      truncated: false,
    },
    lineage: { turnId: input.turnId },
    route,
  });
  return enqueued ? dedupeKey : null;
}

export async function enqueueChildRequiresActionResolvedOutboxTx(
  tx: Database,
  workspaceId: string,
  session: ChildOutboxSession,
  input: {
    turnId: string;
    turnGeneration: number;
    requestId: string | null;
    approvalId: string | null;
    outcome: ChildRequiresActionResolvedOutcome;
    respondedByKind: ChildRequiresActionRespondedByKind;
  },
): Promise<boolean> {
  if (!session.parentSessionId || !childLifecycleNoticesEnabled()) return false;
  const payload = {
    type: "child_requires_action_resolved" as const,
    childSessionId: session.id,
    childTurnId: input.turnId,
    childTurnGeneration: input.turnGeneration,
    requestId: input.requestId,
    approvalId: input.approvalId,
    outcome: input.outcome,
    respondedByKind: input.respondedByKind,
  };
  // The resolution follows its question, so it supersedes the notice where it landed.
  const recordedTarget = await recordedChildNoticeTargetTx(
    tx,
    workspaceId,
    childRequiresActionDedupeKey({
      childSessionId: session.id,
      turnId: input.turnId,
      turnGeneration: input.turnGeneration,
    }),
  );
  const route =
    recordedTarget && recordedTarget !== session.parentSessionId
      ? await childRequiresActionRouteTx(
          tx,
          workspaceId,
          { ...session, parentSessionId: session.parentSessionId },
          recordedTarget,
        )
      : undefined;
  return await enqueueChildLifecycleNoticeOutboxTx(tx, workspaceId, session, {
    dedupeKey: childRequiresActionResolvedDedupeKey({
      childSessionId: session.id,
      turnId: input.turnId,
      turnGeneration: input.turnGeneration,
      requestId: input.requestId,
      approvalId: input.approvalId,
    }),
    kind: "child_requires_action_resolved",
    classification: "info",
    summary: childRequiresActionResolvedSummary(session.id, payload),
    payload,
    lineage: { turnId: input.turnId },
    ...(route ? { route } : {}),
  });
}

/** Derive the bounded responder kind of a human-input/approval resolution. */
export function childRequiresActionRespondedByKindFor(
  respondedBy: string,
  explicit?: ChildRequiresActionRespondedByKind,
): ChildRequiresActionRespondedByKind {
  if (explicit) return explicit;
  if (respondedBy.startsWith("agent_attempt:")) return "agent_attempt";
  if (respondedBy.startsWith("system:")) return "system";
  return "human";
}

export async function enqueueChildWaitingCapacityOutboxTx(
  tx: Database,
  workspaceId: string,
  session: ChildOutboxSession,
  input: {
    turnId: string;
    waiterId: string;
    provider: CapacityWaiterProvider;
    nextCheckAt: Date | null;
    resetsAt: Date | null;
    waitReason: string;
    explanation?: string;
    restatement?: { restatedResetsAt: string | null; restatedReasonSequence?: number };
  },
): Promise<boolean> {
  if (!session.parentSessionId || !childLifecycleNoticesEnabled()) return false;
  const payload = {
    type: "child_waiting_capacity" as const,
    childSessionId: session.id,
    childTurnId: input.turnId,
    provider: input.provider,
    nextCheckAt: input.nextCheckAt?.toISOString() ?? null,
    resetsAt: input.resetsAt?.toISOString() ?? null,
  };
  return await enqueueChildLifecycleNoticeOutboxTx(tx, workspaceId, session, {
    dedupeKey: childWaitingCapacityDedupeKey({
      childSessionId: session.id,
      waiterId: input.waiterId,
      ...input.restatement,
    }),
    kind: "child_waiting_capacity",
    classification: "info",
    summary: childWaitingCapacitySummary(session.id, payload, input.explanation, {
      waitReason: input.waitReason,
    }),
    payload,
    lineage: { turnId: input.turnId },
  });
}

export async function enqueueChildProgressOutboxTx(
  tx: Database,
  workspaceId: string,
  session: ChildOutboxSession,
  input: {
    goalId: string;
    objectiveRevision: number;
    operationId: string;
    progressNote: string;
  },
): Promise<boolean> {
  if (!session.parentSessionId || !childLifecycleNoticesEnabled()) return false;
  const payload = {
    type: "child_progress" as const,
    childSessionId: session.id,
    goalId: input.goalId,
    objectiveRevision: input.objectiveRevision,
    operationId: input.operationId,
    progressNote: boundedChildProgressNote(input.progressNote),
  };
  return await enqueueChildLifecycleNoticeOutboxTx(tx, workspaceId, session, {
    dedupeKey: childProgressDedupeKey({
      childSessionId: session.id,
      receiptId: input.operationId,
    }),
    kind: "child_progress",
    classification: "info",
    summary: childProgressSummary(session.id, payload),
    payload,
  });
}

/**
 * Read the child's parent id without locking, so a generic-prefix writer can
 * include the parent in its one UUID-ordered session lock call. The helper that
 * later inserts the outbox row re-reads the locked child row and refuses a
 * changed parent, exactly like the child-lifecycle lock prefix does.
 */
export async function sessionIdsWithParentTx(
  tx: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string[]> {
  if (!childLifecycleNoticesEnabled()) return [sessionId];
  const [preview] = await tx
    .select({ parentSessionId: schema.sessions.parentSessionId })
    .from(schema.sessions)
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
    .limit(1);
  return preview?.parentSessionId ? [sessionId, preview.parentSessionId] : [sessionId];
}

export async function enqueueFailedChildOutboxForTurnTx(
  tx: Database,
  workspaceId: string,
  session: Pick<
    typeof schema.sessions.$inferSelect,
    "id" | "accountId" | "parentSessionId" | "parentTurnId"
  >,
  turn: Pick<typeof schema.sessionTurns.$inferSelect, "id" | "accountId" | "sessionId">,
  /** The payload of the turn's `turn.failed`, for what the notice says. */
  failure?: unknown,
): Promise<void> {
  if (turn.accountId !== session.accountId || turn.sessionId !== session.id) {
    throw new SessionControlInvariantError(
      `Failed child turn ${turn.id} lost session ${session.id} ownership`,
    );
  }
  await enqueueFailedChildOutboxTx(tx, workspaceId, session, {
    turnId: turn.id,
    dedupeKey: childFailedTurnDedupeKey(turn.sessionId, turn.id),
    failure,
  });
}

/**
 * Dedupe key of the notice a child's failed turn sends its parent. The SQL twin
 * below must build the same string: sessionFailureHandledByParentSql relies on
 * it to tell the failed turn itself from later work.
 */
export function childFailedTurnDedupeKey(childSessionId: string, turnId: string): string {
  return `child-completion:${childSessionId}:turn:${turnId}`;
}

/** SQL form of childFailedTurnDedupeKey; keep the two in step. */
export function childFailedTurnDedupeKeySql(childSessionId: SQL, turnId: SQL): SQL {
  return sql`('child-completion:' || (${childSessionId})::text || ':turn:' || (${turnId})::text)`;
}

/** SQL twin of childRequiresActionDedupeKey. */
export function childRequiresActionDedupeKeySql(
  childSessionId: SQL,
  turnId: SQL,
  turnGeneration: SQL,
): SQL {
  return sql`('child-requires-action:' || (${childSessionId})::text || ':' || (${turnId})::text || ':' || (${turnGeneration})::text)`;
}

export async function enqueueFailedChildOutboxWithoutTurnTx(
  tx: Database,
  workspaceId: string,
  session: Pick<
    typeof schema.sessions.$inferSelect,
    "id" | "accountId" | "parentSessionId" | "parentTurnId"
  >,
  terminalSequence: number,
): Promise<void> {
  await enqueueFailedChildOutboxTx(tx, workspaceId, session, {
    turnId: null,
    dedupeKey: `child-completion:${session.id}:pre-claim:${terminalSequence}`,
  });
}

export function parseChildLifecycleOutboxPayload(
  input: unknown,
  kind: string,
): {
  kind: ChildLifecycleSystemUpdateKind;
  payload: ChildLifecycleOutboxPayload;
} {
  if (!isChildLifecycleSystemUpdateKind(kind)) {
    throw new Error(`System-update outbox contains retired kind ${kind}`);
  }
  const payload = SessionSystemUpdatePayload.parse(input);
  if (payload.type !== kind) {
    throw new Error(`Child-lifecycle outbox ${kind} contains ${payload.type} payload`);
  }
  return { kind, payload: payload as ChildLifecycleOutboxPayload };
}
