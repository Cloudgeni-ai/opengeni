import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  setSubjectRlsContext,
  withRestoredSessionActivityRlsContext,
  withRlsContext,
} from "../database";
import { requestComputeGroupEndTx } from "../sandbox/compute-groups";
import type { TemporalScheduleCleanupClaim } from "../scheduled-tasks/temporal-cleanups";
import { SessionControlInvariantError } from "../session-control/errors";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import {
  type WorkspaceDeletionCleanupClaim,
  recordWorkspaceDeletionCleanups,
} from "../workspace-deletion-cleanup";
import { inStates } from "../sql-states";

export async function deleteWorkspace(db: Database, workspaceId: string): Promise<void> {
  await db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Database;
    await tx.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(${`session-tenancy:${workspaceId}`}, 0))`,
    );
    await tx.execute(sql`select opengeni_private.defer_workspace_cascade_foreign_keys()`);
    await tx.delete(schema.workspaces).where(eq(schema.workspaces.id, workspaceId));
  });
}

export type DeleteWorkspaceIfQuiescentResult =
  | {
      status: "deleted";
      temporalScheduleCleanups: TemporalScheduleCleanupClaim[];
      /** The workspace's objects outside Postgres, claimed for the caller to remove. */
      externalCleanups: WorkspaceDeletionCleanupClaim[];
    }
  | {
      status:
        | "not_found"
        | "only_workspace"
        | "active_sessions"
        | "active_video_generations"
        | "active_background_commands"
        | "live_sandboxes";
    };

export type WorkspaceDeletePhase =
  | "transaction"
  | "lifecycle_lock"
  | "account_workspace_lock"
  | "session_fence"
  | "runtime_ownership"
  | "external_cleanup"
  | "variable_set_detach"
  | "cascade";

export type WorkspaceDeleteOutcome = DeleteWorkspaceIfQuiescentResult["status"] | "ok" | "error";

export type WorkspaceDeleteInventoryKind =
  | "workspaces"
  | "sessions"
  | "live_attempts"
  | "active_video_generations"
  | "active_background_commands"
  | "sandbox_leases"
  | "sandbox_holders"
  | "unsettled_sandbox_admissions"
  | "active_retained_processes"
  | "open_ptys"
  | "temporal_schedules"
  | "external_objects";

export type WorkspaceDeleteObservation = {
  phase: WorkspaceDeletePhase;
  outcome: WorkspaceDeleteOutcome;
  durationSeconds: number;
  inventory?: Partial<Record<WorkspaceDeleteInventoryKind, number>>;
};

export type WorkspaceDeleteObserver = {
  onPhase?: (observation: WorkspaceDeleteObservation) => void;
};

function observeWorkspaceDeletePhase(
  observer: WorkspaceDeleteObserver | undefined,
  observation: WorkspaceDeleteObservation,
): void {
  try {
    observer?.onPhase?.(observation);
  } catch {
    // Telemetry must never alter deletion authority or transaction outcome.
  }
}

function workspaceDeletePhaseDuration(startedAt: number): number {
  return Math.max(0, (performance.now() - startedAt) / 1_000);
}

export async function lockBackgroundCommandWorkspaceLifecycle(
  tx: Database,
  workspaceIds: string[],
  mode: "share" | "update",
): Promise<void> {
  for (const workspaceId of [...new Set(workspaceIds)].sort()) {
    if (mode === "share") {
      await tx.execute(
        sql`select pg_advisory_xact_lock_shared(hashtextextended(${`background-command-workspace:${workspaceId}`}, 0))`,
      );
    } else {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`background-command-workspace:${workspaceId}`}, 0))`,
      );
    }
  }
}

async function authorizeOrganizationWorkspaceDeletion(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
  },
): Promise<void> {
  await setSubjectRlsContext(tx, input.subjectId);
  await tx.execute(sql`
    select authorize_organization_shared_workspace_administration(
      ${input.accountId}::uuid,
      ${input.workspaceId}::uuid,
      ${input.subjectId}
    )
  `);
  // The person is set for this check alone. While one is, row security hides
  // other people's private chats and the turns, processes and schedules that
  // belong to them, and the deletion has to see every one of those.
  await tx.execute(sql`select set_config('opengeni.subject_id', '', true)`);
}

/**
 * Atomically prove a workspace has no live runtime ownership and delete it.
 *
 * The target takes the canonical writer prefix exclusively (workspace-control
 * advisory key and inference-control row, then the workspace row), which blocks
 * concurrent child inserts into that workspace through their foreign-key
 * key-share locks without inverting the order ordinary writers use. The account
 * row and sibling workspace rows take only the strength needed to serialize
 * deletions and the only-workspace check, so ordinary writers in other
 * workspaces of the same account cannot deadlock with a deletion. Existing
 * session and lease rows are then locked before their state is inspected, so a
 * cold lease cannot become live between a preflight count and the cascade.
 * Schedule ids are copied under the same fence and returned for post-commit
 * Temporal cleanup.
 */
export async function deleteWorkspaceIfQuiescent(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    observer?: WorkspaceDeleteObserver;
    organizationAdministratorSubjectId?: string;
    /** Internal closure only; checked against the locked account row. */
    accountDeletionRequestId?: string;
    beforeClosureCascade?: (tx: Database) => Promise<unknown>;
    /** The configured object storage bucket; stored files are recorded for cleanup in it. */
    objectBucket?: string | null;
  },
): Promise<DeleteWorkspaceIfQuiescentResult> {
  const transactionStartedAt = performance.now();
  try {
    if (input.organizationAdministratorSubjectId) {
      // Reject a clearly unauthorized caller before it can acquire or wait on
      // the exclusive workspace lifecycle lock. This preflight is deliberately
      // not the mutation authority: the deletion transaction repeats the same
      // check after taking the lifecycle lock so a concurrent demotion still
      // fails closed without reintroducing the account/lifecycle lock cycle.
      await withRlsContext(
        db,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        async (scopedDb) =>
          await authorizeOrganizationWorkspaceDeletion(scopedDb, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.organizationAdministratorSubjectId!,
          }),
      );
    }

    const result = await withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) =>
        await scopedDb.transaction(async (txRaw) => {
          const tx = txRaw as unknown as Database;
          // Adoption takes the matching shared prefix before its canonical
          // session/attempt or retained-process locks. Taking the exclusive
          // prefix first prevents parent-FK deletion from deadlocking with an
          // already-started cross-workspace adoption. It must also precede the
          // organization-administration seam: that seam takes the account row
          // FOR KEY SHARE, while ordinary deletion takes this lifecycle lock
          // before upgrading the account row to FOR NO KEY UPDATE.
          const lifecycleLockStartedAt = performance.now();
          await lockBackgroundCommandWorkspaceLifecycle(tx, [input.workspaceId], "update");
          observeWorkspaceDeletePhase(input.observer, {
            phase: "lifecycle_lock",
            outcome: "ok",
            durationSeconds: workspaceDeletePhaseDuration(lifecycleLockStartedAt),
          });

          if (input.organizationAdministratorSubjectId) {
            await authorizeOrganizationWorkspaceDeletion(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              subjectId: input.organizationAdministratorSubjectId,
            });
          }

          const accountWorkspaceLockStartedAt = performance.now();
          // NO KEY UPDATE serializes concurrent deletions in one account (the
          // only-workspace check below) without blocking ordinary writers.
          // Every account-scoped insert takes this row FOR KEY SHARE through
          // its account FK, often while already holding its own workspace row
          // the same way; FOR UPDATE here deadlocked those writers against the
          // workspace locks below.
          const [account] = await tx
            .select({
              id: schema.managedAccounts.id,
              closedByDeletion: input.accountDeletionRequestId
                ? sql<
                    string | null
                  >`to_jsonb(${schema.managedAccounts}) ->> 'closed_by_account_deletion'`
                : sql<null>`null`,
            })
            .from(schema.managedAccounts)
            .where(eq(schema.managedAccounts.id, input.accountId))
            .for("no key update")
            .limit(1);
          if (!account) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "account_workspace_lock",
              outcome: "not_found",
              durationSeconds: workspaceDeletePhaseDuration(accountWorkspaceLockStartedAt),
            });
            return { status: "not_found" as const };
          }

          // The target takes the canonical writer prefix exclusively: the
          // workspace-control advisory key and inference-control row before
          // the workspace row. Writers in this workspace (and the membership
          // lifecycle) hold the control row before reaching the workspace row,
          // and the cascade below deletes the control row, so locking the
          // workspace row first would deadlock them.
          // A missing control row (an unknown workspace, or one created
          // without it) leaves only the exclusive advisory key held. No writer
          // can hold a row that does not exist, so the deletion continues and
          // the workspace lookup below decides whether it is not_found.
          try {
            await lockWorkspaceInferenceControl(tx, input.workspaceId, "update");
          } catch (error) {
            if (!(error instanceof SessionControlInvariantError)) throw error;
          }
          // The target row FOR UPDATE then blocks concurrent child inserts
          // into this workspace through their workspace FK key-share locks.
          // Sibling rows only have to stay present for the only-workspace
          // check, so they take KEY SHARE, which blocks their deletion but not
          // ordinary writes in those workspaces.
          const [target] = await tx
            .select({ id: schema.workspaces.id })
            .from(schema.workspaces)
            .where(
              and(
                eq(schema.workspaces.id, input.workspaceId),
                eq(schema.workspaces.accountId, input.accountId),
              ),
            )
            .for("update");
          const accountWorkspaces = target
            ? await tx
                .select({ id: schema.workspaces.id })
                .from(schema.workspaces)
                .where(eq(schema.workspaces.accountId, input.accountId))
                .for("key share")
            : [];
          if (
            !target ||
            !accountWorkspaces.some((workspace) => workspace.id === input.workspaceId)
          ) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "account_workspace_lock",
              outcome: "not_found",
              durationSeconds: workspaceDeletePhaseDuration(accountWorkspaceLockStartedAt),
              inventory: { workspaces: accountWorkspaces.length },
            });
            return { status: "not_found" as const };
          }
          if (
            accountWorkspaces.length <= 1 &&
            (!input.accountDeletionRequestId ||
              account.closedByDeletion !== input.accountDeletionRequestId)
          ) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "account_workspace_lock",
              outcome: "only_workspace",
              durationSeconds: workspaceDeletePhaseDuration(accountWorkspaceLockStartedAt),
              inventory: { workspaces: accountWorkspaces.length },
            });
            return { status: "only_workspace" as const };
          }
          observeWorkspaceDeletePhase(input.observer, {
            phase: "account_workspace_lock",
            outcome: "ok",
            durationSeconds: workspaceDeletePhaseDuration(accountWorkspaceLockStartedAt),
            inventory: { workspaces: accountWorkspaces.length },
          });

          const sessionFenceStartedAt = performance.now();
          const sessions = await tx
            .select({ id: schema.sessions.id, status: schema.sessions.status })
            .from(schema.sessions)
            .where(eq(schema.sessions.workspaceId, input.workspaceId))
            .for("update", { noWait: true });
          if (
            sessions.some(
              (session) =>
                session.status === "queued" ||
                session.status === "running" ||
                session.status === "requires_action" ||
                session.status === "recovering" ||
                session.status === "waiting_capacity",
            )
          ) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "session_fence",
              outcome: "active_sessions",
              durationSeconds: workspaceDeletePhaseDuration(sessionFenceStartedAt),
              inventory: { sessions: sessions.length },
            });
            return { status: "active_sessions" as const };
          }

          // Session status is a projection, not execution ownership. Refuse an
          // inconsistent/stale projection while an exact attempt still owns work.
          const liveAttempts = await tx
            .select({ id: schema.sessionTurnAttempts.id })
            .from(schema.sessionTurnAttempts)
            .where(
              and(
                eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
                inStates(schema.sessionTurnAttempts.state, ["claimed", "running"]),
              ),
            )
            .for("update", { noWait: true });
          if (liveAttempts.length > 0) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "session_fence",
              outcome: "active_sessions",
              durationSeconds: workspaceDeletePhaseDuration(sessionFenceStartedAt),
              inventory: { sessions: sessions.length, live_attempts: liveAttempts.length },
            });
            return { status: "active_sessions" as const };
          }
          observeWorkspaceDeletePhase(input.observer, {
            phase: "session_fence",
            outcome: "ok",
            durationSeconds: workspaceDeletePhaseDuration(sessionFenceStartedAt),
            inventory: { sessions: sessions.length, live_attempts: liveAttempts.length },
          });

          const runtimeOwnershipStartedAt = performance.now();
          // A paid asynchronous video operation owns provider recovery outside
          // the originating turn. Cascading its row would lose the only stable
          // job/idempotency identity and could strand an already-paid result.
          const activeVideoGenerations = await tx
            .select({ id: schema.videoGenerationOperations.id })
            .from(schema.videoGenerationOperations)
            .where(
              and(
                eq(schema.videoGenerationOperations.workspaceId, input.workspaceId),
                inArray(schema.videoGenerationOperations.status, [
                  "preparing",
                  "prepared",
                  "accepted",
                  "submission_uncertain",
                  "provider_started",
                  "retaining",
                ]),
              ),
            )
            .for("update", { noWait: true });
          if (activeVideoGenerations.length > 0) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "runtime_ownership",
              outcome: "active_video_generations",
              durationSeconds: workspaceDeletePhaseDuration(runtimeOwnershipStartedAt),
              inventory: { active_video_generations: activeVideoGenerations.length },
            });
            return { status: "active_video_generations" as const };
          }

          const [backgroundCommands] = await tx.execute<{
            activeCount: number | string;
          }>(sql`
            select opengeni_private.prepare_workspace_background_command_deletion(
              ${input.accountId}::uuid,
              ${input.workspaceId}::uuid
            ) as "activeCount"
          `);
          if (Number(backgroundCommands?.activeCount ?? 0) > 0) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "runtime_ownership",
              outcome: "active_background_commands",
              durationSeconds: workspaceDeletePhaseDuration(runtimeOwnershipStartedAt),
              inventory: {
                active_video_generations: activeVideoGenerations.length,
                active_background_commands: Number(backgroundCommands?.activeCount ?? 0),
              },
            });
            return { status: "active_background_commands" as const };
          }

          const leases = await tx
            .select({
              liveness: schema.sandboxLeases.liveness,
              refcount: schema.sandboxLeases.refcount,
              turnHolders: schema.sandboxLeases.turnHolders,
              viewerHolders: schema.sandboxLeases.viewerHolders,
              instanceId: schema.sandboxLeases.instanceId,
              archiveCaptureId: schema.sandboxLeases.archiveCaptureId,
              reaperHoldId: schema.sandboxLeases.reaperHoldId,
              rotationRequestedAt: schema.sandboxLeases.rotationRequestedAt,
              providerDeadlineAt: schema.sandboxLeases.providerDeadlineAt,
            })
            .from(schema.sandboxLeases)
            .where(eq(schema.sandboxLeases.workspaceId, input.workspaceId))
            .for("update", { noWait: true });
          // The workspace's compute sandboxes stay warm while idle; deleting it
          // ends their groups, so ask the reaper to tear them down now.
          await requestComputeGroupEndTx(tx, { workspaceId: input.workspaceId });
          if (
            leases.some(
              (lease) =>
                lease.liveness !== "cold" ||
                lease.refcount !== 0 ||
                lease.turnHolders !== 0 ||
                lease.viewerHolders !== 0 ||
                lease.instanceId !== null ||
                lease.archiveCaptureId !== null ||
                lease.reaperHoldId !== null ||
                lease.rotationRequestedAt !== null ||
                lease.providerDeadlineAt !== null,
            )
          ) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "runtime_ownership",
              outcome: "live_sandboxes",
              durationSeconds: workspaceDeletePhaseDuration(runtimeOwnershipStartedAt),
              inventory: { sandbox_leases: leases.length },
            });
            return { status: "live_sandboxes" as const };
          }

          // Counters are a fast projection. The underlying ownership ledgers are
          // authoritative and must independently be empty/settled before cascade
          // deletion can erase their provider address or mutation evidence.
          const holders = await tx
            .select({ id: schema.sandboxLeaseHolders.id })
            .from(schema.sandboxLeaseHolders)
            .where(eq(schema.sandboxLeaseHolders.workspaceId, input.workspaceId))
            .for("update", { noWait: true });
          if (holders.length > 0) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "runtime_ownership",
              outcome: "live_sandboxes",
              durationSeconds: workspaceDeletePhaseDuration(runtimeOwnershipStartedAt),
              inventory: { sandbox_leases: leases.length, sandbox_holders: holders.length },
            });
            return { status: "live_sandboxes" as const };
          }
          const unsettledAdmissions = await tx
            .select({ id: schema.sandboxWorkspaceMutationAdmissions.id })
            .from(schema.sandboxWorkspaceMutationAdmissions)
            .where(
              and(
                eq(schema.sandboxWorkspaceMutationAdmissions.workspaceId, input.workspaceId),
                isNull(schema.sandboxWorkspaceMutationAdmissions.settledAt),
              ),
            )
            .for("update", { noWait: true });
          if (unsettledAdmissions.length > 0) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "runtime_ownership",
              outcome: "live_sandboxes",
              durationSeconds: workspaceDeletePhaseDuration(runtimeOwnershipStartedAt),
              inventory: {
                sandbox_leases: leases.length,
                sandbox_holders: holders.length,
                unsettled_sandbox_admissions: unsettledAdmissions.length,
              },
            });
            return { status: "live_sandboxes" as const };
          }
          const activeProcesses = await tx
            .select({ id: schema.sandboxRetainedProcesses.id })
            .from(schema.sandboxRetainedProcesses)
            .where(
              and(
                eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
                inStates(schema.sandboxRetainedProcesses.state, ["active"]),
              ),
            )
            .for("update", { noWait: true });
          if (activeProcesses.length > 0) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "runtime_ownership",
              outcome: "live_sandboxes",
              durationSeconds: workspaceDeletePhaseDuration(runtimeOwnershipStartedAt),
              inventory: { active_retained_processes: activeProcesses.length },
            });
            return { status: "live_sandboxes" as const };
          }
          const openPtys = await tx
            .select({ id: schema.sandboxPtySessions.id })
            .from(schema.sandboxPtySessions)
            .where(
              and(
                eq(schema.sandboxPtySessions.workspaceId, input.workspaceId),
                inStates(schema.sandboxPtySessions.status, ["open"]),
              ),
            )
            .for("update", { noWait: true });
          if (openPtys.length > 0) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "runtime_ownership",
              outcome: "live_sandboxes",
              durationSeconds: workspaceDeletePhaseDuration(runtimeOwnershipStartedAt),
              inventory: { open_ptys: openPtys.length },
            });
            return { status: "live_sandboxes" as const };
          }
          observeWorkspaceDeletePhase(input.observer, {
            phase: "runtime_ownership",
            outcome: "ok",
            durationSeconds: workspaceDeletePhaseDuration(runtimeOwnershipStartedAt),
            inventory: {
              active_video_generations: activeVideoGenerations.length,
              active_background_commands: Number(backgroundCommands?.activeCount ?? 0),
              sandbox_leases: leases.length,
              sandbox_holders: holders.length,
              unsettled_sandbox_admissions: unsettledAdmissions.length,
              active_retained_processes: activeProcesses.length,
              open_ptys: openPtys.length,
            },
          });

          const externalCleanupStartedAt = performance.now();
          const schedules = await tx
            .select({
              temporalScheduleId: schema.scheduledTasks.temporalScheduleId,
            })
            .from(schema.scheduledTasks)
            .where(eq(schema.scheduledTasks.workspaceId, input.workspaceId))
            .for("update", { noWait: true });
          // The workspace cascade itself removes every connector/source row.
          // Adopt any earlier task-level receipt by completing its DB-only
          // connector stage before the parent disappears; the surviving row
          // then owns only the external Temporal deletion. The same routine
          // records the workspace's stored files for removal and removes the
          // vaults linked through its connections, as the owner (migration 2247).
          await tx.execute(sql`
            select opengeni_private.complete_workspace_temporal_connector_cleanups(
              ${input.accountId}::uuid,
              ${input.workspaceId}::uuid
            )
          `);
          const cleanupClaimId = randomUUID();
          const temporalScheduleCleanups =
            schedules.length === 0
              ? []
              : await tx
                  .insert(schema.temporalScheduleCleanupOutbox)
                  .values(
                    schedules.map((schedule) => ({
                      accountId: input.accountId,
                      workspaceId: input.workspaceId,
                      temporalScheduleId: schedule.temporalScheduleId,
                      claimId: cleanupClaimId,
                      claimUntil: sql<Date>`now() + interval '15 seconds'`,
                      attemptCount: 1,
                    })),
                  )
                  .onConflictDoNothing({
                    target: schema.temporalScheduleCleanupOutbox.temporalScheduleId,
                  })
                  .returning({
                    id: schema.temporalScheduleCleanupOutbox.id,
                    accountId: schema.temporalScheduleCleanupOutbox.accountId,
                    workspaceId: schema.temporalScheduleCleanupOutbox.workspaceId,
                    temporalScheduleId: schema.temporalScheduleCleanupOutbox.temporalScheduleId,
                    scheduledTaskId: schema.temporalScheduleCleanupOutbox.scheduledTaskId,
                    connectorCleanupSubjectId:
                      schema.temporalScheduleCleanupOutbox.connectorCleanupSubjectId,
                    connectorCleanupSnapshot:
                      schema.temporalScheduleCleanupOutbox.connectorCleanupSnapshot,
                    connectorCleanupCompletedAt:
                      schema.temporalScheduleCleanupOutbox.connectorCleanupCompletedAt,
                    attemptCount: schema.temporalScheduleCleanupOutbox.attemptCount,
                  });
          await tx.execute(sql`
            select opengeni_private.prune_settled_cross_workspace_background_commands(
              ${input.accountId}::uuid,
              ${input.workspaceId}::uuid
            )
          `);
          // The workspace row is locked against new children, so nothing is
          // missed. These are the objects outside Postgres that the request
          // removes itself; the connector routine above recorded the workspace's
          // other files. An account deletion's closure records the same objects
          // in its own inventory (beforeClosureCascade).
          const closureCascade = Boolean(
            input.beforeClosureCascade &&
            input.accountDeletionRequestId &&
            account.closedByDeletion === input.accountDeletionRequestId,
          );
          const externalCleanups = closureCascade
            ? []
            : await recordWorkspaceDeletionCleanups(tx, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                objectBucket: input.objectBucket ?? null,
                claimId: cleanupClaimId,
              });
          observeWorkspaceDeletePhase(input.observer, {
            phase: "external_cleanup",
            outcome: "ok",
            durationSeconds: workspaceDeletePhaseDuration(externalCleanupStartedAt),
            inventory: {
              temporal_schedules: schedules.length,
              external_objects: externalCleanups.length,
            },
          });
          // Variable-set attachment guards intentionally prevent deleting a set
          // while any session still selects it. A workspace cascade owns both
          // sides, so detach those selections through the activity gate before
          // deleting the parent. Finalize the gate inside this transaction: the
          // workspace activity counter disappears with the parent cascade.
          const variableSetDetachStartedAt = performance.now();
          // Release-N compatibility only: ordinary ORM reads no longer name
          // retired columns. The contract release removes this table and its
          // attachment guards atomically, after which detachment is unnecessary.
          const [retiredVariableSetSchema] = await rawRows<{ present: boolean }>(
            tx,
            sql`select pg_catalog.to_regclass('workspace_variable_sets') is not null as present`,
          );
          if (retiredVariableSetSchema?.present) {
            await withRestoredSessionActivityRlsContext(
              tx,
              { accountId: input.accountId, workspaceId: input.workspaceId },
              async (activityDb) => {
                await activityDb.execute(sql`
                  update sessions
                  set variable_set_ids = '[]'::jsonb, variable_set_id = null,
                    updated_at = ${new Date().toISOString()}::timestamptz
                  where workspace_id = ${input.workspaceId}::uuid
                    and account_id = ${input.accountId}::uuid
                    and variable_set_id is not null
                `);
              },
            );
          }
          observeWorkspaceDeletePhase(input.observer, {
            phase: "variable_set_detach",
            outcome: "ok",
            durationSeconds: workspaceDeletePhaseDuration(variableSetDetachStartedAt),
          });
          const cascadeStartedAt = performance.now();
          // The activity gate flushes deferred checks with ALL IMMEDIATE.
          // The cascade removes both ends of every reference between the
          // workspace's own tables; check those at commit, after the complete
          // cascade, not between rows. Activity and retention constraint
          // triggers stay immediate.
          await tx.execute(sql`select opengeni_private.defer_workspace_cascade_foreign_keys()`);
          if (closureCascade) {
            await input.beforeClosureCascade?.(tx);
          }
          // Nothing is looked for any more, and the record of a connection that
          // goes with the workspace names who removed it.
          if (input.organizationAdministratorSubjectId) {
            await setSubjectRlsContext(tx, input.organizationAdministratorSubjectId);
          }
          const deleted = await tx
            .delete(schema.workspaces)
            .where(
              and(
                eq(schema.workspaces.id, input.workspaceId),
                eq(schema.workspaces.accountId, input.accountId),
              ),
            )
            .returning({ id: schema.workspaces.id });
          if (deleted.length !== 1) {
            observeWorkspaceDeletePhase(input.observer, {
              phase: "cascade",
              outcome: "not_found",
              durationSeconds: workspaceDeletePhaseDuration(cascadeStartedAt),
            });
            return { status: "not_found" as const };
          }
          observeWorkspaceDeletePhase(input.observer, {
            phase: "cascade",
            outcome: "deleted",
            durationSeconds: workspaceDeletePhaseDuration(cascadeStartedAt),
          });
          return {
            status: "deleted" as const,
            temporalScheduleCleanups: temporalScheduleCleanups.map((cleanup) => ({
              ...cleanup,
              claimId: cleanupClaimId,
            })),
            externalCleanups,
          };
        }),
    );
    observeWorkspaceDeletePhase(input.observer, {
      phase: "transaction",
      outcome: result.status,
      durationSeconds: workspaceDeletePhaseDuration(transactionStartedAt),
    });
    return result;
  } catch (error) {
    // The parent workspace lock deliberately blocks new FK children. Never wait
    // on a child row owned by a transaction that may itself be waiting for that
    // parent lock: fail closed and let the caller retry after live work settles.
    let current: unknown = error;
    const visited = new Set<unknown>();
    for (let depth = 0; depth < 8 && current && !visited.has(current); depth += 1) {
      visited.add(current);
      if (
        typeof current === "object" &&
        "code" in current &&
        (current as { code?: unknown }).code === "55P03"
      ) {
        const result = { status: "live_sandboxes" as const };
        observeWorkspaceDeletePhase(input.observer, {
          phase: "transaction",
          outcome: result.status,
          durationSeconds: workspaceDeletePhaseDuration(transactionStartedAt),
        });
        return result;
      }
      current =
        typeof current === "object" && "cause" in current
          ? (current as { cause?: unknown }).cause
          : undefined;
    }
    observeWorkspaceDeletePhase(input.observer, {
      phase: "transaction",
      outcome: "error",
      durationSeconds: workspaceDeletePhaseDuration(transactionStartedAt),
    });
    throw error;
  }
}
