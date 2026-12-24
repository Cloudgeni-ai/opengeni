import * as schema from "../schema";
import { and, asc, desc, eq, gt, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "../database";
import { notWaitingForMachineOwnerSql, sessionMachineOwnerSubject } from "../machine-owner-wait";
import { rawRows } from "../database";
import { validateScheduledTargetExecutionAtClaim } from "../scheduled-tasks/runs";
import { sessionInputHoldTx, systemUpdatePastHoldSql } from "../session-input-hold";
import { steerClaimRefusedSql, steerGivenSequenceSql } from "../steer-order";

/** Sources of a turn that a person's message started. */
const PERSON_TURN_SOURCES = ["user", "api"];

/**
 * When the current turn's own direction was given, or null when any Steer may
 * take over from it: a turn no person's message started (a goal continuation,
 * an automation, an agent message), or one whose time is unknown.
 */
async function currentTurnGivenSequence(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<number | null> {
  const [current] = await db
    .select({ given: steerGivenSequenceSql() })
    .from(schema.sessionTurns)
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, sessionId),
        eq(schema.sessionTurns.id, turnId),
        inArray(schema.sessionTurns.source, PERSON_TURN_SOURCES),
      ),
    )
    .limit(1);
  return current?.given == null ? null : Number(current.given);
}

// The states below are written out, not bound: a partial index serves only a
// statement whose text shows its condition, whatever plan PostgreSQL keeps.

/** The chat's queued Steer messages other than the current turn's own. */
function waitingSteerPrompt(workspaceId: string, sessionId: string, turnId: string) {
  const turns = schema.sessionTurns;
  return and(
    eq(turns.workspaceId, workspaceId),
    eq(turns.sessionId, sessionId),
    sql`${turns.status} = 'queued'`,
    ne(turns.id, turnId),
    sql`${turns.metadata} ->> 'delivery' = 'steer'`,
  );
}

function pendingAgentSteer(workspaceId: string, sessionId: string) {
  const updates = schema.sessionSystemUpdates;
  return and(
    eq(updates.workspaceId, workspaceId),
    eq(updates.sessionId, sessionId),
    sql`${updates.kind} = 'agent_steer_instruction'`,
    sql`${updates.state} = 'pending'`,
  );
}

/**
 * The next queued Steer message that can take over from this current turn, or
 * null. The newest direction wins: only a Steer given after the current turn's
 * own message takes over. It counts however it was accepted: while the turn
 * ran, before the turn was claimed (it then carries no deferral facts), or as
 * an older queued message Steered later. A Steer that waits for the personal
 * machine's owner cannot run, so it must not hand the owner's turn over to it.
 * One whose claim was refused comes after every other one.
 * The model-step handover and the handover of an ownerless wait
 * (`resolveWaitingSteerInTransaction`) both read this.
 */
export async function pendingSteerPromptId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const turns = schema.sessionTurns;
  const waiting = await db
    .select({
      id: turns.id,
      refused: sql<boolean>`${steerClaimRefusedSql()}`,
    })
    .from(turns)
    .where(waitingSteerPrompt(workspaceId, sessionId, turnId))
    .orderBy(asc(turns.position), asc(turns.createdAt), asc(turns.id));
  // Nearly always there is none, and this runs before every model request.
  // Planning the event lookups costs more than running them, so every time
  // needed is read in one plain query.
  if (waiting.length === 0) return null;
  const times = await db
    .select({ id: turns.id, source: turns.source, given: steerGivenSequenceSql() })
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, workspaceId),
        inArray(turns.id, [turnId, ...waiting.map((row) => row.id)]),
      ),
    );
  const givenAt = new Map(
    times.map((row) => [row.id, row.given === null ? Infinity : Number(row.given)]),
  );
  const own = times.find((row) => row.id === turnId);
  const current =
    own?.given != null && PERSON_TURN_SOURCES.includes(own.source) ? Number(own.given) : -Infinity;
  const given = (row: { id: string }) => givenAt.get(row.id) ?? Infinity;
  const newer = waiting.filter((row) => given(row) > current);
  if (newer.length === 0) return null;
  const owner = await sessionMachineOwnerSubject(db, { accountId: null, workspaceId, sessionId });
  const runnable = new Set(
    (
      await db
        .select({ id: turns.id })
        .from(turns)
        .where(
          and(
            eq(turns.workspaceId, workspaceId),
            inArray(
              turns.id,
              newer.map((row) => row.id),
            ),
            notWaitingForMachineOwnerSql(owner),
          ),
        )
    ).map((row) => row.id),
  );
  const [next] = newer
    .filter((row) => runnable.has(row.id))
    .sort(
      (left, right) =>
        Number(left.refused) - Number(right.refused) ||
        (given(left) === given(right) ? 0 : given(left) - given(right)),
    );
  return next?.id ?? null;
}

/** The chat's pending Agent Steer. There is at most one: a newer one replaces it. */
export async function pendingAgentSteerUpdateId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  options: { lock?: boolean } = {},
): Promise<string | null> {
  const updates = schema.sessionSystemUpdates;
  const query = db
    .select({ id: updates.id })
    .from(updates)
    .where(pendingAgentSteer(workspaceId, sessionId))
    .limit(1);
  const [pending] = await (options.lock ? query.for("update") : query);
  return pending?.id ?? null;
}

/**
 * The pending Agent Steer that may start a turn, locked for the caller. One that
 * an input hold covers (it was already pending when admission failed) starts
 * nothing and holds nothing back until another turn has started. The claim, the
 * peek and the settlement of a failed claim must all see the same one.
 */
export async function runnableAgentSteerUpdateIdTx(
  tx: Database,
  workspaceId: string,
  sessionId: string,
): Promise<string | null> {
  const updateId = await pendingAgentSteerUpdateId(tx, workspaceId, sessionId, { lock: true });
  if (updateId === null) return null;
  // A pending Agent Steer lifts every hold that does not cover it.
  return (await sessionInputHoldTx(tx, workspaceId, sessionId)) === null ? updateId : null;
}

/**
 * Whether the pending Agent Steer was given after `sequence`. Its own
 * `steer_requested` event says when. Only Steers given since are read, and a
 * newer one always replaces the pending one, so this stays a point lookup
 * however long the chat is.
 */
export async function agentSteerGivenAfter(
  db: Database,
  workspaceId: string,
  sessionId: string,
  updateId: string,
  sequence: number,
): Promise<boolean> {
  const events = schema.sessionEvents;
  const [given] = await db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, workspaceId),
        eq(events.sessionId, sessionId),
        eq(events.type, "session.control.steer_requested"),
        gt(events.sequence, sequence),
        sql`${events.payload} ->> 'targetUpdateId' = ${updateId}`,
      ),
    )
    .limit(1);
  return given !== undefined;
}

/**
 * A pending Agent Steer that takes over from this current turn, or null. One
 * given before the turn's own message can still be pending: a voice delegation
 * takes no session updates in, and neither does a turn whose person did not
 * cause it. The person's newer direction then runs, and the instruction after it.
 */
export async function pendingAgentSteerId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const pending = await pendingAgentSteerUpdateId(db, workspaceId, sessionId);
  if (pending === null) return null;
  const given = await currentTurnGivenSequence(db, workspaceId, sessionId, turnId);
  if (given === null) return pending;
  return (await agentSteerGivenAfter(db, workspaceId, sessionId, pending, given)) ? pending : null;
}

/**
 * Correlated predicate over `session_system_updates`: the update delivers a run
 * that interrupts the chat whoever started its turn (`steersAnyTurn`, decided
 * for the run when it was dispatched). Like the rule below, the run must be
 * deliverable as it stands, and turning the option off applies at once. The
 * outer columns are written out, as in `steerGivenSequenceSql`.
 */
function interruptingRunUpdateSql(): SQL {
  return sql`(session_system_updates.kind = 'scheduled_occurrence' and exists (
    select 1 from scheduled_task_runs interrupting_run
    join scheduled_tasks interrupting_task
      on interrupting_task.workspace_id = interrupting_run.workspace_id
      and interrupting_task.id = interrupting_run.task_id
    where interrupting_run.workspace_id = session_system_updates.workspace_id
      and interrupting_run.id = session_system_updates.scheduled_task_run_id
      and interrupting_run.status = 'dispatched'
      and interrupting_run.steer_outcome = 'interrupts'
      and interrupting_run.accepted_execution_snapshot is not null
      and interrupting_task.steers_any_turn
      and interrupting_task.overlap_policy = 'steer'
      and interrupting_task.status = 'active'
      and interrupting_task.deleted_at is null))`;
}

/** What may start the chat's next turn ahead of its ordinary queued messages. */
export type RunnableMachineSteer = {
  /** The pending Agent Steer (`runnableAgentSteerUpdateIdTx`). */
  agentSteerId: string | null;
  /** Without one: the oldest pending automation run that interrupts the chat. */
  interruptingRunUpdateId: string | null;
};

/** One locked read for both, so an ordinary claim costs what it did before. */
export async function runnableMachineSteerTx(
  tx: Database,
  workspaceId: string,
  sessionId: string,
): Promise<RunnableMachineSteer> {
  const updates = schema.sessionSystemUpdates;
  const [pending] = await tx
    .select({ id: updates.id, kind: updates.kind })
    .from(updates)
    .where(
      and(
        eq(updates.workspaceId, workspaceId),
        eq(updates.sessionId, sessionId),
        eq(updates.state, "pending"),
        or(eq(updates.kind, "agent_steer_instruction"), interruptingRunUpdateSql()),
      ),
    )
    .orderBy(sql`${updates.kind} = 'scheduled_occurrence'`, asc(updates.createdAt), asc(updates.id))
    .limit(1)
    .for("update");
  if (!pending) return { agentSteerId: null, interruptingRunUpdateId: null };
  const hold = await sessionInputHoldTx(tx, workspaceId, sessionId);
  // A pending Agent Steer lifts every hold that does not cover it.
  if (hold === null)
    return pending.kind === "agent_steer_instruction"
      ? { agentSteerId: pending.id, interruptingRunUpdateId: null }
      : { agentSteerId: null, interruptingRunUpdateId: pending.id };
  const [past] = await tx
    .select({ id: updates.id })
    .from(updates)
    .where(
      and(
        eq(updates.workspaceId, workspaceId),
        eq(updates.sessionId, sessionId),
        eq(updates.state, "pending"),
        interruptingRunUpdateSql(),
        systemUpdatePastHoldSql(tx, workspaceId, sessionId, hold),
      ),
    )
    .orderBy(asc(updates.createdAt), asc(updates.id))
    .limit(1);
  return { agentSteerId: null, interruptingRunUpdateId: past?.id ?? null };
}

/**
 * A waiting automation run that takes over from this current turn, whoever
 * started it, or null. As with an Agent Steer, the newest direction wins: a
 * person's message given after the run arrived runs first, and the run follows.
 */
export async function pendingInterruptingRunUpdateId(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<string | null> {
  const updates = schema.sessionSystemUpdates;
  const runs = schema.scheduledTaskRuns;
  const events = schema.sessionEvents;
  const waiting = await db
    .select({
      id: updates.id,
      runId: runs.id,
      given: events.sequence,
      session: schema.sessions,
    })
    .from(updates)
    .innerJoin(
      runs,
      and(eq(runs.workspaceId, updates.workspaceId), eq(runs.id, updates.scheduledTaskRunId)),
    )
    .innerJoin(
      events,
      and(eq(events.workspaceId, updates.workspaceId), eq(events.id, runs.triggerEventId)),
    )
    .innerJoin(
      schema.sessions,
      and(
        eq(schema.sessions.workspaceId, updates.workspaceId),
        eq(schema.sessions.id, updates.sessionId),
      ),
    )
    .where(
      and(
        eq(updates.workspaceId, workspaceId),
        eq(updates.sessionId, sessionId),
        eq(updates.state, "pending"),
        interruptingRunUpdateSql(),
      ),
    )
    .orderBy(desc(events.sequence));
  if (waiting.length === 0) return null;
  const given = await currentTurnGivenSequence(db, workspaceId, sessionId, turnId);
  if (given !== null && (await waitedMessageAwaitsItsFirstStep(db, workspaceId, turnId)))
    return null;
  if (await messageFollowsRunningRun(db, workspaceId, sessionId, turnId)) return null;
  for (const run of waiting) {
    if (given !== null && Number(run.given) <= given) return null;
    // The claim's own check: a run it would refuse, for example because the
    // chat's tools changed since the dispatch, must not end this turn.
    const denial = await validateScheduledTargetExecutionAtClaim(db, {
      accountId: run.session.accountId,
      workspaceId,
      session: run.session,
      runId: run.runId,
    });
    if (denial === null) return run.id;
  }
  return null;
}

/** The single predicate for a Steer waiting for a running turn's next model step. */
export async function pendingSteerExists(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  const waiting = await waitingSteer(db, workspaceId, sessionId, turnId);
  if (waiting !== "interrupting_run") return waiting !== null;
  return (await pendingInterruptingRunUpdateId(db, workspaceId, sessionId, turnId)) !== null;
}

/**
 * Correlated predicate over `message`, a `session_turns` row: an interrupting
 * run's turn, `run_turn`, ended after the message was accepted.
 */
const RUN_TURN_ENDED_WHILE_MESSAGE_WAITED = sql`exists (
    select 1 from scheduled_task_runs waited_for
    where waited_for.workspace_id = run_turn.workspace_id
      and waited_for.id = run_turn.scheduled_task_run_id
      and waited_for.steer_outcome = 'interrupts')
  and run_turn.workspace_id = message.workspace_id
  and run_turn.session_id = message.session_id
  and run_turn.finished_at > message.created_at`;

/**
 * Whether the chat's oldest ordinary message that can run goes ahead of the
 * next interrupting run: it already waited for one, and no other ordinary
 * message has had its turn since. So runs and waiting messages take turns.
 * `waits` tells which messages wait for the personal machine's owner.
 */
export async function queuedMessageGoesBeforeRun(
  tx: Database,
  session: Pick<typeof schema.sessions.$inferSelect, "id" | "workspaceId">,
  waits: SQL,
): Promise<boolean> {
  const [row] = await rawRows<{ first: boolean }>(
    tx,
    sql`with message as (
        select id, workspace_id, session_id, created_at from session_turns
        where workspace_id = ${session.workspaceId} and session_id = ${session.id}
          and status = 'queued' and source in ('user', 'api')
          and metadata->>'delivery' is distinct from 'steer' and not ${waits}
        order by position, created_at, id limit 1)
      select exists (
        select 1 from message join session_turns run_turn on ${RUN_TURN_ENDED_WHILE_MESSAGE_WAITED}
        where not exists (
          select 1 from session_turns since
          where since.workspace_id = message.workspace_id
            and since.session_id = message.session_id
            and since.source in ('user', 'api')
            and since.metadata->>'delivery' is distinct from 'steer'
            and since.started_at > run_turn.started_at)) as first`,
  );
  return row?.first === true;
}

/**
 * Whether this turn is an interrupting run's at work, and a person's message
 * goes next (`queuedMessageGoesBeforeRun`). Another run could not start before
 * that message, so it doesn't end this turn: the message's turn would then
 * take over the unfinished run's instructions. A run that only waits, for an
 * approval, an answer or capacity, is still replaced.
 */
async function messageFollowsRunningRun(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  const turns = schema.sessionTurns;
  const runs = schema.scheduledTaskRuns;
  const [run] = await db
    .select({ id: runs.id })
    .from(turns)
    .innerJoin(
      runs,
      and(eq(runs.workspaceId, turns.workspaceId), eq(runs.id, turns.scheduledTaskRunId)),
    )
    .where(
      and(
        eq(turns.workspaceId, workspaceId),
        eq(turns.id, turnId),
        eq(turns.status, "running"),
        eq(runs.steerOutcome, "interrupts"),
      ),
    )
    .limit(1);
  if (!run) return false;
  const owner = await sessionMachineOwnerSubject(db, { accountId: null, workspaceId, sessionId });
  const [message] = await db
    .select({ id: turns.id })
    .from(turns)
    .where(
      and(
        eq(turns.workspaceId, workspaceId),
        eq(turns.sessionId, sessionId),
        eq(turns.status, "queued"),
        inArray(turns.source, PERSON_TURN_SOURCES),
        sql`${turns.metadata} ->> 'delivery' is distinct from 'steer'`,
        notWaitingForMachineOwnerSql(owner),
      ),
    )
    .limit(1);
  return message !== undefined;
}

/**
 * Whether this current turn is a person's message that waited for an
 * interrupting run and has not come through its first model step. The next run
 * leaves it alone until then: a message taken over before the model answered
 * it would never use its own files, model and approvals. A step that goes on to
 * another one has made a tool call.
 */
async function waitedMessageAwaitsItsFirstStep(
  db: Database,
  workspaceId: string,
  turnId: string,
): Promise<boolean> {
  const [row] = await rawRows<{ awaits: boolean }>(
    db,
    sql`select exists (
        select 1 from session_turns message
        join session_turns run_turn on ${RUN_TURN_ENDED_WHILE_MESSAGE_WAITED}
        where message.workspace_id = ${workspaceId} and message.id = ${turnId}
          and message.source in ('user', 'api') and message.status <> 'requires_action'
          and not exists (
            select 1 from session_events called
            where called.workspace_id = message.workspace_id and called.turn_id = message.id
              and called.type = 'agent.toolCall.created')) as awaits`,
  );
  return row?.awaits === true;
}

/**
 * What waits in the chat that could take over from its running turn, one field
 * for each kind of Steer. A new kind needs a field here: nothing else is looked
 * at when none is set.
 */
export type SteersInChat = {
  /** A queued Steer message, whenever it was given. */
  prompt: boolean;
  /** An Agent Steer, whenever it was given. */
  agent: boolean;
  /**
   * A later run of the automation that owns the running turn, and that
   * automation hands its running turn over (`overlapPolicy: "steer"`). Only the
   * automation's own turn yields to it: a person's turn, a goal continuation or
   * another automation's run never matches, so they finish first and the run is
   * delivered after them as usual.
   */
  ownRun: boolean;
  /** A run that may take over from any turn (`pendingInterruptingRunUpdateId`
   * decides against the turn's own message). */
  interruptingRun: boolean;
};

/**
 * One row with every kind. It runs before every model request and nearly always
 * finds nothing, so it is one question, and one that can leave with BEGIN.
 *
 * A run must be deliverable as it stands (dispatched with its accepted
 * execution, the claim's own preclaim rule), so one the claim would refuse
 * never ends the turn for nothing.
 */
export function steersInChatQuery(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
): Promise<SteersInChat[]> {
  return rawRows<SteersInChat>(
    db,
    sql`select
        exists (
          select 1 from ${schema.sessionTurns}
          where ${waitingSteerPrompt(workspaceId, sessionId, turnId)}
        ) as prompt,
        exists (
          select 1 from ${schema.sessionSystemUpdates}
          where ${pendingAgentSteer(workspaceId, sessionId)}
        ) as agent,
        coalesce(bool_or(running_run.task_id = task.id and running_run.id <> waiting_run.id), false)
          as "ownRun",
        coalesce(bool_or(task.steers_any_turn and waiting_run.steer_outcome = 'interrupts'), false)
          as "interruptingRun"
      from ${schema.sessionSystemUpdates} waiting
      join ${schema.scheduledTaskRuns} waiting_run
        on waiting_run.workspace_id = waiting.workspace_id
        and waiting_run.id = waiting.scheduled_task_run_id
        and waiting_run.status = 'dispatched'
        and waiting_run.accepted_execution_snapshot is not null
      join ${schema.scheduledTasks} task
        on task.workspace_id = waiting_run.workspace_id
        and task.id = waiting_run.task_id
        and task.overlap_policy = 'steer'
        and task.status = 'active'
        and task.deleted_at is null
      left join ${schema.sessionTurns} running_turn
        on running_turn.workspace_id = waiting.workspace_id
        and running_turn.session_id = waiting.session_id
        and running_turn.id = ${turnId}
      left join ${schema.scheduledTaskRuns} running_run
        on running_run.workspace_id = running_turn.workspace_id
        and running_run.id = running_turn.scheduled_task_run_id
      where waiting.workspace_id = ${workspaceId}
        and waiting.session_id = ${sessionId}
        and waiting.kind = 'scheduled_occurrence'
        and waiting.state = 'pending'`,
  );
}

/**
 * The part of `pendingSteerExists` that takes no lock, since it runs before
 * every model request. `interrupting_run` is a run that may take over: only
 * `pendingInterruptingRunUpdateId`, which locks the run as its claim does, says
 * whether it does. `asked` is the answer to `steersInChatQuery`, for a caller
 * that sent it earlier in the same transaction.
 */
export async function waitingSteer(
  db: Database,
  workspaceId: string,
  sessionId: string,
  turnId: string,
  asked?: SteersInChat[],
): Promise<"steer" | "interrupting_run" | null> {
  const [chat] = asked ?? (await steersInChatQuery(db, workspaceId, sessionId, turnId));
  if (!chat) return null;
  if (chat.prompt && (await pendingSteerPromptId(db, workspaceId, sessionId, turnId)) !== null)
    return "steer";
  if (chat.agent && (await pendingAgentSteerId(db, workspaceId, sessionId, turnId)) !== null)
    return "steer";
  if (chat.ownRun && !(await messageFollowsRunningRun(db, workspaceId, sessionId, turnId)))
    return "steer";
  return chat.interruptingRun ? "interrupting_run" : null;
}
