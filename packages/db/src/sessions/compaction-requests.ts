import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withWorkspaceSessionActivityRls, readInWorkspace } from "../database";
import { lockTurnAttemptWriteFenceTx } from "../session-attempt-fence";
import { sessionInputWaitStateTx } from "./input-wait-state";
import { enqueueSessionWorkflowWakeInTransaction } from "./workflow-wakes";

/**
 * Set the operator /compact request flag. The worker honors it before the next
 * turn (forced portable compaction) and clears it. Idempotent: repeated
 * requests collapse to one pending compaction. An operator request always
 * relabels a pending request as `operator`; the label never changes what runs.
 */
export async function requestSessionCompaction(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<{ wakeRevision: number; temporalWorkflowId: string }> {
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
    const [session] = await scopedDb
      .select({
        accountId: schema.sessions.accountId,
        temporalWorkflowId: schema.sessions.temporalWorkflowId,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .for("no key update")
      .limit(1);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return await setSessionCompactionRequestInTransaction(scopedDb, {
      accountId: session.accountId,
      workspaceId,
      sessionId,
      temporalWorkflowId: session.temporalWorkflowId,
      trigger: "operator",
    });
  });
}

async function setSessionCompactionRequestInTransaction(
  scopedDb: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    temporalWorkflowId: string | null;
    trigger: schema.CompactRequestTrigger;
  },
): Promise<{ wakeRevision: number; temporalWorkflowId: string }> {
  await scopedDb
    .update(schema.sessions)
    .set({
      compactRequested: true,
      compactRequestTrigger: input.trigger,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.sessions.workspaceId, input.workspaceId),
        eq(schema.sessions.id, input.sessionId),
      ),
    );
  const temporalWorkflowId = input.temporalWorkflowId ?? `session-${input.sessionId}`;
  const wakeRevision = await enqueueSessionWorkflowWakeInTransaction(scopedDb, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    temporalWorkflowId,
    reason: "compaction_requested",
  });
  return { wakeRevision, temporalWorkflowId };
}

export type IdleSessionCompactionRequestResult =
  | { requested: true; wakeRevision: number; temporalWorkflowId: string }
  | {
      requested: false;
      reason:
        | "not_found"
        | "not_idle"
        | "child_session"
        | "already_requested"
        | "below_threshold"
        | "active_goal"
        | "input_wait"
        | "pending_delayed_wake";
    };

/**
 * Request a `proactive` checkpoint for a session that just went idle at its
 * automatic compaction threshold, so the compaction runs now instead of in
 * front of the next message. It reuses the operator request exactly: the same
 * durable flag, workflow wake, and born-running `source="compaction"`
 * maintenance execution, never prompt-queue work.
 *
 * Everything is rechecked under the session row lock: the session must still
 * be idle with no active turn, be a root session, have no pending request, and
 * hold a provider-reported `last_input_tokens` at or above the threshold. A
 * session that already moved on (a queued or running turn) keeps its ordinary
 * pre-inference threshold check instead. A pending operator request is never
 * relabeled.
 *
 * A session with an active goal or a held `wait_for_input` is also left alone:
 * its next continuation or awaited input compacts at the ordinary threshold
 * check, and this request's wake must not pull that obligation's future-dated
 * wake (`goal_idle_backoff`, `session_input_wait_deadline`) forward or let
 * maintenance claim ahead of it.
 */
export async function requestIdleSessionCompactionIfDue(
  db: Database,
  input: { workspaceId: string; sessionId: string; thresholdTokens: number },
): Promise<IdleSessionCompactionRequestResult> {
  return await withWorkspaceSessionActivityRls(db, input.workspaceId, async (scopedDb) => {
    const [session] = await scopedDb
      .select({
        accountId: schema.sessions.accountId,
        temporalWorkflowId: schema.sessions.temporalWorkflowId,
        status: schema.sessions.status,
        activeTurnId: schema.sessions.activeTurnId,
        parentSessionId: schema.sessions.parentSessionId,
        compactRequested: schema.sessions.compactRequested,
        lastInputTokens: schema.sessions.lastInputTokens,
        inputWaitTurnId: schema.sessions.inputWaitTurnId,
        inputWaitUntil: schema.sessions.inputWaitUntil,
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
    if (!session) return { requested: false, reason: "not_found" };
    if (session.status !== "idle" || session.activeTurnId !== null) {
      return { requested: false, reason: "not_idle" };
    }
    if (session.parentSessionId !== null) return { requested: false, reason: "child_session" };
    if (session.compactRequested) return { requested: false, reason: "already_requested" };
    const [activeGoal] = await scopedDb
      .select({ id: schema.sessionGoals.id })
      .from(schema.sessionGoals)
      .where(
        and(
          eq(schema.sessionGoals.workspaceId, input.workspaceId),
          eq(schema.sessionGoals.sessionId, input.sessionId),
          eq(schema.sessionGoals.status, "active"),
        ),
      )
      .limit(1);
    if (activeGoal) return { requested: false, reason: "active_goal" };
    const wait = await sessionInputWaitStateTx(scopedDb, input.workspaceId, input.sessionId, {
      inputWaitTurnId: session.inputWaitTurnId,
      inputWaitUntil: session.inputWaitUntil,
    });
    if (wait.disposition === "held" || wait.disposition === "timeout") {
      return { requested: false, reason: "input_wait" };
    }
    // The wake outbox holds one row per session and coalescing pulls an
    // undelivered wake's deadline to now. A future-dated undelivered wake
    // belongs to another producer's pacing (a retry or backoff); never move it.
    // The margin absorbs clock skew between the host that stamped an
    // immediate wake and the database.
    const [delayedWake] = await scopedDb
      .select({ sessionId: schema.sessionWorkflowWakeOutbox.sessionId })
      .from(schema.sessionWorkflowWakeOutbox)
      .where(
        and(
          eq(schema.sessionWorkflowWakeOutbox.workspaceId, input.workspaceId),
          eq(schema.sessionWorkflowWakeOutbox.sessionId, input.sessionId),
          sql`${schema.sessionWorkflowWakeOutbox.wakeRevision} > ${schema.sessionWorkflowWakeOutbox.deliveredRevision}`,
          sql`${schema.sessionWorkflowWakeOutbox.nextAttemptAt} > now() + interval '5 seconds'`,
        ),
      )
      .limit(1);
    if (delayedWake) return { requested: false, reason: "pending_delayed_wake" };
    if (
      !(input.thresholdTokens > 0) ||
      session.lastInputTokens === null ||
      session.lastInputTokens < input.thresholdTokens
    ) {
      return { requested: false, reason: "below_threshold" };
    }
    const requested = await setSessionCompactionRequestInTransaction(scopedDb, {
      accountId: session.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      temporalWorkflowId: session.temporalWorkflowId,
      trigger: "proactive",
    });
    return { requested: true, ...requested };
  });
}

/** Who asked for the pending compaction, or null when none is pending. A
 * request written by an older binary carries no label and reads as operator. */
export async function sessionCompactionRequestTrigger(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<schema.CompactRequestTrigger | null> {
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const [session] = await scopedDb
      .select({
        compactRequested: schema.sessions.compactRequested,
        compactRequestTrigger: schema.sessions.compactRequestTrigger,
      })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    if (session?.compactRequested !== true) return null;
    return session.compactRequestTrigger ?? "operator";
  });
}

/**
 * Prepare a Codex remote_v2 session for a turn on another provider's model.
 * Without a Codex checkpoint in its active history the session switches to
 * portable compaction at once. With one, which only Codex can read, this
 * requests a forced compaction instead: the turn's pre-turn compaction
 * rebuilds a portable summary from the stored transcript and switches the
 * session in the same transaction that installs it, so a failed rebuild is
 * simply requested again by the next such turn. A portable session is left
 * untouched (null). With `attempt`, the write happens only while that exact
 * turn attempt still owns the session ("fenced" otherwise), so a stale or
 * superseded claim never converts the chat.
 */
export async function convertSessionToPortableCompactionForModelSwitch(
  db: Database,
  workspaceId: string,
  sessionId: string,
  attempt?: { turnId: string; executionGeneration: number; attemptId: string },
): Promise<
  { codexCompactionMode: "remote_v2" | "portable"; compactRequested: boolean } | null | "fenced"
> {
  return await withWorkspaceSessionActivityRls(db, workspaceId, async (scopedDb) => {
    if (attempt) {
      const fence = await lockTurnAttemptWriteFenceTx(scopedDb as unknown as Database, {
        workspaceId,
        sessionId,
        ...attempt,
      });
      if (!fence.allowed) return "fenced";
    }
    const checkpoint = sql`exists (
      select 1 from session_history_items history
      cross join lateral (select history.item_ordered::jsonb as item offset 0) decoded
      where history.workspace_id = ${workspaceId}
        and history.session_id = ${sessionId}
        and history.active = true
        and decoded.item ->> 'type' = 'compaction'
        and jsonb_typeof(decoded.item -> 'encrypted_content') = 'string'
        and decoded.item ->> 'encrypted_content' <> ''
    )`;
    const [converted] = await scopedDb
      .update(schema.sessions)
      .set({
        codexCompactionMode: sql`case when ${checkpoint} then 'remote_v2' else 'portable' end`,
        compactRequested: sql`${schema.sessions.compactRequested} or ${checkpoint}`,
        // A request this conversion creates is operator-labeled (NULL); only a
        // request already pending keeps its own label, so a stale label copied
        // by a fork can never relabel it.
        compactRequestTrigger: sql`case when ${schema.sessions.compactRequested}
          then ${schema.sessions.compactRequestTrigger} else null end`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          eq(schema.sessions.id, sessionId),
          eq(schema.sessions.codexCompactionMode, "remote_v2"),
        ),
      )
      .returning({
        codexCompactionMode: schema.sessions.codexCompactionMode,
        compactRequested: schema.sessions.compactRequested,
      });
    if (!converted) return null;
    return {
      codexCompactionMode: converted.codexCompactionMode === "portable" ? "portable" : "remote_v2",
      compactRequested: converted.compactRequested,
    };
  });
}

/** Read the durable /compact request without consuming it. The exact current
 * turn attempt clears the flag in the same transaction that installs the new
 * active history, so a failed or superseded summarizer cannot lose the request.
 */
export async function isSessionCompactionRequested(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  return await readInWorkspace(db, workspaceId, async (scopedDb) => {
    const [session] = await scopedDb
      .select({ compactRequested: schema.sessions.compactRequested })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)))
      .limit(1);
    return session?.compactRequested === true;
  });
}
