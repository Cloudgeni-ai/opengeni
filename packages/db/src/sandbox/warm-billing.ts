import { sql } from "drizzle-orm";
import { z } from "zod";
import { CreditDebitAttribution, currentCreditDebitAttribution } from "../credit-debit-attribution";
import { type Database, rawRows, withRlsContext } from "../database";
import {
  type SandboxComputeStandingFallback,
  reportSandboxComputeStandingFallback,
} from "./compute-standing";
import { lockOrganizationSandboxLimit } from "./fleet-admission";
import type { AcquireLeaseAdmissionInput, LeaseRow } from "./lease-types";

export class SandboxPaidComputeAdmissionError extends Error {
  readonly name = "SandboxPaidComputeAdmissionError";
  constructor(
    public readonly workspaceId: string,
    public readonly sandboxGroupId: string,
    message = "Insufficient workspace credits to admit paid sandbox compute",
  ) {
    super(message);
  }
}

type SandboxWarmBillingSnapshot = {
  mode: "usage_only" | "shadow" | "credits";
  rateMicrosPerSecond: number;
  accountId: string;
  workspaceId: string;
  attribution?: CreditDebitAttribution;
  stopChargeAt?: string;
  /** Set on a box created at the large size: `rateMicrosPerSecond` is the
   * admitted standard rate times how much larger it is. */
  sandboxSize?: "large";
  /** The admitted standard rate a large box's rate was scaled from. */
  standardRateMicrosPerSecond?: number;
  /** How many standard boxes a large box counts as. Its `sandbox.warm_seconds`
   * are metered as that many standard-box seconds, so every box-time limit and
   * report weighs it. */
  warmRateFactor?: number;
  /** Set once a spawner that knows sizes priced this snapshot for its box;
   * absent on a box an older worker established. */
  sizeRecorded?: true;
  /** Set once a chat that asked for a large box was told its box is standard. */
  sizeFallbackNoted?: true;
  /** Set when the admission granted a new box the large size, so the
   * organization's large-box count includes it while it starts. */
  sizeAdmitted?: "large";
};

/** How big a box a spawner established, for its warm-billing snapshot. */
export type EstablishedSandboxSizeBilling = {
  size: "standard" | "large";
  /** How many standard boxes a large one counts as (>= 1). */
  warmRateFactor: number;
};

/** The warm-billing snapshot admitted at cold->warming, priced for the size of
 * the box actually established. Admission always freezes the standard rate; a
 * large box scales it, and a standard box (including a large request that fell
 * back) keeps or restores it. Idempotent, and `size` omitted (an older caller)
 * leaves the snapshot as admitted. */
export function warmBillingForSandboxSize(
  value: unknown,
  size: EstablishedSandboxSizeBilling | undefined,
): unknown {
  if (!size || !value || typeof value !== "object" || Array.isArray(value)) return value;
  const {
    sandboxSize: _size,
    standardRateMicrosPerSecond,
    warmRateFactor: _factor,
    ...admitted
  } = value as Record<string, unknown>;
  const base =
    typeof standardRateMicrosPerSecond === "number"
      ? standardRateMicrosPerSecond
      : admitted.rateMicrosPerSecond;
  if (typeof base !== "number" || !Number.isFinite(base) || base < 0) return value;
  if (size.size !== "large") return { ...admitted, rateMicrosPerSecond: base, sizeRecorded: true };
  const factor =
    Number.isFinite(size.warmRateFactor) && size.warmRateFactor >= 1 ? size.warmRateFactor : 1;
  return {
    ...admitted,
    rateMicrosPerSecond: Math.round(base * factor),
    standardRateMicrosPerSecond: base,
    warmRateFactor: factor,
    sandboxSize: "large",
    sizeRecorded: true,
  };
}

/** The metered quantity of `elapsedS` warm seconds of a box with `snapshot`:
 * a large box's seconds count as its factor of standard-box seconds. */
export function warmSecondsQuantity(
  elapsedS: number,
  snapshot: SandboxWarmBillingSnapshot | null,
): { quantity: number; factor: number } {
  const factor =
    snapshot?.sandboxSize === "large" &&
    typeof snapshot.warmRateFactor === "number" &&
    Number.isFinite(snapshot.warmRateFactor) &&
    snapshot.warmRateFactor > 1
      ? snapshot.warmRateFactor
      : 1;
  return { quantity: factor === 1 ? elapsedS : Math.round(elapsedS * factor), factor };
}

/** Whether to tell a chat that asked for a large box that its warm box is
 * standard (the large size was unavailable when it was created): true once
 * per box, the first time it is asked; false for a large box, a group with no
 * warm box, and a box an older worker established without recording its size. */
export async function claimSandboxSizeFallbackNote(
  db: Database,
  input: { accountId: string; workspaceId: string; sandboxGroupId: string },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await (scopedDb as unknown as Database).execute<{ id: string }>(sql`
        update sandbox_leases
        set resume_state = jsonb_set(resume_state, '{opengeniWarmBilling,sizeFallbackNoted}', 'true'::jsonb)
        where workspace_id = ${input.workspaceId}
          and sandbox_group_id = ${input.sandboxGroupId}
          and liveness = 'warm'
          and jsonb_typeof(resume_state -> 'opengeniWarmBilling') = 'object'
          and resume_state -> 'opengeniWarmBilling' ? 'sizeRecorded'
          and coalesce(resume_state #>> '{opengeniWarmBilling,sandboxSize}', '') <> 'large'
          and not coalesce(resume_state -> 'opengeniWarmBilling' ? 'sizeFallbackNoted', false)
        returning id
      `);
      return rows.length > 0;
    },
  );
}

export type OrganizationLargeComputeBoxes = {
  /** How many large boxes run or start. */
  boxes: number;
  /** How many standard boxes they count as beyond one each (the sum of each
   * box's factor less one), for the running-box limit. */
  extraWeight: number;
};

/** The large compute boxes `accountId` runs, leaving out `excludeLeaseId`:
 * starting, warm or draining compute leases that are large (by the size the
 * spawner recorded once it established the box, before then by the size the
 * admission granted), except a sleeping box no turn holds (migration 1574),
 * so sleeping boxes don't hold the organization's large slots. Every one of
 * them is also a running box (organization_warm_sandbox_counts_v1). One
 * organization-wide count (migration 1982, granted by 1996) under the
 * organization lock; it counts boxes only, so each weighs `factor`. */
async function organizationLargeComputeBoxes(
  tx: Database,
  input: { accountId: string; excludeLeaseId: string; factor: number },
): Promise<OrganizationLargeComputeBoxes> {
  const factor = Number.isFinite(input.factor) && input.factor > 1 ? input.factor : 1;
  const [row] = await rawRows<{ boxes: string | number | null }>(
    tx,
    sql`select opengeni_private.organization_large_compute_boxes_v1(
      ${input.accountId}::uuid, ${input.excludeLeaseId}::uuid) as boxes`,
  );
  const boxes = Number(row?.boxes ?? 0);
  return { boxes, extraWeight: boxes * (factor - 1) };
}

/** organizationLargeComputeBoxes in a savepoint, so a read that fails leaves
 * the admission's transaction usable; null when it failed (reported). */
export async function readOrganizationLargeComputeBoxes(
  tx: Database,
  input: {
    accountId: string;
    excludeLeaseId: string;
    factor: number;
    onFallback: SandboxComputeStandingFallback | undefined;
  },
): Promise<OrganizationLargeComputeBoxes | null> {
  try {
    return await tx.transaction(
      async (savepoint) =>
        await organizationLargeComputeBoxes(savepoint as unknown as Database, input),
    );
  } catch (error) {
    reportSandboxComputeStandingFallback(input.onFallback, error, "organization");
    return null;
  }
}

/** Whether a new compute box asked for at the large size is admitted large:
 * only while the organization keeps fewer large boxes than its cap
 * (organizationLargeComputeBoxes). The count is taken under the
 * organization lock every running-box limit takes, so concurrent admissions
 * see each other and the cap is exact. A count that cannot be read admits the
 * standard size, in a savepoint so the admission itself goes on. `known` is a
 * count this admission already read under the lock, or "failed" when that
 * read failed (already reported). */
export async function admitLargeSandbox(
  tx: Database,
  input: {
    request: AcquireLeaseAdmissionInput["sandboxSize"];
    accountId: string;
    leaseId: string;
    factor: number;
    known: OrganizationLargeComputeBoxes | "failed" | null;
    onFallback: SandboxComputeStandingFallback | undefined;
  },
): Promise<boolean> {
  const { request } = input;
  if (request?.size !== "large" || !(request.maxPerOrganization > 0)) return false;
  if (input.known === "failed") return false;
  await lockOrganizationSandboxLimit(tx, input.accountId);
  const large =
    input.known ??
    (await readOrganizationLargeComputeBoxes(tx, {
      accountId: input.accountId,
      excludeLeaseId: input.leaseId,
      factor: input.factor,
      onFallback: input.onFallback,
    }));
  return large !== null && large.boxes < request.maxPerOrganization;
}

export class SandboxDebitAttributionUnavailableError extends SandboxPaidComputeAdmissionError {
  readonly code = "credit_debit_attribution_unavailable";
  constructor(workspaceId: string, sandboxGroupId: string) {
    super(workspaceId, sandboxGroupId);
    this.message = "Paid sandbox compute has no frozen initiating attribution";
  }
}

export function warmBillingSnapshot(
  row: Pick<LeaseRow, "resume_state" | "account_id" | "workspace_id">,
): SandboxWarmBillingSnapshot | null {
  const value = row.resume_state?.opengeniWarmBilling;
  if (!value || typeof value !== "object") return null;
  const snapshot = value as SandboxWarmBillingSnapshot;
  return (snapshot.mode === "usage_only" ||
    snapshot.mode === "shadow" ||
    snapshot.mode === "credits") &&
    Number.isFinite(snapshot.rateMicrosPerSecond) &&
    snapshot.rateMicrosPerSecond >= 0 &&
    (snapshot.stopChargeAt === undefined ||
      (typeof snapshot.stopChargeAt === "string" &&
        Number.isFinite(Date.parse(snapshot.stopChargeAt)))) &&
    snapshot.accountId === row.account_id &&
    snapshot.workspaceId === row.workspace_id &&
    (snapshot.attribution === undefined ||
      CreditDebitAttribution.safeParse(snapshot.attribution).success)
    ? snapshot
    : null;
}

/**
 * The exact durable attempt holder is the worker's admission receipt. Direct,
 * viewer and interaction requests instead carry host-authenticated context.
 * Neither subjectId (a session disclosure label) nor a creator is a human.
 */
export async function sandboxWarmAdmissionAttribution(
  tx: Database,
  input: AcquireLeaseAdmissionInput,
): Promise<CreditDebitAttribution> {
  if (input.kind === "turn" && input.holderId.startsWith("turn-attempt:")) {
    const attemptId = input.holderId.slice("turn-attempt:".length);
    if (!z.uuid().safeParse(attemptId).success) return { kind: "unknown" };
    const rows = await tx.execute<{
      turn_id: string;
      initiating_human_subject_id: string | null;
    }>(sql`SELECT t.id AS turn_id, t.initiating_human_subject_id
      FROM session_turn_attempts a
      JOIN session_turns t ON t.id=a.turn_id AND t.account_id=a.account_id
        AND t.workspace_id=a.workspace_id AND t.session_id=a.session_id
      JOIN sessions s ON s.id=t.session_id AND s.account_id=t.account_id
        AND s.workspace_id=t.workspace_id
      WHERE a.id=${attemptId}::uuid AND a.account_id=${input.accountId}::uuid
        AND a.workspace_id=${input.workspaceId}::uuid
        AND s.sandbox_group_id=${input.sandboxGroupId}::uuid`);
    if (!rows[0]) return { kind: "unknown" };
    return CreditDebitAttribution.parse({
      kind: "turn",
      turnId: rows[0].turn_id,
      initiatingHumanSubjectId: rows[0].initiating_human_subject_id,
    });
  }
  return currentCreditDebitAttribution();
}

/**
 * Fence the warm-time meter BEFORE requesting provider stop, including free
 * and shadow usage. The immutable cutoff survives a stop-success/settlement-
 * failure retry. A failed stop can undercount an idle retry, never count time
 * after the provider stopped.
 */
export async function markWarmBillingStopCutoff(
  db: Database,
  input: { accountId: string; workspaceId: string; sandboxGroupId: string; expectedEpoch: number },
): Promise<Date | null> {
  return withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [row] = await tx.execute<LeaseRow>(sql`
        select * from sandbox_leases where workspace_id = ${input.workspaceId}
          and sandbox_group_id = ${input.sandboxGroupId} for update
      `);
        if (
          !row ||
          Number(row.lease_epoch) !== input.expectedEpoch ||
          row.liveness !== "draining" ||
          (Number(row.refcount) !== 0 && !row.unobservable_command_drain_ids?.length)
        )
          return null;
        const snapshot = warmBillingSnapshot(row);
        if (row.resume_state?.opengeniWarmBilling && !snapshot)
          throw new Error("sandbox warm billing snapshot is invalid");
        if (snapshot?.stopChargeAt) return new Date(snapshot.stopChargeAt);
        const [stamped] = await tx.execute<{ cutoff: string }>(sql`
        update sandbox_leases set
          resume_state = jsonb_set(coalesce(resume_state, '{}'::jsonb),
            '{opengeniWarmBilling}',
            coalesce(resume_state->'opengeniWarmBilling',
              jsonb_build_object('mode', 'usage_only', 'rateMicrosPerSecond', 0,
                'accountId', account_id, 'workspaceId', workspace_id)) ||
              jsonb_build_object('stopChargeAt', clock_timestamp()), true),
          updated_at = now()
        where id = ${row.id}
        returning resume_state #>> '{opengeniWarmBilling,stopChargeAt}' as cutoff
      `);
        if (!stamped || !Number.isFinite(Date.parse(stamped.cutoff)))
          throw new Error("sandbox warm billing stop cutoff was not saved");
        return new Date(stamped.cutoff);
      }),
  );
}
