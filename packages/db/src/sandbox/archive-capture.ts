import { type SQL, and, eq, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { crashedWorkerOrphanAdmissionSql } from "../session-attempt-writers";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { wakeSandboxLifecycleWaitersTx } from "../sessions/turn-metadata";
import { leaseUsesModalTar } from "./command-containment";
import {
  PROVIDER_CREATE_DEADLINE_GRACE_MS,
  hasCompleteWorkspaceArchive,
  mapLeaseRow,
  recoveryStateFromLeaseRow,
  timestampIso,
} from "./lease-rows";
import type { LeaseRow, LeaseSnapshot } from "./lease-types";

/** Legacy containment never substitutes for native-supervisor terminal proof.
 * Presence, not successful descriptor parsing, is the fail-closed boundary.
 * Check the whole lease, including stale/already-enrolled process IDs. A warm
 * point-in-time capture marked concurrent is the one exception: it never
 * terminates the box (see `concurrentLeaseProcess`). */
export function noActiveSupervisedProcesses(leaseId: SQL): SQL {
  return sql`not exists (
    select 1 from sandbox_retained_processes supervised_process
    where supervised_process.lease_id = ${leaseId}
      and supervised_process.state = 'active'
      and coalesce(supervised_process.provider_command, '{}'::jsonb) ? 'supervision'
  )`;
}

/** The exact active background command on one lease epoch and provider
 * instance. Such a command may keep running across a warm checkpoint:
 * Modal pauses the whole box while it snapshots, so the command is frozen rather
 * than racing the read, but a file it was in the middle of writing can be saved
 * half-written. That is deliberate. A long-running command used to
 * refuse every checkpoint for the box's whole lifetime, so an uncaptured
 * provider death lost everything since the last capture. A supervised command
 * runs through one too: its terminal receipt lives in the supervisor's memory
 * behind its control socket, never in the snapshot, and a warm concurrent
 * capture neither terminates the box nor settles the command. Drains,
 * containment and every other publication still keep the supervised proof
 * gate (`noActiveSupervisedProcesses`), and the database guard
 * `supervised_command_capture_guard` admits only the warm concurrent claim
 * and fold. Every other holder and every in-flight request still blocks the
 * capture. */
function concurrentLeaseProcess(
  process: SQL,
  lease: { id: SQL; epoch: SQL; instanceId: SQL },
): SQL {
  return sql`${process}.lease_id = ${lease.id}
    and ${process}.lease_epoch = ${lease.epoch}
    and ${process}.provider_instance_id = ${lease.instanceId}
    and ${process}.state = 'active'`;
}

/** A process holder owned by a background command that may run through a warm
 * checkpoint (see `concurrentLeaseProcess`). */
function concurrentCommandHolder(
  holder: SQL,
  lease: { id: SQL; epoch: SQL; instanceId: SQL },
): SQL {
  return sql`(${holder}.kind = 'process' and exists (
    select 1 from sandbox_retained_processes concurrent_process
    where concurrent_process.holder_id = ${holder}.holder_id
      and ${concurrentLeaseProcess(sql`concurrent_process`, lease)}
  ))`;
}

/** A holder whose writes a warm point-in-time checkpoint may run around: a
 * background command (see `concurrentCommandHolder`), or a viewer / browser
 * interaction attach. A viewer's noVNC/PTY tunnel and a browser controller can
 * change `/workspace` without a generation admission, so their presence marks
 * the claim concurrent (archive one generation behind) instead of refusing it.
 * Refusing it starved every checkpoint for as long as a desktop or terminal tab
 * stayed open. `direct` and other process holders still block. */
function concurrentWriterHolder(holder: SQL, lease: { id: SQL; epoch: SQL; instanceId: SQL }): SQL {
  return sql`(${holder}.kind in ('viewer', 'interaction') or ${concurrentCommandHolder(holder, lease)})`;
}

/** The parent admission of a background command that may run through a warm
 * checkpoint. It stays open for the command's lifetime; it is not an in-flight
 * request, and treating it as one starved checkpoints for hours. */
export function concurrentCommandAdmission(
  admission: SQL,
  lease: { id: SQL; epoch: SQL; instanceId: SQL },
): SQL {
  return sql`exists (
    select 1 from sandbox_retained_processes concurrent_process
    where concurrent_process.parent_admission_id = ${admission}.id
      and ${concurrentLeaseProcess(sql`concurrent_process`, lease)}
  )`;
}

/** True when this exact capture claim ran around commands or attached writers
 * (recorded at claim time, see `claimWorkspaceArchiveCapture`). Its snapshot is
 * a real recovery point but may predate their later writes: the warm
 * publication records it one generation behind the workspace, so later
 * periodic captures continue and a loss restore carries the discontinuity
 * warning; every other publication path must not present it as complete. */
export function captureRanAroundCommands(lease: SQL): SQL {
  return sql`(${lease}.archive_capture_id is not null
    and ${lease}.archive_capture_concurrent_capture_id is not distinct from ${lease}.archive_capture_id)`;
}

/** A live Modal stream is an independent reader, not a provider pause. Keep
 * just one across workers, including after a holder displaces the proposed
 * publication. This marker grants neither publication nor teardown. */
const tarReaderActive = (lease: SQL) => sql`coalesce((
  ${lease}.archive_tar_reader_epoch = ${lease}.lease_epoch and
  ${lease}.archive_tar_reader_until > clock_timestamp()), false)`;

export async function updateModalTarReader(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    leaseId: string;
    epoch: number;
    captureId: string;
    action: "start" | "renew" | "finish";
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => {
      const finish = input.action === "finish";
      const rows = await tx.execute<{ current_claim: boolean }>(sql`
      update sandbox_leases as lease set
        archive_tar_reader_id = ${finish ? null : input.captureId}::uuid,
        archive_tar_reader_epoch = ${finish ? null : input.epoch}::integer,
        archive_tar_reader_until = ${finish ? sql`null` : sql`clock_timestamp() + interval '60 seconds'`}
      where lease.id = ${input.leaseId}::uuid and lease.workspace_id = ${input.workspaceId}
        and lease.sandbox_group_id = ${input.sandboxGroupId}
        and ${finish ? sql`lease.archive_tar_reader_epoch` : sql`lease.lease_epoch`} = ${input.epoch}
        and ${
          input.action === "start"
            ? sql`
          lease.backend = 'modal' and lease.archive_capture_id = ${input.captureId}::uuid
          and lease.archive_capture_takeover_safe and not lease.archive_capture_provider_replay_safe
          and lease.archive_capture_published_at is null and not ${tarReaderActive(sql`lease`)}`
            : sql`lease.archive_tar_reader_id = ${input.captureId}::uuid
                and (${finish} or ${tarReaderActive(sql`lease`)})`
        }
      returning archive_capture_id = ${input.captureId}::uuid as current_claim`);
      return rows[0]?.current_claim === true;
    },
  );
}

/** Serialized against publication by the lease lock. A late callback cannot
 * pass either the capture id or its provider lineage after this update. Keep
 * the reader marker until physical settlement, independent of that fence. */
export async function yieldModalTarRead(tx: Database, id: string, captureId: string) {
  const [row] = await tx.execute<LeaseRow>(sql`
    update sandbox_leases set archive_capture_id = null, archive_capture_generation = null,
      archive_capture_concurrent_capture_id = null, archive_capture_started_at = null,
      archive_capture_deadline_at = null, rotation_requested_at = null, rotation_reason = null,
      updated_at = now()
    where id = ${id}::uuid and backend = 'modal' and archive_capture_id = ${captureId}::uuid
      and archive_tar_reader_id = archive_capture_id and archive_tar_reader_epoch = lease_epoch
      and archive_capture_takeover_safe and not archive_capture_provider_replay_safe
      and archive_capture_published_at is null and group_end_requested_at is null
      and unobservable_command_drain_ids is null and deadline_forced_admission_ids is null
      and ((liveness = 'warm' and rotation_requested_at is null) or
           (liveness = 'draining' and refcount = 0 and
            (rotation_requested_at is null or rotation_reason = 'teardown_claim')))
    returning *`);
  return row;
}

/** Read the exact generation a verified capture must later fold. This is a
 * preflight only: persistWarmSnapshot/persistDrainSnapshot repeat the full
 * epoch, provider, liveness, and generation CAS under the archive-fold lock. */
export async function readWorkspaceArchiveCapturePreflight(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    liveness: "warm" | "draining";
  },
): Promise<{
  workspaceGeneration: number;
  archiveGeneration: number | null;
  archiveComplete: boolean;
} | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<LeaseRow>(sql`
        select lease.* from sandbox_leases as lease
        where lease.workspace_id = ${input.workspaceId}
          and lease.sandbox_group_id = ${input.sandboxGroupId}
          and lease.liveness = ${input.liveness}
          and ${noActiveSupervisedProcesses(sql`lease.id`)}
          and lease.lease_epoch = ${input.expectedEpoch}
          and lease.instance_id = ${input.expectedInstanceId}
          ${
            input.liveness === "draining"
              ? sql`and (lease.refcount = 0 or lease.unobservable_command_drain_ids is not null)
            and not exists (select 1 from sandbox_lease_holders holder where holder.lease_id = lease.id
              and not (holder.kind = 'process' and exists (
                select 1 from sandbox_retained_processes process
                where process.id = any(lease.unobservable_command_drain_ids)
                  and process.lease_id = lease.id and process.holder_id = holder.holder_id
                  and process.lease_epoch = lease.lease_epoch
                  and process.provider_instance_id = lease.instance_id
              )))`
              : sql``
          }
          and not exists (
            select 1
            from sandbox_workspace_mutation_admissions as admission
            left join session_turn_attempts as attempt
              on attempt.account_id = admission.account_id
             and attempt.workspace_id = admission.workspace_id
             and attempt.session_id = admission.session_id
             and attempt.turn_id = admission.turn_id
             and attempt.id = admission.attempt_id
             and attempt.execution_generation = admission.execution_generation
             and admission.actor_kind = 'turn'
            where admission.lease_id = lease.id
              and admission.lease_epoch = lease.lease_epoch
              and admission.provider_backend = lease.backend
              and admission.provider_instance_id = lease.instance_id
              and admission.workspace_generation <= lease.workspace_generation
              and admission.settled_at is null
              and not exists(select 1 from sandbox_retained_processes process
                where process.id = any(lease.unobservable_command_drain_ids)
                  and process.parent_admission_id = admission.id and process.lease_id = lease.id
                  and process.lease_epoch = lease.lease_epoch
                  and process.provider_instance_id = lease.instance_id)
              and not ${crashedWorkerOrphanAdmissionSql(sql`admission`)}
              and not (admission.id = any(coalesce(lease.deadline_forced_admission_ids, '{}'::uuid[])))
              and (admission.actor_kind <> 'turn' or attempt.quiesced_at is null)
          )
        limit 1
      `);
      const row = rows[0];
      if (!row) return null;
      const mapped = mapLeaseRow(row);
      return {
        workspaceGeneration: mapped.workspaceGeneration,
        archiveGeneration: mapped.archiveGeneration,
        archiveComplete: mapped.archiveComplete,
      };
    },
  );
}

export const SANDBOX_REAPER_HOLD_MAX_TTL_MS = 24 * 60 * 60_000;

/** Read the exact operator-hold target without exposing it across an
 * account/workspace mismatch. The operator CLI projects only non-secret fields
 * from this snapshot; resumeState remains an internal DB contract. */
export async function readSandboxLeaseReaperHoldTarget(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
  },
): Promise<LeaseSnapshot | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<LeaseRow>(sql`
        select lease.* from sandbox_leases lease
        where lease.account_id = ${input.accountId}
          and lease.workspace_id = ${input.workspaceId}
          and lease.sandbox_group_id = ${input.sandboxGroupId}
        limit 1
      `);
      return rows[0] ? mapLeaseRow(rows[0]) : null;
    },
  );
}

export type SandboxLeaseReaperHoldResult =
  | { status: "held"; renewed: boolean; lease: LeaseSnapshot }
  | {
      status:
        | "lease_fenced"
        | "not_live"
        | "held_by_other"
        | "teardown_in_progress"
        | "rotation_in_progress"
        | "provider_deadline_conflict"
        | "reason_conflict";
      lease: LeaseSnapshot | null;
    };

/**
 * Install or renew a bounded operator preservation gate on one exact physical
 * lease. The row lock serializes this decision with reaper claim acquisition.
 * A hold never creates/resumes a provider and never overrides teardown already
 * issued: callers must receive a positive receipt before relying on it.
 */
export async function acquireSandboxLeaseReaperHold(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    holdId: string;
    ttlMs: number;
    /** Preserve this much configured rotation headroom after the hold expires.
     *  Callers should pass the deployment's sandboxRotationLeadMs. */
    providerDeadlineHeadroomMs: number;
    reason: string;
  },
): Promise<SandboxLeaseReaperHoldResult> {
  if (
    !Number.isSafeInteger(input.ttlMs) ||
    input.ttlMs <= 0 ||
    input.ttlMs > SANDBOX_REAPER_HOLD_MAX_TTL_MS
  ) {
    throw new Error("Sandbox reaper hold TTL must be between 1ms and 24h");
  }
  if (
    !Number.isSafeInteger(input.providerDeadlineHeadroomMs) ||
    input.providerDeadlineHeadroomMs <= 0 ||
    input.providerDeadlineHeadroomMs > SANDBOX_REAPER_HOLD_MAX_TTL_MS
  ) {
    throw new Error("Sandbox reaper hold provider-deadline headroom must be between 1ms and 24h");
  }
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 500) {
    throw new Error("Sandbox reaper hold reason must contain 1-500 characters");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const rows = await tx.execute<
          LeaseRow & {
            reaper_hold_active: boolean;
            provider_hold_safe: boolean;
          }
        >(sql`
          select lease.*,
            (lease.reaper_hold_id is not null and lease.reaper_hold_until > now())
              as reaper_hold_active,
            (
              lease.provider_deadline_at is null
              or lease.provider_deadline_at > now()
                + (${input.ttlMs + input.providerDeadlineHeadroomMs}
                  * interval '1 millisecond')
            ) as provider_hold_safe
          from sandbox_leases lease
          where lease.account_id = ${input.accountId}
            and lease.workspace_id = ${input.workspaceId}
            and lease.sandbox_group_id = ${input.sandboxGroupId}
          for update
        `);
        const row = rows[0];
        if (
          !row ||
          Number(row.lease_epoch) !== input.expectedEpoch ||
          row.instance_id !== input.expectedInstanceId
        ) {
          return {
            status: "lease_fenced" as const,
            lease: row ? mapLeaseRow(row) : null,
          };
        }
        if (row.instance_id === null || (row.liveness !== "warm" && row.liveness !== "draining")) {
          return { status: "not_live" as const, lease: mapLeaseRow(row) };
        }
        const renewing = row.reaper_hold_active && row.reaper_hold_id === input.holdId;
        if (row.reaper_hold_active && !renewing) {
          return { status: "held_by_other" as const, lease: mapLeaseRow(row) };
        }
        if (renewing && row.reaper_hold_reason !== reason) {
          return {
            status: "reason_conflict" as const,
            lease: mapLeaseRow(row),
          };
        }
        if (row.archive_capture_id !== null || row.rotation_reason === "teardown_claim") {
          return {
            status: "teardown_in_progress" as const,
            lease: mapLeaseRow(row),
          };
        }
        if (row.rotation_requested_at !== null) {
          return {
            status: "rotation_in_progress" as const,
            lease: mapLeaseRow(row),
          };
        }
        if (!row.provider_hold_safe) {
          return {
            status: "provider_deadline_conflict" as const,
            lease: mapLeaseRow(row),
          };
        }
        const held = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set
            reaper_hold_id = ${input.holdId}::uuid,
            reaper_hold_until = now()
              + (${input.ttlMs} * interval '1 millisecond'),
            reaper_hold_reason = ${reason},
            updated_at = now()
          where id = ${row.id}
            and lease_epoch = ${input.expectedEpoch}
            and instance_id = ${input.expectedInstanceId}
          returning *
        `);
        const lease = held[0];
        if (!lease) {
          return { status: "lease_fenced" as const, lease: mapLeaseRow(row) };
        }
        return {
          status: "held" as const,
          renewed: renewing,
          lease: mapLeaseRow(lease),
        };
      }),
  );
}

/** Release only the exact operator receipt on the exact physical lease. */
export async function releaseSandboxLeaseReaperHold(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    holdId: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<{ id: string }>(sql`
        update sandbox_leases set
          reaper_hold_id = null,
          reaper_hold_until = null,
          reaper_hold_reason = null,
          updated_at = now()
        where account_id = ${input.accountId}
          and workspace_id = ${input.workspaceId}
          and sandbox_group_id = ${input.sandboxGroupId}
          and lease_epoch = ${input.expectedEpoch}
          and instance_id = ${input.expectedInstanceId}
          and reaper_hold_id = ${input.holdId}::uuid
        returning id
      `);
      return rows.length === 1;
    },
  );
}

export type WorkspaceArchiveCaptureClaim = {
  id: string;
  operationId: string;
  providerRequestId: string;
  providerReplaySafe: boolean;
  takeoverSafe: boolean;
  attempt: number;
  leaseId: string;
  leaseEpoch: number;
  instanceId: string;
  workspaceGeneration: number;
  archiveGeneration: number | null;
  archiveComplete: boolean;
  startedAt: Date;
  deadlineAt: Date;
  /** Non-null only after a verified drain archive was atomically published
   * under this exact capture. Such a claim may finish teardown, never recapture
   * or release/re-arm. */
  publishedAt: Date | null;
};

/**
 * Whether a box on a removed sandbox backend (OpenSandbox) may still be running
 * work whose outcome is not settled. Opengeni can no longer reach such a box,
 * so being unable to find it proves nothing: an older worker kept renewing its
 * TTL while a holder of the lease heartbeated, and the box can outlive the
 * last renewal by up to `maxLifetimeMs`. Until that bound passes on the
 * database clock, its open requests, supervised commands and terminals must
 * stay unsettled. A lease with none of them has nothing that could be settled
 * wrongly. The bound is measured from the latest holder change or heartbeat,
 * which is never earlier than the last renewal, plus a grace for a renewal
 * still in flight.
 */
export async function retiredSandboxBoxMayStillRunWriters(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    maxLifetimeMs: number;
  },
): Promise<{ mayStillRun: boolean; writers: boolean; mayRunUntil: Date | null }> {
  const boundMs = Math.max(0, Math.trunc(input.maxLifetimeMs)) + PROVIDER_CREATE_DEADLINE_GRACE_MS;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<{
        writers: boolean;
        may_run_until: Date | string | null;
        may_still_run: boolean | null;
      }>(sql`
        with lease as (
          select l.*,
            greatest(
              l.holders_changed_at,
              l.provider_created_at,
              (select max(h.last_heartbeat_at) from sandbox_lease_holders h where h.lease_id = l.id)
            ) + (${boundMs}::bigint * interval '1 millisecond') as may_run_until
          from sandbox_leases l
          where l.account_id = ${input.accountId}
            and l.workspace_id = ${input.workspaceId}
            and l.sandbox_group_id = ${input.sandboxGroupId}
            and l.lease_epoch = ${input.expectedEpoch}
            and l.instance_id = ${input.expectedInstanceId}
        )
        select
          (
            coalesce(cardinality(lease.unobservable_command_drain_ids), 0) > 0
            or lease.untracked_writer_since is not null
            or exists (
              select 1 from sandbox_retained_processes p
              where p.lease_id = lease.id and p.lease_epoch = lease.lease_epoch
                and p.provider_instance_id = lease.instance_id and p.state = 'active'
            )
            or exists (
              select 1 from sandbox_workspace_mutation_admissions a
              where a.lease_id = lease.id and a.lease_epoch = lease.lease_epoch
                and a.provider_instance_id = lease.instance_id and a.settled_at is null
            )
            or exists (
              select 1 from sandbox_pty_sessions t
              where t.lease_id = lease.id and t.lease_epoch = lease.lease_epoch
                and t.provider_instance_id = lease.instance_id and t.status = 'open'
            )
          ) as writers,
          lease.may_run_until,
          coalesce(lease.may_run_until > now(), true) as may_still_run
        from lease
      `);
      const row = rows[0];
      // A changed lease is decided by the caller's own fenced commit.
      if (!row) return { mayStillRun: false, writers: false, mayRunUntil: null };
      return {
        writers: row.writers === true,
        mayStillRun: row.writers === true && row.may_still_run !== false,
        mayRunUntil: timestampIso(row.may_run_until)
          ? new Date(timestampIso(row.may_run_until)!)
          : null,
      };
    },
  );
}

/** Read the authoritative takeover clock for one exact unpublished capture.
 * Provider recovery must never compare a Postgres deadline with an application
 * wall clock: clock skew could otherwise fence a still-accepted provider
 * request early. The eventual replacement remains a separate exact CAS. */
export async function workspaceArchiveCaptureDeadlineElapsed(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    captureId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<{ elapsed: boolean }>(sql`
        select exists (
          select 1
          from sandbox_leases lease
          where lease.account_id = ${input.accountId}
            and lease.workspace_id = ${input.workspaceId}
            and lease.sandbox_group_id = ${input.sandboxGroupId}
            and lease.lease_epoch = ${input.expectedEpoch}
            and lease.instance_id = ${input.expectedInstanceId}
            and lease.archive_capture_id = ${input.captureId}::uuid
            and lease.archive_capture_published_at is null
            and lease.archive_capture_deadline_at <= now()
        ) as elapsed
      `);
      return rows[0]?.elapsed === true;
    },
  );
}

export type ClaimWorkspaceArchiveCaptureResult =
  | {
      status: "claimed";
      claim: WorkspaceArchiveCaptureClaim;
      lease: LeaseSnapshot;
    }
  | {
      status: "mutation_in_progress";
      /** What the capture waits for: an active supervised command, or open
       * mutation requests (their exact ids, for diagnostics only). */
      blocker: "supervised_command" | "open_request";
      admissionIds?: string[];
    }
  | {
      status:
        | "lease_fenced"
        | "attempt_fenced"
        | "reaper_held"
        | "capture_in_progress"
        | "holder_in_progress"
        | "throttled"
        // A warm point-in-time capture found the archive already complete and
        // no writer that bypasses generation admissions on the box.
        | "clean";
    };

/**
 * Atomically reserve one live provider for archive capture. Modal pauses a box
 * during native snapshot creation, so a read-only generation preflight is not
 * sufficient: every later holder acquisition and mutation admission must see
 * this durable claim before provider capture begins.
 */
export async function claimWorkspaceArchiveCapture(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    captureId: string;
    /** Stable logical request across retries. Old callers default to the exact
     * capture id and are normalized the same way by migration 0184's trigger. */
    operationId?: string;
    attempt?: number;
    expectedEpoch: number;
    expectedInstanceId: string;
    liveness: "warm" | "draining";
    captureTimeoutMs: number;
    minIntervalMs: number;
    /** Explicit provider-registry proof. Optional false defaults preserve safe
     * rolling behavior for pre-policy callers. */
    providerReplaySafe?: boolean;
    takeoverSafe?: boolean;
    warmAttempt?: {
      sessionId: string;
      turnId: string;
      attemptId: string;
      holderId: string;
    };
    /** The provider capture is a point-in-time image of a paused box (Modal
     * native filesystem/directory snapshots). A warm one may run around active
     * background commands, and any may run around a crashed worker's orphaned
     * request. Tar-style captures read files one by one from a
     * running box and keep both as blockers. */
    pointInTimeCapture?: boolean;
    /** The live Modal session uses tar. With a matching locked lease a warm
     * recovery point may run around interactions only, never other writers. */
    modalTarCapture?: boolean;
    /** Draining only: the caller deletes a compute sandbox whose group ended
     * without capturing it (`persistDrainSnapshot`'s `groupEndDiscard`). While
     * this lease's group end still stands and no real rotation claimed it,
     * nothing will be read from the box, so the claim may be taken around a
     * crashed owner's orphaned request as a point-in-time capture is: the box
     * is deleted next and the cold commit settles the request only after
     * that. A rotation still captures, and keeps waiting for the request. */
    groupEndDiscard?: boolean;
    /** Draining only: inside this window before a requested provider-deadline
     * rotation's deadline the save is mandatory. Requests still open on the
     * exact box are recorded in deadline_forced_admission_ids, captured
     * around, and settled with the box after termination. */
    deadlineMandatoryCaptureLeadMs?: number;
    /** Draining only: unsettled setup requests whose provider Start outcome
     * is unknown, owned by a turn attempt closed at least this long ago with
     * no active retained process, are captured around exactly like the
     * mandatory pre-deadline save instead of pinning the box until then. */
    abandonedSetupCaptureAfterMs?: number;
    /** No turn holds this box. A native snapshot permits viewers, interactions
     * and active commands. Modal tar permits only interactions. A box held by
     * nobody belongs to the idle drain. */
    idleCheckpoint?: boolean;
  },
): Promise<ClaimWorkspaceArchiveCaptureResult> {
  if (
    !Number.isSafeInteger(input.captureTimeoutMs) ||
    input.captureTimeoutMs <= 0 ||
    input.captureTimeoutMs > 60 * 60_000
  ) {
    throw new Error("Workspace archive capture timeout is invalid");
  }
  const operationId = input.operationId ?? input.captureId;
  // A fresh admission-fenced capture gets a fresh provider request identity.
  // After a released failure, writers may re-arm this same lease epoch before
  // the drain workflow retries. Reusing its operationId could then retrieve an
  // older provider snapshot as the newer workspace generation. Replacements of
  // an uninterrupted claim retain this stored identity for late-result adoption.
  const providerRequestId = randomUUID();
  const captureAttempt = input.attempt ?? 1;
  const providerReplaySafe = input.providerReplaySafe === true;
  const takeoverSafe = input.takeoverSafe === true;
  if (providerReplaySafe && !takeoverSafe) {
    throw new Error("Provider-replay-safe capture must also be takeover-safe");
  }
  if (!Number.isSafeInteger(captureAttempt) || captureAttempt <= 0) {
    throw new Error("Workspace archive capture attempt is invalid");
  }
  if (
    !Number.isSafeInteger(input.minIntervalMs) ||
    input.minIntervalMs < 0 ||
    input.minIntervalMs > 24 * 60 * 60_000
  ) {
    throw new Error("Workspace archive capture interval is invalid");
  }
  const idleCheckpoint = input.idleCheckpoint === true;
  if (
    idleCheckpoint &&
    (input.liveness !== "warm" ||
      input.warmAttempt !== undefined ||
      (input.pointInTimeCapture !== true && input.modalTarCapture !== true))
  ) {
    throw new Error("Idle workspace checkpoint requires a supported warm capture");
  }
  if ((input.liveness === "warm") !== (input.warmAttempt !== undefined || idleCheckpoint)) {
    throw new Error("Warm workspace archive capture requires its exact turn attempt");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      if (input.warmAttempt) {
        await lockWorkspaceInferenceControl(scopedDb, input.workspaceId, "share");
        const [turnAttempt] = await scopedDb
          .select({
            accountId: schema.sessionTurnAttempts.accountId,
            state: schema.sessionTurnAttempts.state,
            outcome: schema.sessionTurnAttempts.outcome,
            activeAttemptId: schema.sessionTurns.activeAttemptId,
            sandboxGroupId: schema.sessions.sandboxGroupId,
          })
          .from(schema.sessionTurnAttempts)
          .innerJoin(
            schema.sessionTurns,
            and(
              eq(schema.sessionTurns.workspaceId, schema.sessionTurnAttempts.workspaceId),
              eq(schema.sessionTurns.sessionId, schema.sessionTurnAttempts.sessionId),
              eq(schema.sessionTurns.id, schema.sessionTurnAttempts.turnId),
              eq(
                schema.sessionTurns.executionGeneration,
                schema.sessionTurnAttempts.executionGeneration,
              ),
            ),
          )
          .innerJoin(
            schema.sessions,
            and(
              eq(schema.sessions.workspaceId, schema.sessionTurnAttempts.workspaceId),
              eq(schema.sessions.id, schema.sessionTurnAttempts.sessionId),
            ),
          )
          .where(
            and(
              eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
              eq(schema.sessionTurnAttempts.sessionId, input.warmAttempt.sessionId),
              eq(schema.sessionTurnAttempts.turnId, input.warmAttempt.turnId),
              eq(schema.sessionTurnAttempts.id, input.warmAttempt.attemptId),
            ),
          )
          .limit(1);
        const [interruption] = turnAttempt
          ? await scopedDb
              .select({ id: schema.sessionAttemptInterruptions.id })
              .from(schema.sessionAttemptInterruptions)
              .where(
                and(
                  eq(schema.sessionAttemptInterruptions.workspaceId, input.workspaceId),
                  eq(schema.sessionAttemptInterruptions.sessionId, input.warmAttempt.sessionId),
                  eq(schema.sessionAttemptInterruptions.attemptId, input.warmAttempt.attemptId),
                ),
              )
              .limit(1)
          : [];
        if (!turnAttempt) return { status: "attempt_fenced" as const };
        const attemptIsCurrent = turnAttempt.activeAttemptId === input.warmAttempt.attemptId;
        const attemptLive =
          (turnAttempt.state === "claimed" || turnAttempt.state === "running") &&
          turnAttempt.outcome === null &&
          attemptIsCurrent;
        const attemptSettledForTurnEnd =
          turnAttempt.state === "closed" &&
          (turnAttempt.outcome === "completed" ||
            turnAttempt.outcome === "failed" ||
            turnAttempt.outcome === "requires_action") &&
          (turnAttempt.activeAttemptId === null || attemptIsCurrent);
        const attemptMayCapture =
          turnAttempt !== undefined &&
          turnAttempt.accountId === input.accountId &&
          turnAttempt.sandboxGroupId === input.sandboxGroupId &&
          !interruption &&
          (attemptLive || attemptSettledForTurnEnd);
        if (!attemptMayCapture) return { status: "attempt_fenced" as const };
      }

      const rows = await scopedDb.execute<
        LeaseRow & {
          reaper_hold_active: boolean;
          periodic_capture_throttled: boolean;
          tar_busy: boolean;
        }
      >(sql`
        select lease.*,
          ${tarReaderActive(sql`lease`)} as tar_busy,
          coalesce(lease.archive_capture_last_attempt_at > now() -
            (${input.minIntervalMs}::bigint * interval '1 millisecond'), false)
            as periodic_capture_throttled,
          (lease.reaper_hold_id is not null and lease.reaper_hold_until > now())
            as reaper_hold_active
        from sandbox_leases lease
        where lease.account_id = ${input.accountId}
          and lease.workspace_id = ${input.workspaceId}
          and lease.sandbox_group_id = ${input.sandboxGroupId}
        for update
      `);
      const row = rows[0];
      if (
        !row ||
        row.liveness !== input.liveness ||
        (input.liveness === "draining" &&
          Number(row.refcount) !== 0 &&
          !row.unobservable_command_drain_ids?.length) ||
        Number(row.lease_epoch) !== input.expectedEpoch ||
        row.instance_id !== input.expectedInstanceId
      ) {
        return { status: "lease_fenced" as const };
      }
      if ((input.liveness === "draining" || idleCheckpoint) && row.reaper_hold_active) {
        return { status: "reaper_held" as const };
      }
      // Decided on the locked row, as the discard itself is re-checked under
      // this lock before anything is deleted. The claim's own `teardown_claim`
      // rotation, left by a released claim, is not a rotation of the box.
      const discardsEndedGroup =
        input.groupEndDiscard === true &&
        input.liveness === "draining" &&
        row.backend === "compute" &&
        row.group_end_requested_at != null &&
        (row.rotation_requested_at == null || row.rotation_reason === "teardown_claim");
      // Inventory is only discovery: a later rotation owns this box's final
      // checkpoint. Fence the idle child under the same lease lock, without
      // blocking a turn's mandatory rotation checkpoint.
      if (idleCheckpoint && row.rotation_requested_at !== null) {
        return { status: "lease_fenced" as const };
      }
      // A box no holder keeps warm belongs to the idle drain, which captures
      // it before teardown; an idle checkpoint would duplicate that capture.
      if (idleCheckpoint && Number(row.refcount) === 0) {
        return { status: "lease_fenced" as const };
      }
      // Neither a new process nor a new admission can appear while this claim
      // is held, so "a command was running at claim time" is exactly the
      // condition under which the snapshot may miss later writes.
      const aroundCommands =
        (input.warmAttempt !== undefined || idleCheckpoint) && input.pointInTimeCapture === true;
      // A browser can keep the box warm for its entire lifetime. A verified
      // tar read is a useful recovery point, not a paused image: leave every
      // command, viewer and admission gate below intact, including orphans.
      const aroundInteractionsOnly =
        input.liveness === "warm" &&
        !aroundCommands &&
        input.modalTarCapture === true &&
        leaseUsesModalTar(row.backend, row.resume_state);
      if (idleCheckpoint && !aroundCommands && !aroundInteractionsOnly) {
        return { status: "lease_fenced" as const };
      }
      // A supervised command allows only a warm point-in-time capture that
      // runs around it on its own box: such a claim is always marked
      // concurrent below (the command is a concurrent process), publishes one
      // generation behind and never terminates the box. Drains and tar-style
      // captures keep waiting for its receipt.
      const [supervision] = await scopedDb.execute<{ safe: boolean }>(sql`
        select ${noActiveSupervisedProcesses(sql`${row.id}::uuid`)}
          or (${aroundCommands && input.liveness === "warm"} and not exists (
            select 1 from sandbox_retained_processes supervised_process
            where supervised_process.lease_id = ${row.id}
              and supervised_process.state = 'active'
              and coalesce(supervised_process.provider_command, '{}'::jsonb) ? 'supervision'
              and not (supervised_process.lease_epoch = ${Number(row.lease_epoch)}
                and supervised_process.provider_instance_id = ${input.expectedInstanceId})
          )) as safe
      `);
      if (!supervision?.safe) {
        return { status: "mutation_in_progress" as const, blocker: "supervised_command" as const };
      }
      // A revoked read has no publication rights. A mandatory rotation or
      // group end need not wait for that obsolete transfer to settle.
      const mandatory =
        row.rotation_reason === "provider_deadline" ||
        row.rotation_reason === "operator" ||
        row.group_end_requested_at != null;
      if (row.archive_capture_id !== null || (row.tar_busy && !mandatory)) {
        return { status: "capture_in_progress" as const };
      }
      if (input.minIntervalMs > 0 && row.periodic_capture_throttled) {
        return { status: "throttled" as const };
      }
      const leaseIdentity = {
        id: sql`${row.id}::uuid`,
        epoch: sql`${Number(row.lease_epoch)}`,
        instanceId: sql`${input.expectedInstanceId}`,
      };
      const holderCounts =
        input.liveness === "warm"
          ? await scopedDb.execute<{
              total: number;
              exact: number;
              interactions: number;
            }>(sql`
            select
              count(*)::integer as total,
              count(*) filter (where kind = 'interaction')::integer as interactions,
              count(*) filter (
                where kind = 'turn'
                  and holder_id = ${input.warmAttempt?.holderId ?? null}
              )::integer as exact
            from sandbox_lease_holders
            where lease_id = ${row.id}
              ${
                aroundCommands
                  ? sql`and not ${concurrentWriterHolder(sql`sandbox_lease_holders`, leaseIdentity)}`
                  : sql``
              }
          `)
          : await scopedDb.execute<{
              total: number;
              exact: number;
              interactions: number;
            }>(sql`
            select count(*)::integer as total, 0::integer as exact, 0::integer as interactions
            from sandbox_lease_holders
            where lease_id = ${row.id}
              and not (kind = 'process' and exists (
                select 1 from sandbox_retained_processes process
                where process.id = any(${`{${(row.unobservable_command_drain_ids ?? []).join(",")}}`}::uuid[])
                  and process.holder_id = sandbox_lease_holders.holder_id
                  and process.lease_id = ${row.id}
              ))
          `);
      if (input.warmAttempt && holderCounts[0]?.exact !== 1) {
        return { status: "attempt_fenced" as const };
      }
      // The durable claim blocks new acquisitions. Requiring the warm owner to
      // be the sole blocking holder means every other worker/session has
      // relinquished its provider handle before capture can pause the box.
      // A warm point-in-time capture runs around writers that never release on
      // their own schedule: an active background command, and a
      // viewer or browser-interaction attach. A viewer is not passive (its
      // noVNC/PTY tunnel can mutate the workspace without a generation
      // admission), so the claim is marked concurrent below and the archive is
      // published one generation behind; the next capture after the writer
      // leaves completes it. Waiting for them instead starved checkpoints for as
      // long as a tab stayed open or a command ran. See
      // `concurrentLeaseProcess` for the torn-file trade-off. An idle
      // checkpoint has no owner holder of its own. Count actual interaction
      // rows, not refcount: a stale counter is not an idle checkpoint owner.
      const counts = holderCounts[0];
      const interactions = aroundInteractionsOnly ? (counts?.interactions ?? 0) : 0;
      const expectedHolderCount = input.warmAttempt ? 1 : 0;
      if (
        (counts?.total ?? 0) !== expectedHolderCount + interactions ||
        (idleCheckpoint && aroundInteractionsOnly && interactions === 0)
      ) {
        return { status: "holder_in_progress" as const };
      }
      const forcedAdmissionIds = row.deadline_forced_admission_ids ?? [];
      const unsettled = await scopedDb.execute<{ id: string }>(sql`
          select admission.id
          from sandbox_workspace_mutation_admissions admission
          left join session_turn_attempts attempt
            on attempt.account_id = admission.account_id
           and attempt.workspace_id = admission.workspace_id
           and attempt.session_id = admission.session_id
           and attempt.turn_id = admission.turn_id
           and attempt.id = admission.attempt_id
           and attempt.execution_generation = admission.execution_generation
           and admission.actor_kind = 'turn'
          where admission.lease_id = ${row.id}
            and admission.lease_epoch = ${input.expectedEpoch}
            and admission.provider_backend = ${row.backend}
            and admission.provider_instance_id = ${input.expectedInstanceId}
            and admission.workspace_generation <= ${Number(row.workspace_generation)}
            and admission.settled_at is null
            and not exists(select 1 from sandbox_retained_processes process
              where process.id = any(${`{${(row.unobservable_command_drain_ids ?? []).join(",")}}`}::uuid[])
                and process.parent_admission_id = admission.id and process.lease_id = ${row.id})
            ${
              aroundCommands
                ? sql`and not ${concurrentCommandAdmission(sql`admission`, leaseIdentity)}`
                : sql``
            }
            ${
              // A crashed worker's request may still be running a command. Only
              // a point-in-time capture may run around it: a warm one marks the
              // claim below, a drain terminates the box next. A file-by-file
              // tar read of the running box could publish torn state as complete.
              // A drain that deletes an ended group's box reads nothing from it.
              input.pointInTimeCapture === true || discardsEndedGroup
                ? sql`and not ${crashedWorkerOrphanAdmissionSql(sql`admission`)}`
                : sql``
            }
            ${
              input.liveness === "draining"
                ? sql`and not (admission.id = any(${`{${forcedAdmissionIds.join(",")}}`}::uuid[]))`
                : sql``
            }
            and (admission.actor_kind <> 'turn' or attempt.quiesced_at is null)
          order by admission.id
      `);
      if (unsettled.length > 0) {
        // Close to the provider deadline a drain must save now. Due rotations
        // are only stamped on warm leases, so a lease that was already
        // draining (no holder left) never gets one; requiring it let such a
        // box be killed uncaptured at the deadline. This branch is draining
        // only, so the deadline alone decides.
        const lead = input.deadlineMandatoryCaptureLeadMs;
        const [deadline] =
          input.liveness === "draining" && lead !== undefined && Number.isSafeInteger(lead)
            ? await scopedDb.execute<{ mandatory: boolean }>(sql`
                select (
                  ${row.provider_deadline_at ?? null}::timestamptz is not null
                  and ${row.provider_deadline_at ?? null}::timestamptz
                    <= now() + (${lead}::bigint * interval '1 millisecond')
                ) as mandatory
              `)
            : [];
        // A setup request whose provider Start outcome is unknown can never
        // settle on a live box: no exit can be observed for it, and its turn
        // waits (recovering) for the box to be gone. Waiting for the deadline
        // kept a box with no holder running for a day. Once its owner attempt
        // has been closed for the abandonment window, with no retained process
        // of that attempt, capture around exactly these setup requests;
        // termination then settles them and the turn's ended-epoch recovery
        // resumes it on the saved workspace. Only a point-in-time (Modal
        // snapshot) capture may run around a request that might still be
        // writing; a file-by-file tar read keeps waiting for the deadline.
        const abandonAfterMs = input.abandonedSetupCaptureAfterMs;
        const [abandoned] =
          deadline?.mandatory !== true &&
          input.liveness === "draining" &&
          input.pointInTimeCapture === true &&
          abandonAfterMs !== undefined &&
          Number.isSafeInteger(abandonAfterMs) &&
          abandonAfterMs > 0
            ? await scopedDb.execute<{ abandoned: boolean }>(sql`
                select coalesce(bool_and(coalesce(
                  admission.actor_kind = 'turn'
                  and admission.actor_id = attempt.id
                  and admission.operation in ('lazyOwnedSandboxSetup', 'eagerOwnedSandboxSetup')
                  and admission.route_kind = 'home'
                  and admission.route_target_id is null
                  and attempt.state = 'closed'
                  and attempt.closed_at
                    <= now() - (${abandonAfterMs}::bigint * interval '1 millisecond')
                  and turn.status = 'recovering'
                  and turn.active_attempt_id is null
                  and turn.execution_generation = attempt.execution_generation
                  and turn.metadata -> 'sandboxSetupOutcomeUnknown' @> jsonb_build_object(
                    'version', 1, 'turnId', turn.id::text, 'attemptId', attempt.id::text,
                    'reason', 'sandbox_command_start_outcome_unknown')
                  and not exists (select 1 from sandbox_retained_processes process
                    where process.workspace_id = attempt.workspace_id
                      and process.session_id = attempt.session_id
                      and process.owner_attempt_id = attempt.id
                      and process.state = 'active'),
                  false)), false) as abandoned
                from sandbox_workspace_mutation_admissions admission
                left join session_turn_attempts attempt
                  on attempt.account_id = admission.account_id
                 and attempt.workspace_id = admission.workspace_id
                 and attempt.session_id = admission.session_id
                 and attempt.turn_id = admission.turn_id
                 and attempt.id = admission.attempt_id
                 and attempt.execution_generation = admission.execution_generation
                left join session_turns turn
                  on turn.workspace_id = attempt.workspace_id
                 and turn.session_id = attempt.session_id
                 and turn.id = attempt.turn_id
                where admission.id = any(${`{${unsettled
                  .map((admission: { id: string }) => admission.id)
                  .join(",")}}`}::uuid[])
              `)
            : [];
        if (deadline?.mandatory !== true && abandoned?.abandoned !== true) {
          return {
            status: "mutation_in_progress" as const,
            blocker: "open_request" as const,
            admissionIds: unsettled.map((admission: { id: string }) => admission.id),
          };
        }
        // Mandatory save: no holder is left on the box (checked above), so
        // these requests cannot finish into a capture in time. Record exactly
        // them; publication excludes them, and the cold commit settles them
        // only after the box is terminated.
        await scopedDb.execute(sql`
          update sandbox_leases set deadline_forced_admission_ids = ${`{${[
            ...forcedAdmissionIds,
            ...unsettled.map((admission: { id: string }) => admission.id),
          ].join(",")}}`}::uuid[], updated_at = now()
          where id = ${row.id}
        `);
      }
      const [concurrentCommands] = aroundCommands
        ? await scopedDb.execute<{ present: boolean }>(sql`
            select exists (
              select 1 from sandbox_retained_processes concurrent_process
              where ${concurrentLeaseProcess(sql`concurrent_process`, leaseIdentity)}
            ) or exists (
              select 1 from sandbox_lease_holders concurrent_writer
              where concurrent_writer.lease_id = ${row.id}
                and concurrent_writer.kind in ('viewer', 'interaction')
            ) or exists (
              select 1 from sandbox_workspace_mutation_admissions orphaned_request
              where orphaned_request.lease_id = ${row.id}
                and orphaned_request.lease_epoch = ${input.expectedEpoch}
                and orphaned_request.provider_instance_id = ${input.expectedInstanceId}
                and ${crashedWorkerOrphanAdmissionSql(sql`orphaned_request`)}
            ) as present
          `)
        : [];
      const sessionState =
        row.resume_state?.sessionState && typeof row.resume_state.sessionState === "object"
          ? (row.resume_state.sessionState as Record<string, unknown>)
          : null;
      const priorAtRaw = sessionState?.workspaceArchiveAt;
      const priorAtMs = typeof priorAtRaw === "string" ? Date.parse(priorAtRaw) : Number.NaN;
      const archiveGeneration =
        row.archive_generation === null ? null : Number(row.archive_generation);
      const archiveComplete =
        archiveGeneration !== null &&
        archiveGeneration === Number(row.workspace_generation) &&
        recoveryStateFromLeaseRow(row).archive.status === "available";
      // Every admitted write advances the generation, and a capture taken
      // while an untracked writer was attached is published one generation
      // behind, so a complete archive with no such writer attached now, and
      // none attached since the last capture taken with none attached, has
      // nothing new to save. A viewer that attached after that capture keeps
      // the box dirty even after it detached, though the generation did not
      // move.
      if (
        aroundCommands &&
        archiveComplete &&
        concurrentCommands?.present !== true &&
        (row.untracked_writer_since ?? null) === null
      ) {
        return { status: "clean" as const };
      }
      if (
        input.minIntervalMs > 0 &&
        Number.isFinite(priorAtMs) &&
        Date.now() - priorAtMs < input.minIntervalMs
      ) {
        return { status: "throttled" as const };
      }

      // The deadline is diagnostic/reconciliation truth, never permission to
      // clear a possibly still-running provider operation. Normal completion
      // clears the exact claim; stale recovery must first prove provider safety.
      // Start it on the authoritative DB clock at the instant the claim commits,
      // not on an app clock before a potentially blocked row update.
      const claimed = await scopedDb.execute<LeaseRow>(sql`
        update sandbox_leases set
          archive_capture_id = ${input.captureId}::uuid,
          archive_tar_reader_id = null,
          archive_tar_reader_epoch = null,
          archive_tar_reader_until = null,
          archive_capture_operation_id = ${operationId}::uuid,
          archive_capture_provider_request_id = ${providerRequestId}::uuid,
          archive_capture_provider_replay_safe = ${providerReplaySafe},
          archive_capture_takeover_safe = ${takeoverSafe},
          archive_capture_attempt = ${captureAttempt},
          archive_capture_generation = workspace_generation,
          archive_capture_started_at = now(),
          archive_capture_last_attempt_at = now(),
          archive_capture_deadline_at = now() +
            (${input.captureTimeoutMs}::bigint * interval '1 millisecond'),
          archive_capture_published_at = null,
          archive_capture_concurrent_capture_id = ${
            concurrentCommands?.present === true || interactions > 0 ? input.captureId : null
          }::uuid,
          updated_at = now()
        where id = ${row.id}
          and archive_capture_id is null
          and workspace_generation = ${Number(row.workspace_generation)}
        returning *
      `);
      const lease = claimed[0];
      if (!lease) return { status: "capture_in_progress" as const };
      const instanceId = lease.instance_id;
      if (!instanceId) {
        throw new Error("Workspace archive capture claim returned no provider instance");
      }
      const startedAtRaw = lease.archive_capture_started_at;
      const deadlineAtRaw = lease.archive_capture_deadline_at;
      if (!startedAtRaw || !deadlineAtRaw) {
        throw new Error("Workspace archive capture claim returned no timing receipt");
      }
      const startedAt = startedAtRaw instanceof Date ? startedAtRaw : new Date(startedAtRaw);
      const deadlineAt = deadlineAtRaw instanceof Date ? deadlineAtRaw : new Date(deadlineAtRaw);
      return {
        status: "claimed" as const,
        claim: {
          id: input.captureId,
          operationId,
          providerRequestId,
          providerReplaySafe: lease.archive_capture_provider_replay_safe,
          takeoverSafe: lease.archive_capture_takeover_safe,
          attempt: captureAttempt,
          leaseId: lease.id,
          leaseEpoch: Number(lease.lease_epoch),
          instanceId,
          workspaceGeneration: Number(lease.workspace_generation),
          archiveGeneration,
          archiveComplete,
          startedAt,
          deadlineAt,
          publishedAt: null,
        },
        lease: mapLeaseRow(lease),
      };
    },
  );
}

/** Clear only the exact capture owner. A stale callback cannot release a
 * successor claim or a replacement provider epoch. */
export async function releaseWorkspaceArchiveCapture(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    captureId: string;
    expectedEpoch: number;
    expectedInstanceId: string;
    /** Take over a warm claim whose owner died: release it only when it is
     * past its database deadline, was recorded takeover-safe (a late provider
     * result can never publish under a replacement capture id), and no turn
     * holds the box. A box kept warm by background commands never drains, so
     * without this a dead checkpoint worker's claim fenced every later turn
     * and checkpoint until the provider deadline. */
    onlyExpiredWarmTakeover?: boolean;
    /** The released draining capture settled as a failure: count it toward
     * this lease epoch's consecutive drain snapshot failures, atomically with
     * the release (a fenced, already replaced claim counts nothing). */
    recordDrainCaptureFailure?: boolean;
    /** Called with the epoch's new consecutive failure count when
     * `recordDrainCaptureFailure` counted this failure (the lease was still
     * draining), after the release commits. */
    onDrainCaptureFailureCounted?: (consecutiveFailures: number) => void;
  },
): Promise<boolean> {
  let counted: number | null = null;
  const released = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const rows = await tx.execute<{
          id: string;
          rotation_requested_at: Date | null;
          current_rotation_requested_at: Date | null;
          drain_capture_failures: number | null;
          liveness: string;
        }>(sql`
        with owned as (
          select id, rotation_requested_at as prior_rotation_requested_at,
            liveness as prior_liveness
          from sandbox_leases
          where workspace_id = ${input.workspaceId}
            and sandbox_group_id = ${input.sandboxGroupId}
            and lease_epoch = ${input.expectedEpoch}
            and instance_id = ${input.expectedInstanceId}
            and archive_capture_id = ${input.captureId}::uuid
            and archive_capture_published_at is null
            ${
              input.onlyExpiredWarmTakeover === true
                ? sql`and liveness = 'warm'
                  and not ${tarReaderActive(sql`sandbox_leases`)}
                  and archive_capture_deadline_at <= now()
                  and archive_capture_takeover_safe
                  and turn_holders = 0`
                : sql``
            }
          for update
        )
        update sandbox_leases set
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
          ${
            input.recordDrainCaptureFailure === true
              ? sql`drain_capture_failures = case
                  when sandbox_leases.liveness <> 'draining' then sandbox_leases.drain_capture_failures
                  when sandbox_leases.drain_capture_failure_epoch = sandbox_leases.lease_epoch
                    then sandbox_leases.drain_capture_failures + 1
                  else 1
                end,
                drain_capture_first_failed_at = case
                  when sandbox_leases.liveness <> 'draining' then sandbox_leases.drain_capture_first_failed_at
                  when sandbox_leases.drain_capture_failure_epoch = sandbox_leases.lease_epoch
                    then coalesce(sandbox_leases.drain_capture_first_failed_at, now())
                  else now()
                end,
                drain_capture_last_failed_at = case
                  when sandbox_leases.liveness <> 'draining' then sandbox_leases.drain_capture_last_failed_at
                  else now()
                end,
                drain_capture_failure_epoch = case
                  when sandbox_leases.liveness <> 'draining' then sandbox_leases.drain_capture_failure_epoch
                  else sandbox_leases.lease_epoch
                end,`
              : sql``
          }
          rotation_requested_at = case
            when rotation_reason = 'teardown_claim' then null
            else rotation_requested_at
          end,
          rotation_reason = case
            when rotation_reason = 'teardown_claim' then null
            else rotation_reason
          end,
          updated_at = now()
        from owned
        where sandbox_leases.id = owned.id
        returning sandbox_leases.id, owned.prior_rotation_requested_at as rotation_requested_at, sandbox_leases.rotation_requested_at as current_rotation_requested_at,
          sandbox_leases.drain_capture_failures, owned.prior_liveness as liveness
      `);
        if (
          input.recordDrainCaptureFailure === true &&
          rows.length === 1 &&
          rows[0]!.liveness === "draining"
        ) {
          counted = Number(rows[0]!.drain_capture_failures);
        }
        if (
          rows.length === 1 &&
          rows[0]!.rotation_requested_at !== null &&
          rows[0]!.current_rotation_requested_at === null
        ) {
          await wakeSandboxLifecycleWaitersTx(tx, input);
        }
        return rows.length === 1;
      }),
  );
  if (counted !== null && Number.isSafeInteger(counted) && counted > 0) {
    input.onDrainCaptureFailureCounted?.(counted);
  }
  return released;
}

/**
 * Replace a capture attempt without ever opening the admission gate. A generic
 * provider remains deadline-gated. A provider registration explicitly recorded
 * as takeover-safe may retry immediately, using either same-request idempotency
 * or an independently repeatable read-only capture.
 * captureId changes to fence teardown ownership; providerRequestId deliberately
 * does not, so a predecessor success remains adoptable by its successor.
 */
export async function replaceWorkspaceArchiveCaptureAfterProof(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sandboxGroupId: string;
    priorCaptureId: string;
    captureId: string;
    operationId: string;
    attempt: number;
    expectedEpoch: number;
    expectedInstanceId: string;
    captureTimeoutMs: number;
  },
): Promise<WorkspaceArchiveCaptureClaim | null> {
  if (
    !Number.isSafeInteger(input.captureTimeoutMs) ||
    input.captureTimeoutMs <= 0 ||
    input.captureTimeoutMs > 60 * 60_000
  ) {
    throw new Error("Workspace archive capture timeout is invalid");
  }
  if (!Number.isSafeInteger(input.attempt) || input.attempt <= 0) {
    throw new Error("Workspace archive capture attempt is invalid");
  }
  if (input.captureId === input.priorCaptureId) {
    throw new Error("Replacement workspace archive capture must use a new capture id");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb.execute<LeaseRow>(sql`
        update sandbox_leases as lease set
          archive_capture_id = ${input.captureId}::uuid,
          archive_capture_operation_id = ${input.operationId}::uuid,
          archive_capture_attempt = ${input.attempt},
          -- A replayed provider request would return the warm-time snapshot of
          -- a claim that ran around commands; request a fresh one.
          archive_capture_provider_request_id = case
            when ${captureRanAroundCommands(sql`lease`)} then ${randomUUID()}::uuid
            else lease.archive_capture_provider_request_id
          end,
          archive_capture_concurrent_capture_id = null,
          archive_capture_generation = lease.workspace_generation,
          archive_capture_started_at = now(),
          archive_capture_deadline_at = now() +
            (${input.captureTimeoutMs}::bigint * interval '1 millisecond'),
          archive_capture_published_at = null,
          updated_at = now()
        where lease.workspace_id = ${input.workspaceId}
          and lease.sandbox_group_id = ${input.sandboxGroupId}
          and lease.liveness = 'draining'
          and (lease.refcount = 0 or lease.unobservable_command_drain_ids is not null)
          and lease.lease_epoch = ${input.expectedEpoch}
          and lease.instance_id = ${input.expectedInstanceId}
          and lease.archive_capture_id = ${input.priorCaptureId}::uuid
          and not ${tarReaderActive(sql`lease`)}
          and ${noActiveSupervisedProcesses(sql`lease.id`)}
          and (
            lease.archive_capture_operation_id <> ${input.operationId}::uuid
            or lease.archive_capture_attempt < ${input.attempt}
          )
          and lease.archive_capture_generation = lease.workspace_generation
          and lease.archive_capture_published_at is null
          and (lease.reaper_hold_id is null or lease.reaper_hold_until <= now())
          and (
            lease.archive_capture_deadline_at <= now()
            or lease.archive_capture_takeover_safe
          )
          and not exists (
            select 1 from sandbox_lease_holders holder
            where holder.lease_id = lease.id
              and not (holder.kind = 'process' and exists (
                select 1 from sandbox_retained_processes process
                where process.id = any(lease.unobservable_command_drain_ids)
                  and process.lease_id = lease.id and process.holder_id = holder.holder_id
                  and process.lease_epoch = lease.lease_epoch
                  and process.provider_instance_id = lease.instance_id
              ))
          )
          and not exists (
            select 1
            from sandbox_workspace_mutation_admissions admission
            left join session_turn_attempts attempt
              on attempt.account_id = admission.account_id
             and attempt.workspace_id = admission.workspace_id
             and attempt.session_id = admission.session_id
             and attempt.turn_id = admission.turn_id
             and attempt.id = admission.attempt_id
             and attempt.execution_generation = admission.execution_generation
             and admission.actor_kind = 'turn'
            where admission.lease_id = lease.id
              and admission.lease_epoch = lease.lease_epoch
              and admission.provider_backend = lease.backend
              and admission.provider_instance_id = lease.instance_id
              and admission.workspace_generation <= lease.workspace_generation
              and admission.settled_at is null
              and not exists(select 1 from sandbox_retained_processes process
                where process.id = any(lease.unobservable_command_drain_ids)
                  and process.parent_admission_id = admission.id and process.lease_id = lease.id
                  and process.lease_epoch = lease.lease_epoch
                  and process.provider_instance_id = lease.instance_id)
              and not ${crashedWorkerOrphanAdmissionSql(sql`admission`)}
              and not (admission.id = any(coalesce(lease.deadline_forced_admission_ids, '{}'::uuid[])))
              and (admission.actor_kind <> 'turn' or attempt.quiesced_at is null)
          )
        returning lease.*
      `);
      const lease = rows[0];
      if (!lease) return null;
      const instanceId = lease.instance_id;
      if (!instanceId) {
        throw new Error("Replacement workspace archive capture returned no provider instance");
      }
      const startedAtRaw = lease.archive_capture_started_at;
      const deadlineAtRaw = lease.archive_capture_deadline_at;
      if (!startedAtRaw || !deadlineAtRaw) {
        throw new Error("Replacement workspace archive capture returned no timing receipt");
      }
      const providerRequestId = lease.archive_capture_provider_request_id;
      if (!providerRequestId) {
        throw new Error("Replacement workspace archive capture returned no provider request");
      }
      const startedAt = startedAtRaw instanceof Date ? startedAtRaw : new Date(startedAtRaw);
      const deadlineAt = deadlineAtRaw instanceof Date ? deadlineAtRaw : new Date(deadlineAtRaw);
      return {
        id: input.captureId,
        operationId: input.operationId,
        providerRequestId,
        providerReplaySafe: lease.archive_capture_provider_replay_safe,
        takeoverSafe: lease.archive_capture_takeover_safe,
        attempt: input.attempt,
        leaseId: lease.id,
        leaseEpoch: Number(lease.lease_epoch),
        instanceId,
        workspaceGeneration: Number(lease.workspace_generation),
        archiveGeneration:
          lease.archive_generation === null ? null : Number(lease.archive_generation),
        archiveComplete: hasCompleteWorkspaceArchive(lease),
        startedAt,
        deadlineAt,
        publishedAt: null,
      };
    },
  );
}
