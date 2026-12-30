import type {
  BillingOrigin,
  ClaudeProviderAccountAuthoritySnapshotV1,
  FirstPartyMcpToolName,
  HiddenChatScheduledTask,
  Permission,
  PrivateScheduledTaskSummary,
  ScheduledTask,
  ScheduledTaskAction,
  ScheduledTaskAgentConfig,
  ScheduledTaskOverlapPolicy,
  ScheduledTaskRunMode,
  ScheduledTaskScheduleSpec,
  ScheduledTaskStatus,
  TurnInitiator,
  TurnInitiatorContext,
  XaiProviderAccountAuthoritySnapshotV1,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import { sharedPoolSubscriptionAuthoritySnapshotsInTransaction } from "../accepted-subscription-authority";
import { canonicalSecretPermissions } from "../canonical-secret-permissions";
import {
  type Database,
  rawRows,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../database";
import { wakeScheduledTaskEventSubscriptions } from "../event-triggers/subscriptions";
import { cloneExternalLinkTaskAuthority } from "../external-link-work";
import type { PrivateSubjectId } from "../private-subject";
import { enqueueScheduledTaskScheduleReconciliation } from "../scheduled-task-lifecycle";
import { withdrawBarredScheduledTaskNotice } from "../scheduled-task-notice-chats";
import {
  type AgentSessionCreationActor,
  frozenSessionCreatorForInsert,
} from "../sessions/creation-input";
import {
  copySubscriptionAuthorityCompatInTransaction,
  coreSubscriptionAuthorityV2ForScheduledTaskInTransaction,
  subscriptionAuthorityV2OrEmpty,
} from "../subscription-core-acceptance-authority";
import { creatorColumns } from "../turn-initiator";
import {
  type ScheduledTaskCreatorPolicy,
  scheduledTaskCreatorSessionPolicyForInsert,
  setScheduledTaskAuthorityRlsContext,
} from "./authority";
import { mapScheduledTask } from "./rows";
import type { TemporalScheduleCleanupClaim } from "./temporal-cleanups";

export async function countScheduledTasksForWorkspace(
  db: Database,
  workspaceId: string,
): Promise<number> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [{ count } = { count: 0 }] = await scopedDb
      .select({
        count: sql<number>`count(*)::int`,
      })
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          isNull(schema.scheduledTasks.deletedAt),
        ),
      );
    return Number(count);
  });
}

export type CreateScheduledTaskInput = {
  id?: string;
  accountId: string;
  /** Funding origin of whoever set the task up, inherited by every run. */
  billingOrigin?: BillingOrigin | null;
  /** Vault narrowing for every run (0739); omission is `{ mode: "all" }`. */
  vaultPolicy?: import("@opengeni/contracts").VaultPolicy | undefined;
  workspaceId: string;
  name: string;
  status: ScheduledTaskStatus;
  schedule: ScheduledTaskScheduleSpec;
  temporalScheduleId: string;
  runMode: ScheduledTaskRunMode;
  overlapPolicy: ScheduledTaskOverlapPolicy;
  action?: ScheduledTaskAction;
  agentConfig: ScheduledTaskAgentConfig;
  createdBy?: TurnInitiator;
  createdByContext?: TurnInitiatorContext;
  createdByActor?: AgentSessionCreationActor | null;
  xaiProviderAccountAuthoritySnapshot?: XaiProviderAccountAuthoritySnapshotV1;
  claudeProviderAccountAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1;
  /** Trusted frozen creator boundary, never copied from task metadata. */
  creatorPolicy?: ScheduledTaskCreatorPolicy | null;
  targetSessionId?: string | null;
  // The rig each run binds to (M3); active version resolved per fire at dispatch.
  rigId?: string | null;
  metadata: Record<string, unknown>;
  /** Who can see it; `user_private` requires a human owner. Default shared. */
  visibility?: "user_private" | "workspace_shared";
  /** Only the frozen creator principal may change, run or delete it; never an agent attempt. */
  creatorLocked?: boolean;
  /** With `overlapPolicy: "steer"`: runs interrupt the chat whoever started its turn. */
  steersAnyTurn?: boolean;
  /** Trusted database-only admission seam. Throwing rolls the task creation back. */
  beforeCreateCommit?: (tx: Database) => Promise<void>;

  captureLinkAuthority?: (tx: Database, task: ScheduledTask) => Promise<void>;
};

export type UpdateScheduledTaskInput = Partial<{
  /** The explicit access refresh never synchronizes a Temporal schedule. */
  accessRefreshOnly: true;
  name: string;
  vaultPolicy: import("@opengeni/contracts").VaultPolicy;
  status: ScheduledTaskStatus;
  visibility: "user_private" | "workspace_shared";
  schedule: ScheduledTaskScheduleSpec;
  runMode: ScheduledTaskRunMode;
  overlapPolicy: ScheduledTaskOverlapPolicy;
  steersAnyTurn: boolean;
  action: ScheduledTaskAction;
  agentConfig: ScheduledTaskAgentConfig;
  reusableSessionId: string | null;
  targetSessionId: string | null;
  rigId: string | null;
  metadata: Record<string, unknown>;
  refreshPersonalResourceAuthority: boolean;
  clonePersonalResourceAuthorityFromRevision: number;
  authorityUpdatedBy: TurnInitiator;
  authorityUpdatedByContext: TurnInitiatorContext;
  authorityUpdatedByActor: AgentSessionCreationActor | null;
  /** Trusted database-only admission seam. Throwing rolls the task update back. */
  beforeUpdateCommit: (tx: Database) => Promise<void>;

  captureLinkAuthority: (tx: Database, task: ScheduledTask) => Promise<void>;
  /**
   * Refuse the update unless the locked row still has this execution digest:
   * the head a person reviewed before an explicit access refresh.
   */
  expectedExecutionDigest: string;
  /**
   * Re-freeze an agent-created task's Opengeni tools and permissions (the
   * owner's explicit access refresh). Applies only to a row whose creator
   * tools are already frozen; the creator session policy is never rewritten.
   */
  creatorFirstPartyPolicy: {
    firstPartyMcpTools: FirstPartyMcpToolName[];
    firstPartyMcpPermissions: Permission[];
  };
}>;

/** The task changed after the caller read it; nothing was written. */
export class ScheduledTaskHeadChangedError extends Error {
  constructor() {
    super("scheduled task changed after it was read");
    this.name = "ScheduledTaskHeadChangedError";
  }
}

export async function createScheduledTask(
  db: Database,
  input: CreateScheduledTaskInput,
): Promise<ScheduledTask> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const frozenCreator = await frozenSessionCreatorForInsert(scopedDb, input);
      await setScheduledTaskAuthorityRlsContext(scopedDb, frozenCreator);
      await input.beforeCreateCommit?.(scopedDb);
      // Low-level callers without a frozen snapshot have no exact accepting
      // human here, so they resolve the organization or workspace pool.
      const sharedTaskPool =
        input.xaiProviderAccountAuthoritySnapshot === undefined ||
        input.claudeProviderAccountAuthoritySnapshot === undefined
          ? await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(scopedDb, input.workspaceId)
          : null;
      // v2 for every provider on the shared core (M3 PR 3b, EP-T15; M4
      // X2b): frozen once, at creation, for the exact
      // accepting human under the acceptance rule; firings copy it and never
      // recompute it. Non-human creators freeze the empty value; nothing
      // before the cutover.
      const taskOwnerSubjectId =
        (input.action?.kind ?? "agent_turn") === "agent_turn"
          ? (frozenCreator.initiatingHumanSubjectId ??
            (frozenCreator.initiator.kind === "subject" ? frozenCreator.initiator.subjectId : null))
          : null;
      const creatorTurn = input.createdByActor
        ? (
            await scopedDb
              .select({ authority: schema.sessionTurns.subscriptionAuthority })
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.accountId, input.accountId),
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.sessionId, input.createdByActor.sessionId),
                  eq(schema.sessionTurns.id, input.createdByActor.turnId),
                ),
              )
              .limit(1)
          )[0]
        : null;
      const [taskDestination] =
        input.createdByActor && taskOwnerSubjectId
          ? await rawRows<{ eligible: boolean }>(
              scopedDb,
              sql`select
            case when ${input.targetSessionId ?? null}::uuid is null then
              get_workspace_kind(${input.accountId}::uuid, ${input.workspaceId}::uuid) = 'personal'
            else exists (select 1 from sessions destination
              where destination.account_id = ${input.accountId}::uuid
                and destination.workspace_id = ${input.workspaceId}::uuid
                and destination.id = ${input.targetSessionId ?? null}::uuid
                and destination.owner_subject_id = ${taskOwnerSubjectId}
                and (destination.visibility = 'user_private' or
                  get_workspace_kind(${input.accountId}::uuid, ${input.workspaceId}::uuid) = 'personal'))
            end as eligible`,
            )
          : [];
      const taskSubscriptionAuthority = input.createdByActor
        ? subscriptionAuthorityV2OrEmpty(taskDestination?.eligible ? creatorTurn?.authority : null)
        : await coreSubscriptionAuthorityV2ForScheduledTaskInTransaction(scopedDb, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            reusableSessionId: input.targetSessionId ?? null,
            acceptingSubjectId: taskOwnerSubjectId,
          });
      const [row] = await scopedDb
        .insert(schema.scheduledTasks)
        .values({
          id: input.id,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          billingOrigin: input.billingOrigin ?? null,
          name: input.name,
          ownerSubjectId:
            (input.action?.kind ?? "agent_turn") === "agent_turn"
              ? (frozenCreator.initiatingHumanSubjectId ??
                (frozenCreator.initiator.kind === "subject"
                  ? frozenCreator.initiator.subjectId
                  : null))
              : null,
          status: input.status,
          visibility: input.visibility ?? "workspace_shared",
          schedule: input.schedule,
          temporalScheduleId: input.temporalScheduleId,
          runMode: input.runMode,
          overlapPolicy: input.overlapPolicy,
          action: input.action ?? { kind: "agent_turn" },
          agentConfig: input.agentConfig,
          ...creatorColumns(frozenCreator),
          xaiProviderAccountAuthoritySnapshot:
            input.xaiProviderAccountAuthoritySnapshot ?? sharedTaskPool!.xai,
          claudeProviderAccountAuthoritySnapshot:
            input.claudeProviderAccountAuthoritySnapshot ?? sharedTaskPool!.claude,
          subscriptionAuthority: taskSubscriptionAuthority,
          creatorFirstPartyMcpTools: input.creatorPolicy?.firstPartyMcpTools ?? null,
          creatorFirstPartyMcpPermissions: input.creatorPolicy?.firstPartyMcpPermissions
            ? canonicalSecretPermissions(input.creatorPolicy.firstPartyMcpPermissions)
            : null,
          creatorSessionPolicy: scheduledTaskCreatorSessionPolicyForInsert(input.creatorPolicy),
          reusableSessionId: input.targetSessionId ?? null,
          // The column default is { mode: "all" }; omit it so rows written
          // before 0739 (and older-migration fixtures) keep working.
          ...(input.vaultPolicy !== undefined ? { vaultPolicy: input.vaultPolicy } : {}),
          rigId: input.rigId ?? null,
          metadata: input.metadata,
          ...(input.creatorLocked ? { creatorLocked: true } : {}),
          ...(input.steersAnyTurn ? { steersAnyTurn: true } : {}),
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create scheduled task");
      }
      await scopedDb.execute(sql`select freeze_scheduled_task_personal_resources(
        ${row.accountId}::uuid,
        ${row.workspaceId}::uuid,
        ${row.id}::uuid,
        ${row.authorityRevision}::bigint
      )`);
      await scopedDb.execute(sql`select record_scheduled_task_revision_authority(
        ${row.accountId}::uuid,
        ${row.workspaceId}::uuid,
        ${row.id}::uuid,
        ${row.authorityRevision}::bigint
      )`);
      await copySubscriptionAuthorityCompatInTransaction(scopedDb, [
        { kind: "scheduled_task", workspaceId: row.workspaceId, id: row.id },
        {
          kind: "scheduled_task_revision",
          workspaceId: row.workspaceId,
          id: row.id,
          taskAuthorityRevision: row.authorityRevision,
        },
      ]);

      await input.captureLinkAuthority?.(scopedDb, mapScheduledTask(row));
      await enqueueScheduledTaskScheduleReconciliation(scopedDb, row.workspaceId, row.id);
      return mapScheduledTask(row);
    },
  );
}

/**
 * Admin view of other people's Only me schedules: owner, cadence, status, last
 * run and the last 30 days of usage. Never the name, prompt, settings or runs.
 */
export async function listPrivateScheduledTaskSummaries(
  db: Database,
  input: {
    workspaceId: string;
    /** Leave out this person's own schedules; they see those in full. */
    excludeOwnerSubjectId: string | null;
    /** Read just this schedule. */
    taskId?: string;
    now?: Date;
    limit?: number;
  },
): Promise<PrivateScheduledTaskSummary[]> {
  const since = new Date((input.now ?? new Date()).getTime() - 30 * 24 * 60 * 60 * 1000);
  const limit = Math.min(Math.max(input.limit ?? 200, 1), 500);
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const rows = await rawRows<{
      id: string;
      owner_subject_id: string;
      owner_name: string | null;
      status: string;
      schedule: unknown;
      created_at: Date | string;
      last_run_at: Date | string | null;
      runs: number | string;
      credit_micros: number | string;
      provider_micros: number | string;
    }>(
      scopedDb,
      // Their runs and usage are usually hidden by chat visibility; this
      // definer function returns only these aggregates.
      sql`select * from opengeni_private.private_scheduled_task_summaries(
        nullif(current_setting('opengeni.account_id', true), '')::uuid,
        ${input.workspaceId}::uuid,
        ${input.excludeOwnerSubjectId}::text,
        ${input.taskId ?? null}::uuid,
        ${since.toISOString()}::timestamptz,
        ${limit}::integer
      )`,
    );
    const iso = (value: Date | string | null) =>
      value === null ? null : new Date(value).toISOString();
    return rows.map((row) => ({
      id: row.id,
      ownerSubjectId: row.owner_subject_id,
      ownerName: row.owner_name,
      status: row.status as ScheduledTaskStatus,
      schedule: row.schedule as ScheduledTaskScheduleSpec,
      lastRunAt: iso(row.last_run_at),
      last30Days: {
        runs: Number(row.runs),
        creditUsd: Number(row.credit_micros) / 1_000_000,
        estimatedProviderUsd: Number(row.provider_micros) / 1_000_000,
      },
      createdAt: iso(row.created_at)!,
    }));
  });
}

/**
 * Pause someone else's Only me schedule as a workspace admin, even when it
 * posts into a chat the admin cannot see. Returns false when no such schedule
 * exists. Runs check the stored status, so the paused schedule stops firing.
 */
export async function pausePrivateScheduledTask(
  db: Database,
  input: { workspaceId: string; taskId: string; excludeOwnerSubjectId: string | null },
): Promise<boolean> {
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await rawRows<{ paused: boolean }>(
      scopedDb,
      sql`select opengeni_private.pause_private_scheduled_task(
        nullif(current_setting('opengeni.account_id', true), '')::uuid,
        ${input.workspaceId}::uuid,
        ${input.excludeOwnerSubjectId}::text,
        ${input.taskId}::uuid
      ) as paused`,
    );
    return row?.paused === true;
  });
}

const HIDDEN_CHAT_LIST_ROUTINE =
  "opengeni_private.hidden_chat_scheduled_tasks_v1(uuid, uuid, integer)";
const HIDDEN_CHAT_STOP_ROUTINE =
  "opengeni_private.stop_hidden_chat_scheduled_task_v1(uuid, uuid, uuid, text)";

/**
 * False while the runtime EXECUTE on the routine is withheld
 * (DEFERRED_RUNTIME_PRIVATE_ROUTINES) or it is absent.
 */
async function routineGranted(db: Database, routine: string): Promise<boolean> {
  const [row] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(${routine})::oid, 'EXECUTE') as granted`,
  );
  return row?.granted === true;
}

/**
 * A person's own automations that continue a chat they can't see, because its
 * owner made it Only me. Nothing about the chat or the runs. Empty while the
 * database doesn't let this release ask.
 */
export async function listHiddenChatScheduledTasks(
  db: Database,
  input: { workspaceId: string; ownerSubjectId: string; limit?: number },
): Promise<HiddenChatScheduledTask[]> {
  const limit = Math.min(Math.max(input.limit ?? 500, 1), 500);
  return await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.ownerSubjectId,
    async (scopedDb) => {
      if (!(await routineGranted(scopedDb, HIDDEN_CHAT_LIST_ROUTINE))) return [];
      const rows = await rawRows<{
        id: string;
        name: string;
        status: string;
        schedule: unknown;
        created_at: Date | string;
        last_run_at: Date | string | null;
      }>(
        scopedDb,
        sql`select * from opengeni_private.hidden_chat_scheduled_tasks_v1(
          nullif(current_setting('opengeni.account_id', true), '')::uuid,
          ${input.workspaceId}::uuid,
          ${limit}::integer
        )`,
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.status as ScheduledTaskStatus,
        schedule: row.schedule as ScheduledTaskScheduleSpec,
        createdAt: new Date(row.created_at).toISOString(),
        lastRunAt: row.last_run_at === null ? null : new Date(row.last_run_at).toISOString(),
      }));
    },
  );
}

/**
 * Pause or delete a person's own automation whose chat they can't see. Returns
 * false when they have no such automation. The control worker then stops its
 * schedule, as after an ordinary pause or delete.
 */
export async function stopHiddenChatScheduledTask(
  db: Database,
  input: {
    workspaceId: string;
    ownerSubjectId: string;
    taskId: string;
    action: "pause" | "delete";
  },
): Promise<boolean> {
  return await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.ownerSubjectId,
    async (scopedDb) => {
      if (!(await routineGranted(scopedDb, HIDDEN_CHAT_STOP_ROUTINE))) return false;
      const [row] = await rawRows<{ stopped: boolean }>(
        scopedDb,
        sql`select opengeni_private.stop_hidden_chat_scheduled_task_v1(
          nullif(current_setting('opengeni.account_id', true), '')::uuid,
          ${input.workspaceId}::uuid,
          ${input.taskId}::uuid,
          ${input.action}
        ) as stopped`,
      );
      if (row?.stopped !== true) return false;
      await wakeScheduledTaskEventSubscriptions(scopedDb, input.workspaceId, input.taskId);
      return true;
    },
  );
}

export async function updateScheduledTask(
  db: Database,
  workspaceId: string,
  taskId: string,
  input: UpdateScheduledTaskInput,
): Promise<ScheduledTask> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [previousLinkRevision] = await scopedDb
      .select({
        authorityRevision: schema.scheduledTasks.authorityRevision,
        executionDigest: schema.scheduledTasks.executionDigest,
        creatorFirstPartyMcpTools: schema.scheduledTasks.creatorFirstPartyMcpTools,
        ownerSubjectId: schema.scheduledTasks.ownerSubjectId,
      })
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          eq(schema.scheduledTasks.id, taskId),
        ),
      )
      .for("update")
      .limit(1);
    if (
      input.expectedExecutionDigest !== undefined &&
      previousLinkRevision?.executionDigest !== input.expectedExecutionDigest
    ) {
      throw new ScheduledTaskHeadChangedError();
    }
    if (input.creatorFirstPartyPolicy && !previousLinkRevision?.creatorFirstPartyMcpTools) {
      throw new Error("only an agent-created scheduled task has a creator tool policy to refresh");
    }
    if (
      input.refreshPersonalResourceAuthority &&
      input.clonePersonalResourceAuthorityFromRevision !== undefined
    ) {
      throw new Error("scheduled task authority refresh and clone are mutually exclusive");
    }
    const chat = {
      ...(input.runMode !== undefined ? { runMode: input.runMode } : {}),
      ...(input.targetSessionId !== undefined
        ? { reusableSessionId: input.targetSessionId }
        : input.reusableSessionId !== undefined
          ? { reusableSessionId: input.reusableSessionId }
          : {}),
    };
    // An automation nobody owns is updated below as the workspace, which can't
    // see one hidden with an Only me chat. So the editor, who can, takes it out
    // of that chat first.
    if (
      input.refreshPersonalResourceAuthority &&
      previousLinkRevision?.ownerSubjectId === null &&
      chat.reusableSessionId !== undefined
    )
      await scopedDb
        .update(schema.scheduledTasks)
        .set(chat)
        .where(
          and(
            eq(schema.scheduledTasks.workspaceId, workspaceId),
            eq(schema.scheduledTasks.id, taskId),
            isNull(schema.scheduledTasks.deletedAt),
          ),
        );
    if (input.refreshPersonalResourceAuthority) {
      const frozenUpdater = await frozenSessionCreatorForInsert(scopedDb, {
        workspaceId,
        ...(input.authorityUpdatedBy ? { createdBy: input.authorityUpdatedBy } : {}),
        ...(input.authorityUpdatedByContext
          ? { createdByContext: input.authorityUpdatedByContext }
          : {}),
        ...(input.authorityUpdatedByActor !== undefined
          ? { createdByActor: input.authorityUpdatedByActor }
          : {}),
      });
      await setScheduledTaskAuthorityRlsContext(scopedDb, frozenUpdater);
    }
    await input.beforeUpdateCommit?.(scopedDb);
    const [row] = await scopedDb
      .update(schema.scheduledTasks)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
        ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
        ...chat,
        ...(input.overlapPolicy !== undefined ? { overlapPolicy: input.overlapPolicy } : {}),
        ...(input.steersAnyTurn !== undefined
          ? { steersAnyTurn: input.steersAnyTurn }
          : input.overlapPolicy !== undefined || input.runMode !== undefined
            ? {
                // A flag an older release left on where it means nothing stays off.
                steersAnyTurn: sql`${schema.scheduledTasks.steersAnyTurn}
                  and ${schema.scheduledTasks.overlapPolicy} = 'steer'
                  and ${schema.scheduledTasks.runMode} <> 'new_session_per_run'`,
              }
            : {}),
        ...(input.action !== undefined ? { action: input.action } : {}),
        ...(input.agentConfig !== undefined ? { agentConfig: input.agentConfig } : {}),
        ...(input.rigId !== undefined ? { rigId: input.rigId } : {}),
        ...(input.vaultPolicy !== undefined ? { vaultPolicy: input.vaultPolicy } : {}),
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
        ...(input.creatorFirstPartyPolicy
          ? {
              creatorFirstPartyMcpTools: [...input.creatorFirstPartyPolicy.firstPartyMcpTools],
              creatorFirstPartyMcpPermissions: canonicalSecretPermissions(
                input.creatorFirstPartyPolicy.firstPartyMcpPermissions,
              ),
            }
          : {}),
        ...(input.refreshPersonalResourceAuthority ||
        input.clonePersonalResourceAuthorityFromRevision !== undefined
          ? {
              authorityRevision: sql`${schema.scheduledTasks.authorityRevision} + 1`,
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          eq(schema.scheduledTasks.id, taskId),
          isNull(schema.scheduledTasks.deletedAt),
        ),
      )
      .returning();
    if (!row) {
      throw new Error(`Scheduled task not found: ${taskId}`);
    }
    if (input.refreshPersonalResourceAuthority) {
      await scopedDb.execute(sql`select freeze_scheduled_task_personal_resources(
        ${row.accountId}::uuid,
        ${row.workspaceId}::uuid,
        ${row.id}::uuid,
        ${row.authorityRevision}::bigint
      )`);
      await scopedDb.execute(sql`select record_scheduled_task_revision_authority(
        ${row.accountId}::uuid,
        ${row.workspaceId}::uuid,
        ${row.id}::uuid,
        ${row.authorityRevision}::bigint
      )`);
    } else if (input.clonePersonalResourceAuthorityFromRevision !== undefined) {
      await scopedDb.execute(sql`select clone_scheduled_task_personal_resource_authority(
        ${row.accountId}::uuid,
        ${row.workspaceId}::uuid,
        ${row.id}::uuid,
        ${input.clonePersonalResourceAuthorityFromRevision}::bigint,
        ${row.authorityRevision}::bigint
      )`);
      await scopedDb.execute(sql`select clone_scheduled_task_revision_authority(
        ${row.accountId}::uuid,
        ${row.workspaceId}::uuid,
        ${row.id}::uuid,
        ${input.clonePersonalResourceAuthorityFromRevision}::bigint,
        ${row.authorityRevision}::bigint
      )`);
    }
    if (
      input.refreshPersonalResourceAuthority ||
      input.clonePersonalResourceAuthorityFromRevision !== undefined
    ) {
      await copySubscriptionAuthorityCompatInTransaction(scopedDb, [
        {
          kind: "scheduled_task_revision",
          workspaceId: row.workspaceId,
          id: row.id,
          taskAuthorityRevision: row.authorityRevision,
        },
      ]);
    }
    if (
      input.visibility !== undefined ||
      input.targetSessionId !== undefined ||
      input.reusableSessionId !== undefined
    )
      await withdrawBarredScheduledTaskNotice(scopedDb, workspaceId, taskId);
    const mapped = mapScheduledTask(row);
    if (input.captureLinkAuthority) await input.captureLinkAuthority(scopedDb, mapped);
    else if (previousLinkRevision)
      await cloneExternalLinkTaskAuthority(
        scopedDb,
        mapped,
        input.clonePersonalResourceAuthorityFromRevision ?? previousLinkRevision.authorityRevision,
      );
    // Every save, including a prompt-only edit or compensation, has its own
    // receipt. Access-only refreshes never write Temporal fields.
    if (
      !input.accessRefreshOnly ||
      input.name !== undefined ||
      input.schedule !== undefined ||
      input.status !== undefined ||
      input.overlapPolicy !== undefined
    ) {
      await enqueueScheduledTaskScheduleReconciliation(scopedDb, workspaceId, taskId);
    }
    return mapped;
  });
}

export async function getScheduledTask(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<ScheduledTask | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          eq(schema.scheduledTasks.id, taskId),
          isNull(schema.scheduledTasks.deletedAt),
        ),
      )
      .limit(1);
    return row ? mapScheduledTask(row) : null;
  });
}

/** Read the exact clock and pending write with its task in one MVCC snapshot. */
export async function getScheduledTaskForTemporalSync(
  db: Database,
  workspaceId: string,
  taskId: string,
) {
  return withWorkspaceRls(db, workspaceId, async (tx) => {
    const task = schema.scheduledTasks;
    const pending = schema.scheduledTaskScheduleOutbox;
    const [row] = await tx
      .select({
        task,
        receiptId: pending.id,
        clockRevision: sql<number>`coalesce((select clock_revision from scheduled_task_fire_state
        where task_id = ${task.id}), 0)`,
      })
      .from(task)
      .leftJoin(pending, eq(pending.taskId, task.id))
      .where(and(eq(task.workspaceId, workspaceId), eq(task.id, taskId)))
      .limit(1);
    return row
      ? {
          task: mapScheduledTask(row.task),
          deleted: row.task.deletedAt !== null,
          clockRevision: row.clockRevision,
          receiptId: row.receiptId,
        }
      : null;
  });
}

/** Internal delete-recovery lookup; public list/get surfaces hide tombstones. */
export async function getScheduledTaskIncludingDeleted(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<(ScheduledTask & { deletedAt: string | null }) | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          eq(schema.scheduledTasks.id, taskId),
        ),
      )
      .limit(1);
    return row
      ? {
          ...mapScheduledTask(row),
          deletedAt: row.deletedAt?.toISOString() ?? null,
        }
      : null;
  });
}

/**
 * `getScheduledTaskIncludingDeleted` with the task's clock revision read in
 * the same statement, so the revision is the one of the schedule read: a
 * timing edit raises both in one transaction.
 */
export async function getScheduledTaskWithClockIncludingDeleted(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<(ScheduledTask & { deletedAt: string | null; clockRevision: number }) | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const task = schema.scheduledTasks;
    const [row] = await scopedDb
      .select({
        task,
        clockRevision: sql<number>`coalesce((select clock_revision from scheduled_task_fire_state
        where task_id = ${task.id}), 0)`,
      })
      .from(task)
      .where(and(eq(task.workspaceId, workspaceId), eq(task.id, taskId)))
      .limit(1);
    return row
      ? {
          ...mapScheduledTask(row.task),
          deletedAt: row.task.deletedAt?.toISOString() ?? null,
          clockRevision: Number(row.clockRevision),
        }
      : null;
  });
}

/** Task-first deletion lock; call only inside the surrounding lifecycle transaction. */
export async function getScheduledTaskIncludingDeletedForUpdate(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<(ScheduledTask & { deletedAt: string | null }) | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          eq(schema.scheduledTasks.id, taskId),
        ),
      )
      .for("update")
      .limit(1);
    return row
      ? {
          ...mapScheduledTask(row),
          deletedAt: row.deletedAt?.toISOString() ?? null,
        }
      : null;
  });
}

export async function listScheduledTasks(
  db: Database,
  workspaceId: string,
  limit = 100,
  offset = 0,
  sessionId?: string,
  /**
   * The person reading. Omitted (trusted internal callers only): every
   * schedule. Given: shared schedules plus this person's own Only me ones;
   * null reads shared schedules only.
   */
  viewerSubjectId?: PrivateSubjectId | null,
  /**
   * Only automations whose runs are chats with this agent, or one of these
   * (`agentConfig.agentId`). `activeFirst` lists active ones before paused
   * ones, so paused rows never use up the limit ahead of active ones.
   */
  filters: { agentId?: string; agentIds?: readonly string[]; activeFirst?: boolean } = {},
): Promise<ScheduledTask[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          isNull(schema.scheduledTasks.deletedAt),
          ...(filters.agentId
            ? [sql`${schema.scheduledTasks.agentConfig} ->> 'agentId' = ${filters.agentId}`]
            : []),
          ...(filters.agentIds
            ? [
                filters.agentIds.length > 0
                  ? inArray(sql`${schema.scheduledTasks.agentConfig} ->> 'agentId'`, [
                      ...filters.agentIds,
                    ])
                  : sql`false`,
              ]
            : []),
          ...(viewerSubjectId === undefined
            ? []
            : [
                viewerSubjectId === null
                  ? eq(schema.scheduledTasks.visibility, "workspace_shared")
                  : or(
                      eq(schema.scheduledTasks.visibility, "workspace_shared"),
                      eq(schema.scheduledTasks.ownerSubjectId, viewerSubjectId),
                    ),
              ]),
          ...(sessionId
            ? [
                eq(schema.scheduledTasks.reusableSessionId, sessionId),
                inArray(schema.scheduledTasks.runMode, ["existing_session", "reusable_session"]),
              ]
            : []),
        ),
      )
      .orderBy(
        ...(filters.activeFirst ? [sql`(${schema.scheduledTasks.status} = 'active') DESC`] : []),
        desc(schema.scheduledTasks.createdAt),
        desc(schema.scheduledTasks.id),
      )
      .limit(limit)
      .offset(offset);
    return rows.map(mapScheduledTask);
  });
}

/**
 * Active agent-turn tasks with person-pinned connector accounts, owned by
 * `subjectId` (and, with `includeOwnerless`, tasks without an owner). Only
 * these can have a pinned account become unusable, so the owner's access
 * attention list checks each one's pins. A caller without a subject passes an
 * empty id, which owns nothing.
 */
export async function listActiveScheduledTasksWithPinnedAccounts(
  db: Database,
  workspaceId: string,
  input: { subjectId: string; includeOwnerless: boolean; limit: number },
): Promise<ScheduledTask[]> {
  const limit = Math.max(1, Math.min(500, Math.floor(input.limit)));
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const owner = eq(schema.scheduledTasks.ownerSubjectId, input.subjectId);
    const rows = await scopedDb
      .select()
      .from(schema.scheduledTasks)
      .where(
        and(
          eq(schema.scheduledTasks.workspaceId, workspaceId),
          isNull(schema.scheduledTasks.deletedAt),
          eq(schema.scheduledTasks.status, "active"),
          sql`${schema.scheduledTasks.action} ->> 'kind' = 'agent_turn'`,
          sql`(case when jsonb_typeof(${schema.scheduledTasks.agentConfig} -> 'pinnedAccounts') = 'array'
            then jsonb_array_length(${schema.scheduledTasks.agentConfig} -> 'pinnedAccounts')
            else 0 end) > 0`,
          input.includeOwnerless ? or(owner, isNull(schema.scheduledTasks.ownerSubjectId)) : owner,
        ),
      )
      .orderBy(desc(schema.scheduledTasks.createdAt), desc(schema.scheduledTasks.id))
      .limit(limit);
    return rows.map(mapScheduledTask);
  });
}

export async function deleteScheduledTask(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<{ cleanup: TemporalScheduleCleanupClaim | null; changed: boolean }> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    return await scopedDb.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      const [task] = await tx
        .select()
        .from(schema.scheduledTasks)
        .where(
          and(
            eq(schema.scheduledTasks.workspaceId, workspaceId),
            eq(schema.scheduledTasks.id, taskId),
          ),
        )
        .for("update")
        .limit(1);
      if (!task) return { cleanup: null, changed: false };
      const changed = task.deletedAt === null;
      if (!task.deletedAt) {
        await tx
          .update(schema.scheduledTasks)
          .set({
            status: "paused",
            deletedAt: new Date(),
            reusableSessionId: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.scheduledTasks.workspaceId, workspaceId),
              eq(schema.scheduledTasks.id, taskId),
              isNull(schema.scheduledTasks.deletedAt),
            ),
          );
        // The delete is a write like any other: its entry gets a new id (a
        // new generation), so a sync of the state before it can't settle,
        // park or defer it, and it is due now, so the pump settles the
        // deleted task and drops its entry. No entry is added when none is
        // left: the cleanup claim below removes the external schedule.
        await tx.execute(
          sql`update scheduled_task_schedule_outbox
            set id = gen_random_uuid(), created_at = now(), next_attempt_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
        );
      }
      const claimId = randomUUID();
      const [cleanup] = await tx
        .insert(schema.temporalScheduleCleanupOutbox)
        .values({
          accountId: task.accountId,
          workspaceId: task.workspaceId,
          temporalScheduleId: task.temporalScheduleId,
          scheduledTaskId: null,
          connectorCleanupSubjectId: null,
          connectorCleanupSnapshot: null,
          connectorCleanupCompletedAt: null,
          claimId,
          claimUntil: sql<Date>`now() + interval '15 seconds'`,
          attemptCount: 1,
        })
        .onConflictDoNothing({
          target: schema.temporalScheduleCleanupOutbox.temporalScheduleId,
        })
        .returning({
          id: schema.temporalScheduleCleanupOutbox.id,
          accountId: schema.temporalScheduleCleanupOutbox.accountId,
          workspaceId: schema.temporalScheduleCleanupOutbox.workspaceId,
          temporalScheduleId: schema.temporalScheduleCleanupOutbox.temporalScheduleId,
          scheduledTaskId: schema.temporalScheduleCleanupOutbox.scheduledTaskId,
          connectorCleanupSubjectId: schema.temporalScheduleCleanupOutbox.connectorCleanupSubjectId,
          connectorCleanupSnapshot: schema.temporalScheduleCleanupOutbox.connectorCleanupSnapshot,
          connectorCleanupCompletedAt:
            schema.temporalScheduleCleanupOutbox.connectorCleanupCompletedAt,
          attemptCount: schema.temporalScheduleCleanupOutbox.attemptCount,
        });
      return {
        cleanup: cleanup ? { ...cleanup, claimId } : null,
        changed,
      };
    });
  });
}

/**
 * An archived chat can never continue, so its one-time automations are
 * retired when its undo window ends: run-once event automations and one-time
 * scheduled runs, whether still ahead or already run. They belong to the chat
 * (a "wake me when" from that chat or one of its sub-chats). Repeating
 * automations are not retired; they keep Archive from starting at all. Any
 * Temporal schedule is removed by the cleanup pump from the durable outbox
 * row each deletion writes. Returns the retired automation ids.
 */
export async function retireArchivedChatWaits(
  db: Database,
  input: { workspaceId: string; rootSessionId: string },
): Promise<string[]> {
  const task = schema.scheduledTasks;
  const settings = schema.scheduledTaskEventSettings;
  const rows = await withWorkspaceRls(db, input.workspaceId, async (scoped) =>
    scoped
      .select({ id: task.id })
      .from(task)
      .innerJoin(
        schema.sessions,
        and(
          eq(schema.sessions.workspaceId, task.workspaceId),
          eq(schema.sessions.id, task.reusableSessionId),
        ),
      )
      .leftJoin(settings, eq(settings.taskId, task.id))
      .where(
        and(
          eq(task.workspaceId, input.workspaceId),
          isNull(task.deletedAt),
          eq(task.runMode, "existing_session"),
          eq(schema.sessions.rootSessionId, input.rootSessionId),
          or(
            eq(settings.once, true),
            and(isNull(settings.taskId), sql`${task.schedule} ->> 'type' = 'once'`),
          ),
        ),
      )
      .orderBy(task.id),
  );
  const retired: string[] = [];
  for (const row of rows) {
    const deletion = await deleteScheduledTask(db, input.workspaceId, row.id);
    if (!deletion.changed) continue;
    await wakeScheduledTaskEventSubscriptions(db, input.workspaceId, row.id);
    retired.push(row.id);
  }
  return retired;
}
