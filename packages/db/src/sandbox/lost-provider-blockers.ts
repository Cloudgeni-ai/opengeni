import type { SessionEvent } from "@opengeni/contracts";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type Database,
  type SessionActivityDatabase,
  rawRows,
  withSessionActivityRlsContext,
} from "../database";
import { settleSessionBackgroundCommandForRetainedProcessInTransaction } from "../session-background-commands/settlement";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { backgroundCommandTerminalMutation } from "../sessions/background-command-settlement";
import { wakeSandboxLifecycleWaitersTx } from "../sessions/turn-metadata";
import {
  type SessionWorkflowWake,
  enqueueSessionWorkflowWakeInTransaction,
} from "../sessions/workflow-wakes";
import {
  dockerContinuityRecoveryFromLeaseRow,
  hasCompleteWorkspaceArchive,
  mapLeaseRow,
  providerLossRecordForLostRow,
  recoveryResumeState,
  recoveryStateFromLeaseRow,
} from "./lease-rows";
import type {
  LeaseRow,
  LeaseSnapshot,
  SandboxRecoveryState,
  SandboxRestoreStatus,
  SandboxWorkspaceReadiness,
} from "./lease-types";
import type { LostProviderWorkspaceSettlement } from "./warming";
import { inStates } from "../sql-states";

export type MarkWarmLeaseInstanceLostResult =
  | {
      status: "marked";
      lease: LeaseSnapshot;
      settlement: LostProviderWorkspaceSettlement;
      /** Terminal events of linked background commands, already durable in
       * this commit; present only when a command settled. */
      backgroundCommandEvents?: SessionEvent[];
      /** Committed wakes of sessions waiting on those commands; signal them
       * after commit (see `signalBackgroundCommandWakes`). */
      backgroundCommandWakes?: SessionWorkflowWake[];
    }
  | { status: "stale"; lease: LeaseSnapshot | null };

export const LOST_PROVIDER_PROCESS_REASON = "provider_instance_lost";

/** Lock the exact provider-owned blocker set before taking the lease row. Normal
 * retained-process settlement locks process -> admission -> lease, so provider
 * loss must not hold the lease while waiting for one of those rows. The lease
 * tuple is revalidated under FOR UPDATE after these locks are acquired. */
export async function lockExactLostProviderWorkspaceBlockersTx(
  tx: Database,
  input: LostProviderBlockerScope,
): Promise<void> {
  await tx.execute(sql`
    select id from sandbox_retained_processes
    where account_id = ${input.accountId}
      and workspace_id = ${input.workspaceId}
      and lease_id = ${input.leaseId}
      and sandbox_group_id = ${input.sandboxGroupId}
      and lease_epoch = ${input.lostEpoch}
      and provider_backend = ${input.lostBackend}
      and provider_instance_id = ${input.lostInstanceId}
      and state = 'active'
    order by id
    for update
  `);
  await tx.execute(sql`
    select id from sandbox_workspace_mutation_admissions
    where account_id = ${input.accountId}
      and workspace_id = ${input.workspaceId}
      and lease_id = ${input.leaseId}
      and sandbox_group_id = ${input.sandboxGroupId}
      and lease_epoch = ${input.lostEpoch}
      and provider_backend = ${input.lostBackend}
      and provider_instance_id = ${input.lostInstanceId}
      and settled_at is null
    order by id
    for update
  `);
  await tx.execute(sql`
    select id from sandbox_pty_sessions
    where account_id = ${input.accountId}
      and workspace_id = ${input.workspaceId}
      and lease_id = ${input.leaseId}
      and sandbox_group_id = ${input.sandboxGroupId}
      and lease_epoch = ${input.lostEpoch}
      and provider_backend = ${input.lostBackend}
      and provider_instance_id = ${input.lostInstanceId}
      and status = 'open'
    order by id
    for update
  `);
}

export type LostProviderBlockerScope = {
  accountId: string;
  workspaceId: string;
  leaseId: string;
  sandboxGroupId: string;
  lostEpoch: number;
  lostBackend: string;
  lostInstanceId: string;
};

/** Take the session-event write prefix (workspace control share, workspace,
 * sessions, cursors) for linked background commands and attempt owners in the
 * exact lost-provider scope. Call it before the
 * process/admission/PTY/lease locks so terminal command delivery keeps the
 * canonical control -> session -> process -> admission -> lease order. */
async function linkedLostProviderCommandSessionIdsTx(
  tx: Database,
  input: LostProviderBlockerScope,
): Promise<string[]> {
  const sessions = await rawRows<{ session_id: string }>(
    tx,
    sql`
      select distinct session_id from (
      select command.session_id
      from session_background_commands command
      join sandbox_retained_processes process on process.id = command.retained_process_id
        and process.workspace_id = command.workspace_id
        and process.session_id = command.session_id
      where process.account_id = ${input.accountId}
        and process.workspace_id = ${input.workspaceId}
        and process.lease_id = ${input.leaseId}
        and process.sandbox_group_id = ${input.sandboxGroupId}
        and process.lease_epoch = ${input.lostEpoch}
        and process.provider_backend = ${input.lostBackend}
        and process.provider_instance_id = ${input.lostInstanceId}
        and process.state = 'active'
        and command.state in ('running', 'stopping')
      union
      select process.session_id
      from sandbox_retained_processes process
      join session_turn_attempts attempt on attempt.id = process.owner_attempt_id
        and attempt.workspace_id = process.workspace_id
        and attempt.session_id = process.session_id
      where process.account_id = ${input.accountId}
        and process.workspace_id = ${input.workspaceId}
        and process.lease_id = ${input.leaseId}
        and process.sandbox_group_id = ${input.sandboxGroupId}
        and process.lease_epoch = ${input.lostEpoch}
        and process.provider_backend = ${input.lostBackend}
        and process.provider_instance_id = ${input.lostInstanceId}
        and process.state = 'active'
      union
      -- A closed, unquiesced owner of an open request on the lost box is woken
      -- by the settlement; lock its session in the canonical prefix first. A
      -- process actor's request (e.g. supervised stdin) pins the attempt that
      -- owns its process. The request's own attempt and its process's owner
      -- are separate arms: under row security a coalesce of the two is not a
      -- leakproof join key, so it could not probe attempts by id and read
      -- every attempt of the workspace for each open request.
      select attempt.session_id
      from sandbox_workspace_mutation_admissions admission
      join session_turn_attempts attempt
        on attempt.id = admission.attempt_id
        and attempt.workspace_id = admission.workspace_id
      where admission.account_id = ${input.accountId}
        and admission.workspace_id = ${input.workspaceId}
        and admission.lease_id = ${input.leaseId}
        and admission.sandbox_group_id = ${input.sandboxGroupId}
        and admission.lease_epoch = ${input.lostEpoch}
        and admission.provider_backend = ${input.lostBackend}
        and admission.provider_instance_id = ${input.lostInstanceId}
        and admission.settled_at is null
        and attempt.state = 'closed' and attempt.quiesced_at is null
      union
      select attempt.session_id
      from sandbox_workspace_mutation_admissions admission
      join sandbox_retained_processes actor_process
        on admission.actor_kind = 'process'
        and actor_process.id = admission.actor_id
        and actor_process.workspace_id = admission.workspace_id
      join session_turn_attempts attempt
        on attempt.id = actor_process.owner_attempt_id
        and attempt.workspace_id = admission.workspace_id
      where admission.attempt_id is null
        and admission.account_id = ${input.accountId}
        and admission.workspace_id = ${input.workspaceId}
        and admission.lease_id = ${input.leaseId}
        and admission.sandbox_group_id = ${input.sandboxGroupId}
        and admission.lease_epoch = ${input.lostEpoch}
        and admission.provider_backend = ${input.lostBackend}
        and admission.provider_instance_id = ${input.lostInstanceId}
        and admission.settled_at is null
        and attempt.state = 'closed' and attempt.quiesced_at is null
      ) owners order by session_id
    `,
  );
  return sessions.map((row) => row.session_id);
}

export async function lockLostProviderCommandSessionsTx(
  tx: Database,
  input: LostProviderBlockerScope,
  alsoLockSessionIds: readonly string[] = [],
): Promise<Set<string>> {
  const sessionIds = await linkedLostProviderCommandSessionIdsTx(tx, input);
  // One call, so every session row is taken in the same sorted order.
  const toLock = [...new Set([...sessionIds, ...alsoLockSessionIds])];
  if (toLock.length) {
    await lockSessionEventWriteRows(tx, {
      rowProjection: "event",
      workspaceId: input.workspaceId,
      controlLock: "share",
      sessionIds: toLock,
    });
  }
  return new Set(sessionIds);
}

export class LostProviderCommandSessionsChangedError extends Error {
  readonly name = "LostProviderCommandSessionsChangedError";
}

/** Re-read the linked sessions once every blocker and the lease are locked.
 * A command adopted in the gap before the process locks would otherwise make
 * delivery lock its session after process/admission/lease rows, inverting the
 * canonical order; abort that transaction and retry instead. */
export async function assertLostProviderCommandSessionsLockedTx(
  tx: Database,
  input: LostProviderBlockerScope,
  locked: ReadonlySet<string>,
): Promise<void> {
  const current = await linkedLostProviderCommandSessionIdsTx(tx, input);
  if (current.some((sessionId) => !locked.has(sessionId))) {
    throw new LostProviderCommandSessionsChangedError(
      "A background command was linked to the lost provider while its sessions were being locked",
    );
  }
}

export async function withLostProviderCommandSessionRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof LostProviderCommandSessionsChangedError) || attempt >= 3) throw error;
    }
  }
}

export async function settleExactLostProviderWorkspaceBlockersTx(
  tx: Database,
  input: LostProviderBlockerScope,
  options: {
    /** Enrolled legacy commands that containment stopped after a verified
     * checkpoint settle with this truthful reason instead of plain loss. */
    containment?: { processIds: readonly string[]; reason: string };
    /** Append each linked command's terminal event and agent input in this
     * transaction, like ordinary exit/loss settlement. Requires a session
     * activity scope and lockLostProviderCommandSessionsTx beforehand. */
    deliverCommandResults?: {
      activityTx: SessionActivityDatabase;
      idleContainmentMinutes: number | null;
      events: SessionEvent[];
      /** Receives the committed wake of each session waiting on a command. */
      wakes?: SessionWorkflowWake[];
    };
  } = {},
): Promise<LostProviderWorkspaceSettlement> {
  const containedIds = options.containment?.processIds ?? [];
  // Only callers that locked and revalidated this exact provider tuple reach
  // here. Migration0495 independently checks the cold missing-provider outcome
  // at commit. This is loss classification, not a supervision/EOF receipt.
  const [priorLossBinding] = await tx.execute<{ value: string | null }>(sql`
    select current_setting('opengeni.supervised_provider_loss_binding', true) as value
  `);
  await tx.execute(sql`
    select set_config('opengeni.supervised_provider_loss_binding', ${JSON.stringify(input)}, true)
  `);
  const lostProcesses = await tx
    .update(schema.sandboxRetainedProcesses)
    .set({
      state: "lost",
      exitCode: null,
      settlementReason:
        options.containment && containedIds.length
          ? sql`case when ${schema.sandboxRetainedProcesses.id} = any(${`{${containedIds.join(",")}}`}::uuid[])
              then ${options.containment.reason} else ${LOST_PROVIDER_PROCESS_REASON} end`
          : LOST_PROVIDER_PROCESS_REASON,
      settledAt: new Date(),
    })
    .where(
      and(
        eq(schema.sandboxRetainedProcesses.accountId, input.accountId),
        eq(schema.sandboxRetainedProcesses.workspaceId, input.workspaceId),
        eq(schema.sandboxRetainedProcesses.leaseId, input.leaseId),
        eq(schema.sandboxRetainedProcesses.sandboxGroupId, input.sandboxGroupId),
        eq(schema.sandboxRetainedProcesses.leaseEpoch, input.lostEpoch),
        eq(schema.sandboxRetainedProcesses.providerBackend, input.lostBackend),
        eq(schema.sandboxRetainedProcesses.providerInstanceId, input.lostInstanceId),
        inStates(schema.sandboxRetainedProcesses.state, ["active"]),
      ),
    )
    .returning({
      id: schema.sandboxRetainedProcesses.id,
      holderId: schema.sandboxRetainedProcesses.holderId,
      sessionId: schema.sandboxRetainedProcesses.sessionId,
      settlementReason: schema.sandboxRetainedProcesses.settlementReason,
    });
  await tx.execute(sql`
    select set_config('opengeni.supervised_provider_loss_binding', ${priorLossBinding?.value ?? ""}, true)
  `);

  const rejectedAdmissions = await tx
    .update(schema.sandboxWorkspaceMutationAdmissions)
    .set({ providerOutcome: "rejected", settledAt: new Date() })
    .where(
      and(
        eq(schema.sandboxWorkspaceMutationAdmissions.accountId, input.accountId),
        eq(schema.sandboxWorkspaceMutationAdmissions.workspaceId, input.workspaceId),
        eq(schema.sandboxWorkspaceMutationAdmissions.leaseId, input.leaseId),
        eq(schema.sandboxWorkspaceMutationAdmissions.sandboxGroupId, input.sandboxGroupId),
        eq(schema.sandboxWorkspaceMutationAdmissions.leaseEpoch, input.lostEpoch),
        eq(schema.sandboxWorkspaceMutationAdmissions.providerBackend, input.lostBackend),
        eq(schema.sandboxWorkspaceMutationAdmissions.providerInstanceId, input.lostInstanceId),
        isNull(schema.sandboxWorkspaceMutationAdmissions.settledAt),
      ),
    )
    .returning({ id: schema.sandboxWorkspaceMutationAdmissions.id });

  const closedPtys = await tx
    .update(schema.sandboxPtySessions)
    .set({ status: "closed", closedAt: new Date() })
    .where(
      and(
        eq(schema.sandboxPtySessions.accountId, input.accountId),
        eq(schema.sandboxPtySessions.workspaceId, input.workspaceId),
        eq(schema.sandboxPtySessions.leaseId, input.leaseId),
        eq(schema.sandboxPtySessions.sandboxGroupId, input.sandboxGroupId),
        eq(schema.sandboxPtySessions.leaseEpoch, input.lostEpoch),
        eq(schema.sandboxPtySessions.providerBackend, input.lostBackend),
        eq(schema.sandboxPtySessions.providerInstanceId, input.lostInstanceId),
        inStates(schema.sandboxPtySessions.status, ["open"]),
      ),
    )
    .returning({ id: schema.sandboxPtySessions.id });

  const deletedHolders =
    lostProcesses.length === 0
      ? []
      : await tx
          .delete(schema.sandboxLeaseHolders)
          .where(
            and(
              eq(schema.sandboxLeaseHolders.accountId, input.accountId),
              eq(schema.sandboxLeaseHolders.workspaceId, input.workspaceId),
              eq(schema.sandboxLeaseHolders.leaseId, input.leaseId),
              eq(schema.sandboxLeaseHolders.kind, "process"),
              inArray(
                schema.sandboxLeaseHolders.holderId,
                lostProcesses.map((process) => process.holderId),
              ),
            ),
          )
          .returning({ holderId: schema.sandboxLeaseHolders.holderId });

  await tx.execute(sql`
    update sandbox_leases as lease set
      refcount = counts.total,
      turn_holders = counts.turns,
      viewer_holders = counts.viewers,
      updated_at = now()
    from (
      select count(*)::int as total,
        count(*) filter (where kind = 'turn')::int as turns,
        count(*) filter (where kind = 'viewer')::int as viewers
      from sandbox_lease_holders
      where lease_id = ${input.leaseId}
    ) as counts
    where lease.id = ${input.leaseId}
  `);

  const delivery = options.deliverCommandResults;
  if (delivery && lostProcesses.length) {
    // The retained-process trigger already moved each linked command row to
    // this terminal state. Append the same event/input/wake that ordinary
    // exit/loss settlement commits, in this transaction and in stable order.
    const linked = await rawRows<{ session_id: string; retained_process_id: string }>(
      tx,
      sql`
        select session_id, retained_process_id from session_background_commands
        where workspace_id = ${input.workspaceId}
          and retained_process_id = any(${`{${lostProcesses.map((p) => p.id).join(",")}}`}::uuid[])
        order by session_id, retained_process_id
      `,
    );
    for (const command of linked) {
      const process = lostProcesses.find((p) => p.id === command.retained_process_id);
      if (!process) continue;
      const mutation = backgroundCommandTerminalMutation({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: command.session_id,
        idleContainmentMinutes: delivery.idleContainmentMinutes,
      });
      await settleSessionBackgroundCommandForRetainedProcessInTransaction(
        delivery.activityTx,
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: command.session_id,
          retainedProcessId: process.id,
          outcome: "lost",
          exitCode: null,
          reason: process.settlementReason ?? LOST_PROVIDER_PROCESS_REASON,
        },
        mutation,
      );
      delivery.events.push(...mutation.events);
      delivery.wakes?.push(...mutation.wakes);
    }
  }

  if (lostProcesses.length) {
    // The session prefix was locked before blockers and revalidated afterward.
    // Unadopted writers have no background-command delivery to wake their owner;
    // persist that obligation atomically with physical provider settlement.
    // A read-only (archived or imported) owner chat refuses wakes; skip it.
    const owners = await rawRows<{ session_id: string; temporal_workflow_id: string }>(
      tx,
      sql`
        select distinct attempt.session_id, attempt.temporal_workflow_id
        from session_turn_attempts attempt
        join sandbox_retained_processes process on process.owner_attempt_id = attempt.id
          and process.workspace_id = attempt.workspace_id
          and process.session_id = attempt.session_id
        join sessions owner_session on owner_session.workspace_id = attempt.workspace_id
          and owner_session.id = attempt.session_id
          and owner_session.content_archive_state is null
          and owner_session.imported_archive_import_id is null
        where attempt.workspace_id = ${input.workspaceId}
          and attempt.account_id = ${input.accountId}
          and attempt.state = 'closed' and attempt.quiesced_at is null
          and attempt.temporal_workflow_id is not null
          and process.id = any(${`{${lostProcesses.map((p) => p.id).join(",")}}`}::uuid[])
        order by attempt.session_id, attempt.temporal_workflow_id
      `,
    );
    for (const owner of owners) {
      await enqueueSessionWorkflowWakeInTransaction(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: owner.session_id,
        temporalWorkflowId: owner.temporal_workflow_id,
        reason: "attempt_writer_provider_settled",
      });
    }
  }

  if (rejectedAdmissions.length) {
    // A rejected request whose closed owner still awaits its quiescence receipt
    // (a crashed worker's orphan, or a process actor's request whose process
    // owner closed) has no process delivery to wake that owner either; the
    // receipt reconciliation runs from this durable wake.
    const owners = await rawRows<{ session_id: string; temporal_workflow_id: string }>(
      tx,
      sql`
        select distinct attempt.session_id, attempt.temporal_workflow_id
        from sandbox_workspace_mutation_admissions admission
        left join sandbox_retained_processes actor_process
          on admission.actor_kind = 'process'
          and actor_process.id = admission.actor_id
          and actor_process.workspace_id = admission.workspace_id
        join session_turn_attempts attempt
          on attempt.id = coalesce(admission.attempt_id, actor_process.owner_attempt_id)
          and attempt.workspace_id = admission.workspace_id
        join sessions owner_session on owner_session.workspace_id = attempt.workspace_id
          and owner_session.id = attempt.session_id
          and owner_session.content_archive_state is null
          and owner_session.imported_archive_import_id is null
        where attempt.workspace_id = ${input.workspaceId}
          and attempt.account_id = ${input.accountId}
          and attempt.state = 'closed' and attempt.quiesced_at is null
          and attempt.temporal_workflow_id is not null
          and admission.id = any(${`{${rejectedAdmissions.map((a) => a.id).join(",")}}`}::uuid[])
        order by attempt.session_id, attempt.temporal_workflow_id
      `,
    );
    for (const owner of owners) {
      await enqueueSessionWorkflowWakeInTransaction(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: owner.session_id,
        temporalWorkflowId: owner.temporal_workflow_id,
        reason: "attempt_writer_provider_settled",
      });
    }
  }

  return {
    processesLost: lostProcesses.length,
    admissionsRejected: rejectedAdmissions.length,
    ptysClosed: closedPtys.length,
    processHoldersDeleted: deletedHolders.length,
  };
}

/**
 * Atomically retire one exact warm provider instance after a resume-only caller
 * receives a provider NotFound. The epoch + instance predicates are the
 * ownership fence: concurrent attached callers may all observe the same missing
 * box, but only the first one transitions the lease to cold and advances its
 * epoch. The next ordinary acquire elects one cold->warming spawner.
 *
 * Logical turn/viewer interest remains intact, while holders for active
 * processes that physically belonged to the lost provider are removed with
 * their terminal loss proof. A persisted workspace archive is reduced to the
 * same minimal cold envelope used by the drain/failure paths, so the elected
 * replacement can hydrate it without carrying the dead box id.
 */
export async function markWarmLeaseInstanceLost(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    /** Optional for legacy callers; new provider observers should bind backend too. */
    expectedBackend?: string;
    /** Bounded classifier output only; never raw provider error text. */
    diagnostic?: string;
    /** The backend's bound on how long the lost box could still run (its hard
     * lifetime or unrenewed TTL), when it has one. Recorded as death proof. */
    providerMaxRemainingLifetimeMs?: number | null;
  },
): Promise<MarkWarmLeaseInstanceLostResult> {
  const backgroundCommandEvents: SessionEvent[] = [];
  const backgroundCommandWakes: SessionWorkflowWake[] = [];
  // Settling a linked command appends its terminal event and agent input, so
  // the loss commit runs inside the session activity gate.
  const result = await withLostProviderCommandSessionRetry(async () => {
    backgroundCommandEvents.length = 0;
    backgroundCommandWakes.length = 0;
    return await withSessionActivityRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (tx) => {
        const observedRows = await tx.execute<LeaseRow>(sql`
          select * from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
        `);
        const observed = observedRows[0];
        if (
          !observed ||
          observed.liveness !== "warm" ||
          Number(observed.lease_epoch) !== input.expectedEpoch ||
          observed.instance_id !== input.expectedInstanceId ||
          (input.expectedBackend !== undefined && observed.backend !== input.expectedBackend)
        ) {
          return {
            status: "stale" as const,
            lease: observed ? mapLeaseRow(observed) : null,
          };
        }

        const blockerScope = {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          leaseId: observed.id,
          sandboxGroupId: input.sandboxGroupId,
          lostEpoch: input.expectedEpoch,
          lostBackend: observed.backend,
          lostInstanceId: input.expectedInstanceId,
        };
        const lockedCommandSessions = await lockLostProviderCommandSessionsTx(tx, blockerScope);
        await lockExactLostProviderWorkspaceBlockersTx(tx, blockerScope);
        const currentRows = await tx.execute<LeaseRow>(sql`
          select * from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
          for update
        `);
        const current = currentRows[0];
        if (
          !current ||
          current.id !== observed.id ||
          current.liveness !== "warm" ||
          Number(current.lease_epoch) !== input.expectedEpoch ||
          current.instance_id !== input.expectedInstanceId ||
          current.backend !== observed.backend
        ) {
          return {
            status: "stale" as const,
            lease: current ? mapLeaseRow(current) : null,
          };
        }

        await assertLostProviderCommandSessionsLockedTx(tx, blockerScope, lockedCommandSessions);
        const settlement = await settleExactLostProviderWorkspaceBlockersTx(tx, blockerScope, {
          deliverCommandResults: {
            activityTx: tx,
            idleContainmentMinutes: null,
            events: backgroundCommandEvents,
            wakes: backgroundCommandWakes,
          },
        });

        const observedAt = new Date().toISOString();
        const before = recoveryStateFromLeaseRow(current);
        const continuity = dockerContinuityRecoveryFromLeaseRow(current, input.expectedInstanceId);
        const archiveStatus = before.archive.status;
        const archiveComplete = hasCompleteWorkspaceArchive(current);
        const restoreStatus: SandboxRestoreStatus =
          continuity || (archiveStatus === "available" && archiveComplete)
            ? "pending"
            : archiveStatus === "available" ||
                archiveStatus === "unverified" ||
                archiveStatus === "invalid"
              ? "degraded"
              : "unrecoverable";
        const workspaceStatus: SandboxWorkspaceReadiness =
          restoreStatus === "pending"
            ? "not_ready"
            : restoreStatus === "degraded"
              ? "degraded"
              : "unrecoverable";
        const recovery: SandboxRecoveryState = {
          provider: {
            status: "missing",
            instanceId: current.instance_id,
            observedAt,
            ...(input.diagnostic ? { diagnostic: input.diagnostic.slice(0, 160) } : {}),
          },
          archive: before.archive,
          restore: {
            status: restoreStatus,
            rematerializationId: null,
            selectedRevision:
              restoreStatus === "pending" ? (before.archive.current?.revision ?? null) : null,
            startedAt: null,
            completedAt: null,
            ...(restoreStatus === "degraded"
              ? {
                  failureCode:
                    archiveStatus === "available"
                      ? "archive_generation_mismatch"
                      : "archive_unverified",
                  retryable: false,
                }
              : restoreStatus === "unrecoverable"
                ? { failureCode: "archive_unavailable", retryable: false }
                : {}),
          },
          workspace: {
            status: workspaceStatus,
            verifiedRevision: null,
            verifiedAt: null,
          },
          ...(continuity ? { continuity } : {}),
        };
        const coldResumeState = recoveryResumeState(
          current,
          recovery,
          providerLossRecordForLostRow(
            current,
            "warm_resume",
            observedAt,
            input.providerMaxRemainingLifetimeMs,
          ),
        );
        const coldResumeStateJson = JSON.stringify(coldResumeState);
        const updatedRows = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set
            liveness = 'cold',
            instance_id = null,
            data_plane_url = null,
            terminal_data_plane_url = null,
            controller_data_plane_url = null,
            lease_epoch = lease_epoch + 1,
            reaper_hold_id = null,
            reaper_hold_until = null,
            reaper_hold_reason = null,
            resume_state = ${coldResumeStateJson}::jsonb,
            resume_backend_id = coalesce(resume_backend_id, backend),
            provider_created_at = null,
            provider_deadline_at = null,
            rotation_requested_at = null, group_end_requested_at = null, compute_asleep_since = null, compute_handing_off_since = null,
            rotation_reason = null,
            archive_capture_id = null,
            archive_capture_operation_id = null,
            archive_capture_provider_request_id = null,
            archive_capture_provider_replay_safe = false,
            archive_capture_takeover_safe = false,
            archive_capture_attempt = null,
            archive_capture_generation = null,
            archive_capture_started_at = null,
            archive_capture_deadline_at = null,
            archive_capture_published_at = null,
            updated_at = now()
          where id = ${current.id}
          returning *
        `);
        const updated = updatedRows[0];
        if (!updated) {
          throw new Error(`Warm sandbox lease vanished while retiring instance ${current.id}`);
        }
        if (updated && current.rotation_requested_at !== null) {
          await wakeSandboxLifecycleWaitersTx(tx, input);
        }
        return {
          status: "marked" as const,
          lease: mapLeaseRow(updated),
          settlement,
        };
      },
    );
  });
  return result.status === "marked" && backgroundCommandEvents.length
    ? {
        ...result,
        backgroundCommandEvents,
        ...(backgroundCommandWakes.length ? { backgroundCommandWakes } : {}),
      }
    : result;
}
