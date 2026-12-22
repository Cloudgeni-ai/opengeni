import { admitSandboxCreate, sandboxPlanLimitForStanding } from "@opengeni/config";
import { API_CREDITS_REQUIRED_MESSAGE, isRetiredSandboxBackend } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { attributionBillingOrigin } from "../billing/credit-debits";
import { chargeBillingOrigin, getSpendableCreditBalance } from "../credit-balances";
import type { CreditDebitAttribution } from "../credit-debit-attribution";
import { type Database, withRlsContext } from "../database";
import { SandboxTransitionWaitBudget } from "../sandbox-transition-wait";
import { VIEWER_ONLY_OPEN_SESSION_STATUSES } from "../sandbox-viewer-only-drain";
import { checkWorkspaceAllowance } from "../usage-allowances";
import { yieldModalTarRead } from "./archive-capture";
import {
  type SandboxComputeStanding,
  reportSandboxComputeStandingFallback,
  resolveSandboxComputeStanding,
  sandboxDailyBoxTimeLimitSeconds,
  sandboxDailyBoxTimeSpent,
} from "./compute-standing";
import {
  type SandboxFleetAdmission,
  enforceSandboxFleetLimits,
  lockOrganizationSandboxLimit,
  readSandboxFleetAdmission,
  sandboxFleetBounded,
  sandboxYoungBoxTimeSpent,
  sandboxYoungTurnlessTimeSpent,
} from "./fleet-admission";
import {
  SandboxBackendConflictError,
  SandboxImageConflictError,
  SandboxOrganizationBoxLimitError,
  type SandboxOrganizationBoxLimitReason,
  SandboxRigConflictError,
  SandboxViewerAdmissionBlockedError,
  SandboxViewerBoxLimitError,
  type SandboxViewerForceDrainReason,
} from "./lease-errors";
import {
  archiveCaptureRemainingMs,
  canRevalidateCurrentWorkspaceArchive,
  hasRearmableWorkspace,
  hasResumableLeaseInstance,
  leaseBackendRequiresResumableInstance,
  lockSandboxLeaseAdmission,
  mapLeaseRow,
  normalizeViewerInteractionAgeMs,
  recoveryStateFromLeaseRow,
} from "./lease-rows";
import type {
  AcquireLeaseAdmissionInput,
  AcquireLeaseInput,
  AcquireLeaseResult,
  LeaseHolderKind,
  LeaseRow,
  SandboxLeaseLiveness,
} from "./lease-types";
import {
  type SandboxPlanStanding,
  organizationWarmSandboxCounts,
  resolveSandboxPlanStanding,
  sandboxPlanTierExemptFromViewerOnlyBounds,
} from "./plan-standing";
import { portableSelection, portableSelectionId } from "./portable-selection";
import {
  authorizedFreshWorkspaceRecoveryId,
  authorizedHistoricalArchiveGeneration,
} from "./recovery-state";
import {
  type OrganizationLargeComputeBoxes,
  SandboxDebitAttributionUnavailableError,
  SandboxPaidComputeAdmissionError,
  admitLargeSandbox,
  readOrganizationLargeComputeBoxes,
  sandboxWarmAdmissionAttribution,
  warmBillingSnapshot,
  warmSecondsQuantity,
} from "./warm-billing";

// Recompute refcount/split-counts from the holder rows (holders are the source
// of truth), refresh expires_at, optionally set liveness. Returns the updated row.
export async function recomputeAndStampLease(
  tx: Database,
  leaseId: string,
  leaseTtlMs: number,
  setLiveness: SandboxLeaseLiveness | null,
): Promise<LeaseRow> {
  const updated = await tx.execute<LeaseRow>(sql`
    with counts as (
      select count(*)::int as total,
             count(*) filter (where kind = 'turn')::int as turns,
             count(*) filter (where kind = 'viewer')::int as viewers,
             count(*) filter (where kind in ('viewer', 'interaction'))::int as untracked_writers
      from sandbox_lease_holders where lease_id = ${leaseId}
    )
    update sandbox_leases set
      refcount       = counts.total,
      turn_holders   = counts.turns,
      viewer_holders = counts.viewers,
      -- A viewer or interaction can write /workspace without a generation
      -- admission. Remember the earliest such attach until a capture taken
      -- with none attached covers it, so a writer that detached before the
      -- next capture still leaves the box dirty.
      untracked_writer_since = case when counts.untracked_writers > 0
        then coalesce(untracked_writer_since, now()) else untracked_writer_since end,
      expires_at     = now() + (${String(leaseTtlMs)} || ' milliseconds')::interval,
      ${setLiveness ? sql`liveness = ${setLiveness},` : sql``}
      updated_at     = now()
    from counts
    where sandbox_leases.id = ${leaseId}
    returning sandbox_leases.*
  `);
  return updated[0]!;
}

// Idempotent acquire: the unique (lease, kind, holder) index makes a retried or
// duplicate acquire a no-op heartbeat refresh, never a double-count.
export async function upsertLeaseHolder(
  tx: Database,
  leaseId: string,
  accountId: string,
  workspaceId: string,
  kind: LeaseHolderKind,
  holderId: string,
  subjectId: string | null,
  viewerAuthority: {
    subjectId: string | null;
    authorityEpoch: number | null;
    /** Viewer holders only: the attaching page's reported interaction age. */
    interactionAgeMs?: number | null;
  } = {
    subjectId: null,
    authorityEpoch: null,
  },
): Promise<void> {
  const interactionAgeMs =
    kind === "viewer" ? normalizeViewerInteractionAgeMs(viewerAuthority.interactionAgeMs) : null;
  const lastInteractionAt =
    interactionAgeMs === null
      ? sql`null::timestamptz`
      : sql`now() - (${String(interactionAgeMs)} || ' milliseconds')::interval`;
  await tx.execute(sql`
    insert into sandbox_lease_holders
      (account_id, workspace_id, lease_id, kind, holder_id, subject_id,
       viewer_subject_id, viewer_authority_epoch, last_heartbeat_at, last_interaction_at)
    values (${accountId}, ${workspaceId}, ${leaseId}, ${kind}, ${holderId}, ${subjectId},
      ${viewerAuthority.subjectId}, ${viewerAuthority.authorityEpoch}, now(), ${lastInteractionAt})
    on conflict (lease_id, kind, holder_id)
      do update set last_heartbeat_at = now(),
        last_interaction_at = greatest(
          sandbox_lease_holders.last_interaction_at, excluded.last_interaction_at),
        viewer_subject_id = coalesce(excluded.viewer_subject_id,
          sandbox_lease_holders.viewer_subject_id),
        -- The recorded (subject, epoch) pair stays coherent. Same subject (or
        -- a claimless rolling-window attach): the epoch is monotone - a
        -- re-acquire may raise it but never lower it. A DIFFERENT subject
        -- reusing the holder id starts a fresh pair; carrying the previous
        -- subject's higher epoch would misattribute authority evidence.
        viewer_authority_epoch = case
          when excluded.viewer_subject_id is not null
            and sandbox_lease_holders.viewer_subject_id is not null
            and excluded.viewer_subject_id
              is distinct from sandbox_lease_holders.viewer_subject_id
            then excluded.viewer_authority_epoch
          else greatest(
            coalesce(excluded.viewer_authority_epoch,
              sandbox_lease_holders.viewer_authority_epoch),
            coalesce(sandbox_lease_holders.viewer_authority_epoch,
              excluded.viewer_authority_epoch))
        end
  `);
}

// §4.1 — the get-or-create critical section. ONE transaction:
// lock the existing lease (or materialize it under the absent-row fence) -> branch -> bump.
// The single most load-bearing function: the sole double-spawn guard.
/** One admission attempt; acquireLease issues the spawner's create admission. */
type AcquireLeaseOnceResult =
  | Exclude<AcquireLeaseResult, { role: "spawner" }>
  | Omit<Extract<AcquireLeaseResult, { role: "spawner" }>, "createAdmission">;

async function acquireLeaseOnce(
  db: Database,
  input: AcquireLeaseAdmissionInput,
  standing: SandboxComputeStanding | null = null,
  fleet: SandboxFleetAdmission | null = null,
): Promise<AcquireLeaseOnceResult> {
  if (input.kind === "process") {
    throw new Error("Process lease holders are created only by atomic retained-process promotion");
  }
  if (
    input.retainedInstanceId !== undefined &&
    (input.kind !== "direct" || input.retainedInstanceId.length === 0)
  ) {
    throw new Error(
      "Retained instance admission requires a direct holder and exact provider identity",
    );
  }
  const { accountId, workspaceId, sandboxGroupId, kind, holderId, backend } = input;
  const os = input.os ?? "linux";
  const subjectId = input.subjectId ?? null;
  const warmingLeaseTtlMs = input.warmingLeaseTtlMs ?? input.leaseTtlMs;
  const warmPolicy = input.warmBilling ?? { mode: "usage_only" as const, rateMicrosPerSecond: 0 };
  if (!Number.isFinite(warmPolicy.rateMicrosPerSecond) || warmPolicy.rateMicrosPerSecond < 0) {
    throw new Error("sandbox warm rate must be finite and non-negative");
  }
  return await withRlsContext(
    db,
    { accountId, workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const image = input.image ?? null;
        const rigVersionId = input.rigVersionId ?? null;
        // The existing lease is the serialization point for all lifecycle and
        // holder changes. Do not take the admission advisory lock while waiting
        // for this tuple: recovery acquires the advisory lock before the tuple.
        const lockExistingLease = () =>
          tx.execute<LeaseRow>(sql`
        select lease.*,
          case
            when lease.archive_capture_deadline_at is null then null
            else greatest(
              0,
              ceil(extract(epoch from (
                lease.archive_capture_deadline_at - clock_timestamp()
              )) * 1000)
            )::bigint
          end as archive_capture_remaining_ms
        from sandbox_leases as lease
        where lease.workspace_id = ${workspaceId}
          and lease.sandbox_group_id = ${sandboxGroupId}
        for update
      `);
        let [row] = await lockExistingLease();
        if (!row) {
          // No tuple was locked. The advisory fence covers the absent-row race
          // with other materializers and recovery decisions. Re-read under
          // that fence: every materializer, including older binaries, takes
          // it before inserting. The row lock also fences archival deletion.
          await lockSandboxLeaseAdmission(tx, workspaceId, sandboxGroupId);
          [row] = await lockExistingLease();
          if (!row) {
            [row] = await tx.execute<LeaseRow>(sql`
            insert into sandbox_leases
              (account_id, workspace_id, sandbox_group_id, liveness, backend, os, image, rig_version_id, expires_at)
            values
              (${accountId}, ${workspaceId}, ${sandboxGroupId}, 'cold', ${backend}, ${os}, ${image}, ${rigVersionId},
               now() + (${String(input.leaseTtlMs)} || ' milliseconds')::interval)
            returning *
          `);
          }
          if (!row) throw new Error(`Lease row vanished during admission: ${sandboxGroupId}`);
        }

        const liveness = row.liveness;
        // Only the selected chat's turn creator owns a renewable warming
        // lease and the durable Modal create intent. In particular, a viewer
        // must not win this election or join an unpublished replacement.
        if (portableSelectionId(row) !== null) {
          const copy =
            liveness === "cold" && kind === "turn" && backend === "modal"
              ? await portableSelection(tx, row)
              : null;
          if (!copy || copy.sessionId !== subjectId)
            return {
              role: "blocked" as const,
              code: "restore_degraded" as const,
              lease: mapLeaseRow(row),
            };
        }
        // Existing browser control and suspension must remain possible after a
        // deployment changes the image for new boxes. Check under the lease lock
        // before any holder, re-arm, billing admission or cold-spawner election.
        if (
          input.retainedInstanceId !== undefined &&
          (row.instance_id !== input.retainedInstanceId ||
            row.backend !== backend ||
            (liveness !== "warm" && liveness !== "draining"))
        ) {
          return {
            role: "fenced" as const,
            reason: "superseded" as const,
            lease: mapLeaseRow(row),
          };
        }
        const existingSnapshot = warmBillingSnapshot(row);
        // A live box on a removed backend (OpenSandbox) can no longer be
        // reached by this deployment. Hand it over like an image rotation:
        // fence this arrival and expire the lease so the reaper settles it
        // (its provider is missing) and the next arrival restores the saved
        // /workspace on the current backend.
        if (
          row.backend !== backend &&
          liveness !== "cold" &&
          isRetiredSandboxBackend(row.backend)
        ) {
          const rotating = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set
            rotation_requested_at = coalesce(rotation_requested_at, now()),
            rotation_reason = coalesce(rotation_reason, 'operator'),
            expires_at = least(expires_at, now()),
            updated_at = now()
          where id = ${row.id}
          returning *
        `);
          return {
            role: "fenced" as const,
            reason: "rotation_in_progress" as const,
            lease: mapLeaseRow(rotating[0] ?? row),
          };
        }
        // The accepted session route selects a replacement backend, not the
        // backend label of a box that was drained before a deployment move.
        // Never retarget an existing instance or an outcome-unknown create.
        if (
          row.backend !== backend &&
          (liveness !== "cold" ||
            row.instance_id !== null ||
            row.provider_create_attempt?.instanceId === null ||
            recoveryStateFromLeaseRow(row).continuity)
        ) {
          throw new SandboxBackendConflictError(sandboxGroupId, row.backend, backend);
        }
        if (row.resume_state?.opengeniWarmBilling && !existingSnapshot) {
          throw new Error("sandbox warm billing snapshot is invalid");
        }
        // Only paid cold admission or persisting a new tariff needs to resolve
        // the arriving turn's attribution. Warm attaches use the frozen one.
        let admittedAttribution: Promise<CreditDebitAttribution> | undefined;
        const resolveAdmittedAttribution = () =>
          (admittedAttribution ??= sandboxWarmAdmissionAttribution(tx, input));

        // Every new paid holder, including direct operations and interaction
        // controllers, passes the same account funding boundary before it can
        // elect a spawner, re-arm a drain or prolong a warm lease. Replaying an
        // existing exact holder does not create new compute authority.
        const activeMode = input.warmBilling?.mode ?? existingSnapshot?.mode ?? "usage_only";
        // Reconfiguration may not substitute a new (possibly zero) rate for
        // an already-running paid provider's immutable admitted tariff.
        const activeRate =
          liveness !== "cold" && existingSnapshot?.mode === "credits"
            ? existingSnapshot.rateMicrosPerSecond
            : (input.warmBilling?.rateMicrosPerSecond ??
              existingSnapshot?.rateMicrosPerSecond ??
              0);
        if (
          activeMode === "credits" &&
          activeRate > 0 &&
          (liveness === "cold" ||
            (existingSnapshot?.mode === "credits" && existingSnapshot.rateMicrosPerSecond > 0))
        ) {
          const alreadyHeld = await tx.execute<{ held: boolean }>(sql`
            select exists (select 1 from sandbox_lease_holders
              where lease_id = ${row.id} and kind = ${kind} and holder_id = ${holderId}) as held
          `);
          if (!alreadyHeld[0]?.held) {
            const attribution =
              liveness === "cold"
                ? await resolveAdmittedAttribution()
                : (existingSnapshot?.attribution ?? { kind: "unknown" as const });
            if (attribution.kind === "unknown") {
              throw new SandboxDebitAttributionUnavailableError(workspaceId, sandboxGroupId);
            }
            const refusal = await checkWorkspaceAllowance(tx, {
              accountId,
              workspaceId,
              subjectId:
                attribution.kind === "turn" || attribution.kind === "human"
                  ? attribution.initiatingHumanSubjectId
                  : null,
            });
            if (refusal) {
              throw Object.assign(
                new SandboxPaidComputeAdmissionError(workspaceId, sandboxGroupId),
                refusal,
              );
            }
            // The box is funded like the work it runs: an API chat's box spends credits.
            const leaseOrigin = await attributionBillingOrigin(tx, {
              accountId,
              workspaceId,
              attribution,
            });
            const balance = await getSpendableCreditBalance(
              tx,
              accountId,
              undefined,
              undefined,
              undefined,
              leaseOrigin,
            );
            if (balance.balanceMicros <= 0) {
              throw new SandboxPaidComputeAdmissionError(
                workspaceId,
                sandboxGroupId,
                chargeBillingOrigin(leaseOrigin) === "api"
                  ? `${API_CREDITS_REQUIRED_MESSAGE} Add credits to start this computer.`
                  : undefined,
              );
            }
          }
        }

        // A workspace-wide billing/cap drain survives this lease becoming cold.
        // Viewer-only admission must consult it while holding the exact lease
        // row lock, otherwise a dashboard heartbeat can re-arm the draining box
        // between holder deletion and provider teardown. A live turn remains
        // viewable: the reaper intentionally drains only boxes with no turn
        // holder, and this same lock makes the distinction race-free.
        if ((kind === "viewer" || kind === "interaction") && Number(row.turn_holders) === 0) {
          const workspaceRows = await tx.execute<{
            sandbox_viewer_force_drain_reason: SandboxViewerForceDrainReason | null;
          }>(sql`
            select sandbox_viewer_force_drain_reason
            from workspaces
            where id = ${workspaceId}
          `);
          const reason = workspaceRows[0]?.sandbox_viewer_force_drain_reason ?? null;
          if (reason === "warm_cap") {
            throw new SandboxViewerAdmissionBlockedError(workspaceId, sandboxGroupId, reason);
          }
        }

        // A viewer alone can start a box and keep it warm for as long as it
        // heartbeats, with no task and no model spend. Bound how many such
        // boxes one workspace, one organization and one member keep warm.
        // Joining a box that a turn, another viewer, a live process or a
        // Browser/ComputerSession already keeps warm adds no compute and is
        // always admitted, as is replaying this exact holder. A
        // host-provisioned (`embedded`) or `enterprise` organization is
        // outside the per-workspace limit as well as the plan limits its tier
        // does not set.
        // The standing read before this transaction carries the tier (and any
        // linked restriction); without one (no plan limits, or its read
        // failed) the tier is read here.
        const planStanding: Pick<SandboxPlanStanding, "tier" | "paidHistory"> | null =
          standing !== null
            ? standing
            : input.sandboxPlanLimits || (input.viewerOnlyBoxLimit ?? 0) > 0
              ? await resolveSandboxPlanStanding(tx, accountId, input.sandboxPlanLimits)
              : null;
        const planTier = planStanding?.tier ?? null;
        const viewerOnlyBoxLimit =
          planTier !== null && sandboxPlanTierExemptFromViewerOnlyBounds(planTier)
            ? 0
            : (input.viewerOnlyBoxLimit ?? 0);
        // An unpaid-tier organization that bought credit or paid for a plan
        // is a paying customer: it gets a paid plan's limits, not the unpaid
        // bounds (sandboxPlanLimitTier).
        const planLimit =
          input.sandboxPlanLimits && planStanding !== null
            ? sandboxPlanLimitForStanding(input.sandboxPlanLimits, planStanding, {
                subscriptionPlansEnabled: input.subscriptionPlansEnabled,
              })
            : {};
        // Free-compute bounds shared by every holder kind (docs/deployment.md,
        // "Free compute bounds"). A closed tier (running limit 0) or a spent
        // daily box-time budget refuses every holder, including a join, a
        // re-arm or a replayed holder, of a box no turn keeps warm. A warm box
        // a turn holds admits everything that turn and its people use (the
        // agent's own requests, its Browser/ComputerSessions, someone
        // watching), so an in-flight turn finishes; the reaper drains only
        // boxes no turn holds. Any other turn fails with a clear message
        // instead of waiting for a slot that will not come. A Connected
        // Machine never counts.
        // The card trial: until the tier's cardTrialBoxSeconds are used, an
        // agent turn of an organization that still needs a card may start a
        // box, one at a time (checked with the running-box limits below). Every
        // other holder kind still needs the card, and every bound after the
        // card still applies.
        const cardTrialTurn =
          backend !== "selfhosted" &&
          kind === "turn" &&
          standing?.cardRequired === true &&
          standing.cardTrial === true;
        if (backend !== "selfhosted") {
          const refusal: SandboxOrganizationBoxLimitReason | null =
            planLimit.runningBoxesPerOrganization === 0
              ? "closed"
              : standing?.cardRequired === true &&
                  !cardTrialTurn &&
                  // Once the card trial is used, joining its box needs the
                  // card too, unless a turn still holds it (below).
                  (standing.cardTrialSpent === true ||
                    (row.liveness !== "warm" && row.liveness !== "warming"))
                ? "card_required"
                : standing !== null &&
                    standing.bounded &&
                    sandboxDailyBoxTimeSpent(planLimit, standing)
                  ? "daily_budget"
                  : sandboxYoungBoxTimeSpent(fleet)
                    ? "young_box_time"
                    : kind !== "turn" &&
                        row.liveness !== "warm" &&
                        row.liveness !== "warming" &&
                        sandboxYoungTurnlessTimeSpent(fleet)
                      ? "young_turnless"
                      : null;
          const turnHeldWarm = row.liveness === "warm" && Number(row.turn_holders) > 0;
          if (refusal !== null && !turnHeldWarm) {
            const inFlightTurn =
              kind === "turn" &&
              Boolean(
                (
                  await tx.execute<{ held: boolean }>(sql`
                    select exists (select 1 from sandbox_lease_holders
                      where lease_id = ${row.id} and kind = 'turn'
                        and holder_id = ${holderId}) as held
                  `)
                )[0]?.held,
              );
            if (!inFlightTurn) {
              throw new SandboxOrganizationBoxLimitError(
                workspaceId,
                sandboxGroupId,
                refusal === "closed" || refusal === "card_required"
                  ? 0
                  : refusal === "young_box_time"
                    ? (fleet?.limits.youngOrganizationBoxSeconds ?? 0)
                    : refusal === "young_turnless"
                      ? (fleet?.limits.youngTurnlessBoxSeconds ?? 0)
                      : sandboxDailyBoxTimeLimitSeconds(planLimit, standing),
                refusal,
                refusal === "young_box_time" ? (fleet?.youngUntil ?? undefined) : undefined,
              );
            }
          }
        }
        // The running-box limits bound how many boxes run at once. A new box
        // counts against the organization's running-box limit for its plan.
        // The acting person's limited organizations share a second budget
        // (runningBoxesPerPerson); their other organizations' boxes were
        // counted before this transaction.
        // A young unpaid organization runs fewer boxes (fleet limits).
        // It counts boxes a turn or a person's own work keeps warm, not
        // boxes only viewers keep warm (the viewer-only limits bound those),
        // so an open desktop does not park the organization's next chat.
        // Every unpaid organization together (fleet limits): a new box past
        // the fleet's box time, its running cap, or while the fleet is
        // under pressure is refused for every holder kind; a turn fails with
        // the reason rather than waiting. Reads that fail refuse (fail
        // closed) for unpaid boxes only.
        // Attaching to, or re-arming, a box that already runs adds none and
        // is not checked. A sleeping compute box is not counted as running
        // (migration 1574), so waking one is checked like a new box
        // (wakesSleepingComputeBox).
        // At a limit a turn parks (organization_sandbox_capacity) and every
        // other holder is refused.
        // The organization's limit counts standard boxes: a large box counts
        // as its factor (the one its warm time is metered at), so the box
        // being admitted adds `boxFactor` and the organization's other large
        // boxes their factors. The others are weighed only where the large
        // size is offered (sandboxLargeBoxFactor), and read only near the
        // limit: an organization whose box fits at `mostFactor` (a new large
        // request's factor, else `boxFactor`) even if every running box were
        // large reads nothing more and is weighed at that bound. A read that
        // fails counts them one each, as before, and is not repeated for the
        // large cap.
        const largeBoxFactor = input.sandboxLargeBoxFactor ?? 1;
        let largeBoxesRead: OrganizationLargeComputeBoxes | "failed" | null = null;
        let organizationStandardBoxes: number | null = null;
        const admitRunningBox = async (boxFactor = 1, mostFactor = boxFactor) => {
          const youngLimit =
            backend !== "selfhosted" &&
            kind !== "viewer" &&
            fleet !== null &&
            fleet.young &&
            fleet.limits.youngOrganizationRunningBoxes !== undefined
              ? fleet.limits.youngOrganizationRunningBoxes
              : undefined;
          const runningBoxLimit =
            backend === "selfhosted" ? undefined : planLimit.runningBoxesPerOrganization;
          const personBoxLimit =
            backend === "selfhosted" || standing === null || !standing.bounded
              ? undefined
              : planLimit.runningBoxesPerPerson;
          if (
            runningBoxLimit !== undefined ||
            personBoxLimit !== undefined ||
            youngLimit !== undefined ||
            cardTrialTurn
          ) {
            await lockOrganizationSandboxLimit(tx, accountId);
            const counts =
              !cardTrialTurn && (runningBoxLimit === 0 || personBoxLimit === 0 || youngLimit === 0)
                ? null
                : await organizationWarmSandboxCounts(tx, {
                    accountId,
                    subjectId: null,
                    excludeLeaseId: row.id,
                  });
            // A trial box runs alone: while another box runs, the card is
            // asked for instead of waiting for it.
            if (cardTrialTurn && (counts === null || counts.runningBoxes > 0)) {
              throw new SandboxOrganizationBoxLimitError(
                workspaceId,
                sandboxGroupId,
                0,
                "card_required",
              );
            }
            organizationStandardBoxes = counts?.runningBoxes ?? null;
            if (
              counts !== null &&
              runningBoxLimit !== undefined &&
              largeBoxFactor > 1 &&
              counts.runningBoxes > 0
            ) {
              const bound = counts.runningBoxes * largeBoxFactor;
              if (bound + Math.max(boxFactor, mostFactor) <= runningBoxLimit) {
                organizationStandardBoxes = bound;
              } else if (counts.runningBoxes + boxFactor <= runningBoxLimit) {
                const read = await readOrganizationLargeComputeBoxes(tx, {
                  accountId,
                  excludeLeaseId: row.id,
                  factor: largeBoxFactor,
                  onFallback: input.onComputeStandingFallback,
                });
                largeBoxesRead = read ?? "failed";
                organizationStandardBoxes = counts.runningBoxes + (read?.extraWeight ?? 0);
              }
            }
            const organizationFull =
              runningBoxLimit !== undefined &&
              (runningBoxLimit === 0 ||
                (organizationStandardBoxes !== null &&
                  organizationStandardBoxes + boxFactor > runningBoxLimit + 1e-9));
            const youngFull =
              !organizationFull &&
              youngLimit !== undefined &&
              (youngLimit === 0 ||
                (counts !== null && counts.runningBoxes - counts.viewerOnlyBoxes >= youngLimit));
            const personFull =
              !organizationFull &&
              !youngFull &&
              personBoxLimit !== undefined &&
              (personBoxLimit === 0 ||
                (counts !== null &&
                  (standing?.personOwnsOrganization ? counts.runningBoxes : 0) +
                    (standing?.personOtherRunningBoxes ?? 0) >=
                    personBoxLimit));
            if (organizationFull || youngFull || personFull) {
              const limit = organizationFull
                ? (runningBoxLimit ?? 0)
                : youngFull
                  ? (youngLimit ?? 0)
                  : (personBoxLimit ?? 0);
              if (kind !== "turn") {
                throw new SandboxOrganizationBoxLimitError(
                  workspaceId,
                  sandboxGroupId,
                  limit,
                  organizationFull ? "running" : youngFull ? "young_running" : "person_running",
                );
              }
              return {
                role: "fenced" as const,
                reason: "organization_sandbox_capacity" as const,
                lease: mapLeaseRow(row),
                organizationBoxLimit: limit,
              };
            }
          }
          if (backend !== "selfhosted" && sandboxFleetBounded(standing) && fleet !== null) {
            await enforceSandboxFleetLimits(tx, {
              fleet,
              leaseId: row.id,
              workspaceId,
              sandboxGroupId,
              onFallback: input.onComputeStandingFallback,
            });
          }
          return null;
        };
        // A compute box sleeps instead of draining when idle, and its lease
        // stays warm (or draining, until its group ends). Waking it with no
        // turn on it adds a running box. Replaying a holder it already has
        // does not wake it any more than it already is.
        // A turn's wake counts at once (its turn holder, migration 1574); a
        // woken box no turn holds counts once the gateway records it awake.
        const wakesSleepingComputeBox = async () =>
          backend !== "selfhosted" &&
          row.backend === "compute" &&
          row.compute_asleep_since != null &&
          Number(row.turn_holders) === 0 &&
          !(
            (
              await tx.execute<{ held: boolean }>(sql`
                select exists (select 1 from sandbox_lease_holders
                  where lease_id = ${row.id} and kind = ${kind}
                    and holder_id = ${holderId}) as held
              `)
            )[0]?.held ?? false
          );
        // A sleeping box wakes at the size it was created: a large one counts
        // as the factor its warm time is metered at.
        const sleepingBoxFactor = () => warmSecondsQuantity(1, warmBillingSnapshot(row)).factor;
        const organizationViewerLimit = planLimit.viewerOnlyBoxesPerOrganization;
        const memberViewerLimit = input.viewerSubjectId
          ? planLimit.viewerOnlyBoxesPerMember
          : undefined;
        if (
          kind === "viewer" &&
          Number(row.turn_holders) === 0 &&
          (viewerOnlyBoxLimit > 0 ||
            organizationViewerLimit !== undefined ||
            memberViewerLimit !== undefined)
        ) {
          const current = await tx.execute<{ held: boolean; joins_live_box: boolean }>(sql`
            select
              exists (select 1 from sandbox_lease_holders
                where lease_id = ${row.id} and kind = 'viewer' and holder_id = ${holderId}) as held,
              (${liveness}::text in ('warming', 'warm') and exists (select 1 from sandbox_lease_holders
                where lease_id = ${row.id}
                  and kind in ('viewer', 'process', 'interaction'))) as joins_live_box
          `);
          if (!current[0]?.held && !current[0]?.joins_live_box) {
            // Two viewers on different groups each hold only their own group
            // lock. The organization key serializes their counts so every
            // limit is exact.
            await lockOrganizationSandboxLimit(tx, accountId);
            if (organizationViewerLimit === 0 || memberViewerLimit === 0) {
              throw new SandboxViewerBoxLimitError(
                workspaceId,
                sandboxGroupId,
                0,
                organizationViewerLimit === 0 ? "organization" : "member",
              );
            }
            if (viewerOnlyBoxLimit > 0) {
              const others = await tx.execute<{ n: number }>(sql`
                select count(*)::int as n from sandbox_leases other
                where other.workspace_id = ${workspaceId}
                  and other.id <> ${row.id}
                  and other.liveness in ('warming', 'warm')
                  and other.turn_holders = 0
                  -- A sleeping compute box runs nothing (migration 1574).
                  and not (other.backend = 'compute' and other.compute_asleep_since is not null)
                  and exists (select 1 from sandbox_lease_holders h
                    where h.lease_id = other.id and h.kind = 'viewer')
              `);
              if (Number(others[0]?.n ?? 0) >= viewerOnlyBoxLimit) {
                throw new SandboxViewerBoxLimitError(
                  workspaceId,
                  sandboxGroupId,
                  viewerOnlyBoxLimit,
                );
              }
            }
            if (organizationViewerLimit !== undefined || memberViewerLimit !== undefined) {
              const counts = await organizationWarmSandboxCounts(tx, {
                accountId,
                subjectId: input.viewerSubjectId ?? null,
                excludeLeaseId: row.id,
              });
              if (
                organizationViewerLimit !== undefined &&
                counts.viewerOnlyBoxes >= organizationViewerLimit
              ) {
                throw new SandboxViewerBoxLimitError(
                  workspaceId,
                  sandboxGroupId,
                  organizationViewerLimit,
                  "organization",
                );
              }
              if (
                memberViewerLimit !== undefined &&
                counts.subjectViewerOnlyBoxes >= memberViewerLimit
              ) {
                throw new SandboxViewerBoxLimitError(
                  workspaceId,
                  sandboxGroupId,
                  memberViewerLimit,
                  "member",
                );
              }
            }
          }
        }

        const viewerInteractionAgeMs =
          kind === "viewer" ? normalizeViewerInteractionAgeMs(input.viewerInteractionAgeMs) : null;

        // Viewer-only idle drain: the reaper released this box's viewers
        // because nobody used the page. For one more idle window, an attach
        // that reports no interaction since then (an unattended page or an
        // older client re-attaching on its own) must not warm it again and
        // reset the idle clock. A person who interacts, a turn in the session,
        // a box someone else already holds, or any attach after that window
        // (a person returning on an older client) admits it as usual.
        const viewerIdleDrainedAt = (row as { viewer_idle_drained_at?: Date | string | null })
          .viewer_idle_drained_at;
        if (
          kind === "viewer" &&
          (input.viewerIdleReattachRefusalMs ?? 0) > 0 &&
          viewerIdleDrainedAt !== null &&
          viewerIdleDrainedAt !== undefined &&
          Number(row.turn_holders) === 0
        ) {
          const idleRows = await tx.execute<{ refuse: boolean }>(sql`
            select (
              ${viewerIdleDrainedAt}::timestamptz > now() - (${String(
                Math.floor(input.viewerIdleReattachRefusalMs ?? 0),
              )} || ' milliseconds')::interval
              and not exists (
                select 1 from sandbox_lease_holders holder where holder.lease_id = ${row.id}
              )
              and ${
                viewerInteractionAgeMs === null
                  ? sql`true`
                  : sql`now() - (${String(viewerInteractionAgeMs)} || ' milliseconds')::interval
                      <= ${viewerIdleDrainedAt}::timestamptz`
              }
              and not exists (
                select 1 from sessions chat
                where chat.workspace_id = ${workspaceId}
                  and chat.sandbox_group_id = ${sandboxGroupId}
                  and (
                    chat.status in (${sql.raw(
                      VIEWER_ONLY_OPEN_SESSION_STATUSES.map((status) => `'${status}'`).join(", "),
                    )})
                    or exists (
                      select 1 from session_turns turn
                      where turn.workspace_id = chat.workspace_id
                        and turn.session_id = chat.id
                        and (
                          turn.created_at > ${viewerIdleDrainedAt}::timestamptz
                          or turn.finished_at > ${viewerIdleDrainedAt}::timestamptz
                        )
                    )
                  )
              )
            ) as refuse
          `);
          if (idleRows[0]?.refuse === true) {
            throw new SandboxViewerAdmissionBlockedError(
              workspaceId,
              sandboxGroupId,
              "viewer_idle",
            );
          }
          // Admitted: the session is in use again; the marker has done its job.
          await tx.execute(sql`
            update sandbox_leases set viewer_idle_drained_at = null where id = ${row.id}
          `);
        }

        // Only a named, read-only tar stream can surrender its publication
        // claim to a real arrival. A zero-wait probe never changes ownership.
        if (
          row.archive_capture_id &&
          (input.captureWaitMs ?? 0) > 0 &&
          row.archive_tar_reader_id === row.archive_capture_id &&
          (liveness === "warm" ||
            (liveness === "draining" &&
              hasRearmableWorkspace(row) &&
              hasResumableLeaseInstance(row)))
        ) {
          const yielded = await yieldModalTarRead(tx, row.id, row.archive_capture_id);
          if (yielded) Object.assign(row, yielded);
        }
        // Provider-native capture may temporarily pause the box. Do not attach
        // another holder while that operation owns the exact lease: the caller
        // retries after the claim clears, before it can reach the provider.
        if (row.archive_capture_id !== null) {
          const captureRemainingMs = archiveCaptureRemainingMs(row);
          return {
            role: "fenced" as const,
            reason: "capture_in_progress" as const,
            lease: mapLeaseRow(row),
            ...(captureRemainingMs === null ? {} : { captureRemainingMs }),
          };
        }

        // A finite-lifetime provider instance is already being replaced. Do not
        // admit another holder onto the old box: the current holders own its
        // quiescence, snapshot, and drain; every new arrival retries after the
        // cold->warming successor election.
        if (liveness !== "cold" && row.rotation_requested_at !== null) {
          return {
            role: "fenced" as const,
            reason: "rotation_in_progress" as const,
            lease: mapLeaseRow(row),
          };
        }

        // A creator died before publishing its resumable envelope or verifying
        // the workspace. The attributed provider may still be live,
        // but an arrival has no verified state with which to attach. Keep this
        // exceptional row transiently fenced until the reaper captures/settles
        // it; unlike an ordinary expired drain, re-arming it cannot restore
        // service and would strand an unmanageable provider.
        if (
          liveness === "draining" &&
          (!hasRearmableWorkspace(row) ||
            (leaseBackendRequiresResumableInstance(row) && !hasResumableLeaseInstance(row)))
        ) {
          return {
            role: "fenced" as const,
            reason: "provider_recovery_in_progress" as const,
            lease: mapLeaseRow(row),
          };
        }

        // -- SHARED STATE CONFLICT (B3 image + M3 rig): a LIVE box (warm/draining/warming)
        // was created under a specific image AND rig version. If this run resolves a
        // DIFFERENT required image OR a DIFFERENT rig version (each checked only when both sides are
        // known), the one shared filesystem cannot serve both. Under the held row lock we
        // count the OTHER holders (not this exact (kind, holderId) — an idempotent retry of
        // our own holder is not a rival):
        //   - SOLO (no other holders): ROTATE. Preserve the attributed provider instance and
        //     durable checkpoint, request an immediate operator rotation, and fence this
        //     arrival. Its idempotent release drops the final holder; the sole reaper then
        //     captures /workspace, terminates the old provider, and confirms cold. A retry
        //     stamps the new image/rig only when it wins the cold successor election.
        //   - OTHER holders present: REFUSE. Throw — recreating would yank the running
        //     filesystem out from under the other sessions. Image conflict is reported first
        //     so its (pre-rig) error is unchanged for the image-only case.
        // Deployment pins (new_creates_only) retain the live image instead. Each required
        // axis is enforced only when BOTH sides are known; a cold row / a legacy null /
        // an unset input never conflicts (the selfhosted path passes neither; a rig-less run
        // passes no rigVersionId, so it never stamps or conflicts on rig).
        const imageConflict =
          input.retainedInstanceId === undefined &&
          input.imagePolicy !== "new_creates_only" &&
          image !== null &&
          row.image !== null &&
          row.image !== image;
        const rigConflict =
          rigVersionId !== null &&
          row.rig_version_id !== null &&
          row.rig_version_id !== rigVersionId;
        if (liveness !== "cold" && (imageConflict || rigConflict)) {
          const others = await tx.execute<{ n: number }>(sql`
          select count(*)::int as n from sandbox_lease_holders
          where lease_id = ${row.id} and not (kind = ${kind} and holder_id = ${holderId})
        `);
          const otherHolders = Number(others[0]?.n ?? 0);
          if (otherHolders > 0) {
            if (imageConflict) {
              throw new SandboxImageConflictError(
                sandboxGroupId,
                row.image as string,
                image as string,
              );
            }
            throw new SandboxRigConflictError(
              sandboxGroupId,
              row.rig_version_id as string,
              rigVersionId as string,
            );
          }
          // A live provider may be deleted only by the reaper after a verified
          // capture. Never manufacture a cold row or erase its provider/checkpoint
          // attribution here. Expiring the lease makes warming/draining conflicts
          // immediately eligible; a warm conflict reaches draining when the fenced
          // caller releases its exact final holder.
          const rotating = await tx.execute<LeaseRow>(sql`
          update sandbox_leases set
            rotation_requested_at = coalesce(rotation_requested_at, now()),
            rotation_reason = coalesce(rotation_reason, 'operator'),
            expires_at = least(expires_at, now()),
            updated_at = now()
          where id = ${row.id}
          returning *
        `);
          return {
            role: "fenced" as const,
            reason: "rotation_in_progress" as const,
            lease: mapLeaseRow(rotating[0] ?? row),
          };
        }

        // -- draining: a late arrival re-arms until the reaper has acquired the
        // exact durable archive-capture claim checked above. `expires_at` makes a
        // row eligible for cleanup; it is never teardown ownership by itself.
        // The row lock serializes this holder insertion against the reaper claim:
        // whichever wins first owns the next state without an availability gap.
        if (liveness === "draining") {
          if (await wakesSleepingComputeBox()) {
            const capacity = await admitRunningBox(sleepingBoxFactor());
            if (capacity !== null) return capacity;
          }
          // Capture may have failed after an earlier stop attempt recorded a
          // cutoff. The box is wanted again: a provider that was never stopped
          // keeps running, and a Docker container stopped for a capture is
          // restored on its workspace by the arriving owner. Either way the
          // re-armed box needs a fresh charge horizon for its next drain.
          if (warmBillingSnapshot(row)?.stopChargeAt) {
            await tx.execute(sql`
              update sandbox_leases
              set resume_state = resume_state #- '{opengeniWarmBilling,stopChargeAt}',
                  updated_at = now()
              where id = ${row.id}
            `);
          }
          if (row.group_end_requested_at) {
            // Re-armed: whatever group end was requested did not happen.
            await tx.execute(sql`
              update sandbox_leases set group_end_requested_at = null, updated_at = now()
              where id = ${row.id}
            `);
          }
          if (Number(row.drain_capture_failures ?? 0) > 0) {
            // Re-armed: the drain ended without a save, so its failures no
            // longer describe the next one. A later drain starts with a full
            // snapshot and no backoff, and only failures of that drain can
            // lead to a reduced save or a stop (sandboxDrainCaptureFallback).
            await tx.execute(sql`
              update sandbox_leases set
                drain_capture_failures = 0,
                drain_capture_failure_epoch = null,
                drain_capture_first_failed_at = null,
                drain_capture_last_failed_at = null,
                updated_at = now()
              where id = ${row.id}
            `);
          }
          await upsertLeaseHolder(tx, row.id, accountId, workspaceId, kind, holderId, subjectId, {
            subjectId: input.viewerSubjectId ?? null,
            authorityEpoch: input.viewerAuthorityEpoch ?? null,
            interactionAgeMs: viewerInteractionAgeMs,
          });
          const updated = await recomputeAndStampLease(tx, row.id, input.leaseTtlMs, "warm");
          return { role: "rearmed" as const, lease: mapLeaseRow(updated) };
        }

        // -- cold: WIN the cold->warming CAS (C1). Exactly one winner under the
        // held row lock; concurrent arrivals serialize behind us and see warming.
        // The image (B3) is (re-)stamped on the CAS so the box the spawner cold-creates
        // records the image it runs — for a fresh cold row or a successor after
        // rotation/reaping. Deployment pins do not relabel a reused live box.
        if (liveness === "cold") {
          const recovery = recoveryStateFromLeaseRow(row);
          // An audited system decision to continue on an EMPTY workspace makes
          // the lost workspace's blocked restore truth non-blocking for exactly
          // one kind of publication: a new box with no archive hydrated.
          const freshWorkspaceRecoveryId = await authorizedFreshWorkspaceRecoveryId(tx, row);
          if (
            freshWorkspaceRecoveryId === null &&
            // A failure verdict describes an earlier restore, not immutable
            // archive truth. Revalidate the exact CURRENT generation with the
            // current loader/provider configuration. Election, selected-revision
            // verification and warm publication still fence every replacement.
            // Missing/unverified archives and generation gaps need an explicit
            // recovery decision; never silently substitute an older archive.
            !canRevalidateCurrentWorkspaceArchive(row) &&
            portableSelectionId(row) === null &&
            ((recovery.restore.status === "degraded" && recovery.restore.retryable !== true) ||
              recovery.restore.status === "unrecoverable") &&
            (await authorizedHistoricalArchiveGeneration(tx, row)) === null
          ) {
            return {
              role: "blocked" as const,
              code:
                recovery.restore.status === "degraded"
                  ? ("restore_degraded" as const)
                  : ("restore_unrecoverable" as const),
              lease: mapLeaseRow(row),
            };
          }
          // A new box counts against the running-box limits (admitRunningBox).
          // It is admitted as one standard box; a large request may count as
          // the large factor, so the limit's count is read with that in mind.
          const capacity = await admitRunningBox(
            1,
            backend === "compute" && input.sandboxSize?.size === "large" ? largeBoxFactor : 1,
          );
          if (capacity !== null) return capacity;
          // A large request is admitted large only below its organization's
          // cap, counted under the organization lock; the box is marked large
          // from here so the next admission counts it while it starts.
          // Otherwise it is admitted standard, never refused.
          const admittedLarge = await admitLargeSandbox(tx, {
            request: backend === "compute" ? input.sandboxSize : undefined,
            accountId,
            leaseId: row.id,
            factor: largeBoxFactor,
            known: largeBoxesRead,
            onFallback: input.onComputeStandingFallback,
          }).then(
            // Large only while the organization's running-box limit has room
            // for the box at its factor; otherwise standard, as the cap does.
            (large) =>
              large &&
              (planLimit.runningBoxesPerOrganization === undefined ||
                organizationStandardBoxes === null ||
                organizationStandardBoxes + largeBoxFactor <=
                  planLimit.runningBoxesPerOrganization + 1e-9),
          );
          const unpaidBox = backend !== "selfhosted" && sandboxFleetBounded(standing);
          // Cold transitions can select the retained archive again, even after
          // a failed empty create. Bind this election to the empty spawner's
          // null identity, without dropping the archive or its failure verdict.
          let warmingState =
            freshWorkspaceRecoveryId !== null &&
            recovery.restore.status !== "restoring" &&
            recovery.restore.status !== "verifying" &&
            (recovery.restore.selectedRevision !== null ||
              recovery.restore.rematerializationId !== null)
              ? sql`jsonb_set(resume_state, '{opengeniRecovery,restore}',
                  (resume_state #> '{opengeniRecovery,restore}') ||
                  '{"rematerializationId":null,"selectedRevision":null}'::jsonb)`
              : undefined;
          if (input.warmBilling) {
            warmingState = sql`coalesce(${warmingState ?? sql`resume_state`}, '{}'::jsonb) ||
              jsonb_build_object('opengeniWarmBilling', ${JSON.stringify({
                mode: warmPolicy.mode,
                rateMicrosPerSecond: warmPolicy.rateMicrosPerSecond,
                accountId,
                workspaceId,
                attribution: await resolveAdmittedAttribution(),
                ...(admittedLarge ? { sizeAdmitted: "large" } : {}),
              })}::jsonb)`;
          }
          const casRows = await tx.execute<{ id: string }>(sql`
          update sandbox_leases set
            liveness = 'warming',
            backend = ${backend},
            compute_unpaid = ${unpaidBox},
            ${warmingState ? sql`resume_state = ${warmingState},` : sql``}
            ${image !== null ? sql`image = ${image},` : sql``}
            ${rigVersionId !== null ? sql`rig_version_id = ${rigVersionId},` : sql``}
            updated_at = now()
          where id = ${row.id} and liveness = 'cold'
          returning id
        `);
          await upsertLeaseHolder(tx, row.id, accountId, workspaceId, kind, holderId, subjectId, {
            subjectId: input.viewerSubjectId ?? null,
            authorityEpoch: input.viewerAuthorityEpoch ?? null,
            interactionAgeMs: viewerInteractionAgeMs,
          });
          const updated = await recomputeAndStampLease(tx, row.id, warmingLeaseTtlMs, null);
          // casRows.length === 0 cannot happen under the held row lock (defensive):
          // a lost CAS means a sibling flipped it first, so we attach.
          const role = casRows.length === 0 ? ("attached" as const) : ("spawner" as const);
          return {
            role,
            ...(planTier !== null ? { sandboxPlanTier: planTier } : {}),
            ...(planStanding?.paidHistory ? { sandboxPaidHistory: true } : {}),
            ...(role === "spawner" && admittedLarge ? { sandboxSize: "large" as const } : {}),
            lease: {
              ...mapLeaseRow(updated),
              historicalRecoveryAuthorized:
                freshWorkspaceRecoveryId === null &&
                (portableSelectionId(updated) !== null ||
                  (await authorizedHistoricalArchiveGeneration(tx, updated)) !== null),
              ...(freshWorkspaceRecoveryId ? { freshWorkspaceRecoveryId } : {}),
            },
          };
        }

        // -- warm: epoch fence for re-establishing turn holders (split-brain). A
        // turn arriving with expectedEpoch must match the live row epoch; a stale
        // re-dispatched turn is fenced out -> back off, NEVER create(). Number()-
        // coerced so an int8 drift cannot make the compare always-true.
        if (
          liveness === "warm" &&
          kind === "turn" &&
          input.expectedEpoch !== undefined &&
          Number(row.lease_epoch) !== input.expectedEpoch
        ) {
          return {
            role: "fenced" as const,
            reason: "superseded" as const,
            lease: mapLeaseRow(row),
          };
        }

        // A sleeping compute box is not a running box: waking it is admitted
        // like a new one. A warming box is never asleep.
        if (liveness === "warm" && (await wakesSleepingComputeBox())) {
          const capacity = await admitRunningBox(sleepingBoxFactor());
          if (capacity !== null) return capacity;
        }

        // -- warm / warming: attach (A2 / A1). refcount++ ONLY; never touch
        // liveness. The spawner exclusively owns warming->warm.
        // TTL: a WARMING attach must keep the warming budget — re-stamping the
        // plain (90s) TTL while a spawner's create() is still in flight would
        // collapse expires_at and let the warming-death reaper reset/drain the
        // lease before instance_id is recorded (F1). A WARM attach uses the plain
        // TTL as before.
        await upsertLeaseHolder(tx, row.id, accountId, workspaceId, kind, holderId, subjectId, {
          subjectId: input.viewerSubjectId ?? null,
          authorityEpoch: input.viewerAuthorityEpoch ?? null,
          interactionAgeMs: viewerInteractionAgeMs,
        });
        const attachTtlMs = liveness === "warming" ? warmingLeaseTtlMs : input.leaseTtlMs;
        const updated = await recomputeAndStampLease(tx, row.id, attachTtlMs, null);
        return { role: "attached" as const, lease: mapLeaseRow(updated) };
      }),
  );
}

export function waitForSandboxTransition(
  ms: number,
  signal: AbortSignal | undefined,
  cancellationMessage: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(finish, ms);
    function finish(): void {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      resolve();
    }
    const cancel = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      reject(signal?.reason ?? new Error(cancellationMessage));
    };
    signal?.addEventListener("abort", cancel, { once: true });
    // Close the precheck/listener-registration race: an abort dispatched after
    // the caller entered this function but before the listener was attached is
    // still observed synchronously here.
    if (signal?.aborted) cancel();
  });
}

/**
 * A request or Browser/ComputerSession admitted to a box is use of it: move
 * the box's process and Browser/ComputerSession holders' activity forward, so
 * the compute-bounds idle drain (listNoTurnWarmLeases) sees a terminal being
 * typed into or a browser being driven as activity, not only when its process
 * started. Holder rows only, never the lease row, so it takes no lock an
 * admission waits on. Best-effort.
 */
async function stampSandboxCommandHolderActivity(
  db: Database,
  input: Pick<AcquireLeaseInput, "accountId" | "workspaceId" | "sandboxGroupId">,
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb.execute(sql`
        update sandbox_lease_holders holder set last_interaction_at = now()
        from sandbox_leases lease
        where lease.workspace_id = ${input.workspaceId}
          and lease.sandbox_group_id = ${input.sandboxGroupId}
          and holder.lease_id = lease.id
          and holder.kind in ('process', 'interaction')
          and (holder.last_interaction_at is null
            or holder.last_interaction_at < now() - interval '30 seconds')
      `);
    },
  );
}

export async function acquireLease(
  db: Database,
  request: AcquireLeaseInput,
): Promise<AcquireLeaseResult> {
  const { computePolicy, ...rest } = request;
  // Checked at run time too: an untyped caller must not be admitted unbounded.
  if (computePolicy === undefined || computePolicy === null) {
    throw new Error("acquireLease requires a computePolicy");
  }
  // The test-fixture opt-out keeps today's defaults for the unbounded path:
  // no plan limits (so no standing and no fleet admission) and plans on.
  const input: AcquireLeaseAdmissionInput =
    computePolicy === "unbounded_test_fixture"
      ? { ...rest, subscriptionPlansEnabled: true, sandboxFleetLimits: {} }
      : {
          ...rest,
          sandboxPlanLimits: computePolicy.planLimits,
          subscriptionPlansEnabled: computePolicy.subscriptionPlansEnabled,
          sandboxFleetLimits: computePolicy.fleetLimits,
          ...(computePolicy.largeBoxFactor !== undefined
            ? { sandboxLargeBoxFactor: computePolicy.largeBoxFactor }
            : {}),
        };
  const captureWaitMs = input.captureWaitMs ?? 0;
  if (!Number.isSafeInteger(captureWaitMs) || captureWaitMs < 0 || captureWaitMs > 60 * 60_000) {
    throw new Error("Sandbox lease archive capture wait is invalid");
  }
  // A bounded in-process wait must use a monotonic clock. Wall-clock steps from
  // NTP/VM resume may change timestamp interpretation, but must never stretch
  // or prematurely consume the caller's resource budget. PostgreSQL projects
  // an active claim's remaining time on its own authoritative clock; that may
  // extend a positive caller budget once after a rolling config change. Later
  // capture retries must not keep renewing a waiter's observational budget.
  const startedAt = performance.now();
  const waitBudget = new SandboxTransitionWaitBudget(captureWaitMs, startedAt);
  let delayMs = 25;
  // The organization's tier and the facts outside its lease rows (its box
  // time today and the acting person's other organizations), read once before
  // admission. A failed read fails open to the tier read under the lease lock.
  let standing: SandboxComputeStanding | null = null;
  if (input.sandboxPlanLimits) {
    try {
      standing = await resolveSandboxComputeStanding(db, {
        accountId: input.accountId,
        limits: input.sandboxPlanLimits,
        actingSubjectId: input.actingSubjectId ?? input.viewerSubjectId ?? null,
        onFallback: input.onComputeStandingFallback,
        subscriptionPlansEnabled: input.subscriptionPlansEnabled,
      });
    } catch (error) {
      reportSandboxComputeStandingFallback(input.onComputeStandingFallback, error, "organization");
    }
  }
  const fleet = await readSandboxFleetAdmission(db, input, standing);
  for (;;) {
    const result = await acquireLeaseOnce(db, input, standing, fleet);
    if (
      standing !== null &&
      standing.bounded &&
      (input.kind === "direct" || input.kind === "interaction") &&
      (result.role === "attached" || result.role === "rearmed")
    ) {
      await stampSandboxCommandHolderActivity(db, input).catch(() => undefined);
    }
    const now = performance.now();
    if (captureWaitMs > 0 && result.role === "fenced" && result.reason === "capture_in_progress") {
      waitBudget.observeCapture(result.captureRemainingMs, now);
    }
    if (
      result.role !== "fenced" ||
      result.reason === "superseded" ||
      result.reason === "rotation_in_progress" ||
      // A slot frees on the scale of minutes; never busy-wait for one here.
      result.reason === "organization_sandbox_capacity" ||
      now >= waitBudget.deadline
    ) {
      if (result.role !== "spawner") return result;
      // The holder that won cold->warming is the one licensed to create the
      // provider box, after admission under this request's compute policy.
      return {
        ...result,
        createAdmission: admitSandboxCreate({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId: input.sandboxGroupId,
          leaseId: result.lease.id,
          leaseEpoch: result.lease.leaseEpoch,
          bounded: computePolicy !== "unbounded_test_fixture",
        }),
      };
    }
    await waitForSandboxTransition(
      Math.min(delayMs, Math.max(1, waitBudget.deadline - now)),
      input.waitSignal,
      "Sandbox lease transition wait cancelled",
    );
    delayMs = Math.min(500, delayMs * 2);
  }
}
