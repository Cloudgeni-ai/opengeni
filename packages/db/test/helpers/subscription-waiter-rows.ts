/** Direct writes and reads of the capacity waiter and operation lease tables, for tests of their fences and wakes. */
import { sql } from "drizzle-orm";
import { type ProviderId } from "@opengeni/subscriptions";
import { rawRows, type Database } from "../../src/database";
import type { SubscriptionOperationLeaseIdentity } from "../../src/subscription-core-repository";

function assertPositiveGeneration(generation: number): void {
  if (!Number.isSafeInteger(generation) || generation <= 0)
    throw new Error("Subscription generation must be a positive safe integer");
}

function operationLeaseWhere(input: SubscriptionOperationLeaseIdentity) {
  return sql`account_id = ${input.accountId}::uuid
    and workspace_id = ${input.workspaceId}::uuid
    and operation_id = ${input.operationId}::uuid
    and attempt_id = ${input.attemptId}::uuid
    and operation_kind = ${input.operationKind}
    and session_id is not distinct from ${input.sessionId ?? null}::uuid
    and turn_id is not distinct from ${input.turnId ?? null}::uuid
    and provider = ${input.provider}
    and connection_id = ${input.connectionId}::uuid
    and holder_id = ${input.holderId}
    and generation = ${input.generation}`;
}

/** Pre-dispatch fence; the caller must separately recheck current eligibility. */
export async function assertSubscriptionOperationLeaseCurrent(
  db: Database,
  input: SubscriptionOperationLeaseIdentity,
): Promise<boolean> {
  const [row] = await rawRows<{ current: boolean }>(
    db,
    sql`select exists (
      select 1 from subscription_operation_leases
      where ${operationLeaseWhere(input)} and leased_until > clock_timestamp()
    ) as current`,
  );
  return row?.current ?? false;
}

export type SubscriptionCapacityWaiter = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  waiterId: string;
  provider: ProviderId;
  waitReason: string;
  policyHash?: string | null;
  resetKind?: string | null;
  refreshAttempt?: number;
  resumedUpdateId?: string | null;
  earliestResetAt?: Date | null;
  generation: number;
  wakeRevision: number;
  observedWakeRevision: number;
  nextCheckAt?: Date | null;
  blockedTurnGeneration?: number | null;
};

/** Upsert is monotonic: stale generations cannot replace the current waiter. */
export async function upsertSubscriptionCapacityWaiter(
  db: Database,
  input: SubscriptionCapacityWaiter,
): Promise<SubscriptionCapacityWaiter | null> {
  assertPositiveGeneration(input.generation);
  if (!Number.isSafeInteger(input.wakeRevision) || input.wakeRevision < 1)
    throw new Error("Subscription waiter wake revision must be a positive safe integer");
  if (
    !Number.isSafeInteger(input.observedWakeRevision) ||
    input.observedWakeRevision < 0 ||
    input.observedWakeRevision > input.wakeRevision
  ) {
    throw new Error("Subscription waiter observed revision must be between zero and wake revision");
  }
  const [row] = await rawRows<{
    waiter_id: string;
    provider: ProviderId;
    wait_reason: string;
    policy_hash: string | null;
    reset_kind: string | null;
    refresh_attempt: number | string;
    resumed_update_id: string | null;
    earliest_reset_at: Date | string | null;
    generation: number | string;
    wake_revision: number | string;
    observed_wake_revision: number | string;
    next_check_at: Date | string | null;
    blocked_turn_generation: number | string | null;
  }>(
    db,
    sql`insert into subscription_capacity_waiters (
      account_id, workspace_id, session_id, turn_id, waiter_id, provider, wait_reason,
      policy_hash, reset_kind, refresh_attempt, resumed_update_id, earliest_reset_at,
      generation, wake_revision, observed_wake_revision, next_check_at,
      blocked_turn_generation, updated_at
    ) values (
      ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.sessionId}::uuid,
      ${input.turnId}::uuid, ${input.waiterId}::uuid, ${input.provider}, ${input.waitReason},
      ${input.policyHash ?? null}, ${input.resetKind ?? null}, ${input.refreshAttempt ?? 0},
      ${input.resumedUpdateId ?? null}::uuid, ${input.earliestResetAt?.toISOString() ?? null}::timestamptz,
      ${input.generation}, ${input.wakeRevision}, ${input.observedWakeRevision},
      ${input.nextCheckAt?.toISOString() ?? null}::timestamptz, ${input.blockedTurnGeneration ?? null},
      clock_timestamp()
    )
    on conflict (workspace_id, session_id) do update
      set turn_id = excluded.turn_id,
          provider = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.provider ELSE subscription_capacity_waiters.provider END,
          wait_reason = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.wait_reason ELSE subscription_capacity_waiters.wait_reason END,
          policy_hash = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.policy_hash ELSE subscription_capacity_waiters.policy_hash END,
          reset_kind = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.reset_kind ELSE subscription_capacity_waiters.reset_kind END,
          refresh_attempt = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.refresh_attempt ELSE subscription_capacity_waiters.refresh_attempt END,
          resumed_update_id = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.resumed_update_id ELSE subscription_capacity_waiters.resumed_update_id END,
          earliest_reset_at = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.earliest_reset_at ELSE subscription_capacity_waiters.earliest_reset_at END,
          generation = greatest(subscription_capacity_waiters.generation, excluded.generation),
          wake_revision = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              THEN excluded.wake_revision
            ELSE greatest(subscription_capacity_waiters.wake_revision, excluded.wake_revision) END,
          observed_wake_revision = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              THEN excluded.observed_wake_revision
            ELSE greatest(subscription_capacity_waiters.observed_wake_revision, excluded.observed_wake_revision) END,
          next_check_at = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.next_check_at ELSE subscription_capacity_waiters.next_check_at END,
          blocked_turn_generation = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN excluded.blocked_turn_generation ELSE subscription_capacity_waiters.blocked_turn_generation END,
          updated_at = CASE WHEN excluded.generation > subscription_capacity_waiters.generation
              OR excluded.wake_revision > subscription_capacity_waiters.wake_revision
            THEN clock_timestamp() ELSE subscription_capacity_waiters.updated_at END
      where subscription_capacity_waiters.account_id = excluded.account_id
        and (subscription_capacity_waiters.generation < excluded.generation
          or (subscription_capacity_waiters.generation = excluded.generation
            and subscription_capacity_waiters.turn_id = excluded.turn_id))
    returning waiter_id::text as waiter_id, provider, wait_reason, policy_hash, reset_kind,
      refresh_attempt, resumed_update_id::text as resumed_update_id, earliest_reset_at,
      generation, wake_revision, observed_wake_revision, next_check_at, blocked_turn_generation`,
  );
  if (!row) return null;
  return {
    ...input,
    waiterId: row.waiter_id,
    provider: row.provider,
    waitReason: row.wait_reason,
    policyHash: row.policy_hash,
    resetKind: row.reset_kind,
    refreshAttempt: Number(row.refresh_attempt),
    resumedUpdateId: row.resumed_update_id,
    earliestResetAt: row.earliest_reset_at === null ? null : new Date(row.earliest_reset_at),
    generation: Number(row.generation),
    wakeRevision: Number(row.wake_revision),
    observedWakeRevision: Number(row.observed_wake_revision),
    nextCheckAt: row.next_check_at === null ? null : new Date(row.next_check_at),
    blockedTurnGeneration:
      row.blocked_turn_generation === null ? null : Number(row.blocked_turn_generation),
  };
}

/** Bump one exact waiter's revision; workflow signalling remains outbox-owned. */
export async function wakeSubscriptionCapacityWaiter(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    waiterId: string;
    generation: number;
    nextCheckAt?: Date | null;
  },
): Promise<number | null> {
  const [row] = await rawRows<{ wake_revision: number | string }>(
    db,
    sql`with bumped as (
      update subscription_capacity_waiters
      set wake_revision = wake_revision + 1,
          next_check_at = ${input.nextCheckAt?.toISOString() ?? null}::timestamptz,
          updated_at = clock_timestamp()
      where account_id = ${input.accountId}::uuid
        and workspace_id = ${input.workspaceId}::uuid
        and session_id = ${input.sessionId}::uuid
        and waiter_id = ${input.waiterId}::uuid
        and generation = ${input.generation}
      returning account_id, workspace_id, session_id, waiter_id, generation, wake_revision
    )
    insert into subscription_capacity_wake_outbox (
      account_id, workspace_id, session_id, waiter_id, generation, wake_revision
    ) select account_id, workspace_id, session_id, waiter_id, generation, wake_revision from bumped
    on conflict (account_id, waiter_id, generation, wake_revision) do nothing
    returning wake_revision`,
  );
  return row ? Number(row.wake_revision) : null;
}

export type DueSubscriptionCapacityWaiter = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  waiterId: string;
  provider: ProviderId;
  generation: number;
  wakeRevision: number;
  observedWakeRevision: number;
  nextCheckAt: Date | null;
};

/** Lists due or newly-woken waiters inside the caller's authorized workspace scope. */
export async function listDueSubscriptionCapacityWaiters(
  db: Database,
  input: { provider?: ProviderId; limit: number },
): Promise<DueSubscriptionCapacityWaiter[]> {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 500)
    throw new Error("Subscription waiter list limit must be between 1 and 500");
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    session_id: string;
    turn_id: string;
    waiter_id: string;
    provider: ProviderId;
    generation: number | string;
    wake_revision: number | string;
    observed_wake_revision: number | string;
    next_check_at: Date | string | null;
  }>(
    db,
    sql`select account_id::text as account_id, workspace_id::text as workspace_id,
      session_id::text as session_id, turn_id::text as turn_id, waiter_id::text as waiter_id,
      provider, generation, wake_revision, observed_wake_revision, next_check_at
    from subscription_capacity_waiters
    where (${input.provider ?? null}::text is null or provider = ${input.provider ?? null})
      and (wake_revision > observed_wake_revision
        or (next_check_at is not null and next_check_at <= clock_timestamp()))
    order by coalesce(next_check_at, updated_at), account_id, waiter_id
    limit ${input.limit}`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    waiterId: row.waiter_id,
    provider: row.provider,
    generation: Number(row.generation),
    wakeRevision: Number(row.wake_revision),
    observedWakeRevision: Number(row.observed_wake_revision),
    nextCheckAt: row.next_check_at === null ? null : new Date(row.next_check_at),
  }));
}

/** Acknowledges only the revision actually observed by the workflow. */
export async function observeSubscriptionCapacityWaiterWake(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    waiterId: string;
    generation: number;
    wakeRevision: number;
  },
): Promise<boolean> {
  const rows = await rawRows<{ waiter_id: string }>(
    db,
    sql`update subscription_capacity_waiters
      set observed_wake_revision = ${input.wakeRevision}, updated_at = clock_timestamp()
      where account_id = ${input.accountId}::uuid
        and workspace_id = ${input.workspaceId}::uuid
        and session_id = ${input.sessionId}::uuid
        and waiter_id = ${input.waiterId}::uuid
        and generation = ${input.generation}
        and wake_revision = ${input.wakeRevision}
        and observed_wake_revision <= ${input.wakeRevision}
      returning waiter_id::text as waiter_id`,
  );
  return rows.length === 1;
}
