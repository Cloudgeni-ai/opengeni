import type { SandboxFleetLimits } from "@opengeni/config";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withAccountRls, withRlsContext } from "../database";
import {
  type SandboxFleetPressure,
  type SandboxUnpaidFleetCounts,
  lockSandboxUnpaidFleet,
  readSandboxFleetPressure,
  readSandboxUnpaidFleet,
  readSandboxUnpaidFleetBoxSecondsToday,
  sandboxUnpaidFleetAvailable,
} from "../sandbox-fleet-limits";
import {
  type SandboxComputeStanding,
  type SandboxComputeStandingFallback,
  reportSandboxComputeStandingFallback,
} from "./compute-standing";
import { SandboxOrganizationBoxLimitError } from "./lease-errors";
import type { AcquireLeaseAdmissionInput } from "./lease-types";

/**
 * Serialize sandbox-limit counts for one organization. Taken last in an
 * admission, after the lease's own locks; its holder then waits only for its
 * own lease row, so no admission can wait on a lock this one holds.
 */
export async function enforceSandboxFleetLimits(
  tx: Database,
  input: {
    fleet: SandboxFleetAdmission;
    leaseId: string;
    workspaceId: string;
    sandboxGroupId: string;
    onFallback: SandboxComputeStandingFallback | undefined;
  },
): Promise<void> {
  const { fleet, workspaceId, sandboxGroupId } = input;
  const refuse = (reason: "fleet_busy" | "fleet_daily_budget", limit: number): never => {
    throw new SandboxOrganizationBoxLimitError(workspaceId, sandboxGroupId, limit, reason);
  };
  const dailyBudget = fleet.limits.unpaidBoxSecondsPerDay;
  if (dailyBudget !== undefined) {
    if (fleet.boxSecondsFailed) refuse("fleet_busy", 0);
    if (fleet.boxSecondsToday !== null && fleet.boxSecondsToday >= dailyBudget) {
      refuse("fleet_daily_budget", dailyBudget);
    }
  }
  if (fleet.limits.pressureEngageWarmBoxes !== undefined && fleet.pressure.failed) {
    refuse("fleet_busy", 0);
  }
  const pressureCap =
    fleet.pressure.engaged && fleet.limits.pressureUnpaidRunningBoxes !== undefined
      ? fleet.limits.pressureUnpaidRunningBoxes
      : undefined;
  const caps = [fleet.limits.unpaidRunningBoxes, pressureCap].filter(
    (cap): cap is number => cap !== undefined,
  );
  if (caps.length === 0) return;
  const cap = Math.min(...caps);
  // Under pressure with no new unpaid box allowed, nothing needs counting.
  if (cap === 0) refuse("fleet_busy", 0);
  let counts: SandboxUnpaidFleetCounts | null;
  try {
    // Not granted yet (1486 withholds it): the running cap waits for its
    // grant, and no admission takes the fleet lock for nothing.
    if (!(await sandboxUnpaidFleetAvailable(tx))) return;
    await lockSandboxUnpaidFleet(tx);
    counts = await readSandboxUnpaidFleet(tx, {
      excludeLeaseId: input.leaseId,
      withBoxSeconds: false,
    });
  } catch (error) {
    reportSandboxComputeStandingFallback(input.onFallback, error, "fleet");
    return refuse("fleet_busy", cap);
  }
  if (counts === null) return;
  if (counts.runningBoxes >= cap) refuse("fleet_busy", cap);
}

export async function lockOrganizationSandboxLimit(tx: Database, accountId: string): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(
      ${`sandbox-organization-box-limit:${accountId}`}, 0
    ))`,
  );
}

/** What the fleet limits need for one admission of an unpaid organization,
 * read before the admission transaction. */
export type SandboxFleetAdmission = {
  limits: SandboxFleetLimits;
  pressure: SandboxFleetPressure;
  /** Today's unpaid box time; null when not readable yet (definer withheld). */
  boxSecondsToday: number | null;
  /** The box-time read failed: fail closed for this unpaid organization. */
  boxSecondsFailed: boolean;
  /** The organization is younger than `youngOrganizationAgeMs`. */
  young: boolean;
  /** When a young organization stops being young (its first-day bounds lift). */
  youngUntil: Date | null;
  /** A young organization's metered box seconds since it was created; null
   * when unbounded or unreadable (fails open, like its other own bounds). */
  youngBoxSeconds: number | null;
  /** A young organization that never started a turn (read only for a holder
   * other than a turn; false when unread or unreadable, failing open). */
  turnless: boolean;
};

export function sandboxYoungBoxTimeSpent(fleet: SandboxFleetAdmission | null): boolean {
  return (
    fleet !== null &&
    fleet.young &&
    fleet.limits.youngOrganizationBoxSeconds !== undefined &&
    fleet.youngBoxSeconds !== null &&
    fleet.youngBoxSeconds >= fleet.limits.youngOrganizationBoxSeconds
  );
}

/** Whether a young organization is past the box time it gets before its
 * first turn (`youngTurnlessBoxSeconds`). */
export function sandboxYoungTurnlessTimeSpent(fleet: SandboxFleetAdmission | null): boolean {
  return (
    fleet !== null &&
    fleet.young &&
    fleet.turnless &&
    fleet.limits.youngTurnlessBoxSeconds !== undefined &&
    fleet.youngBoxSeconds !== null &&
    fleet.youngBoxSeconds >= fleet.limits.youngTurnlessBoxSeconds
  );
}

/**
 * Whether any turn was ever created in the organization (any workspace,
 * shared or personal; the first 50 workspaces). Meant for young
 * organizations, which have a few workspaces and turns.
 */
export async function organizationHasAnyTurn(db: Database, accountId: string): Promise<boolean> {
  // A turn once created stays created: remember the organizations that have
  // one, so frequent holders (terminal input, viewer heartbeats) read once.
  if (ORGANIZATIONS_WITH_A_TURN.has(accountId)) return true;
  const workspaces = await withRlsContext(
    db,
    { accountId, workspaceId: null },
    async (scopedDb) =>
      await rawRows<{ id: string }>(
        scopedDb,
        sql`select id from workspaces where account_id = ${accountId}::uuid
          order by created_at limit 50`,
      ),
  );
  for (const { id: workspaceId } of workspaces) {
    const [row] = await withRlsContext(
      db,
      { accountId, workspaceId },
      async (scopedDb) =>
        await rawRows<{ any_turn: boolean }>(
          scopedDb,
          sql`select exists (select 1 from session_turns
            where workspace_id = ${workspaceId}::uuid limit 1) as any_turn`,
        ),
    );
    if (row?.any_turn) {
      if (ORGANIZATIONS_WITH_A_TURN.size >= 10_000) ORGANIZATIONS_WITH_A_TURN.clear();
      ORGANIZATIONS_WITH_A_TURN.add(accountId);
      return true;
    }
  }
  return false;
}

const ORGANIZATIONS_WITH_A_TURN = new Set<string>();

/** Metered box seconds of one organization since `since`. */
export async function organizationBoxSecondsSince(
  db: Database,
  accountId: string,
  since: Date,
): Promise<number> {
  return await withAccountRls(db, accountId, async (tx) => {
    const [row] = await rawRows<{ seconds: string | number | null }>(
      tx,
      sql`select coalesce(sum(quantity), 0)::bigint as seconds
        from usage_events
        where account_id = ${accountId}::uuid
          and event_type = 'sandbox.warm_seconds'
          and occurred_at >= ${since.toISOString()}::timestamptz`,
    );
    return Number(row?.seconds ?? 0);
  });
}

/** An unpaid organization (unpaid tier, no paid history) the fleet limits
 * apply to; paid, Enterprise and host-provisioned organizations never are. */
export function sandboxFleetBounded(standing: SandboxComputeStanding | null): boolean {
  return standing !== null && standing.bounded;
}

export async function readSandboxFleetAdmission(
  db: Database,
  input: AcquireLeaseAdmissionInput,
  standing: SandboxComputeStanding | null,
): Promise<SandboxFleetAdmission | null> {
  const limits = input.sandboxFleetLimits;
  if (!limits || input.backend === "selfhosted" || !sandboxFleetBounded(standing)) return null;
  const report = (error: unknown) =>
    reportSandboxComputeStandingFallback(input.onComputeStandingFallback, error, "fleet");
  const pressure = await readSandboxFleetPressure(db, limits, { onReadFailure: report });
  let boxSecondsToday: number | null = null;
  let boxSecondsFailed = false;
  if (limits.unpaidBoxSecondsPerDay !== undefined) {
    try {
      boxSecondsToday = await readSandboxUnpaidFleetBoxSecondsToday(db);
    } catch (error) {
      report(error);
      boxSecondsFailed = true;
    }
  }
  const createdAt = standing?.organizationCreatedAt ?? null;
  const young =
    limits.youngOrganizationAgeMs !== undefined &&
    createdAt !== null &&
    Date.now() - createdAt.getTime() < limits.youngOrganizationAgeMs;
  let youngBoxSeconds: number | null = null;
  const turnlessBounded = limits.youngTurnlessBoxSeconds !== undefined && input.kind !== "turn";
  if (
    young &&
    createdAt !== null &&
    (limits.youngOrganizationBoxSeconds !== undefined || turnlessBounded)
  ) {
    try {
      youngBoxSeconds = await organizationBoxSecondsSince(db, input.accountId, createdAt);
    } catch (error) {
      reportSandboxComputeStandingFallback(input.onComputeStandingFallback, error, "organization");
    }
  }
  // Only once its turnless box time is used: a turn ever started in the
  // organization lifts the bound for good. A failed read fails open.
  let turnless = false;
  if (
    young &&
    turnlessBounded &&
    youngBoxSeconds !== null &&
    youngBoxSeconds >= limits.youngTurnlessBoxSeconds!
  ) {
    try {
      turnless = !(await organizationHasAnyTurn(db, input.accountId));
    } catch (error) {
      reportSandboxComputeStandingFallback(input.onComputeStandingFallback, error, "organization");
    }
  }
  const youngUntil =
    young && createdAt !== null && limits.youngOrganizationAgeMs !== undefined
      ? new Date(createdAt.getTime() + limits.youngOrganizationAgeMs)
      : null;
  return {
    limits,
    pressure,
    boxSecondsToday,
    boxSecondsFailed,
    young,
    youngUntil,
    youngBoxSeconds,
    turnless,
  };
}
