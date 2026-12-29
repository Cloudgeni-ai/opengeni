import { SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS } from "@opengeni/config";
import {
  SESSION_SYSTEM_UPDATE_WAKE_CLASS,
  type SessionSystemUpdateKind,
  isChildLifecycleSystemUpdateKind,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import { crashedWorkerOrphanAdmissionSql } from "../session-attempt-writers";
import { unobservableRetainedProcessOutcomeSql } from "../session-background-commands/commands";
import { evaluateSessionWriteAdmissionControl } from "../session-control/write-admission";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { readLease } from "./lease-rows";
import type { LeaseRow, ReapDrainable } from "./lease-types";
import { hasSandboxGroupAttemptActivityTx } from "./recovery-state";
import { hasPendingSessionAttemptQuiescenceTx } from "./workspace-mutation-authority";

/** Settlement reasons for legacy retained commands that containment stopped
 * after a verified checkpoint. None is exit proof: the command settles
 * `lost` with no exit code. */
export const IDLE_COMMAND_CONTAINMENT_REASON = "idle_containment";

export const DEADLINE_COMMAND_CONTAINMENT_REASON = "provider_deadline_containment";

export const QUIESCENCE_COMMAND_CONTAINMENT_REASON = "quiescence_containment";

type SettledCommandOwner = {
  sessionId: string;
  attemptId: string;
  temporalWorkflowId: string;
  temporalWorkflowRunId: string;
  temporalActivityId: string;
};

/** Exact dispatch settlement is enrollment authority, never physical proof. */
async function settledCommandOwnerMatchesTx(
  tx: Database,
  input: { accountId: string; workspaceId: string; sandboxGroupId: string },
  owner: SettledCommandOwner,
): Promise<boolean> {
  const [row] = await rawRows<{ eligible: boolean }>(
    tx,
    sql`
    select exists (
      select 1 from session_turn_attempts attempt
      join sessions session on session.id = attempt.session_id
        and session.workspace_id = attempt.workspace_id
      where attempt.account_id = ${input.accountId}
        and attempt.workspace_id = ${input.workspaceId}
        and attempt.session_id = ${owner.sessionId} and attempt.id = ${owner.attemptId}
        and attempt.temporal_workflow_id = ${owner.temporalWorkflowId}
        and attempt.temporal_workflow_run_id = ${owner.temporalWorkflowRunId}
        and attempt.temporal_activity_id = ${owner.temporalActivityId}
        and attempt.state = 'closed' and attempt.quiesced_at is null
        and session.sandbox_group_id = ${input.sandboxGroupId}
        and not exists (select 1 from session_attempt_interruptions interruption
          where interruption.workspace_id = attempt.workspace_id
            and interruption.session_id = attempt.session_id and interruption.attempt_id = attempt.id
            and interruption.state in ('pending', 'delivered', 'acknowledged'))
    ) and not exists (
      select 1 from session_turn_attempts live
      join sessions member on member.id = live.session_id and member.workspace_id = live.workspace_id
      where live.workspace_id = ${input.workspaceId}
        and member.sandbox_group_id = ${input.sandboxGroupId} and live.state <> 'closed'
    ) as eligible
  `,
  );
  return row?.eligible === true;
}

/** Bounded per-candidate containment inspection outcomes (metric labels). */
export type CommandContainmentInspection =
  | "idle_enrolled"
  | "deadline_enrolled"
  | "forced_deadline_enrolled"
  | "quiescence_enrolled"
  | "resumed_enrolled"
  | "not_eligible"
  | "inspection_failed";

export type CommandContainmentEnrollment = ReapDrainable & {
  /** `idle`/`deadline`/`quiescence` newly enrolled this call; `resumed` continues an
   * existing enrollment whose drain has not committed yet. */
  mode: "idle" | "deadline" | "forced_deadline" | "quiescence" | "resumed";
};

/** Whole-group "unused" from durable facts only. Every session of the group,
 * and every session owning a process on the lease, must have no open turn
 * (queued, running, waiting_capacity), no unpaused recovery, no non-closed
 * attempt and no pending quiescence; the newest attempt close, turn finish,
 * holder-set change and admission (or settlement) on this lease epoch must all
 * be older than the window; and no active command on the lease may have
 * printed output inside the window.
 *
 * A wait is not use. A held `wait_for_input` or a turn parked in
 * `requires_action` waits for a person, a child or a timer, none of which needs
 * the machine; the wait's start is already on the clock as its turn finish or
 * attempt close, and the box resumes on demand. The only work that keeps the
 * box is a command that is visibly busy: the retained-process reconciler drains
 * a running command's output into durable `sandbox.command.output.delta`
 * events at most five minutes apart, so a command that printed nothing for the
 * whole window is treated as idle whatever the agent is waiting for. Process
 * age is deliberately not a fact here. */
export async function sandboxGroupIdleForCommandContainmentTx(
  tx: Database,
  input: {
    workspaceId: string;
    sandboxGroupId: string;
    leaseId: string;
    windowMs: number;
    writerMode: "physical" | "containment";
  },
): Promise<boolean> {
  const [facts] = await rawRows<{
    idle: boolean;
    session_ids: string[];
    recovering_session_ids: string[];
  }>(
    tx,
    sql`
      with member_sessions as (
        select session.id from sessions session
        where session.workspace_id = ${input.workspaceId}
          and session.sandbox_group_id = ${input.sandboxGroupId}
        union
        select process.session_id from sandbox_retained_processes process
        where process.lease_id = ${input.leaseId} and process.state = 'active'
      ), attempts as (
        select attempt.state,
          coalesce(attempt.quiesced_at, attempt.closed_at, attempt.updated_at) as settled_at
        from session_turn_attempts attempt
        where attempt.workspace_id = ${input.workspaceId}
          and attempt.session_id in (select id from member_sessions)
      )
      select
        not exists (select 1 from attempts where state <> 'closed')
          and not exists (
            select 1 from session_turns turn
            where turn.workspace_id = ${input.workspaceId}
              and turn.session_id in (select id from member_sessions)
              and turn.status in ('queued', 'running', 'waiting_capacity'))
          and coalesce(greatest(
            (select lease.holders_changed_at from sandbox_leases lease
              where lease.id = ${input.leaseId}),
            (select max(settled_at) from attempts),
            (select max(turn.finished_at) from session_turns turn
              where turn.workspace_id = ${input.workspaceId}
                and turn.session_id in (select id from member_sessions)),
            -- Unclaimed turn-starting input is an idle-clock fact, not a
            -- permanent blocker: input a paused session can never deliver
            -- must not pin the box until its provider deadline.
            (select max(pending_update.created_at) from session_system_updates pending_update
              where pending_update.workspace_id = ${input.workspaceId}
                and pending_update.session_id in (select id from member_sessions)
                and pending_update.state = 'pending'
                and (pending_update.kind in (${sql.join(
                  COMMAND_CONTAINMENT_TURN_STARTING_UPDATE_KINDS.always.map((kind) => sql`${kind}`),
                  sql`, `,
                )})
                  or (pending_update.kind in (${sql.join(
                    COMMAND_CONTAINMENT_TURN_STARTING_UPDATE_KINDS.withActiveGoal.map(
                      (kind) => sql`${kind}`,
                    ),
                    sql`, `,
                  )})
                    and exists (select 1 from session_goals goal
                      where goal.workspace_id = pending_update.workspace_id
                        and goal.session_id = pending_update.session_id
                        and goal.status = 'active')))),
            (select max(coalesce(admission.settled_at, admission.admitted_at))
              from sandbox_workspace_mutation_admissions admission
              join sandbox_leases lease on lease.id = admission.lease_id
              where admission.lease_id = ${input.leaseId}
                and admission.lease_epoch = lease.lease_epoch)
          ) < now() - (${input.windowMs}::bigint * interval '1 millisecond'), false)
          -- A command that printed inside the window is working, not idle.
          -- Only each command's newest output row is read (backward over the
          -- output page index), so the cost does not grow with its history.
          and not exists (
            select 1 from sandbox_retained_processes busy
            where busy.lease_id = ${input.leaseId} and busy.state = 'active'
              and (
                select output.created_at from session_events output
                where output.workspace_id = busy.workspace_id
                  and output.session_id = busy.session_id
                  and output.type = 'sandbox.command.output.delta'
                  and output.payload->>'commandId' = busy.id::text
                order by output.sequence desc
                limit 1
              ) >= now() - (${input.windowMs}::bigint * interval '1 millisecond')
          ) as idle,
        array(select id from member_sessions order by id) as session_ids,
        array(select distinct turn.session_id from session_turns turn
          where turn.workspace_id = ${input.workspaceId}
            and turn.session_id in (select id from member_sessions)
            and turn.status = 'recovering') as recovering_session_ids
    `,
  );
  if (!facts?.idle) return false;
  for (const sessionId of facts.recovering_session_ids) {
    // Recovery is queued work, not an executing writer. An effective pause
    // keeps that work pending across a cold restore; it must not pin a box.
    // The locked enrollment rechecks control under the existing workspace
    // fence, while open attempts and physical quiescence still gate cleanup.
    const control = await evaluateSessionWriteAdmissionControl(tx, input.workspaceId, sessionId, {
      lock: "none",
    });
    if (control.state !== "paused") return false;
  }
  for (const sessionId of facts.session_ids) {
    if (
      await hasPendingSessionAttemptQuiescenceTx(tx, {
        workspaceId: input.workspaceId,
        sessionId,
        writerMode: input.writerMode,
      })
    )
      return false;
  }
  return true;
}

/** Pending machine input that would start a turn in an idle session, by the
 * wake class map: every immediate kind except terminal command results (held
 * for the next turn); child lifecycle notices only wake a parent with an active
 * goal. Migration 0547's inventory screen repeats this set as SQL literals; a
 * test pins the two together. */
export const COMMAND_CONTAINMENT_TURN_STARTING_UPDATE_KINDS = (() => {
  const immediate = (
    Object.entries(SESSION_SYSTEM_UPDATE_WAKE_CLASS) as Array<[SessionSystemUpdateKind, string]>
  )
    .filter(
      ([kind, wakeClass]) => wakeClass === "immediate" && kind !== "background_command_result",
    )
    .map(([kind]) => kind);
  return {
    always: immediate.filter((kind) => !isChildLifecycleSystemUpdateKind(kind)),
    withActiveGoal: immediate.filter((kind) => isChildLifecycleSystemUpdateKind(kind)),
  };
})();

function leaseCaptureState(resumeState: unknown) {
  const outer: Record<string, unknown> =
    resumeState && typeof resumeState === "object" ? (resumeState as Record<string, unknown>) : {};
  const session =
    outer.sessionState && typeof outer.sessionState === "object"
      ? (outer.sessionState as Record<string, unknown>)
      : outer;
  const provider =
    session.providerState && typeof session.providerState === "object"
      ? (session.providerState as Record<string, unknown>)
      : null;
  return { provider, persistence: provider?.workspacePersistence ?? session.workspacePersistence };
}

/** Explicit opt-in on the persisted lease, never inferred from a missing mode.
 * Mirrors the inventory's provider-state precedence. */
export function leaseUsesModalTar(backend: string, resumeState: unknown): boolean {
  return backend === "modal" && leaseCaptureState(resumeState).persistence === "tar";
}

/** Whether a lease's drain capture images the box at one instant: a Modal
 * native filesystem/directory snapshot of the paused box, or a Docker host
 * workspace read after the drain stopped the exact container (possible only
 * when the envelope carries the durable ownership receipt that lets a retry
 * re-attach to a stopped container's root). Mirrors the runtime's
 * `providerDrainCaptureIsPointInTime` for the lease envelope: only such a
 * capture may run around a crashed worker's orphaned request, so
 * containment may treat the orphan as non-blocking only then; otherwise its
 * drain could never capture and the box would stay fenced until it died. */
export function leaseDrainCaptureIsPointInTime(backend: string, resumeState: unknown): boolean {
  if (backend !== "modal" && backend !== "docker") return false;
  const { provider, persistence } = leaseCaptureState(resumeState);
  if (backend === "docker") {
    const receipt = provider?.opengeniDockerWorkspaceOwnership;
    return Boolean(receipt && typeof receipt === "object" && !Array.isArray(receipt));
  }
  return persistence === "snapshot_filesystem" || persistence === "snapshot_directory";
}

/** The deadline backstop's owner test is the idle rule's: a closed turn owner
 * must hold no pending quiescence (unsettled interruption or attempt writer). */
async function deadlineOwnerQuiescencePending(
  tx: Database,
  workspaceId: string,
  processes: readonly { session_id: string; owner_attempt_id: string | null }[],
  writerMode: "physical" | "containment",
): Promise<boolean> {
  for (const process of processes) {
    if (
      process.owner_attempt_id &&
      (await hasPendingSessionAttemptQuiescenceTx(tx, {
        workspaceId,
        sessionId: process.session_id,
        attemptId: process.owner_attempt_id,
        writerMode,
      }))
    )
      return true;
  }
  return false;
}

/** Backends whose retained commands outlive their turn and can therefore be the
 * only thing keeping a box warm. Docker and local commands run under an
 * in-sandbox supervisor and have no provider deadline, so only this idle rule
 * ever drains such a box. Matches `list_command_containment_candidates`. */
const COMMAND_CONTAINMENT_BACKENDS: ReadonlySet<string> = new Set(["modal", "docker", "local"]);

/**
 * Contain unsupervised retained commands that are the only thing keeping a
 * Modal, Docker or local box warm (on Modal, the legacy ones without native
 * supervision). One rule decides, independent of command health: the lease holds only
 * process holders and their parent admissions, no supervised process, capture
 * or reaper hold, and either the whole sandbox group has been idle for
 * `idleCommandContainmentMs`, or a provider-deadline rotation's bounded stop
 * grace has elapsed for every command. Enrollment is lifecycle intent, not exit
 * proof: the existing drain captures the current generation excluding exactly
 * these holders/admissions, terminates the box, and settles the commands.
 *
 * The workspace control fence plus process -> admission -> lease row locks
 * serialize this decision with every new holder or admission: an arrival that
 * committed first is seen and refuses enrollment; a later one observes the
 * requested rotation and is fenced until the successor box.
 */
export async function enrollRetainedCommandContainment(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    /** Omit to evaluate only the provider-deadline rule. */
    idleCommandContainmentMs?: number | undefined;
    /** Inside this window before the provider deadline the deadline save is
     * mandatory (see `sandboxDeadlineMandatoryCaptureLeadMs`). Omit to keep
     * only the orderly deadline rule. */
    deadlineMandatoryCaptureLeadMs?: number | undefined;
    /** Internal recovery authority: caller verified exact Temporal settlement. */
    settledOwner?: SettledCommandOwner;
  },
): Promise<CommandContainmentEnrollment | null> {
  const screened = await withRlsContext(db, input, async (tx) => {
    // Cheap unlocked screen, before touching the lease row, so a group that is
    // in use does not take the exclusive workspace-control fence on every
    // sweep. Only the locked re-check below may enroll.
    const lease = await readLease(tx, input.workspaceId, input.sandboxGroupId);
    const pass =
      lease !== null &&
      // Enrolled drains resume; any requested rotation also refreshes command
      // observation backoff below and may meet the deadline rule.
      (Boolean(lease.unobservableCommandDrainIds?.length) ||
        (input.settledOwner !== undefined &&
          (await settledCommandOwnerMatchesTx(tx, input, input.settledOwner))) ||
        lease.rotationRequestedAt !== null ||
        (input.idleCommandContainmentMs !== undefined &&
          (await sandboxGroupIdleForCommandContainmentTx(tx, {
            ...input,
            leaseId: lease.id,
            windowMs: input.idleCommandContainmentMs,
            writerMode: leaseDrainCaptureIsPointInTime(lease.backend, lease.resumeState)
              ? "containment"
              : "physical",
          }))));
    // Round-robin inventory: an ineligible live lease cannot starve later rows.
    // This updates only the inspection cursor, never provider/holder authority.
    await tx.execute(sql`update sandbox_leases set unobservable_command_checked_at = now()
      where workspace_id = ${input.workspaceId} and sandbox_group_id = ${input.sandboxGroupId}`);
    return pass;
  });
  if (!screened) return null;
  return await withRlsContext(db, input, async (tx) => {
    await lockWorkspaceInferenceControl(tx, input.workspaceId, "update");
    const initial = await readLease(tx, input.workspaceId, input.sandboxGroupId);
    if (
      !initial ||
      !COMMAND_CONTAINMENT_BACKENDS.has(initial.backend) ||
      !initial.instanceId ||
      !["warm", "draining"].includes(initial.liveness)
    )
      return null;
    // A command observation backoff must not suppress provider-death checks
    // during a mandatory rotation. Do not steal an in-flight reconciler claim.
    if (initial.rotationRequestedAt !== null) {
      await tx.execute(sql`
        update sandbox_retained_processes set reconcile_after = least(reconcile_after, now())
        where lease_id = ${initial.id} and state = 'active' and reconcile_claim_id is null
          and ${unobservableRetainedProcessOutcomeSql(sql`last_reconcile_outcome`)}
      `);
    }
    // A deadline gives a legacy command two minutes after cancellation intent
    // to exit, then captures its current files while the old box still exists.
    const deadlineStopGraceMs = SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS;
    const deadlineRotation =
      initial.rotationReason === "provider_deadline" && initial.rotationRequestedAt !== null;
    const deadlineGrace = sql`now() - (${deadlineStopGraceMs}::bigint * interval '1 millisecond')`;
    // Preserve process -> admission -> lease ordering used by settlement.
    const processes = await rawRows<{
      id: string;
      session_id: string;
      owner_attempt_id: string | null;
      parent_admission_id: string;
      holder_id: string;
      supervised: boolean;
      owned: boolean;
      deadline_ready: boolean;
      adopted: boolean;
    }>(
      tx,
      sql`
      select process.id, process.session_id, process.owner_attempt_id,
        process.parent_admission_id, process.holder_id,
        exists (select 1 from session_background_commands background
          where background.retained_process_id = process.id
            and background.workspace_id = process.workspace_id
            and background.session_id = process.session_id
            and background.state in ('running', 'stopping')) as adopted,
        (coalesce(process.provider_command, '{}'::jsonb) ? 'supervision') as supervised,
        (process.lease_epoch = ${initial.leaseEpoch}
          and process.provider_instance_id = ${initial.instanceId}
          and process.provider_backend = ${initial.backend}
          and process.route_target_id is null) as owned,
        coalesce(${deadlineRotation}
          and process.deadline_cancellation_requested_at < ${deadlineGrace}
          and process.reconcile_attempts >= 1
          and (
            -- Whatever its outcome, a closed owner is a writer no longer; its
            -- pending quiescence is re-checked below with the idle rule's test.
            (process.owner_actor_kind = 'turn' and attempt.state = 'closed'
              and greatest(coalesce(attempt.quiesced_at, attempt.closed_at, attempt.updated_at),
                process.started_at) < ${deadlineGrace})
            or (process.owner_actor_kind = 'direct' and process.owner_attempt_id is null
              and process.started_at < ${deadlineGrace})
          ), false) as deadline_ready
      from sandbox_retained_processes process
      left join session_turn_attempts attempt on attempt.id = process.owner_attempt_id
        and attempt.workspace_id = process.workspace_id and attempt.session_id = process.session_id
      where process.lease_id = ${initial.id} and process.state = 'active'
      order by process.id for update of process
    `,
    );
    const admissions = await rawRows<{ id: string; orphaned: boolean; exact: boolean }>(
      tx,
      sql`
      select admission.id,
        (admission.lease_epoch = ${initial.leaseEpoch}
          and admission.provider_instance_id = ${initial.instanceId}
          and ${crashedWorkerOrphanAdmissionSql(sql`admission`)}) as orphaned,
        (admission.lease_epoch = ${initial.leaseEpoch}
          and admission.provider_instance_id = ${initial.instanceId}) as exact
      from sandbox_workspace_mutation_admissions admission
      where admission.lease_id = ${initial.id} and admission.settled_at is null
      order by admission.id for update of admission
    `,
    );
    const rows = await tx.execute<LeaseRow & { deadline_mandatory: boolean }>(sql`
      select *,
        (rotation_requested_at is not null
          and ${input.deadlineMandatoryCaptureLeadMs ?? null}::bigint is not null
          and provider_deadline_at is not null
          and provider_deadline_at <= now() +
            (${input.deadlineMandatoryCaptureLeadMs ?? null}::bigint * interval '1 millisecond'))
          as deadline_mandatory
      from sandbox_leases where id = ${initial.id} for update
    `);
    const lease = rows[0];
    // Close to the provider deadline the save is mandatory: an orderly
    // shutdown can no longer finish in time, and waiting means the provider
    // kills the box uncaptured.
    const mandatory = lease?.deadline_mandatory === true;
    if (
      !lease ||
      Number(lease.lease_epoch) !== initial.leaseEpoch ||
      lease.instance_id !== initial.instanceId ||
      !["warm", "draining"].includes(lease.liveness) ||
      (lease.reaper_hold_until && new Date(lease.reaper_hold_until).getTime() > Date.now())
    )
      return null;
    const enrolled = lease.unobservable_command_drain_ids;
    const ids = enrolled ?? processes.map((p) => p.id);
    if (
      !ids.length ||
      processes.some((p) => p.supervised) ||
      (!enrolled && processes.some((p) => !p.owned)) ||
      processes.some((p) => !ids.includes(p.id))
    )
      return null;
    // A request a crashed worker left on this exact box is not a writer that
    // can finish. Only a point-in-time drain captures around it (the cold
    // commit settles it once the box is terminated); for a tar-style capture
    // it stays a blocker, or the enrolled drain could never capture.
    const pointInTime = leaseDrainCaptureIsPointInTime(initial.backend, initial.resumeState);
    const writerMode = pointInTime ? ("containment" as const) : ("physical" as const);
    const parents = new Set(processes.map((p) => p.parent_admission_id));
    // A tolerated orphan is captured around only by a point-in-time drain.
    const tolerated = (a: { id: string; orphaned: boolean }) =>
      parents.has(a.id) || (pointInTime && a.orphaned);
    // A mandatory deadline save captures around every other request still
    // open on this exact box (a stdin write in flight, a request whose owner
    // vanished, an orphan under a tar-style capture) and settles it with the
    // box after termination. Requests on an older epoch or instance do not
    // touch this box's capture.
    const forced = mandatory
      ? admissions.filter((a) => a.exact && !tolerated(a)).map((a) => a.id)
      : [];
    if (
      admissions.some((a) => !tolerated(a) && !(mandatory && (forced.includes(a.id) || !a.exact)))
    )
      return null;
    const holders = await rawRows<{ kind: string; holder_id: string }>(
      tx,
      sql`
      select kind, holder_id from sandbox_lease_holders where lease_id = ${lease.id}
    `,
    );
    if (
      holders.some(
        (h) => h.kind !== "process" || !processes.some((p) => p.holder_id === h.holder_id),
      )
    )
      return null;
    const target = {
      workspaceId: input.workspaceId,
      sandboxGroupId: input.sandboxGroupId,
      instanceId: initial.instanceId,
      leaseEpoch: initial.leaseEpoch,
    };
    if (enrolled) return { ...target, mode: "resumed" };
    if (lease.archive_capture_id !== null) return null;
    let mode: "idle" | "deadline" | "forced_deadline" | "quiescence" | null = null;
    if (mandatory) {
      // No stop grace, owner quiescence or sibling activity can be waited for
      // any longer. Holders were checked above: a live turn, viewer or direct
      // request on the box still blocks, and supervised commands keep their
      // separate proof gate.
      mode = "forced_deadline";
    } else if (
      input.settledOwner !== undefined &&
      processes.every(
        (p) =>
          p.owner_attempt_id === input.settledOwner!.attemptId &&
          p.session_id === input.settledOwner!.sessionId &&
          !p.adopted,
      ) &&
      (await settledCommandOwnerMatchesTx(tx, input, input.settledOwner))
    ) {
      mode = "quiescence";
    } else if (
      deadlineRotation &&
      processes.every((p) => p.deadline_ready) &&
      !(await deadlineOwnerQuiescencePending(tx, input.workspaceId, processes, writerMode)) &&
      !(await hasSandboxGroupAttemptActivityTx(tx, {
        ...input,
        idleGraceMs: deadlineStopGraceMs,
        writerMode,
      }))
    ) {
      mode = "deadline";
    } else if (
      input.idleCommandContainmentMs !== undefined &&
      (await sandboxGroupIdleForCommandContainmentTx(tx, {
        ...input,
        leaseId: lease.id,
        windowMs: input.idleCommandContainmentMs,
        writerMode,
      }))
    ) {
      mode = "idle";
    }
    if (!mode) return null;
    await tx.execute(sql`
      update sandbox_leases set unobservable_command_drain_ids = ${`{${ids.join(",")}}`}::uuid[],
        deadline_forced_admission_ids = ${forced.length ? `{${forced.join(",")}}` : null}::uuid[],
        command_containment_reason = ${
          mode === "quiescence"
            ? QUIESCENCE_COMMAND_CONTAINMENT_REASON
            : mode === "deadline" || mode === "forced_deadline"
              ? DEADLINE_COMMAND_CONTAINMENT_REASON
              : IDLE_COMMAND_CONTAINMENT_REASON
        },
        liveness = 'draining', rotation_requested_at = coalesce(rotation_requested_at, now()),
        rotation_reason = coalesce(rotation_reason, 'operator'), expires_at = now(), updated_at = now()
      where id = ${lease.id}
    `);
    return { ...target, mode };
  });
}
