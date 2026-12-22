import {
  ConnectionAccountSelectionDiagnostic,
  type ScheduledTaskAction,
  type ScheduledTaskActionKind,
  ScheduledTaskAdmissionRefusal,
  type ScheduledTaskRun,
  ScheduledTaskRunAcceptedExecution,
  type ScheduledTaskRunAcceptedExecution as ScheduledTaskRunAcceptedExecutionType,
  type ScheduledTaskRunStatus,
  type ScheduledTaskTriggerType,
  type SessionEvent,
  stableJson,
} from "@opengeni/contracts";
import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  withRlsContext,
  withSessionActivityRlsContext,
  withWorkspaceRls,
} from "../database";
import { sessionQueueIsEmptyInTransaction } from "../empty-session-queue";
import { cloneExternalLinkTaskAuthority } from "../external-link-work";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { scheduledRunHumanWaitsInRlsContext } from "../scheduled-human-wait";
import {
  ObsoleteScheduledTaskFire,
  requireCurrentScheduledTaskClock,
} from "../scheduled-task-fire-state";
import {
  SessionControlInvariantError,
  SessionMissingFromWorkspaceError,
} from "../session-control/errors";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { mapEvent } from "../sessions/event-rows";
import { copySubscriptionAuthorityCompatInTransaction } from "../subscription-core-acceptance-authority";
import { mapScheduledTaskRun } from "./rows";
import { getScheduledTask } from "./tasks";

/** A terminal refusal is evidence, not accepted execution or permission to retry. */
export async function recordScheduledTaskAdmissionFailure(
  db: Database,
  input: {
    workspaceId: string;
    taskId: string;
    taskAuthorityRevision: number;
    taskExecutionDigest: string;
    clockRevision?: number;
    triggerType: ScheduledTaskTriggerType;
    producerKey: string;
    scheduledAt?: Date | null;
    diagnostic: ConnectionAccountSelectionDiagnostic;
  },
): Promise<ScheduledTaskRun> {
  const diagnostic = ConnectionAccountSelectionDiagnostic.parse(input.diagnostic);
  if (!input.producerKey.trim()) throw new Error("scheduled refusal requires producer identity");
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    // Same task lock as accepted admission; both outcomes share the existing
    // producer unique key. A committed winner is immutable even after repair.
    const [task] = await tx
      .select()
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, input.workspaceId),
          eq(schema.scheduledTasks.id, input.taskId),
        ),
      )
      .for("update")
      .limit(1);
    if (!task) throw new Error("Scheduled task not found");
    const readPrior = async () => {
      const [prior] = await tx
        .select()
        .from(schema.scheduledTaskRuns)
        .where(
          and(
            eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
            eq(schema.scheduledTaskRuns.producerKey, input.producerKey),
          ),
        )
        .limit(1);
      if (prior && (prior.taskId !== input.taskId || prior.triggerType !== input.triggerType)) {
        throw new Error("scheduled task run producer identity changed");
      }
      return prior;
    };
    const prior = await readPrior();
    if (prior) return mapScheduledTaskRun(prior);
    await requireCurrentScheduledTaskClock(tx, task.id, input.clockRevision);
    if (
      task.status !== "active" ||
      task.deletedAt ||
      task.authorityRevision !== input.taskAuthorityRevision ||
      task.executionDigest !== input.taskExecutionDigest
    ) {
      throw new Error("scheduled task changed before refusal recording");
    }
    const now = new Date();
    const [inserted] = await tx
      .insert(schema.scheduledTaskRuns)
      .values({
        accountId: task.accountId,
        workspaceId: input.workspaceId,
        taskId: task.id,
        taskAuthorityRevision: input.taskAuthorityRevision,
        taskExecutionDigest: input.taskExecutionDigest,
        triggerType: input.triggerType,
        producerKey: input.producerKey,
        scheduledAt: input.scheduledAt ?? null,
        firedAt: now,
        completedAt: now,
        actionKind: "agent_turn",
        status: "failed",
        error: "connection_account_unavailable",
        admissionDiagnostic: diagnostic,
      })
      .onConflictDoNothing({
        target: [schema.scheduledTaskRuns.workspaceId, schema.scheduledTaskRuns.producerKey],
        where: sql`${schema.scheduledTaskRuns.producerKey} is not null`,
      })
      .returning();
    const result = inserted ?? (await readPrior());
    if (!result) throw new Error("scheduled refusal receipt missing");
    return mapScheduledTaskRun(result);
  });
}

/** Reasons a scheduled occurrence is refused before accepting execution. */
export type ScheduledTaskAdmissionRefusalReason =
  | "account_denied"
  | "scheduled_authority_unavailable"
  | "machine_target_unavailable"
  | "machine_enrollment_inactive"
  | "rig_version_unavailable"
  | "scheduled_model_unavailable"
  | "insufficient_credits"
  | "allowance_exhausted"
  | "monthly_model_cost_limit"
  | "monthly_agent_run_limit"
  | "session_usage_limit"
  | "owner_only_event";

export const SCHEDULED_TASK_DISPATCH_EXHAUSTED = "scheduled_dispatch_exhausted";

type ScheduledTaskRefusalIdentity = {
  clockRevision?: number;
  workspaceId: string;
  taskId: string;
  producerKey: string;
  scheduledAt?: Date | null;
};

type ScheduledTaskAdmissionRefusalInput = ScheduledTaskRefusalIdentity & {
  taskAuthorityRevision: number;
  taskExecutionDigest: string;
  triggerType: ScheduledTaskTriggerType;
  reason: ScheduledTaskAdmissionRefusalReason;
  retryable: boolean;
};

type ScheduledTaskExhaustedDispatchInput = ScheduledTaskRefusalIdentity & {
  triggerType: "scheduled" | "event";
  reason: typeof SCHEDULED_TASK_DISPATCH_EXHAUSTED;
  retryable: true;
  /** Same-transaction settlement for a new receipt, never a replay. */
  onRecorded?: (
    tx: Database,
    run: ScheduledTaskRun,
    ownerSubjectId: string | null,
  ) => Promise<void>;
};

/**
 * Record a refused occurrence as an immutable run receipt under its producer
 * identity. An exhausted dispatch can use the same path if nothing has been
 * accepted: this occurrence failed, but future ones may work. An existing
 * receipt always wins, including a dispatch whose result was lost in transit.
 */
export function recordScheduledTaskAdmissionRefusal(
  db: Database,
  input: ScheduledTaskAdmissionRefusalInput,
): Promise<ScheduledTaskRun>;

export function recordScheduledTaskAdmissionRefusal(
  db: Database,
  input: ScheduledTaskExhaustedDispatchInput,
): Promise<ScheduledTaskRun | null>;

export async function recordScheduledTaskAdmissionRefusal(
  db: Database,
  input: ScheduledTaskAdmissionRefusalInput | ScheduledTaskExhaustedDispatchInput,
): Promise<ScheduledTaskRun | null> {
  if (!input.producerKey.trim()) throw new Error("scheduled refusal requires producer identity");
  const dispatchExhausted = input.reason === SCHEDULED_TASK_DISPATCH_EXHAUSTED;
  const refusal = ScheduledTaskAdmissionRefusal.parse({
    version: 1,
    reason: input.reason,
    retryable: input.retryable,
  });
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const [task] = await tx
      .select()
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, input.workspaceId),
          eq(schema.scheduledTasks.id, input.taskId),
        ),
      )
      .for("update")
      .limit(1);
    if (!task) {
      if (dispatchExhausted) return null;
      throw new Error("Scheduled task not found");
    }
    const readPrior = async () => {
      const [prior] = await tx
        .select()
        .from(schema.scheduledTaskRuns)
        .where(
          and(
            eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
            eq(schema.scheduledTaskRuns.producerKey, input.producerKey),
          ),
        )
        .limit(1);
      if (prior && (prior.taskId !== input.taskId || prior.triggerType !== input.triggerType)) {
        throw new Error("scheduled task run producer identity changed");
      }
      return prior;
    };
    const prior = await readPrior();
    if (prior) return mapScheduledTaskRun(prior);
    if (dispatchExhausted && (task.status !== "active" || task.deletedAt)) return null;
    await requireCurrentScheduledTaskClock(tx, task.id, input.clockRevision);
    if (
      !dispatchExhausted &&
      (task.status !== "active" ||
        task.deletedAt ||
        task.authorityRevision !== input.taskAuthorityRevision ||
        task.executionDigest !== input.taskExecutionDigest)
    ) {
      throw new Error("scheduled task changed before refusal recording");
    }
    const now = new Date();
    const [inserted] = await tx
      .insert(schema.scheduledTaskRuns)
      .values({
        accountId: task.accountId,
        workspaceId: input.workspaceId,
        taskId: task.id,
        taskAuthorityRevision: task.authorityRevision,
        taskExecutionDigest: task.executionDigest,
        triggerType: input.triggerType,
        producerKey: input.producerKey,
        scheduledAt: input.scheduledAt ?? null,
        firedAt: now,
        completedAt: now,
        actionKind: dispatchExhausted
          ? ((task.action as ScheduledTaskAction | null)?.kind ?? "agent_turn")
          : "agent_turn",
        status: dispatchExhausted || !refusal.retryable ? "failed" : "skipped",
        error: refusal.reason,
        admissionRefusal: refusal,
      })
      .onConflictDoNothing({
        target: [schema.scheduledTaskRuns.workspaceId, schema.scheduledTaskRuns.producerKey],
        where: sql`${schema.scheduledTaskRuns.producerKey} is not null`,
      })
      .returning();
    const result = inserted ?? (await readPrior());
    if (!result) throw new Error("scheduled refusal receipt missing");
    const run = mapScheduledTaskRun(result);
    if (dispatchExhausted && inserted) await input.onRecorded?.(tx, run, task.ownerSubjectId);
    return run;
  });
}

export async function createScheduledTaskRun(
  db: Database,
  input: {
    runId?: string;
    clockRevision?: number;
    workspaceId: string;
    taskId: string;
    /** Exact task snapshot read by the dispatching worker. */
    taskAuthorityRevision?: number | null;
    /** Exact task snapshot read by the dispatching worker. */
    taskExecutionDigest?: string | null;
    triggerType: ScheduledTaskTriggerType;
    /** Stable Temporal workflow/activity producer identity for replay repair. */
    producerKey?: string | null;
    scheduledAt?: Date | null;
    firedAt?: Date;
    acceptedExecutionSnapshot?: ScheduledTaskRunAcceptedExecutionType | null;
    /**
     * Trusted database-only admission seam for a fresh agent occurrence.
     * Throwing rolls back the run insert; exact producer replay skips it.
     */
    beforeFreshAgentRunCommit?: (tx: Database) => Promise<void>;
  },
): Promise<ScheduledTaskRun> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    if ((input.taskAuthorityRevision == null) !== (input.taskExecutionDigest == null)) {
      throw new Error("scheduled task run execution binding is incomplete");
    }
    let guardedAcceptedExecution: ScheduledTaskRunAcceptedExecutionType | null = null;
    let replayedProducerRow: typeof schema.scheduledTaskRuns.$inferSelect | undefined;
    if (input.beforeFreshAgentRunCommit) {
      if (!input.producerKey || !input.acceptedExecutionSnapshot) {
        throw new Error(
          "scheduled fresh agent run commit guard requires a producer-bound accepted execution",
        );
      }
      guardedAcceptedExecution = ScheduledTaskRunAcceptedExecution.parse(
        input.acceptedExecutionSnapshot,
      );
      const readProducerReplay = async () => {
        const [row] = await scopedDb
          .select()
          .from(schema.scheduledTaskRuns)
          .where(
            and(
              eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
              eq(schema.scheduledTaskRuns.producerKey, input.producerKey!),
            ),
          )
          .limit(1);
        return row;
      };
      replayedProducerRow = await readProducerReplay();
      // Fresh custom-model admission must precede the task row lock. Material
      // task updates take the same advisory lock before updating that row, and
      // acquiring them in the opposite order can deadlock behind a queued
      // exclusive custom-model mutation. An exact durable producer replay
      // still skips the live-model check so retirement cannot invalidate work
      // that was already accepted.
      if (!replayedProducerRow) {
        try {
          await input.beforeFreshAgentRunCommit(scopedDb);
        } catch (error) {
          // An overlapping producer can commit after the unlocked pre-read
          // while this retry waits behind a queued retirement. Re-read before
          // surfacing the mutable-model denial so the committed winner remains
          // replayable instead of becoming a false terminal rejection.
          replayedProducerRow = await readProducerReplay();
          if (!replayedProducerRow) throw error;
        }
      }
    }
    const taskFilter = and(
      eq(schema.scheduledTasks.workspaceId, input.workspaceId),
      eq(schema.scheduledTasks.id, input.taskId),
      isNull(schema.scheduledTasks.deletedAt),
    );
    const [taskRow] = input.beforeFreshAgentRunCommit
      ? await scopedDb.select().from(schema.scheduledTasks).where(taskFilter).for("update").limit(1)
      : await scopedDb.select().from(schema.scheduledTasks).where(taskFilter).limit(1);
    if (!taskRow) {
      throw new Error(`Scheduled task not found: ${input.taskId}`);
    }
    const actionKind = ((taskRow.action as ScheduledTaskAction | null)?.kind ??
      "agent_turn") satisfies ScheduledTaskActionKind;
    const acceptedExecutionSnapshot =
      actionKind === "agent_turn"
        ? (guardedAcceptedExecution ??
          ScheduledTaskRunAcceptedExecution.parse(input.acceptedExecutionSnapshot))
        : null;
    if (input.beforeFreshAgentRunCommit && actionKind !== "agent_turn") {
      throw new Error(
        "scheduled fresh agent run commit guard requires a producer-bound accepted execution",
      );
    }
    if (
      acceptedExecutionSnapshot &&
      (acceptedExecutionSnapshot.task.id !== input.taskId ||
        acceptedExecutionSnapshot.task.workspaceId !== input.workspaceId ||
        acceptedExecutionSnapshot.task.accountId !== taskRow.accountId ||
        acceptedExecutionSnapshot.task.authorityRevision !== input.taskAuthorityRevision ||
        acceptedExecutionSnapshot.task.executionDigest !== input.taskExecutionDigest)
    ) {
      throw new Error("scheduled task accepted execution binding changed");
    }
    if (replayedProducerRow) {
      if (
        replayedProducerRow.actionKind !== "agent_turn" ||
        replayedProducerRow.taskId !== input.taskId ||
        replayedProducerRow.triggerType !== input.triggerType
      ) {
        throw new Error("scheduled task run producer identity changed");
      }
      if (
        replayedProducerRow.taskAuthorityRevision !== input.taskAuthorityRevision ||
        replayedProducerRow.taskExecutionDigest !== input.taskExecutionDigest
      ) {
        throw new Error("scheduled task run execution binding changed");
      }
      if (
        stableJson(replayedProducerRow.acceptedExecutionSnapshot) !==
        stableJson(acceptedExecutionSnapshot)
      ) {
        throw new Error("scheduled task run accepted execution changed");
      }
    }
    const values = {
      ...(input.runId ? { id: input.runId } : {}),
      accountId: taskRow.accountId,
      workspaceId: taskRow.workspaceId,
      taskId: input.taskId,
      taskAuthorityRevision: input.taskAuthorityRevision ?? null,
      taskExecutionDigest: input.taskExecutionDigest ?? null,
      triggerType: input.triggerType,
      producerKey: input.producerKey ?? null,
      scheduledAt: input.scheduledAt ?? null,
      firedAt: input.firedAt ?? new Date(),
      status: "queued" as const,
      actionKind,
      acceptedExecutionSnapshot,
      acceptedExecutionDigest: acceptedExecutionSnapshot
        ? sql<string>`encode(digest(convert_to(${JSON.stringify(
            acceptedExecutionSnapshot,
          )}::jsonb::text, 'UTF8'), 'sha256'), 'hex')`
        : null,
    };
    let inserted = replayedProducerRow;
    if (!inserted) {
      if (actionKind === "agent_turn" && input.producerKey && acceptedExecutionSnapshot) {
        const [created] = await rawRows<{ id: string }>(
          scopedDb,
          sql`select create_scheduled_agent_run_with_admission(
            ${input.runId ?? randomUUID()}::uuid,
            ${taskRow.accountId}::uuid,
            ${taskRow.workspaceId}::uuid,
            ${input.taskId}::uuid,
            ${input.taskAuthorityRevision}::bigint,
            ${input.taskExecutionDigest}::text,
            ${input.triggerType}::text,
            ${input.producerKey}::text,
            ${input.scheduledAt?.toISOString() ?? null}::timestamptz,
            ${(input.firedAt ?? new Date()).toISOString()}::timestamptz,
            ${JSON.stringify(acceptedExecutionSnapshot)}::jsonb
          ) as id`,
        );
        // SQL admission takes the task lock and checks the execution digest.
        // Check the clock in its transaction, with a fresh post-lock snapshot,
        // before any usage, session or handoff. A mismatch rolls back the run.
        // Do not take the lock earlier: a competing cold producer must still be
        // able to bind a reusable session before this snapshot is submitted.
        await requireCurrentScheduledTaskClock(scopedDb, taskRow.id, input.clockRevision);
        if (created) {
          [inserted] = await scopedDb
            .select()
            .from(schema.scheduledTaskRuns)
            .where(eq(schema.scheduledTaskRuns.id, created.id))
            .limit(1);
        }
      } else {
        // Direct inserts (including App sync) have no SQL admission routine.
        if (input.clockRevision !== undefined) {
          const [locked] = await scopedDb
            .select({ id: schema.scheduledTasks.id })
            .from(schema.scheduledTasks)
            .where(taskFilter)
            .for("update")
            .limit(1);
          if (!locked) throw new ObsoleteScheduledTaskFire();
          await requireCurrentScheduledTaskClock(scopedDb, locked.id, input.clockRevision);
        }
        [inserted] = input.producerKey
          ? await scopedDb
              .insert(schema.scheduledTaskRuns)
              .values(values)
              .onConflictDoNothing({
                target: [
                  schema.scheduledTaskRuns.workspaceId,
                  schema.scheduledTaskRuns.producerKey,
                ],
                where: sql`${schema.scheduledTaskRuns.producerKey} is not null`,
              })
              .returning()
          : await scopedDb.insert(schema.scheduledTaskRuns).values(values).returning();
      }
    }
    const [row] = inserted
      ? [inserted]
      : await scopedDb
          .select()
          .from(schema.scheduledTaskRuns)
          .where(
            and(
              eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
              eq(schema.scheduledTaskRuns.producerKey, input.producerKey!),
            ),
          )
          .limit(1);
    if (!row) {
      throw new Error("Failed to create scheduled task run");
    }
    if (
      input.taskAuthorityRevision != null &&
      (row.taskAuthorityRevision !== input.taskAuthorityRevision ||
        row.taskExecutionDigest !== input.taskExecutionDigest)
    ) {
      throw new Error("scheduled task run execution binding changed");
    }
    if (row.taskId !== input.taskId || row.triggerType !== input.triggerType) {
      throw new Error("scheduled task run producer identity changed");
    }
    if (
      acceptedExecutionSnapshot &&
      stableJson(row.acceptedExecutionSnapshot) !== stableJson(acceptedExecutionSnapshot)
    ) {
      throw new Error("scheduled task run accepted execution changed");
    }
    return mapScheduledTaskRun(row);
  });
}

export async function getScheduledTaskRunAcceptedExecution(
  db: Database,
  input: { workspaceId: string; runId: string },
): Promise<ScheduledTaskRunAcceptedExecutionType | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        snapshot: schema.scheduledTaskRuns.acceptedExecutionSnapshot,
        digest: schema.scheduledTaskRuns.acceptedExecutionDigest,
      })
      .from(schema.scheduledTaskRuns)
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
          eq(schema.scheduledTaskRuns.id, input.runId),
        ),
      )
      .limit(1);
    if (!row?.snapshot || !row.digest) return null;
    return ScheduledTaskRunAcceptedExecution.parse(row.snapshot);
  });
}

export async function getScheduledTaskRunByProducerKey(
  db: Database,
  input: {
    workspaceId: string;
    taskId: string;
    triggerType: ScheduledTaskTriggerType;
    producerKey: string;
  },
): Promise<ScheduledTaskRun | null> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.scheduledTaskRuns)
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
          eq(schema.scheduledTaskRuns.producerKey, input.producerKey),
        ),
      )
      .limit(1);
    if (!row) return null;
    if (row.taskId !== input.taskId || row.triggerType !== input.triggerType) {
      throw new Error("scheduled task run producer identity changed");
    }
    return mapScheduledTaskRun(row);
  });
}

export type ScheduledTaskRunPersonalResourceAuthority = {
  taskId: string;
  taskAuthorityRevision: number;
  executionDigest: string;
  initiatingHumanSubjectId: string;
  resources: Array<{
    resourceKind: "variable_set" | "rig";
    resourceId: string;
    resourceVersionId: string;
    selectionSources: string[];
    authorityId: string;
    authorityGeneration: number;
    grantId: string;
    grantGeneration: number;
    grantMode: "once" | "session" | "always";
  }>;
};

export async function getScheduledTaskRunPersonalResourceAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; runId: string },
): Promise<ScheduledTaskRunPersonalResourceAuthority | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await rawRows<{
        taskId: string;
        taskAuthorityRevision: number;
        executionDigest: string;
        initiatingHumanSubjectId: string;
        resourceKind: "variable_set" | "rig";
        resourceId: string;
        resourceVersionId: string;
        selectionSources: string[];
        authorityId: string;
        authorityGeneration: number;
        grantId: string;
        grantGeneration: number;
        grantMode: "once" | "session" | "always";
      }>(
        scopedDb,
        sql`select
          task_id as "taskId",
          task_authority_revision::int as "taskAuthorityRevision",
          execution_digest as "executionDigest",
          initiating_human_subject_id as "initiatingHumanSubjectId",
          resource_kind as "resourceKind",
          resource_id as "resourceId",
          resource_version_id as "resourceVersionId",
          selection_sources as "selectionSources",
          authority_id as "authorityId",
          authority_generation::int as "authorityGeneration",
          grant_id as "grantId",
          grant_generation::int as "grantGeneration",
          grant_mode as "grantMode"
        from scheduled_task_run_personal_resource_authority(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.runId}::uuid
        )`,
      );
      const first = rows[0];
      if (!first) return null;
      return {
        taskId: first.taskId,
        taskAuthorityRevision: Number(first.taskAuthorityRevision),
        executionDigest: first.executionDigest,
        initiatingHumanSubjectId: first.initiatingHumanSubjectId,
        resources: rows.map((row) => ({
          resourceKind: row.resourceKind,
          resourceId: row.resourceId,
          resourceVersionId: row.resourceVersionId,
          selectionSources: row.selectionSources,
          authorityId: row.authorityId,
          authorityGeneration: Number(row.authorityGeneration),
          grantId: row.grantId,
          grantGeneration: Number(row.grantGeneration),
          grantMode: row.grantMode,
        })),
      };
    },
  );
}

export async function materializeScheduledTaskReusableSessionFromRun(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    taskId: string;
    runId: string;
    sessionId: string;
    sourceTaskAuthorityRevision: number;
    sourceExecutionDigest: string;
  },
): Promise<number> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await rawRows<{ authorityRevision: number }>(
        scopedDb,
        sql`select materialize_scheduled_task_reusable_session_from_run(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.taskId}::uuid,
          ${input.runId}::uuid,
          ${input.sessionId}::uuid,
          ${input.sourceTaskAuthorityRevision}::bigint,
          ${input.sourceExecutionDigest}::text
        )::int as "authorityRevision"`,
      );
      if (!row) {
        throw new Error("scheduled reusable-session materialization returned no revision");
      }
      // A new head revision cloned from the source one (skipped when none was inserted).
      await copySubscriptionAuthorityCompatInTransaction(scopedDb, [
        {
          kind: "scheduled_task_revision",
          workspaceId: input.workspaceId,
          id: input.taskId,
          taskAuthorityRevision: Number(row.authorityRevision),
        },
      ]);
      const materializedTask = await getScheduledTask(scopedDb, input.workspaceId, input.taskId);
      if (!materializedTask || materializedTask.authorityRevision !== Number(row.authorityRevision))
        throw new Error("scheduled materialization revision changed");

      await cloneExternalLinkTaskAuthority(
        scopedDb,
        materializedTask,
        input.sourceTaskAuthorityRevision,
      );
      return Number(row.authorityRevision);
    },
  );
}

export async function bindScheduledTaskRunSessionInTransaction(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    runId: string;
    sessionId: string;
  },
): Promise<void> {
  await withRlsContext(
    tx,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await rawRows(
        scopedDb,
        sql`select bind_scheduled_task_run_session(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.runId}::uuid,
          ${input.sessionId}::uuid
        )`,
      );
    },
  );
}

export async function scheduledTaskRunCausalHumanInTransaction(
  tx: Database,
  input: { accountId: string; workspaceId: string; runId: string },
): Promise<string | null> {
  const [row] = await rawRows<{ initiatingHumanSubjectId: string }>(
    tx,
    sql`select initiating_human_subject_id as "initiatingHumanSubjectId"
      from scheduled_task_run_personal_resource_authority(
        ${input.accountId}::uuid,
        ${input.workspaceId}::uuid,
        ${input.runId}::uuid
      )
      limit 1`,
  );
  const [connectionRow] = await rawRows<{ initiatingHumanSubjectId: string }>(
    tx,
    sql`select scheduled_task_run_connection_authority_subject(
      ${input.accountId}::uuid,
      ${input.workspaceId}::uuid,
      ${input.runId}::uuid
    ) as "initiatingHumanSubjectId"`,
  );
  if (
    row?.initiatingHumanSubjectId &&
    connectionRow?.initiatingHumanSubjectId &&
    row.initiatingHumanSubjectId !== connectionRow.initiatingHumanSubjectId
  ) {
    throw new Error("scheduled authority classes have different causal humans");
  }
  const [acceptedRow] = await tx
    .select({
      acceptedExecutionSnapshot: schema.scheduledTaskRuns.acceptedExecutionSnapshot,
    })
    .from(schema.scheduledTaskRuns)
    .where(
      and(
        eq(schema.scheduledTaskRuns.id, input.runId),
        eq(schema.scheduledTaskRuns.accountId, input.accountId),
        eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
      ),
    )
    .limit(1);
  const acceptedCausalSubject = acceptedRow?.acceptedExecutionSnapshot
    ? ScheduledTaskRunAcceptedExecution.parse(acceptedRow.acceptedExecutionSnapshot)
        .causalHumanSubjectId
    : null;
  const authoritySubject =
    row?.initiatingHumanSubjectId ?? connectionRow?.initiatingHumanSubjectId ?? null;
  if (authoritySubject && acceptedCausalSubject && authoritySubject !== acceptedCausalSubject) {
    throw new Error("scheduled accepted causal human differs from authority subject");
  }
  return authoritySubject ?? acceptedCausalSubject ?? null;
}

export async function getScheduledTaskPersonalResourceAuthoritySubject(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    taskId: string;
    taskAuthorityRevision: number;
  },
): Promise<string | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await rawRows<{ subjectId: string | null }>(
        scopedDb,
        sql`select scheduled_task_personal_resource_authority_subject(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.taskId}::uuid,
          ${input.taskAuthorityRevision}::bigint
        ) as "subjectId"`,
      );
      return row?.subjectId ?? null;
    },
  );
}

export async function getScheduledTaskRevisionAuthoritySubject(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    taskId: string;
    taskAuthorityRevision: number;
  },
): Promise<string | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await rawRows<{ subjectId: string | null }>(
        scopedDb,
        sql`select scheduled_task_revision_authority_subject(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.taskId}::uuid,
          ${input.taskAuthorityRevision}::bigint
        ) as "subjectId"`,
      );
      return row?.subjectId ?? null;
    },
  );
}

/** Failure settlement must not rewrite a source already committed as dispatched. */
export async function markScheduledTaskRunFailedIfQueued(
  db: Database,
  workspaceId: string,
  runId: string,
  error: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    await scopedDb.execute(sql`select transition_scheduled_agent_run(
      current_setting('opengeni.account_id')::uuid,
      ${workspaceId}::uuid,
      ${runId}::uuid,
      null::uuid,
      null::uuid,
      'failed'::text,
      ${error}::text
    )`);
  });
}

export type FailScheduledGeneratedSessionRouteResult =
  | {
      action: "failed";
      events: SessionEvent[];
      sessionReclaimed: boolean;
      error: string;
    }
  | {
      action: "terminal";
      events: [];
      sessionReclaimed: false;
      status: "failed" | "skipped";
      error: string | null;
    }
  | {
      action: "advanced";
      events: [];
      sessionReclaimed: false;
      status: "dispatched" | "succeeded";
    };

/**
 * Fail a queued scheduled run after its selected Connected Machine could not be
 * established. If the exact scheduler-created session has not acquired any
 * turn, fail that otherwise-orphaned session in the same transaction. A user
 * cancellation wins for the session row, but the machine failure still owns
 * the run settlement in this one durable boundary.
 *
 * The external liveness probe and sandbox CAS must happen before this DB-only
 * seam. This transaction serializes the resulting failure with initialization,
 * cancellation, and a concurrent dispatcher under the canonical
 * control -> workspace -> session -> scheduled-run lock order.
 */
export async function failScheduledGeneratedSessionRoute(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    taskId: string;
    runId: string;
    sessionId: string;
    error: string;
  },
): Promise<FailScheduledGeneratedSessionRouteResult> {
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const locks = await lockSessionEventWriteRows(scopedDb, {
        workspaceId: input.workspaceId,
        controlLock: "share",
        sessionIds: [input.sessionId],
      });
      const session = locks.sessions[0];
      if (!locks.workspace || !session || session.accountId !== input.accountId) {
        throw new SessionControlInvariantError(
          `Scheduled generated session ${input.sessionId} is unavailable`,
        );
      }
      const [run] = await scopedDb
        .select()
        .from(schema.scheduledTaskRuns)
        .where(
          and(
            eq(schema.scheduledTaskRuns.accountId, input.accountId),
            eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
            eq(schema.scheduledTaskRuns.id, input.runId),
            eq(schema.scheduledTaskRuns.taskId, input.taskId),
            eq(schema.scheduledTaskRuns.actionKind, "agent_turn"),
          ),
        )
        .for("update")
        .limit(1);
      if (!run || run.sessionId !== input.sessionId) {
        throw new SessionControlInvariantError(
          `Scheduled run ${input.runId} is not bound to generated session ${input.sessionId}`,
        );
      }
      if (run.status === "failed" || run.status === "skipped") {
        return {
          action: "terminal",
          events: [],
          sessionReclaimed: false,
          status: run.status,
          error: run.error,
        };
      }
      if (run.status === "dispatched" || run.status === "succeeded") {
        return {
          action: "advanced",
          events: [],
          sessionReclaimed: false,
          status: run.status,
        };
      }
      if (run.status !== "queued") {
        throw new SessionControlInvariantError(
          `Scheduled run ${input.runId} has unsupported status ${run.status}`,
        );
      }

      const [existingTurn] = await scopedDb
        .select({ id: schema.sessionTurns.id })
        .from(schema.sessionTurns)
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.sessionId, input.sessionId),
          ),
        )
        .limit(1);
      const [existingSystemUpdate] = await scopedDb
        .select({ id: schema.sessionSystemUpdates.id })
        .from(schema.sessionSystemUpdates)
        .where(
          and(
            eq(schema.sessionSystemUpdates.workspaceId, input.workspaceId),
            eq(schema.sessionSystemUpdates.sessionId, input.sessionId),
          ),
        )
        .limit(1);
      const schedulerCreatedForRun =
        session.createdByKind === "service" &&
        session.createdBySubjectId === "scheduler" &&
        session.createdByContext?.scheduledTaskId === input.taskId &&
        session.createdByContext?.scheduledTaskRunId === input.runId &&
        session.metadata?.scheduledTaskId === input.taskId &&
        session.metadata?.scheduledTaskRunId === input.runId;
      const reclaimSession =
        schedulerCreatedForRun &&
        (session.status === "queued" || session.status === "idle") &&
        session.activeTurnId === null &&
        existingTurn === undefined &&
        existingSystemUpdate === undefined &&
        (await sessionQueueIsEmptyInTransaction(scopedDb, input.workspaceId, input.sessionId));

      let events: SessionEvent[] = [];
      if (reclaimSession) {
        const now = new Date();
        const [inserted] = await scopedDb
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                sequence: session.lastSequence + 1,
                type: "session.status.changed" as const,
                payload: { status: "failed", code: input.error },
                occurredAt: now,
              },
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        if (!inserted) {
          throw new SessionControlInvariantError(
            `Scheduled generated session ${input.sessionId} failure event was not inserted`,
          );
        }
        await scopedDb
          .update(schema.sessions)
          .set({
            status: "failed",
            activeTurnId: null,
            compactRequested: false,
            compactRequestTrigger: null,
            queueVersion: session.queueVersion + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessions.accountId, input.accountId),
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          );
        events = [mapEvent(inserted)];
      }

      await scopedDb.execute(sql`select transition_scheduled_agent_run(
        ${input.accountId}::uuid,
        ${input.workspaceId}::uuid,
        ${input.runId}::uuid,
        ${input.sessionId}::uuid,
        null::uuid,
        'failed'::text,
        ${input.error}::text
      )`);
      return {
        action: "failed",
        events,
        sessionReclaimed: reclaimSession,
        error: input.error,
      };
    },
  );
}

export async function markScheduledTaskRunSkippedIfQueued(
  db: Database,
  input: {
    workspaceId: string;
    runId: string;
    /** Null when the run was skipped before it got a chat. */
    sessionId: string | null;
    error: string;
  },
): Promise<void> {
  await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    await scopedDb.execute(sql`select transition_scheduled_agent_run(
      current_setting('opengeni.account_id')::uuid,
      ${input.workspaceId}::uuid,
      ${input.runId}::uuid,
      ${input.sessionId}::uuid,
      null::uuid,
      'skipped'::text,
      ${input.error}::text
    )`);
  });
}

/**
 * Whether a workspace Pause holds every new chat in the workspace. A chat
 * created now could not run, so scheduled work checks this before creating one.
 */
export async function isWorkspaceAgentActivityPaused(
  db: Database,
  workspaceId: string,
): Promise<boolean> {
  return withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ state: schema.workspaceInferenceControls.workspaceState })
      .from(schema.workspaceInferenceControls)
      .where(eq(schema.workspaceInferenceControls.workspaceId, workspaceId));
    return row?.state === "paused";
  });
}

/**
 * Why the chat of a task's latest earlier run still holds a `skip` task that
 * starts a new chat per run, or null when it does not. It holds while that
 * chat has an active turn, or work queued or waiting in it: `paused` when the
 * chat is under an effective Pause (its own, an ancestor's or the
 * workspace's), which only a person's Resume or Stop ends, else `busy`. A chat
 * that is idle, failed, cancelled, gone or only shows an empty queued
 * projection does not hold it.
 */
export async function scheduledTaskPreviousRunOverlap(
  db: Database,
  input: { workspaceId: string; taskId: string; runId: string },
): Promise<"busy" | "paused" | null> {
  return withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [previous] = await scopedDb
      .select({
        sessionId: schema.sessions.id,
        status: schema.sessions.status,
        activeTurnId: schema.sessions.activeTurnId,
      })
      .from(schema.scheduledTaskRuns)
      .innerJoin(
        schema.sessions,
        and(
          eq(schema.sessions.workspaceId, schema.scheduledTaskRuns.workspaceId),
          eq(schema.sessions.id, schema.scheduledTaskRuns.sessionId),
        ),
      )
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
          eq(schema.scheduledTaskRuns.taskId, input.taskId),
          ne(schema.scheduledTaskRuns.id, input.runId),
          isNotNull(schema.scheduledTaskRuns.sessionId),
        ),
      )
      .orderBy(desc(schema.scheduledTaskRuns.createdAt))
      .limit(1);
    if (!previous) return null;
    const holds = async (): Promise<boolean> => {
      if (previous.activeTurnId !== null) return true;
      if (
        previous.status === "idle" ||
        previous.status === "failed" ||
        previous.status === "cancelled"
      ) {
        return false;
      }
      if (previous.status !== "queued") return true;
      return !(await sessionQueueIsEmptyInTransaction(
        scopedDb,
        input.workspaceId,
        previous.sessionId,
      ));
    };
    if (!(await holds())) return null;
    // An advisory read like the one above: no workspace-control lock. A chat
    // paused with its run unfinished (for example parked recovering for
    // Resume) holds the schedule until a person acts, not until it finishes.
    try {
      const control = await evaluateSessionControl(
        scopedDb,
        input.workspaceId,
        previous.sessionId,
        { lock: "none" },
      );
      return control.state === "paused" ? "paused" : "busy";
    } catch (error) {
      // Deleted between the two reads: it holds nothing any more.
      if (error instanceof SessionMissingFromWorkspaceError) return null;
      throw error;
    }
  });
}

/** Claim-time stale-authority settlement; no model/tool/sandbox work has started. */
export async function markScheduledTaskRunAuthorityRejectedInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    runId: string;
    error?: string;
  },
): Promise<void> {
  await tx.execute(sql`select transition_scheduled_agent_run(
    current_setting('opengeni.account_id')::uuid,
    ${input.workspaceId}::uuid,
    ${input.runId}::uuid,
    ${input.sessionId}::uuid,
    null::uuid,
    'failed'::text,
    ${input.error ?? "incident_responder_under_capable"}::text
  )`);
}

export function scheduledRunPreclaimDenial(
  run:
    | Pick<
        typeof schema.scheduledTaskRuns.$inferSelect,
        "status" | "error" | "acceptedExecutionSnapshot"
      >
    | undefined,
): string | null {
  if (!run?.acceptedExecutionSnapshot) return "scheduled_authority_snapshot_missing";
  if (run.status === "dispatched") return null;
  return run.status === "skipped" &&
    (run.error === "scheduled_task_paused_before_claim" ||
      run.error === "scheduled_task_deleted_before_claim")
    ? "scheduled_task_inactive_before_claim"
    : "scheduled_run_terminal_before_claim";
}

export async function validateScheduledTargetExecutionAtClaim(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    session: typeof schema.sessions.$inferSelect;
    runId: string;
  },
): Promise<string | null> {
  const [run] = await tx
    .select({
      status: schema.scheduledTaskRuns.status,
      error: schema.scheduledTaskRuns.error,
      acceptedExecutionSnapshot: schema.scheduledTaskRuns.acceptedExecutionSnapshot,
    })
    .from(schema.scheduledTaskRuns)
    .where(
      and(
        eq(schema.scheduledTaskRuns.id, input.runId),
        eq(schema.scheduledTaskRuns.accountId, input.accountId),
        eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
        eq(schema.scheduledTaskRuns.sessionId, input.session.id),
      ),
    )
    .limit(1)
    .for("update");
  const preclaimDenial = scheduledRunPreclaimDenial(run);
  if (preclaimDenial) return preclaimDenial;
  const [liveAuthority] = await rawRows<{ denial: string | null }>(
    tx,
    sql`select validate_scheduled_agent_run_live_authority(
      ${input.accountId}::uuid,
      ${input.workspaceId}::uuid,
      ${input.runId}::uuid
    ) as denial`,
  );
  if (liveAuthority?.denial) return liveAuthority.denial;
  const accepted = ScheduledTaskRunAcceptedExecution.parse(run!.acceptedExecutionSnapshot);
  const target = accepted.targetSessionExecution;
  if (!target) return null;
  const mcpServers = await tx
    .select({ id: schema.sessionMcpServers.serverId })
    .from(schema.sessionMcpServers)
    .where(
      and(
        eq(schema.sessionMcpServers.workspaceId, input.workspaceId),
        eq(schema.sessionMcpServers.sessionId, input.session.id),
      ),
    )
    .orderBy(asc(schema.sessionMcpServers.serverId));
  return target.sessionId !== input.session.id ||
    (target.visibility !== input.session.visibility &&
      !(target.visibility === "user_private" && input.session.visibility === "workspace_shared")) ||
    target.authorityEpoch < input.session.executionAuthorityEpoch ||
    target.authorityEpoch > input.session.authorityEpoch ||
    stableJson(target.firstPartyMcpTools) !== stableJson(input.session.firstPartyMcpTools) ||
    stableJson(target.firstPartyMcpPermissions) !==
      stableJson(input.session.firstPartyMcpPermissions ?? null) ||
    stableJson(target.toolPolicy) !== stableJson(input.session.toolPolicy) ||
    stableJson(target.mcpServerIds) !== stableJson(mcpServers.map((server) => server.id)) ||
    target.toolPolicyVersion !== input.session.toolPolicyVersion ||
    target.rigId !== (input.session.rigId ?? null) ||
    target.rigVersionId !== (input.session.rigVersionId ?? null) ||
    target.maxNestedAgentDepthOverride !== (input.session.maxNestedAgentDepthOverride ?? null) ||
    target.effectiveMaxNestedAgentDepth !== input.session.effectiveMaxNestedAgentDepth
    ? "scheduled_target_execution_changed"
    : null;
}

export async function updateScheduledTaskRun(
  db: Database,
  workspaceId: string,
  runId: string,
  input: Partial<{
    status: ScheduledTaskRunStatus;
    sessionId: string | null;
    triggerEventId: string | null;
    actionKind: ScheduledTaskActionKind;
    knowledgeSyncRunId: string | null;
    knowledgeSummary: Record<string, unknown> | null;
    completedAt: Date | null;
    error: string | null;
  }>,
): Promise<ScheduledTaskRun> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .update(schema.scheduledTaskRuns)
      .set({
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        ...(input.triggerEventId !== undefined ? { triggerEventId: input.triggerEventId } : {}),
        ...(input.actionKind !== undefined ? { actionKind: input.actionKind } : {}),
        ...(input.knowledgeSyncRunId !== undefined
          ? { knowledgeSyncRunId: input.knowledgeSyncRunId }
          : {}),
        ...(input.knowledgeSummary !== undefined
          ? { knowledgeSummary: input.knowledgeSummary }
          : {}),
        ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
        ...(input.error !== undefined ? { error: input.error } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, workspaceId),
          eq(schema.scheduledTaskRuns.id, runId),
        ),
      )
      .returning();
    if (!row) {
      throw new Error(`Scheduled task run not found: ${runId}`);
    }
    return mapScheduledTaskRun(row);
  });
}

/** DB-only source mutation callback for durable scheduled delivery. */
export async function settleScheduledTaskRunInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    runId: string;
    sessionId: string;
    triggerEventId: string | null;
    status: "dispatched" | "skipped";
    error?: string | null;
  },
): Promise<void> {
  await tx.execute(sql`select transition_scheduled_agent_run(
    current_setting('opengeni.account_id')::uuid,
    ${input.workspaceId}::uuid,
    ${input.runId}::uuid,
    ${input.sessionId}::uuid,
    ${input.triggerEventId}::uuid,
    ${input.status}::text,
    ${input.error ?? null}::text
  )`);
}

export async function listScheduledTaskRuns(
  db: Database,
  workspaceId: string,
  taskId: string,
  limit = 100,
): Promise<ScheduledTaskRun[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.scheduledTaskRuns)
      .where(
        and(
          eq(schema.scheduledTaskRuns.workspaceId, workspaceId),
          eq(schema.scheduledTaskRuns.taskId, taskId),
        ),
      )
      .orderBy(desc(schema.scheduledTaskRuns.createdAt))
      .limit(limit);
    const runs = rows.map(mapScheduledTaskRun);
    // A dispatched run whose own turn waits on a person is visible as such
    // instead of looking merely "dispatched" until someone answers.
    const waits = await scheduledRunHumanWaitsInRlsContext(scopedDb, workspaceId, {
      runIds: runs.filter((run) => run.status === "dispatched").map((run) => run.id),
    });
    const byRun = new Map(waits.map((wait) => [wait.runId, wait]));
    return runs.map((run) => {
      const wait = byRun.get(run.id);
      return wait
        ? { ...run, awaitingHuman: { since: wait.since, expiresAt: wait.expiresAt } }
        : run;
    });
  });
}
