import * as schema from "../../schema";
import { omitOutputOnlyHistoryItemFields } from "@opengeni/codex";
import {
  SessionGoalSnapshot,
  SessionSystemUpdatePayload,
  sessionSystemUpdateBatchHistoryItem,
} from "@opengeni/contracts";
import { and, asc, desc, eq, exists, inArray, lte, ne, not, sql } from "drizzle-orm";
import { isAgentTaskNewsSql } from "../../agent-tasks/deliver";
import { type AgentTaskNews, tellAgentTaskNews } from "../../agent-tasks/news";
import { withLosslessContentWriteVersion } from "../../lossless-json";
import {
  markScheduledTaskRunAuthorityRejectedInTransaction,
  validateScheduledTargetExecutionAtClaim,
} from "../../scheduled-tasks/runs";
import { markVideoGenerationTerminalUpdateInTransaction } from "../../video-generation";
import { type ConsumedChildEvidence, consumedChildLifecycleSessionIds } from "../child-results";
import type { SessionEventInsertWithPayload } from "../row-types";
import {
  MAX_INTERNAL_UPDATE_BATCH_MEMBERS,
  automationNamesForUpdatesInTransaction,
  internalUpdateEventMember,
  pendingInboxReadWindow,
  planInboxBatch,
  recognizedInboxPayload,
  refusalOfMessageFromPersonWhoLeft,
  refusePendingUpdateInTransaction,
  systemUpdatesInModelOrder,
} from "../system-update-batches";
import { mapSessionSystemUpdate } from "../system-updates";
import { namingRefusedUpdate, type RefusedSystemUpdate, whileAdmitting } from "../update-refusal";
import { isPassiveCommandNotice, passiveCommandNoticeSql } from "../work-peek";
import type { ClaimScope } from "./scope";

type DeliveredUpdateRow = typeof schema.sessionSystemUpdates.$inferSelect;
type RefusedMessage = {
  update: RefusedSystemUpdate & { errorClass: string };
  payload: Record<string, unknown>;
};

/** Moves the pending machine input a turn receives into its model memory batch, or rejects each update that no longer applies. */
export async function deliverPendingUpdates(
  scope: ClaimScope,

  accountId: string,
  turnId: string,
  turnGeneration: number,
  nextSequence: number,
  occurredAt: Date,
  triggerEventId?: string,
  options: {
    supersedeGoalContinuations?: boolean;
    deliverUpdates?: boolean;
    pendingEventSequenceBeforeOrAt?: number;
    commandOnlyMayRun?: boolean;
    receivingTurn?: typeof schema.sessionTurns.$inferSelect;
    /** Read before older input: the automation run that interrupts the chat, or the tasks it lost. */
    firstUpdateId?: string | null;
    /** What each pending message of task news tells (`refreshAgentTaskNews`). */
    taskNews?: ReadonlyMap<string, AgentTaskNews>;
  } = {},
): Promise<{
  receiverContext: typeof schema.sessionTurns.$inferSelect | null;
  selectionNotes: Record<string, string>;
  /** Some of this input came from a credential limited to selected workspaces. */
  limitedCredential: boolean;
  count: number;
  lastSequence: number;
  triggerEventId: string | null;
  historyItemId: string | null;
  historyItem: Record<string, unknown> | null;
  /** Durable delivery time written to every delivered member. */
  deliveredAt: Date;
  updates: Array<typeof schema.sessionSystemUpdates.$inferSelect>;
  /** Deduped children the delivered batch reports on, in delivery order. */
  childSessionIds: ConsumedChildEvidence[];
  events: SessionEventInsertWithPayload[];
  event: SessionEventInsertWithPayload | null;
  /** Dropped here because the turn already runs; their events are in `events`. */
  refused: Array<RefusedMessage["update"]>;
}> {
  const { tx, workspaceId, input, session } = scope;
  const { sessionId } = input;
  const withinPendingUpdateBoundary =
    options.pendingEventSequenceBeforeOrAt === undefined
      ? undefined
      : exists(
          tx
            .select({ value: sql`1` })
            .from(schema.sessionEvents)
            .where(
              and(
                eq(schema.sessionEvents.workspaceId, workspaceId),
                eq(schema.sessionEvents.sessionId, sessionId),
                eq(schema.sessionEvents.type, "system.update.pending"),
                lte(schema.sessionEvents.sequence, options.pendingEventSequenceBeforeOrAt),
                sql`${schema.sessionEvents.payload} ->> 'updateId' = ${schema.sessionSystemUpdates.id}::text`,
              ),
            ),
        );
  // The turn already runs, so a refusal can't end its claim: the update is
  // dropped here, with the event that settling a refused claim writes.
  const turnAlreadyRuns = options.pendingEventSequenceBeforeOrAt !== undefined;
  const refusals: RefusedMessage[] = [];
  const refuseIfPersonLeft = async (update: DeliveredUpdateRow): Promise<boolean> => {
    const refusal = await refusalOfMessageFromPersonWhoLeft(tx, session, update);
    if (!refusal) return false;
    if (!turnAlreadyRuns) throw namingRefusedUpdate(update, refusal);
    const dropped = await refusePendingUpdateInTransaction(tx, session, update.id, refusal.name);
    if (dropped)
      refusals.push({
        update: { id: update.id, kind: update.kind, errorClass: refusal.name },
        payload: dropped.payload,
      });
    return true;
  };
  let [agentSteer] =
    options.deliverUpdates === false
      ? []
      : await tx
          .select()
          .from(schema.sessionSystemUpdates)
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, sessionId),
              eq(schema.sessionSystemUpdates.state, "pending"),
              eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
              withinPendingUpdateBoundary,
            ),
          )
          .orderBy(
            desc(schema.sessionSystemUpdates.createdAt),
            desc(schema.sessionSystemUpdates.id),
          )
          .limit(1)
          .for("update");
  // Before it replaces anything: a dropped Steer supersedes no goal work.
  if (turnAlreadyRuns && agentSteer && (await refuseIfPersonLeft(agentSteer)))
    agentSteer = undefined;
  const supersededGoalUpdates =
    agentSteer || options.supersedeGoalContinuations
      ? await tx
          .update(schema.sessionSystemUpdates)
          .set({ state: "superseded" })
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, sessionId),
              eq(schema.sessionSystemUpdates.kind, "goal_continuation"),
              eq(schema.sessionSystemUpdates.state, "pending"),
              withinPendingUpdateBoundary,
            ),
          )
          .returning({
            id: schema.sessionSystemUpdates.id,
            kind: schema.sessionSystemUpdates.kind,
            payload: schema.sessionSystemUpdates.payload,
            payloadCodecVersion: schema.sessionSystemUpdates.payloadCodecVersion,
          })
      : [];
  for (const update of supersededGoalUpdates) {
    // Already superseded: one this image cannot read has no goal work to reset.
    const payload = recognizedInboxPayload(update);
    if (payload?.type !== "goal_continuation") continue;
    await tx
      .update(schema.sessionGoals)
      .set({
        autoContinuations: 0,
        noProgressStreak: 0,
        updatedAt: occurredAt,
      })
      .where(
        and(
          eq(schema.sessionGoals.workspaceId, workspaceId),
          eq(schema.sessionGoals.sessionId, sessionId),
          eq(schema.sessionGoals.id, payload.goalId),
          eq(schema.sessionGoals.version, payload.goalVersion),
          eq(schema.sessionGoals.status, "active"),
        ),
      );
  }
  const supersededGoalUpdateIds = supersededGoalUpdates.map((update) => update.id);
  const ordinary =
    options.deliverUpdates === false
      ? []
      : await tx
          .select()
          .from(schema.sessionSystemUpdates)
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, sessionId),
              eq(schema.sessionSystemUpdates.state, "pending"),
              ne(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
              withinPendingUpdateBoundary,
              // Task news is worked out as a turn starts, so it never joins one that runs.
              turnAlreadyRuns ? not(isAgentTaskNewsSql) : undefined,
            ),
          )
          .orderBy(
            ...(options.firstUpdateId
              ? [desc(eq(schema.sessionSystemUpdates.id, options.firstUpdateId))]
              : []),
            // Command notices are retained context, not a reason to
            // strand later actionable input behind the read limit. A
            // passive idle-containment notice sorts after real command
            // results so it can only ride along, never lead a batch
            // that the planner then closes on it alone.
            sql`case when ${passiveCommandNoticeSql()} then 2 when ${schema.sessionSystemUpdates.kind} = 'background_command_result' then 1 else 0 end`,
            asc(schema.sessionSystemUpdates.createdAt),
            asc(schema.sessionSystemUpdates.id),
          )
          .limit(MAX_INTERNAL_UPDATE_BATCH_MEMBERS + (agentSteer ? 0 : 1))
          .for("update");
  const updates = pendingInboxReadWindow(
    agentSteer ? [agentSteer, ...ordinary] : ordinary,
    options.supersedeGoalContinuations === true,
  );
  if (updates.length === 0 && supersededGoalUpdateIds.length === 0 && refusals.length === 0) {
    return {
      receiverContext: null,
      selectionNotes: {},
      limitedCredential: false,
      count: 0,
      lastSequence: nextSequence - 1,
      triggerEventId: null,
      historyItemId: null,
      historyItem: null,
      deliveredAt: occurredAt,
      updates: [],
      childSessionIds: [],
      events: [],
      event: null,
      refused: [],
    };
  }
  const validUpdates: typeof updates = [];
  const cancelledUpdateIds: string[] = [];
  const scheduledTaskInactiveUpdateIds: string[] = [];
  const authorityRejectedUpdateIds: string[] = [];
  const unrecognizedUpdateIds: string[] = [];
  // Retained so later consumers of the delivered batch (the child
  // read-fence advance) reuse this exact validation instead of parsing
  // the same payloads a second time.
  const parsedPayloadsById = new Map<string, SessionSystemUpdatePayload>();
  for (const update of updates) {
    // A kind or payload this image cannot parse is a bounded, visible
    // condition, never an endless re-peek: mark that one row failed
    // and record `unrecognized_kind` on the timeline; the rest of the
    // batch is claimed normally.
    const parsedPayload = recognizedInboxPayload(update);
    if (parsedPayload) parsedPayloadsById.set(update.id, parsedPayload);
    if (!parsedPayload) {
      await tx
        .update(schema.sessionSystemUpdates)
        .set({ state: "failed" })
        .where(eq(schema.sessionSystemUpdates.id, update.id));
      unrecognizedUpdateIds.push(update.id);
      continue;
    }
    const scheduledAuthorityDenial = update.scheduledTaskRunId
      ? await whileAdmitting(update, () =>
          validateScheduledTargetExecutionAtClaim(tx, {
            accountId,
            workspaceId,
            session: session!,
            runId: update.scheduledTaskRunId!,
          }),
        )
      : null;
    if (update.scheduledTaskRunId && scheduledAuthorityDenial) {
      const scheduledTaskInactive =
        scheduledAuthorityDenial === "scheduled_task_inactive_before_claim";
      if (!scheduledTaskInactive) {
        await markScheduledTaskRunAuthorityRejectedInTransaction(tx, {
          workspaceId,
          sessionId,
          runId: update.scheduledTaskRunId,
          error: scheduledAuthorityDenial,
        });
      }
      await tx
        .update(schema.sessionSystemUpdates)
        .set({ state: scheduledTaskInactive ? "cancelled" : "failed" })
        .where(eq(schema.sessionSystemUpdates.id, update.id));
      if (scheduledTaskInactive) {
        scheduledTaskInactiveUpdateIds.push(update.id);
      } else {
        authorityRejectedUpdateIds.push(update.id);
      }
      continue;
    }
    if (input.validatePendingSystemUpdateAuthority) {
      // What this check throws never names the update: it also reads the chat,
      // its settings and its connections. Its own refusals return `reject`.
      const pending = whileAdmitting(update, () => mapSessionSystemUpdate(update));
      const validation = await input.validatePendingSystemUpdateAuthority(tx, pending);
      if (validation.action === "reject") {
        await tx
          .update(schema.sessionSystemUpdates)
          // Classification is immutable accepted content. Authority
          // rejection is represented by the lifecycle state and its
          // cancellation evidence, not by rewriting the occurrence.
          .set({ state: "failed" })
          .where(eq(schema.sessionSystemUpdates.id, update.id));
        authorityRejectedUpdateIds.push(update.id);
        continue;
      }
    }
    if (!(turnAlreadyRuns && update === agentSteer) && (await refuseIfPersonLeft(update))) continue;
    const payload = update.payload;
    if (payload.type === "goal_continuation") {
      const goalId = typeof payload.goalId === "string" ? payload.goalId : null;
      const goalVersion = typeof payload.goalVersion === "number" ? payload.goalVersion : null;
      const [goal] = goalId
        ? await tx
            .select({
              status: schema.sessionGoals.status,
              version: schema.sessionGoals.version,
            })
            .from(schema.sessionGoals)
            .where(
              and(
                eq(schema.sessionGoals.workspaceId, workspaceId),
                eq(schema.sessionGoals.sessionId, sessionId),
                eq(schema.sessionGoals.id, goalId),
              ),
            )
            .for("update")
            .limit(1)
        : [];
      if (!goal || goal.status !== "active" || goal.version !== goalVersion) {
        await tx
          .update(schema.sessionSystemUpdates)
          .set({ state: "cancelled" })
          .where(eq(schema.sessionSystemUpdates.id, update.id));
        cancelledUpdateIds.push(update.id);
        continue;
      }
    }
    validUpdates.push(update);
  }
  // Tasks the chat lost never start a turn: they come right after what does,
  // which may have been rejected above.
  const onlyLoss = (update: DeliveredUpdateRow) => {
    const told = options.receivingTurn ? undefined : options.taskNews?.get(update.id);
    return told !== undefined && told.assignments.length + told.groups.length === 0;
  };
  const starting = validUpdates.filter((update) => !onlyLoss(update));
  // Command results alone start a turn only under a held wait, and an
  // idle-containment notice never does: when every input that opened
  // the claim was rejected above, the notice waits for the next turn.
  if (
    starting.every((update) => update.kind === "background_command_result") &&
    (options.commandOnlyMayRun === false ||
      (options.commandOnlyMayRun === true && starting.every(isPassiveCommandNotice)))
  ) {
    starting.length = 0;
  }
  const [first, ...rest] = starting;
  const admitted = first ? [first, ...validUpdates.filter(onlyLoss), ...rest] : [];
  const planned = await planInboxBatch(tx, session!, admitted, options.receivingTurn);
  const deliverable = planned.updates;
  if (deliverable.length === 0) {
    let sequence = nextSequence - 1;
    const cancellationEvents: SessionEventInsertWithPayload[] = [];
    for (const { payload } of refusals) {
      cancellationEvents.push({
        accountId,
        workspaceId,
        sessionId,
        turnId: null,
        turnGeneration: null,
        turnAttemptId: null,
        turnAssociation: null,
        sequence: ++sequence,
        type: "system.update.cancelled",
        payload,
        occurredAt,
      });
    }
    if (supersededGoalUpdateIds.length > 0) {
      cancellationEvents.push({
        accountId,
        workspaceId,
        sessionId,
        turnId: options.supersedeGoalContinuations ? turnId : null,
        turnGeneration: options.supersedeGoalContinuations ? turnGeneration : null,
        turnAttemptId: options.supersedeGoalContinuations ? input.attemptId : null,
        turnAssociation: options.supersedeGoalContinuations ? "current" : null,
        sequence: ++sequence,
        type: "system.update.cancelled" as const,
        payload: {
          updateIds: supersededGoalUpdateIds,
          count: supersededGoalUpdateIds.length,
          reason: "superseded_by_authoritative_input",
        },
        occurredAt,
      });
    }
    if (cancelledUpdateIds.length > 0) {
      cancellationEvents.push({
        accountId,
        workspaceId,
        sessionId,
        // No receiving turn exists when every candidate was
        // cancelled before a model batch could be persisted.
        turnId: null,
        turnGeneration: null,
        turnAttemptId: null,
        turnAssociation: null,
        sequence: ++sequence,
        type: "system.update.cancelled" as const,
        payload: {
          updateIds: cancelledUpdateIds,
          count: cancelledUpdateIds.length,
          reason: "stale_goal_continuation",
        },
        occurredAt,
      });
    }
    if (scheduledTaskInactiveUpdateIds.length > 0) {
      cancellationEvents.push({
        accountId,
        workspaceId,
        sessionId,
        turnId: null,
        turnGeneration: null,
        turnAttemptId: null,
        turnAssociation: null,
        sequence: ++sequence,
        type: "system.update.cancelled" as const,
        payload: {
          updateIds: scheduledTaskInactiveUpdateIds,
          count: scheduledTaskInactiveUpdateIds.length,
          reason: "scheduled_task_inactive",
        },
        occurredAt,
      });
    }
    if (authorityRejectedUpdateIds.length > 0) {
      cancellationEvents.push({
        accountId,
        workspaceId,
        sessionId,
        turnId: null,
        turnGeneration: null,
        turnAttemptId: null,
        turnAssociation: null,
        sequence: ++sequence,
        type: "system.update.cancelled" as const,
        payload: {
          updateIds: authorityRejectedUpdateIds,
          count: authorityRejectedUpdateIds.length,
          reason: "stale_execution_authority",
        },
        occurredAt,
      });
    }
    if (unrecognizedUpdateIds.length > 0) {
      cancellationEvents.push({
        accountId,
        workspaceId,
        sessionId,
        turnId: null,
        turnGeneration: null,
        turnAttemptId: null,
        turnAssociation: null,
        sequence: ++sequence,
        type: "system.update.cancelled" as const,
        payload: {
          updateIds: unrecognizedUpdateIds,
          count: unrecognizedUpdateIds.length,
          reason: "unrecognized_kind",
        },
        occurredAt,
      });
    }
    return {
      receiverContext: null,
      selectionNotes: {},
      limitedCredential: false,
      count: 0,
      lastSequence: sequence,
      triggerEventId: null,
      historyItemId: null,
      historyItem: null,
      deliveredAt: occurredAt,
      updates: [],
      childSessionIds: [],
      events: cancellationEvents,
      event: null,
      refused: refusals.map(({ update }) => update),
    };
  }
  const modelOrdered = systemUpdatesInModelOrder(deliverable);
  const automationNames = await automationNamesForUpdatesInTransaction(
    tx,
    workspaceId,
    deliverable,
  );
  const historyItemId = crypto.randomUUID();
  const historyItem = sessionSystemUpdateBatchHistoryItem(
    modelOrdered.map((update) => whileAdmitting(update, () => mapSessionSystemUpdate(update))),
    undefined,
    { deliveredAt: occurredAt, selectionNotes: planned.selectionNotes },
  ) as Record<string, unknown>;
  await tx
    .update(schema.sessionSystemUpdates)
    .set({
      state: "delivered",
      deliveredTurnId: turnId,
      deliveredHistoryItemId: historyItemId,
      deliveredAt: occurredAt,
    })
    .where(
      and(
        eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
        eq(schema.sessionSystemUpdates.sessionId, sessionId),
        inArray(
          schema.sessionSystemUpdates.id,
          deliverable.map((update) => update.id),
        ),
      ),
    );
  for (const update of deliverable) {
    // Never the row's own payload: its stored form can be longer than the
    // contract allows for the text it stands for.
    const payload = parsedPayloadsById.get(update.id);
    if (payload?.type !== "media_generation_result") continue;
    const marked = await markVideoGenerationTerminalUpdateInTransaction(tx, {
      workspaceId,
      operationId: payload.operationId,
      state: "delivered",
      updateId: update.id,
    });
    if (!marked) {
      throw namingRefusedUpdate(
        update,
        new Error("Video generation terminal update lost its delivery lease"),
      );
    }
  }
  const taskScope = { accountId, workspaceId };
  for (const { id } of deliverable) {
    const news = options.taskNews?.get(id);
    if (news) await tellAgentTaskNews(tx, taskScope, { sessionId, turnId }, news, occurredAt);
  }
  const eventId = triggerEventId ?? crypto.randomUUID();
  let sequence = nextSequence - 1;
  const events: SessionEventInsertWithPayload[] = [];
  for (const { payload } of refusals) {
    events.push({
      accountId,
      workspaceId,
      sessionId,
      turnId: null,
      turnGeneration: null,
      turnAttemptId: null,
      turnAssociation: null,
      sequence: ++sequence,
      type: "system.update.cancelled",
      payload,
      occurredAt,
    });
  }
  if (supersededGoalUpdateIds.length > 0) {
    events.push({
      accountId,
      workspaceId,
      sessionId,
      turnId,
      turnGeneration,
      turnAttemptId: input.attemptId,
      turnAssociation: "current",
      sequence: ++sequence,
      type: "system.update.cancelled",
      payload: {
        updateIds: supersededGoalUpdateIds,
        count: supersededGoalUpdateIds.length,
        reason: "superseded_by_authoritative_input",
      },
      occurredAt,
    });
  }
  if (cancelledUpdateIds.length > 0) {
    events.push({
      accountId,
      workspaceId,
      sessionId,
      turnId,
      turnGeneration,
      turnAttemptId: input.attemptId,
      turnAssociation: "current",
      sequence: ++sequence,
      type: "system.update.cancelled",
      payload: {
        updateIds: cancelledUpdateIds,
        count: cancelledUpdateIds.length,
        reason: "stale_goal_continuation",
      },
      occurredAt,
    });
  }
  if (scheduledTaskInactiveUpdateIds.length > 0) {
    events.push({
      accountId,
      workspaceId,
      sessionId,
      turnId,
      turnGeneration,
      turnAttemptId: input.attemptId,
      turnAssociation: "current",
      sequence: ++sequence,
      type: "system.update.cancelled",
      payload: {
        updateIds: scheduledTaskInactiveUpdateIds,
        count: scheduledTaskInactiveUpdateIds.length,
        reason: "scheduled_task_inactive",
      },
      occurredAt,
    });
  }
  if (authorityRejectedUpdateIds.length > 0) {
    events.push({
      accountId,
      workspaceId,
      sessionId,
      turnId,
      turnGeneration,
      turnAttemptId: input.attemptId,
      turnAssociation: "current",
      sequence: ++sequence,
      type: "system.update.cancelled",
      payload: {
        updateIds: authorityRejectedUpdateIds,
        count: authorityRejectedUpdateIds.length,
        reason: "stale_execution_authority",
      },
      occurredAt,
    });
  }
  if (unrecognizedUpdateIds.length > 0) {
    events.push({
      accountId,
      workspaceId,
      sessionId,
      turnId,
      turnGeneration,
      turnAttemptId: input.attemptId,
      turnAssociation: "current",
      sequence: ++sequence,
      type: "system.update.cancelled",
      payload: {
        updateIds: unrecognizedUpdateIds,
        count: unrecognizedUpdateIds.length,
        reason: "unrecognized_kind",
      },
      occurredAt,
    });
  }
  const event: SessionEventInsertWithPayload = {
    id: eventId,
    accountId,
    workspaceId,
    sessionId,
    turnId,
    turnGeneration,
    turnAttemptId: input.attemptId,
    turnAssociation: "current",
    sequence: ++sequence,
    type: "system.update.delivered",
    payload: {
      updateIds: deliverable.map((update) => update.id),
      historyItemId,
      count: deliverable.length,
      classifications: [...new Set(deliverable.map((update) => update.classification))],
      members: modelOrdered.map((update) => internalUpdateEventMember(update, automationNames)),
    },
    occurredAt,
  };
  events.push(event);
  return {
    receiverContext: planned.receiverContext,
    selectionNotes: planned.selectionNotes,
    limitedCredential: planned.limitedCredential,
    count: deliverable.length,
    lastSequence: sequence,
    triggerEventId: eventId,
    historyItemId,
    historyItem,
    deliveredAt: occurredAt,
    updates: deliverable,
    childSessionIds: consumedChildLifecycleSessionIds(deliverable, parsedPayloadsById),
    events,
    event,
    refused: refusals.map(({ update }) => update),
  };
}

export type DeliveredInput = Awaited<ReturnType<typeof deliverPendingUpdates>>;
export type DeliveredUpdate = DeliveredInput["updates"][number];

/** Writes a delivered batch to the session's history, next to the turn that receives it. */
export async function persistDeliveredUpdateBatch(
  scope: ClaimScope,

  delivered: DeliveredInput,
  accountId: string,
  turnId: string,
  goalSnapshot?: SessionGoalSnapshot,
  historyItemOverride?: Record<string, unknown>,
): Promise<void> {
  const { tx, workspaceId, input } = scope;
  const { sessionId } = input;
  if (!delivered.historyItemId || !delivered.historyItem) {
    if (delivered.count !== 0) {
      throw new Error("Delivered machine-input batch has no model-memory item");
    }
    return;
  }
  const [{ position } = { position: 0 }] = await tx
    .select({
      position: sql<number>`coalesce(max(${schema.sessionHistoryItems.position}), -1) + 1`,
    })
    .from(schema.sessionHistoryItems)
    .where(
      and(
        eq(schema.sessionHistoryItems.workspaceId, workspaceId),
        eq(schema.sessionHistoryItems.sessionId, sessionId),
      ),
    );
  await tx.insert(schema.sessionHistoryItems).values(
    withLosslessContentWriteVersion(
      {
        id: delivered.historyItemId,
        accountId,
        workspaceId,
        sessionId,
        turnId,
        position: Number(position),
        item: omitOutputOnlyHistoryItemFields(
          historyItemOverride ??
            (goalSnapshot
              ? sessionSystemUpdateBatchHistoryItem(
                  systemUpdatesInModelOrder(delivered.updates).map((update) =>
                    mapSessionSystemUpdate(update),
                  ),
                  goalSnapshot,
                  {
                    deliveredAt: delivered.deliveredAt,
                    selectionNotes: delivered.selectionNotes,
                  },
                )
              : delivered.historyItem),
        ),
      },
      "item",
      "itemCodecVersion",
    ),
  );
}
