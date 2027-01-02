import { type SessionEvent, SessionNotificationPostedPayload } from "@opengeni/contracts";
import type { SubscriptionWaitAccount } from "@opengeni/contracts/subscription-capacity-wait";
import { and, eq, isNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  CAPACITY_RELEASE_LINE,
  SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY,
  capacityReleaseAdmission,
  capacityReleaseLineRead,
  subscriptionCapacityReleaseFromMetadata,
} from "../capacity-release-line";
import {
  CAPACITY_WAIT_NOTICE_KEY,
  CAPACITY_WAIT_PARENT_NOTICE_KEY,
  capacityWaitAgentNoticeNeedsRestating,
  capacityWaitAttention,
  capacityWaitNoticeMarker,
  capacityWaitNoticeWithdrawal,
  capacityWaitNotificationPayload,
  capacityWaitParentExplanation,
  capacityWaitPersonNoticeNeedsRestating,
  capacityWaitToldReset,
  readCapacityWaitNotice,
  subscriptionCapacityWaitHasOwnExplanation,
  subscriptionCapacityWaitNeedsAction,
  subscriptionCapacityWaitReasonText,
  withoutCapacityWaitNotice,
} from "../capacity-wait-attention";
import { childWaitingCapacityDedupeKey } from "../child-lifecycle-notices";
import {
  CODEX_CAPACITY_RECOVERY_KEY,
  codexFalseResumptionBackoffMs,
  readCodexCapacityRecovery,
} from "../codex-capacity-recovery";
import {
  type Database,
  type SessionActivityDatabase,
  rawRows,
  retrySessionActivityRls,
  withRlsContext,
  withSessionActivityRlsContext,
  withSessionActivitySavepoint,
  withWorkspaceRls,
} from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { runnableQueuedTurnExists } from "../machine-owner-wait";
import { type SequencedSessionRow, lockSessionEventWriteRows } from "../session-control/write-lock";
import { closeSessionTurnAttemptInTransaction } from "../session-control/attempts";
import {
  attemptHasPendingInterruption,
  evaluateSessionControl,
  sessionHasOwnOpenInterruption,
} from "../session-control/effective-control";
import { withBoundSessionEventPayloads } from "../session-event-write-bounds";
import { closePendingSessionToolCallsInTransaction } from "../session-tool-call-settlement";
import {
  enqueueChildWaitingCapacityOutboxTx,
  lockChildLifecycleOutboxWriteRowsTx,
} from "../sessions/child-outbox";
import { mapEvent } from "../sessions/event-rows";
import type { SessionEventInsertWithPayload } from "../sessions/row-types";
import { metadataWithoutTurnDispatchAttempt } from "../sessions/turn-metadata";
import { enqueueSessionWorkflowWakeInTransaction } from "../sessions/workflow-wakes";
import { SUBSCRIPTION_CORE_CODEX_PROVIDER } from "../subscription-core-codex-provider";
import { capacityWaitCandidateProviders } from "../subscription-core/waiter-candidates";
import {
  type SubscriptionCoreWakeScope,
  wakeSubscriptionCoreCapacityWaiters,
} from "../subscription-core/waiters";
import { withPoolWakeServiceScopeInTransaction } from "../subscription-session-access";
import {
  type CapacityWaiterProvider,
  SUBSCRIPTION_CORE_WAIT_VOCABULARY,
  type SubscriptionCoreCodexCapacityWait,
  type SubscriptionCoreWaiterProvider,
  subscriptionCoreWaitVocabulary,
} from "./capacity-wait-vocabulary";

// ---------------------------------------------------------------------------
// Durable zero-capacity wait / wake state machine.
// ---------------------------------------------------------------------------

export type CodexCapacityWaitStatus = "waiting" | "resumed" | "superseded";

export type CodexCapacityResetKind = "authoritative" | "bounded_refresh" | "mutation_only";

export type CodexCapacityWait = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  goalId: string | null;
  blockedTurnId: string;
  blockedTurnGeneration: number;
  workflowId: string;
  generation: number;
  status: CodexCapacityWaitStatus;
  goalVersion: number | null;
  policyHash: string | null;
  earliestResetAt: Date | null;
  nextCheckAt: Date;
  resetKind: CodexCapacityResetKind;
  refreshAttempt: number;
  wakeRevision: number;
  observedWakeRevision: number;
  lastWakeReason: string;
  resumedUpdateId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type ReconcileCodexCapacityWaitResult =
  | { action: "waiting"; waiter: CodexCapacityWait; events: SessionEvent[] }
  | {
      action: "resumed";
      waiter: CodexCapacityWait;
      events: SessionEvent[];
    }
  | { action: "paused"; waiter: CodexCapacityWait; events: SessionEvent[] }
  | { action: "superseded"; waiter: CodexCapacityWait; events: SessionEvent[] }
  | {
      action: "stale";
      waiter: CodexCapacityWait | null;
      events: SessionEvent[];
    };

export const CODEX_CAPACITY_REFRESH_MIN_MS = 60_000;

export const CODEX_CAPACITY_REFRESH_MAX_MS = 15 * 60_000;

/**
 * Unknown/stale reset data uses bounded control-plane refresh backoff. This is
 * never a model turn and never consumes an entitlement. The value is pure so
 * crash/timer tests can pin the exact progression.
 */
export function codexCapacityRefreshBackoffMs(attempt: number): number {
  const safeAttempt = Number.isInteger(attempt) && attempt > 0 ? attempt : 0;
  return Math.min(CODEX_CAPACITY_REFRESH_MIN_MS * 2 ** safeAttempt, CODEX_CAPACITY_REFRESH_MAX_MS);
}

type SubscriptionCoreCodexWaiterRow = {
  waiter_id: string;
  provider: string;
  candidate_providers: string[] | null;
  account_id: string;
  workspace_id: string;
  session_id: string;
  turn_id: string;
  blocked_turn_generation: number | string | null;
  generation: number | string;
  wake_revision: number | string;
  observed_wake_revision: number | string;
  wait_reason: string;
  reset_kind: string | null;
  refresh_attempt: number | string;
  earliest_reset_at: Date | string | null;
  next_check_at: Date | string | null;
  goal_id: string | null;
  goal_version: number | string | null;
  last_wake_reason: string | null;
  updated_at: Date | string;
  blocked_turn_live?: boolean | null;
  holds_release_ticket?: boolean | null;
};

const SUBSCRIPTION_CORE_CODEX_WAITER_COLUMNS = sql.raw(`waiter_id::text as waiter_id,
  provider, candidate_providers, account_id::text as account_id, workspace_id::text as workspace_id,
  session_id::text as session_id, turn_id::text as turn_id, blocked_turn_generation,
  generation, wake_revision, observed_wake_revision, wait_reason, reset_kind,
  refresh_attempt, earliest_reset_at, next_check_at, goal_id::text as goal_id,
  goal_version, last_wake_reason, updated_at`);

/**
 * The providers whose turns park on the core waiter: exactly those with a
 * wait vocabulary. A row of any other provider is never read as a session's
 * core wait (the provider-neutral readers filter on this list) and fails
 * closed if it is ever mapped.
 */
const SUBSCRIPTION_CORE_WAITER_PROVIDERS = Object.keys(
  SUBSCRIPTION_CORE_WAIT_VOCABULARY,
) as CapacityWaiterProvider[];

function subscriptionCoreWaiterProvider(provider: string): CapacityWaiterProvider {
  if (!(SUBSCRIPTION_CORE_WAITER_PROVIDERS as string[]).includes(provider))
    throw new Error("Core capacity waiter has an unsupported provider");
  return provider as CapacityWaiterProvider;
}

function mapSubscriptionCoreCodexWaiter(
  row: SubscriptionCoreCodexWaiterRow,
): SubscriptionCoreCodexCapacityWait {
  return {
    waiterId: row.waiter_id,
    provider: subscriptionCoreWaiterProvider(row.provider),
    candidateProviders: row.candidate_providers,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    blockedTurnId: row.turn_id,
    blockedTurnGeneration:
      row.blocked_turn_generation === null ? null : Number(row.blocked_turn_generation),
    generation: Number(row.generation),
    wakeRevision: Number(row.wake_revision),
    observedWakeRevision: Number(row.observed_wake_revision),
    waitReason: row.wait_reason,
    resetKind: row.reset_kind,
    refreshAttempt: Number(row.refresh_attempt),
    earliestResetAt: row.earliest_reset_at === null ? null : new Date(row.earliest_reset_at),
    nextCheckAt: new Date(row.next_check_at ?? row.updated_at),
    goalId: row.goal_id,
    goalVersion: row.goal_version === null ? null : Number(row.goal_version),
    lastWakeReason: row.last_wake_reason,
    ...(row.blocked_turn_live === undefined || row.blocked_turn_live === null
      ? {}
      : { blockedTurnLive: row.blocked_turn_live }),
    ...(row.holds_release_ticket === undefined ? {} : { updatedAt: new Date(row.updated_at) }),
    ...(row.holds_release_ticket === undefined || row.holds_release_ticket === null
      ? {}
      : { blockedTurnHoldsReleaseTicket: row.holds_release_ticket }),
  };
}

/**
 * The workflow reference for a core waiter, in the legacy Codex shape. An
 * unobserved wake revision (a capacity change whose signal may have been
 * lost, or that landed across continue-as-new) becomes an immediate check,
 * and so does a row that no longer belongs to the session's active waiting
 * turn: the reconcile then supersedes and deletes it instead of the workflow
 * sleeping on it until its next check.
 */
export function subscriptionCoreCodexCapacityWaitRef(wait: SubscriptionCoreCodexCapacityWait): {
  /** Absent for Codex (the legacy peek's "absent means Codex"); every other provider names itself. */
  provider?: Exclude<CapacityWaiterProvider, "codex">;
  waiterId: string;
  generation: number;
  nextCheckAt: string;
  wakeRevision: number;
} {
  return {
    ...(wait.provider !== "codex" ? { provider: wait.provider } : {}),
    waiterId: wait.waiterId,
    generation: wait.generation,
    nextCheckAt:
      wait.wakeRevision > wait.observedWakeRevision || wait.blockedTurnLive === false
        ? new Date(0).toISOString()
        : wait.nextCheckAt.toISOString(),
    wakeRevision: wait.wakeRevision,
  };
}

/** The workflow reference of any provider's core waiter (Codex's carries no `provider`). */
export const subscriptionCoreCapacityWaitRef = subscriptionCoreCodexCapacityWaitRef;

/**
 * The session's core waiter (one per session, whatever its provider), or
 * only `provider`'s when given. A waiter id looks the exact row up.
 */
export async function readSubscriptionCoreWaiterInTransaction(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    waiterId?: string;
    forUpdate?: boolean;
    provider?: CapacityWaiterProvider;
    /** Also whether the blocked turn holds a release-line ticket (the waiter's own check). */
    releaseStanding?: boolean;
  },
): Promise<SubscriptionCoreCodexCapacityWait | null> {
  const [row] = await rawRows<SubscriptionCoreCodexWaiterRow>(
    tx,
    sql`select ${SUBSCRIPTION_CORE_CODEX_WAITER_COLUMNS},
        exists (
          select 1 from sessions s
          join session_turns t on t.workspace_id = s.workspace_id and t.id = s.active_turn_id
          where s.workspace_id = w.workspace_id and s.id = w.session_id
            and s.active_turn_id = w.turn_id and s.status = 'waiting_capacity'
            and t.status = 'waiting_capacity'
        ) as blocked_turn_live
        ${
          input.releaseStanding
            ? sql`, (
          select coalesce(
            t.metadata -> ${SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY}::text -> 'executionGeneration'
              = to_jsonb(w.blocked_turn_generation),
            false
          )
          from session_turns t
          where t.workspace_id = w.workspace_id and t.id = w.turn_id
        ) as holds_release_ticket`
            : sql``
        }
      from subscription_capacity_waiters w
      where workspace_id = ${input.workspaceId}::uuid and session_id = ${input.sessionId}::uuid
        ${
          input.provider
            ? sql`and provider = ${input.provider}`
            : sql`and provider = any(${`{${SUBSCRIPTION_CORE_WAITER_PROVIDERS.join(",")}}`}::text[])`
        }
        ${input.waiterId ? sql`and waiter_id = ${input.waiterId}::uuid` : sql``}
      ${input.forUpdate ? sql`for update` : sql``}`,
  );
  return row ? mapSubscriptionCoreCodexWaiter(row) : null;
}

/** Same lookup by the exact waiter id a workflow history recorded. */
export async function getSubscriptionCoreCodexCapacityWaitById(
  db: Database,
  input: { workspaceId: string; sessionId: string; waiterId: string },
): Promise<SubscriptionCoreCodexCapacityWait | null> {
  return await withWorkspaceRls(db, input.workspaceId, (scopedDb) =>
    readSubscriptionCoreWaiterInTransaction(scopedDb, {
      ...input,
      provider: "codex",
      releaseStanding: true,
    }),
  );
}

/** The session's core waiter of any provider (the provider-neutral workflow peek). */
export async function getSubscriptionCoreCapacityWaitForSession(
  db: Database,
  workspaceId: string,
  sessionId: string,
): Promise<SubscriptionCoreCodexCapacityWait | null> {
  return await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    readSubscriptionCoreWaiterInTransaction(scopedDb, { workspaceId, sessionId }),
  );
}

/**
 * A core waiter of any provider by the exact id a workflow history recorded.
 * The reconcile looks a waiter up by id and generation whatever `provider`
 * the history carries: a SuperGrok waiter the cutover moved to the core keeps
 * its id and generation.
 */
export async function getSubscriptionCoreCapacityWaitById(
  db: Database,
  input: { workspaceId: string; sessionId: string; waiterId: string },
): Promise<SubscriptionCoreCodexCapacityWait | null> {
  return await withWorkspaceRls(db, input.workspaceId, (scopedDb) =>
    readSubscriptionCoreWaiterInTransaction(scopedDb, { ...input, releaseStanding: true }),
  );
}

/**
 * When a core waiter checks again: at the earliest known reset when there is
 * one (authoritative), else at a quarantine's end when sooner than the bounded
 * control-plane backoff (no provider call is made at a check, only placement).
 * For a provider whose usage read can end an exhaustion early
 * (`rechecksBeforeReset`), a future reset only caps the bounded backoff
 * (`bounded_refresh`): its waiter's reconcile re-reads usage first, so it
 * never sleeps until the end of a credit period after credits are back.
 */
export function subscriptionCoreCodexNextCheckAt(input: {
  earliestResetAt: Date | null;
  healthRetryAt: Date | null;
  refreshAttempt: number;
  now: Date;
  rechecksBeforeReset?: boolean;
  /** Also refresh an empty candidate set after settings/pool/cutover changes. */
  failoverAware?: boolean;
}): { nextCheckAt: Date; resetKind: CodexCapacityResetKind } {
  const { now } = input;
  const retryAt = input.healthRetryAt?.getTime();
  const futureRetryAt = retryAt !== undefined && retryAt > now.getTime() ? retryAt : null;
  if (input.earliestResetAt && input.earliestResetAt.getTime() > now.getTime()) {
    if (input.rechecksBeforeReset === true || input.failoverAware === true) {
      // A quarantine that ends sooner than the bounded check moves it earlier.
      const backoff = now.getTime() + codexCapacityRefreshBackoffMs(input.refreshAttempt);
      const bounded = futureRetryAt !== null ? Math.min(futureRetryAt, backoff) : backoff;
      if (bounded < input.earliestResetAt.getTime()) {
        return { nextCheckAt: new Date(bounded), resetKind: "bounded_refresh" };
      }
    }
    return { nextCheckAt: input.earliestResetAt, resetKind: "authoritative" };
  }
  const backoff = now.getTime() + codexCapacityRefreshBackoffMs(input.refreshAttempt);
  return {
    nextCheckAt: new Date(futureRetryAt !== null ? Math.min(futureRetryAt, backoff) : backoff),
    resetKind: "mutation_only",
  };
}

/** Why a wait was not armed: what the attempt no longer owns, or what moved under it. */
export type CapacityWaitStaleReason =
  | "attempt_mismatch"
  | "session_paused"
  | "attempt_interrupted"
  | "turn_not_running"
  | "goal_changed"
  | "lease_lost";

export type ArmSubscriptionCoreCodexCapacityWaitResult =
  | { action: "waiting"; waiter: SubscriptionCoreCodexCapacityWait; events: SessionEvent[] }
  | { action: "stale"; reason: CapacityWaitStaleReason; events: SessionEvent[] };

/**
 * Atomically close one attempt whose core placement said wait and park the
 * same logical turn on the session's core waiter. Same lock order and
 * boundary as the legacy Codex arm: workspace control -> workspace -> session
 * -> exact turn -> exact attempt -> optional goal -> live core lease (when a
 * reactive failure owns one) -> waiter. The waiting turn/session pointers,
 * durable events, exact lease release and waiter generation commit together.
 */
export async function armSubscriptionCoreCodexCapacityWait(
  db: Database,
  input: ArmSubscriptionCoreCapacityWaitInput,
): Promise<ArmSubscriptionCoreCodexCapacityWaitResult> {
  return await armSubscriptionCoreCapacityWait(db, "codex", input);
}

export type ArmSubscriptionCoreCapacityWaitInput = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  goalId?: string | null;
  goalVersion?: number | null;
  waitReason: string;
  waitAccount?: SubscriptionWaitAccount;
  earliestResetAt: Date | null;
  healthRetryAt?: Date | null;
  /** From a fresh failover-aware accepted-turn evaluation; never caller authority.
   * Supply [] when that evaluation currently has no alternative providers.
   * Omission preserves the legacy home-only path until worker integration.
   */
  candidateProviders?: readonly string[];
  failurePayload: Record<string, unknown>;
  /** The live core lease a reactive refusal still holds; released atomically. */
  leaseFence?: { connectionId: string; holderId: string; generation: number };
  now?: Date;
};

/**
 * The provider-neutral arm: `provider` names the core lease and the waiter
 * row, and selects its session-event vocabulary.
 */
export async function armSubscriptionCoreCapacityWait(
  db: Database,
  provider: CapacityWaiterProvider,
  input: ArmSubscriptionCoreCapacityWaitInput,
): Promise<ArmSubscriptionCoreCodexCapacityWaitResult> {
  const vocabulary = subscriptionCoreWaitVocabulary(provider);
  const candidateProviders = capacityWaitCandidateProviders(input.candidateProviders);
  const label = vocabulary.label;
  const now = input.now ?? new Date();
  const goalId = input.goalId ?? null;
  const goalVersion = input.goalVersion ?? null;
  if (
    (goalId === null) !== (goalVersion === null) ||
    (goalVersion !== null && (!Number.isSafeInteger(goalVersion) || goalVersion < 1))
  ) {
    throw new Error(
      `Core ${label} capacity goal fence must be absent or contain a positive version`,
    );
  }
  if (!/^[a-z][a-z0-9_]{0,127}$/.test(input.waitReason)) {
    throw new Error(`Core ${label} wait reason must be a bounded identifier`);
  }
  return await retrySessionActivityRls(
    db,
    input.workspaceId,
    {
      stage:
        provider === "codex"
          ? "session_lifecycle_outbox.arm_subscription_core_codex_capacity_wait"
          : "session_lifecycle_outbox.arm_subscription_core_capacity_wait",
      eventTypes: [
        vocabulary.waitingEventType,
        "turn.failed",
        "session.status.changed",
        "session.notification.posted",
      ],
      maxAttempts: 3,
    },
    async (scopedDb) =>
      await withSessionActivitySavepoint(scopedDb, async (tx) => {
        const locks = await lockChildLifecycleOutboxWriteRowsTx(tx, input.workspaceId, {
          sessionId: input.sessionId,
          turnId: input.turnId,
          attemptId: input.attemptId,
          parentLock: "identity",
        });
        const session = locks.session;
        const turn = locks.turns[0];
        const attempt = locks.attempts[0];
        const effectiveControl = session
          ? await evaluateSessionControl(tx, input.workspaceId, input.sessionId, {
              workspaceControl: locks.control ?? undefined,
            })
          : null;
        const [goal] = goalId
          ? await tx
              .select()
              .from(schema.sessionGoals)
              .where(
                and(
                  eq(schema.sessionGoals.workspaceId, input.workspaceId),
                  eq(schema.sessionGoals.id, goalId),
                  eq(schema.sessionGoals.sessionId, input.sessionId),
                ),
              )
              .for("update")
              .limit(1)
          : [];
        const leaseRows = input.leaseFence
          ? await rawRows<{ holder_id: string; generation: number | string }>(
              tx,
              sql`select holder_id, generation from subscription_leases
                where account_id = ${input.accountId}::uuid
                  and workspace_id = ${input.workspaceId}::uuid
                  and session_id = ${input.sessionId}::uuid
                  and turn_id = ${input.turnId}::uuid and provider = ${provider}
                  and connection_id = ${input.leaseFence.connectionId}::uuid
                  and leased_until > clock_timestamp()
                for update`,
            )
          : [];
        const existing = await readSubscriptionCoreWaiterInTransaction(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          forUpdate: true,
        });
        const exactRowsMatch =
          session?.accountId === input.accountId &&
          turn?.accountId === input.accountId &&
          turn?.sessionId === input.sessionId &&
          attempt?.accountId === input.accountId &&
          attempt?.sessionId === input.sessionId &&
          attempt?.turnId === input.turnId &&
          attempt?.executionGeneration === turn?.executionGeneration;
        if (!exactRowsMatch)
          return { action: "stale", reason: "attempt_mismatch", events: [] } as const;
        if (
          existing &&
          existing.blockedTurnId === input.turnId &&
          existing.blockedTurnGeneration === turn?.executionGeneration &&
          turn?.status === "waiting_capacity" &&
          session?.status === "waiting_capacity" &&
          session.activeTurnId === input.turnId
        ) {
          return { action: "waiting", waiter: existing, events: [] } as const;
        }
        const lease = leaseRows[0];
        const leaseFenceValid =
          !input.leaseFence ||
          (lease?.holder_id === input.leaseFence.holderId &&
            Number(lease.generation) === input.leaseFence.generation);
        // Only an interruption of this very attempt stops it from waiting. The
        // control's `settlement` covers the whole subtree: a worker that is
        // still stopping must not keep its ancestors from parking.
        const staleReason: CapacityWaitStaleReason | null =
          effectiveControl?.state !== "active"
            ? "session_paused"
            : (await attemptHasPendingInterruption(tx, input))
              ? "attempt_interrupted"
              : session.activeTurnId !== input.turnId ||
                  session.status !== "running" ||
                  turn.status !== "running" ||
                  turn.activeAttemptId !== input.attemptId
                ? "turn_not_running"
                : goalId !== null &&
                    (!goal || goal.status !== "active" || goal.version !== goalVersion)
                  ? "goal_changed"
                  : !leaseFenceValid
                    ? "lease_lost"
                    : null;
        if (staleReason) return { action: "stale", reason: staleReason, events: [] } as const;

        // A resumed attempt that lands straight back on unavailable capacity
        // without completing a model call is a false resumption. It delays
        // the next resume by the persisted backoff; it never ends the turn.
        // The reconcile resumes only when the turn's own placement would run
        // (`refreshBeforeReconcile`), so a false resumption is a race with
        // another turn taking the capacity, and the message is still owed
        // an answer once capacity returns.
        const recovery = readCodexCapacityRecovery(turn.metadata);
        const falseResumption =
          recovery.resumeGeneration !== null &&
          recovery.resumeGeneration <= turn.executionGeneration;
        const falseResumptions = recovery.falseResumptions + (falseResumption ? 1 : 0);
        const retryNotBefore = falseResumption
          ? new Date(now.getTime() + codexFalseResumptionBackoffMs(falseResumptions)).toISOString()
          : recovery.retryNotBefore;
        const recoveryMetadata = {
          ...metadataWithoutTurnDispatchAttempt(turn.metadata),
          [CODEX_CAPACITY_RECOVERY_KEY]: {
            falseResumptions,
            resumeGeneration: null,
            retryNotBefore,
            ...(provider === "api_key" ? { apiKeyRecheck: true } : {}),
          },
        };
        // A long wait is announced once, as it starts: a worker's parent gets
        // child_waiting_capacity, a top-level chat's person an inbox notice.
        const explanation = subscriptionCapacityWaitHasOwnExplanation(input.waitReason)
          ? (subscriptionCapacityWaitReasonText(input.waitReason, label, input.waitAccount) ??
            undefined)
          : undefined;
        // What a worker's parent is told the wait is about; its marker keeps
        // this text so a later check restates only when it changes.
        const parentExplanation = capacityWaitParentExplanation(
          input.waitReason,
          label,
          input.waitAccount,
        );
        const attention = capacityWaitAttention({
          waitReason: input.waitReason,
          earliestResetAt: input.earliestResetAt,
          healthRetryAt: input.healthRetryAt ?? null,
          now,
        });
        const priorPersonNotice =
          provider === "api_key" ? readCapacityWaitNotice(turn.metadata) : null;
        const priorParentNotice =
          provider === "api_key"
            ? readCapacityWaitNotice(turn.metadata, CAPACITY_WAIT_PARENT_NOTICE_KEY)
            : null;
        const personNotice =
          attention && !session.parentSessionId && !priorPersonNotice
            ? SessionNotificationPostedPayload.parse(
                capacityWaitNotificationPayload({
                  turnId: input.turnId,
                  provider,
                  resetsAt: attention.resetsAt,
                  waitReason: input.waitReason,
                  ...(input.waitAccount ? { waitAccount: input.waitAccount } : {}),
                }),
              )
            : null;
        // A worker's turn remembers the reset its parent is told below (set
        // once the waiter exists), so a later check can restate it; a short
        // wait tells the parent nothing.
        const { [CAPACITY_WAIT_PARENT_NOTICE_KEY]: _toldParent, ...unannouncedMetadata } =
          recoveryMetadata as Record<string, unknown>;
        const waitingMetadata = {
          ...unannouncedMetadata,
          ...(personNotice
            ? {
                [CAPACITY_WAIT_NOTICE_KEY]: capacityWaitNoticeMarker(
                  personNotice.key,
                  attention!.resetsAt,
                  explanation,
                  { reason: input.waitReason, resetsAt: attention!.resetsAt },
                ),
              }
            : {}),
        };
        await closeSessionTurnAttemptInTransaction(tx, {
          id: input.attemptId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: turn.executionGeneration,
          outcome: "waiting_capacity",
          closedAt: now,
        });

        const scheduled = subscriptionCoreCodexNextCheckAt({
          earliestResetAt: input.earliestResetAt,
          healthRetryAt: input.healthRetryAt ?? null,
          refreshAttempt: 0,
          now,
          rechecksBeforeReset: vocabulary.recheckBeforeReset,
          failoverAware: candidateProviders !== null,
        });
        const nextCheckAt = new Date(
          Math.max(
            scheduled.nextCheckAt.getTime(),
            retryNotBefore ? Date.parse(retryNotBefore) : 0,
          ),
        );
        // Arming follows a placement evaluation, so this generation has
        // already observed its own initial revision; only a later capacity
        // change creates pending wake work.
        const generation = (existing?.generation ?? 0) + 1;
        const wakeRevision = (existing?.wakeRevision ?? 0) + 1;
        const [row] = await rawRows<SubscriptionCoreCodexWaiterRow>(
          tx,
          sql`insert into subscription_capacity_waiters (
                account_id, workspace_id, session_id, turn_id, provider, candidate_providers, wait_reason,
                policy_hash, reset_kind, refresh_attempt, resumed_update_id, earliest_reset_at,
                generation, wake_revision, observed_wake_revision, next_check_at,
                blocked_turn_generation, goal_id, goal_version, last_wake_reason, updated_at
              ) values (
                ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.sessionId}::uuid,
                ${input.turnId}::uuid, ${provider},
                ${
                  candidateProviders === null
                    ? sql`null`
                    : sql`array[${sql.join(
                        candidateProviders.map((id) => sql`${id}`),
                        sql`, `,
                      )}]::text[]`
                },
                ${input.waitReason}, null,
                ${scheduled.resetKind}, 0, null,
                ${input.earliestResetAt?.toISOString() ?? null}::timestamptz,
                ${generation}, ${wakeRevision}, ${wakeRevision},
                ${nextCheckAt.toISOString()}::timestamptz, ${turn.executionGeneration},
                ${goalId}::uuid, ${goalVersion}, 'capacity_wait_armed',
                ${now.toISOString()}::timestamptz
              )
              on conflict (workspace_id, session_id) do update
                set turn_id = excluded.turn_id, provider = excluded.provider,
                    candidate_providers = excluded.candidate_providers,
                    wait_reason = excluded.wait_reason, policy_hash = null,
                    reset_kind = excluded.reset_kind, refresh_attempt = 0,
                    resumed_update_id = null, earliest_reset_at = excluded.earliest_reset_at,
                    generation = excluded.generation, wake_revision = excluded.wake_revision,
                    observed_wake_revision = excluded.observed_wake_revision,
                    next_check_at = excluded.next_check_at,
                    blocked_turn_generation = excluded.blocked_turn_generation,
                    goal_id = excluded.goal_id, goal_version = excluded.goal_version,
                    last_wake_reason = excluded.last_wake_reason,
                    updated_at = excluded.updated_at
                where subscription_capacity_waiters.account_id = excluded.account_id
              returning ${SUBSCRIPTION_CORE_CODEX_WAITER_COLUMNS}`,
        );
        if (!row) throw new Error(`Core ${label} capacity wait arm returned no waiter row`);
        const waiter = mapSubscriptionCoreCodexWaiter(row);

        let sequence = session.lastSequence;
        const closedTools = await closePendingSessionToolCallsInTransaction(tx, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          reason: vocabulary.closeToolsReason,
          sequence,
          now,
          preserveInterruptionRows: true,
        });
        sequence = closedTools.sequence;
        const inserted = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              [
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: ++sequence,
                  type: vocabulary.waitingEventType,
                  payload: {
                    ...input.failurePayload,
                    ...vocabulary.waitingPayload,
                    ...(explanation
                      ? {
                          error: explanation,
                          waitReason: input.waitReason,
                          actionRequired: subscriptionCapacityWaitNeedsAction(input.waitReason),
                        }
                      : {}),
                    waiterId: waiter.waiterId,
                    generation: waiter.generation,
                    goalId,
                    goalVersion,
                    blockedTurnGeneration: turn.executionGeneration,
                    policyHash: null,
                    resetKind: scheduled.resetKind,
                    earliestResetAt: input.earliestResetAt?.toISOString() ?? null,
                    nextCheckAt: nextCheckAt.toISOString(),
                    falseResumptions,
                  },
                  turnId: input.turnId,
                  turnGeneration: turn.executionGeneration,
                  turnAttemptId: input.attemptId,
                  turnAssociation: "current",
                  occurredAt: now,
                },
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: ++sequence,
                  type: "session.status.changed",
                  payload: {
                    status: "waiting_capacity",
                    reason: vocabulary.statusReason,
                  },
                  turnId: input.turnId,
                  turnGeneration: turn.executionGeneration,
                  turnAttemptId: input.attemptId,
                  turnAssociation: "current",
                  occurredAt: now,
                },
                ...(personNotice
                  ? [
                      {
                        accountId: input.accountId,
                        workspaceId: input.workspaceId,
                        sessionId: input.sessionId,
                        sequence: ++sequence,
                        type: "session.notification.posted",
                        payload: personNotice,
                        turnId: input.turnId,
                        turnGeneration: turn.executionGeneration,
                        turnAttemptId: input.attemptId,
                        turnAssociation: "current" as const,
                        occurredAt: now,
                      },
                    ]
                  : []),
              ],
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        const [waitingTurn] = await tx
          .update(schema.sessionTurns)
          .set({
            status: "waiting_capacity",
            activeAttemptId: null,
            metadata:
              attention && session.parentSessionId
                ? {
                    ...waitingMetadata,
                    [CAPACITY_WAIT_PARENT_NOTICE_KEY]: capacityWaitNoticeMarker(
                      priorParentNotice?.key ??
                        childWaitingCapacityDedupeKey({
                          childSessionId: input.sessionId,
                          waiterId: waiter.waiterId,
                        }),
                      attention.resetsAt,
                      parentExplanation,
                    ),
                  }
                : waitingMetadata,
            version: turn.version + 1,
            finishedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.id, input.turnId),
              eq(schema.sessionTurns.status, "running"),
              eq(schema.sessionTurns.activeAttemptId, input.attemptId),
            ),
          )
          .returning({ id: schema.sessionTurns.id });
        if (!waitingTurn) throw new Error(`Core ${label} capacity blocked turn changed during arm`);
        const [waitingSession] = await tx
          .update(schema.sessions)
          .set({
            status: "waiting_capacity",
            activeTurnId: input.turnId,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
              eq(schema.sessions.status, "running"),
              eq(schema.sessions.activeTurnId, input.turnId),
            ),
          )
          .returning({ id: schema.sessions.id });
        if (!waitingSession) throw new Error(`Core ${label} capacity session changed during arm`);
        if (attention && !priorParentNotice) {
          await enqueueChildWaitingCapacityOutboxTx(tx, input.workspaceId, session, {
            turnId: input.turnId,
            waiterId: waiter.waiterId,
            provider,
            nextCheckAt,
            resetsAt: attention.resetsAt,
            waitReason: input.waitReason,
            ...(parentExplanation ? { explanation: parentExplanation } : {}),
          });
        }
        if (input.leaseFence) {
          await tx.execute(sql`delete from subscription_leases
            where account_id = ${input.accountId}::uuid
              and workspace_id = ${input.workspaceId}::uuid
              and session_id = ${input.sessionId}::uuid
              and turn_id = ${input.turnId}::uuid and provider = ${provider}
              and connection_id = ${input.leaseFence.connectionId}::uuid
              and holder_id = ${input.leaseFence.holderId}
              and generation = ${input.leaseFence.generation}`);
        }
        const events = [...closedTools.events, ...inserted.map(mapEvent)];
        return { action: "waiting", waiter, events } as const;
      }),
  );
}

/** What core placement says about a blocked turn, evaluated before the reconcile transaction. */
export type SubscriptionCoreCodexWaitEvaluation =
  | { kind: "run"; candidateProviders?: readonly string[] }
  | {
      kind: "wait";
      waitReason: string;
      waitAccount?: SubscriptionWaitAccount;
      earliestResetAt: Date | null;
      healthRetryAt: Date | null;
      /** Entire freshly derived candidate set, not a union with stored hints. */
      candidateProviders?: readonly string[];
    }
  /** The accepted turn can no longer use the core under its frozen authority. */
  | { kind: "revoked" }
  /** The cutover is switched off: keep the work parked (maintenance), check later. */
  | { kind: "paused" };

export type ReconcileSubscriptionCoreCodexCapacityWaitResult =
  | { action: "waiting"; waiter: SubscriptionCoreCodexCapacityWait; events: SessionEvent[] }
  | {
      action: "resumed";
      events: SessionEvent[];
      /** When the turn parked: its waiting attempt's close (null if unknown). */
      parkedAt: Date | null;
    }
  | {
      action: "superseded";
      events: SessionEvent[];
      /** Why, when this call ended the wait (deleted its waiter). */
      reason?: string;
      parkedAt?: Date | null;
    }
  | { action: "paused" | "stale"; events: SessionEvent[] };

/**
 * When a parked turn's current capacity wait began: the close of its latest
 * attempt that parked (outcome `waiting_capacity`), as the turn hold
 * summary (1485) reads it. Null when no such attempt is visible.
 */
async function readCapacityWaitParkedAtInTransaction(
  tx: SessionActivityDatabase,
  input: { workspaceId: string; sessionId: string; turnId: string },
): Promise<Date | null> {
  const [row] = await rawRows<{ parked_at: Date | string | null }>(
    tx,
    sql`select max(closed_at) as parked_at from session_turn_attempts
      where workspace_id = ${input.workspaceId}::uuid
        and session_id = ${input.sessionId}::uuid
        and turn_id = ${input.turnId}::uuid
        and outcome = 'waiting_capacity'`,
  );
  return row?.parked_at == null ? null : new Date(row.parked_at);
}

/**
 * Row-lock and settle one core waiter after the caller evaluated placement
 * for its blocked turn (without leasing). Resuming makes the exact blocked
 * turn `recovering` and deletes the waiter; waiting acknowledges only the
 * wake revision the evaluation actually observed, so a capacity change that
 * lands during the evaluation is checked again immediately. Pause leaves the
 * waiter untouched; a changed goal, turn or session supersedes it without
 * inference, as for the legacy Codex waiter.
 */
export async function reconcileSubscriptionCoreCodexCapacityWait(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    waiterId: string;
    generation: number;
    /** The waiter's wake revision when the evaluation started. */
    evaluatedWakeRevision: number;
    evaluation: SubscriptionCoreCodexWaitEvaluation;
    release?: SubscriptionCapacityReleaseTicket;
    now?: Date;
  },
): Promise<ReconcileSubscriptionCoreCodexCapacityWaitResult> {
  return await reconcileSubscriptionCoreCapacityWait(db, { ...input, provider: "codex" });
}

/**
 * A waiter's ticket in its pool's release line (capacity-release-line.ts),
 * taken by the reconcile that found capacity for it: a `run` evaluation
 * resumes the turn only once the line has admitted the ticket.
 */
export type SubscriptionCapacityReleaseTicket = {
  line: string;
  ticket: number;
  admitted: boolean;
  /** When the line admits the ticket (epoch ms); its next check. */
  admitAtMs: number;
};

/**
 * The provider-neutral reconcile: the waiter is looked up by its exact id
 * and generation (of `provider` only, when given) and settles with its own
 * provider's session-event vocabulary.
 */
export async function reconcileSubscriptionCoreCapacityWait(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    waiterId: string;
    generation: number;
    /** The waiter's wake revision when the evaluation started. */
    evaluatedWakeRevision: number;
    evaluation: SubscriptionCoreCodexWaitEvaluation;
    provider?: CapacityWaiterProvider;
    /** Paces a `run` evaluation through the pool's release line. */
    release?: SubscriptionCapacityReleaseTicket;
    now?: Date;
  },
): Promise<ReconcileSubscriptionCoreCodexCapacityWaitResult> {
  const now = input.now ?? new Date();
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await withSessionActivitySavepoint(scopedDb, async (tx) => {
        const prefix = await lockSessionEventWriteRows(tx, {
          workspaceId: input.workspaceId,
          controlLock: "share",
        });
        const waiterRead = await readSubscriptionCoreWaiterInTransaction(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          waiterId: input.waiterId,
          ...(input.provider ? { provider: input.provider } : {}),
        });
        if (!waiterRead || waiterRead.generation !== input.generation) {
          return { action: "stale", events: [] } as const;
        }
        const vocabulary = subscriptionCoreWaitVocabulary(waiterRead.provider);
        // A worker's parent is locked with it, as for every child lifecycle
        // notice: the wait below may restate its reset to the parent.
        const [preview] = await tx
          .select({ parentSessionId: schema.sessions.parentSessionId })
          .from(schema.sessions)
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
            ),
          )
          .limit(1);
        const locks = await lockSessionEventWriteRows(tx, {
          workspaceId: input.workspaceId,
          controlLock: "already_locked",
          workspaceLock: "already_locked",
          sessionIds: [
            input.sessionId,
            ...(preview?.parentSessionId ? [preview.parentSessionId] : []),
          ],
          turnIds: [waiterRead.blockedTurnId],
        });
        const session = locks.sessions.find((row) => row.id === input.sessionId);
        if (session && session.parentSessionId !== (preview?.parentSessionId ?? null)) {
          throw new Error(`Session parent changed while locking: ${input.sessionId}`);
        }
        const blockedTurn = locks.turns[0];
        const effectiveControl = session
          ? await evaluateSessionControl(tx, input.workspaceId, input.sessionId, {
              workspaceControl: prefix.control ?? undefined,
            })
          : null;
        const [goal] = waiterRead.goalId
          ? await tx
              .select()
              .from(schema.sessionGoals)
              .where(
                and(
                  eq(schema.sessionGoals.workspaceId, input.workspaceId),
                  eq(schema.sessionGoals.id, waiterRead.goalId),
                  eq(schema.sessionGoals.sessionId, input.sessionId),
                ),
              )
              .for("update")
              .limit(1)
          : [];
        const waiter = await readSubscriptionCoreWaiterInTransaction(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          waiterId: input.waiterId,
          provider: waiterRead.provider,
          forUpdate: true,
        });
        if (
          !session ||
          !blockedTurn ||
          !waiter ||
          session.accountId !== input.accountId ||
          blockedTurn.accountId !== input.accountId ||
          blockedTurn.sessionId !== input.sessionId ||
          waiter.accountId !== input.accountId ||
          waiter.blockedTurnId !== blockedTurn.id ||
          waiter.generation !== input.generation
        ) {
          return { action: "stale", events: [] } as const;
        }
        // This session's own interruptions only, as in the arm: a descendant
        // that is still stopping neither holds this turn nor costs it its
        // place in the pool's line.
        if (
          effectiveControl?.state !== "active" ||
          (await sessionHasOwnOpenInterruption(tx, input.workspaceId, input.sessionId))
        ) {
          // A paused turn gives up its place in its pool's line: the line
          // moves on while it is paused, and a ticket it kept would let it
          // skip the line, with every other paused holder, when it resumes.
          if (SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY in (blockedTurn.metadata ?? {})) {
            await tx
              .update(schema.sessionTurns)
              .set({
                metadata: Object.fromEntries(
                  Object.entries(blockedTurn.metadata ?? {}).filter(
                    ([key]) => key !== SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY,
                  ),
                ),
                version: blockedTurn.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.id, blockedTurn.id),
                  eq(schema.sessionTurns.status, "waiting_capacity"),
                  isNull(schema.sessionTurns.activeAttemptId),
                ),
              );
          }
          return { action: "paused", events: [] } as const;
        }

        let supersedeReason: string | null = null;
        if (session.status === "cancelled") supersedeReason = "session_cancelled";
        else if (
          waiter.goalId !== null &&
          (!goal || goal.status !== "active" || goal.version !== waiter.goalVersion)
        ) {
          supersedeReason = "goal_changed";
        } else if (session.activeTurnId !== blockedTurn.id) {
          supersedeReason = "active_turn_changed";
        } else if (session.status !== "waiting_capacity") {
          supersedeReason = "session_not_waiting_capacity";
        } else if (
          blockedTurn.status !== "waiting_capacity" ||
          blockedTurn.activeAttemptId !== null ||
          blockedTurn.executionGeneration !== waiter.blockedTurnGeneration
        ) {
          supersedeReason = "blocked_turn_changed";
        } else if (input.evaluation.kind === "revoked") {
          supersedeReason = "subscription_access_revoked";
        }
        if (supersedeReason) {
          return await supersedeSubscriptionCoreCodexCapacityWaitInTransaction(tx, {
            session,
            blockedTurn,
            waiter,
            reason: supersedeReason,
            now,
          });
        }

        // Only the revision the evaluation saw is acknowledged.
        const observed = Math.min(waiter.wakeRevision, input.evaluatedWakeRevision);
        const recovery = readCodexCapacityRecovery(blockedTurn.metadata);
        const evaluation = input.evaluation;
        // A legacy evaluation cannot leave a previously failover-aware waiter
        // asleep until a distant reset. Discard its old hints and keep the
        // bounded recheck; the next full evaluation rebuilds eligibility.
        const candidateProviders = capacityWaitCandidateProviders(
          evaluation.kind === "wait" || evaluation.kind === "run"
            ? (evaluation.candidateProviders ?? (waiter.candidateProviders === null ? null : []))
            : waiter.candidateProviders,
        );
        const retryHeld =
          recovery.retryNotBefore !== undefined &&
          recovery.retryNotBefore !== null &&
          Date.parse(recovery.retryNotBefore) > now.getTime();
        // The turn's ticket in its pool's release line: kept on the turn so
        // its later checks and the attempt its release starts know it.
        const releaseMarker =
          evaluation.kind === "run" && !retryHeld && input.release
            ? subscriptionCapacityReleaseFromMetadata({
                [SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY]: {
                  version: 1,
                  line: input.release.line,
                  ticket: input.release.ticket,
                  executionGeneration: blockedTurn.executionGeneration,
                },
              })
            : null;
        if (releaseMarker && !input.release!.admitted) {
          // Capacity is back but the line has not reached this turn: it
          // keeps waiting, silently (nothing it was told has changed), and
          // checks again when the line admits it.
          const held = subscriptionCapacityReleaseFromMetadata(blockedTurn.metadata);
          if (
            held?.line !== releaseMarker.line ||
            held.ticket !== releaseMarker.ticket ||
            held.executionGeneration !== releaseMarker.executionGeneration
          ) {
            const [ticketedTurn] = await tx
              .update(schema.sessionTurns)
              .set({
                metadata: {
                  ...blockedTurn.metadata,
                  [SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY]: releaseMarker,
                },
                version: blockedTurn.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.id, blockedTurn.id),
                  eq(schema.sessionTurns.status, "waiting_capacity"),
                  isNull(schema.sessionTurns.activeAttemptId),
                ),
              )
              .returning({ id: schema.sessionTurns.id });
            if (!ticketedTurn) {
              throw new Error(
                `Core ${vocabulary.label} capacity blocked turn changed during reconcile`,
              );
            }
          }
          const admitAt = new Date(
            Math.max(
              now.getTime() + CAPACITY_RELEASE_LINE.minHoldMs,
              Math.min(input.release!.admitAtMs, now.getTime() + CAPACITY_RELEASE_LINE.maxHoldMs),
            ),
          );
          const [row] = await rawRows<SubscriptionCoreCodexWaiterRow>(
            tx,
            sql`update subscription_capacity_waiters
              set next_check_at = ${admitAt.toISOString()}::timestamptz,
                  observed_wake_revision = greatest(observed_wake_revision, ${Math.min(
                    waiter.wakeRevision,
                    input.evaluatedWakeRevision,
                  )}),
                  updated_at = ${now.toISOString()}::timestamptz
              where workspace_id = ${input.workspaceId}::uuid
                and session_id = ${input.sessionId}::uuid
                and waiter_id = ${waiter.waiterId}::uuid and generation = ${waiter.generation}
              returning ${SUBSCRIPTION_CORE_CODEX_WAITER_COLUMNS}`,
          );
          if (!row) return { action: "stale", events: [] } as const;
          return {
            action: "waiting",
            waiter: mapSubscriptionCoreCodexWaiter(row),
            events: [],
          } as const;
        }
        if (
          evaluation.kind !== "run" ||
          (recovery.retryNotBefore && Date.parse(recovery.retryNotBefore) > now.getTime())
        ) {
          const waitEvaluation =
            evaluation.kind === "wait"
              ? evaluation
              : {
                  kind: "wait" as const,
                  waitReason: waiter.waitReason,
                  earliestResetAt: null,
                  healthRetryAt: null,
                };
          // A ticket the turn held is spent: the pool could not run it after
          // all (or its retry is held), so it takes a new place the next
          // time capacity comes back instead of passing an old ticket the
          // line has long since admitted.
          const releaseMetadata =
            SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY in (blockedTurn.metadata ?? {})
              ? Object.fromEntries(
                  Object.entries(blockedTurn.metadata ?? {}).filter(
                    ([key]) => key !== SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY,
                  ),
                )
              : null;
          const authoritative =
            waitEvaluation.earliestResetAt !== null &&
            waitEvaluation.earliestResetAt.getTime() > now.getTime();
          // A provider that rechecks before its reset backs off across checks.
          const refreshAttempt =
            authoritative && !vocabulary.recheckBeforeReset && candidateProviders === null
              ? 0
              : waiter.refreshAttempt + 1;
          const scheduled = subscriptionCoreCodexNextCheckAt({
            earliestResetAt: waitEvaluation.earliestResetAt,
            healthRetryAt: waitEvaluation.healthRetryAt,
            refreshAttempt,
            now,
            rechecksBeforeReset: vocabulary.recheckBeforeReset,
            failoverAware: candidateProviders !== null,
          });
          // Capacity changes can prompt a recheck but never bypass a persisted
          // false-resumption delay.
          const nextCheckAt = new Date(
            Math.max(
              scheduled.nextCheckAt.getTime(),
              recovery.retryNotBefore ? Date.parse(recovery.retryNotBefore) : 0,
            ),
          );
          const [row] = await rawRows<SubscriptionCoreCodexWaiterRow>(
            tx,
            sql`update subscription_capacity_waiters
              set wait_reason = ${waitEvaluation.waitReason},
                  candidate_providers = ${
                    candidateProviders === null
                      ? sql`null`
                      : sql`array[${sql.join(
                          candidateProviders.map((id) => sql`${id}`),
                          sql`, `,
                        )}]::text[]`
                  },
                  earliest_reset_at = ${waitEvaluation.earliestResetAt?.toISOString() ?? null}::timestamptz,
                  next_check_at = ${nextCheckAt.toISOString()}::timestamptz,
                  reset_kind = ${scheduled.resetKind},
                  refresh_attempt = ${refreshAttempt},
                  observed_wake_revision = greatest(observed_wake_revision, ${observed}),
                  updated_at = ${now.toISOString()}::timestamptz
              where workspace_id = ${input.workspaceId}::uuid
                and session_id = ${input.sessionId}::uuid
                and waiter_id = ${waiter.waiterId}::uuid and generation = ${waiter.generation}
              returning ${SUBSCRIPTION_CORE_CODEX_WAITER_COLUMNS}`,
          );
          if (!row) return { action: "stale", events: [] } as const;
          const reasonText = subscriptionCapacityWaitReasonText(
            waitEvaluation.waitReason,
            vocabulary.label,
            waitEvaluation.waitAccount,
          );
          const explanation = subscriptionCapacityWaitHasOwnExplanation(waitEvaluation.waitReason)
            ? (reasonText ?? undefined)
            : undefined;
          // What the audience was told the wait is about: for a worker's
          // parent, the text its notice carries (which also covers a wait
          // only a person can end), so a reason change that reads the same to
          // the parent does not wake it; for a person, the wait's own
          // explanation (their notification also follows the reason).
          const parentExplanation = session.parentSessionId
            ? capacityWaitParentExplanation(
                waitEvaluation.waitReason,
                vocabulary.label,
                waitEvaluation.waitAccount,
              )
            : undefined;
          const toldExplanation = session.parentSessionId ? parentExplanation : explanation;
          // Whoever was told about the wait (a top-level chat's person, or a
          // worker's parent) is told again only when what they can act on
          // changes, and told for the first time when a short wait has become
          // a long one. Only an evaluation that found no capacity says when
          // it returns; a held false-resumption delay or legacy evaluation
          // restates nothing.
          const toldKey = session.parentSessionId
            ? CAPACITY_WAIT_PARENT_NOTICE_KEY
            : CAPACITY_WAIT_NOTICE_KEY;
          const told = readCapacityWaitNotice(blockedTurn.metadata, toldKey);
          // A reset someone was told that passed without capacity is still
          // corrected when the wait now looks short (a recheck is due within
          // minutes), as is a told explanation: no one keeps a past promise.
          const toldResetPassed = [told?.resetsAt, told?.shownResetsAt].some(
            (at) => typeof at === "string" && Date.parse(at) <= now.getTime(),
          );
          const attention =
            evaluation.kind !== "wait"
              ? null
              : (capacityWaitAttention({
                  waitReason: waitEvaluation.waitReason,
                  earliestResetAt: waitEvaluation.earliestResetAt,
                  healthRetryAt: waitEvaluation.healthRetryAt,
                  now,
                }) ??
                (told?.explanation || toldResetPassed
                  ? {
                      resetsAt: capacityWaitToldReset(
                        waitEvaluation.waitReason,
                        waitEvaluation.earliestResetAt,
                        now,
                      ),
                    }
                  : null));
          const explanationChanged = attention !== null && told?.explanation !== toldExplanation;
          const changedReason =
            waiter.waitReason !== waitEvaluation.waitReason || explanationChanged;
          // What agents see (a worker's parent woken by a notice, the
          // session's own timeline) is restated only when what they can act
          // on changes: the first long wait, a changed explanation (what they
          // were told the wait is about), or a real reset that became known,
          // binds later, or passed without capacity. A recheck time is never
          // told, so one that moves at every check wakes no one. A raw reason
          // change still adds a waiting event to the timeline below.
          const restateToAgents =
            attention !== null &&
            (!told ||
              explanationChanged ||
              capacityWaitAgentNoticeNeedsRestating(told, attention.resetsAt, now));
          const openNotice = session.parentSessionId ? null : told;
          // The person's notification is updated only when what it says
          // changes; a recheck time that moves at every check is not shown.
          const personRestate =
            attention !== null &&
            !session.parentSessionId &&
            (!told ||
              capacityWaitPersonNoticeNeedsRestating(
                told,
                {
                  reason: waitEvaluation.waitReason,
                  shownResetsAt: attention.resetsAt,
                  ...(explanation ? { explanation } : {}),
                },
                now,
              ));
          const personNotice = personRestate
            ? SessionNotificationPostedPayload.parse({
                ...capacityWaitNotificationPayload({
                  turnId: blockedTurn.id,
                  provider: waiter.provider,
                  resetsAt: attention!.resetsAt,
                  waitReason: waitEvaluation.waitReason,
                  ...(waitEvaluation.waitAccount
                    ? { waitAccount: waitEvaluation.waitAccount }
                    : {}),
                }),
                // Same key: an open notification is updated in place, silently.
                // One the person dismissed comes back, with its alert, only
                // when more than the reset changed (migration 2144).
                replaced: openNotice !== null,
              })
            : null;
          // Every restatement to agents appends its waiting event, so a
          // restated parent notice can be keyed by that event's sequence. A
          // reason without its own text reads as the busy pool's.
          const waitingText =
            changedReason || restateToAgents
              ? (reasonText ??
                subscriptionCapacityWaitReasonText("no_eligible_capacity", vocabulary.label))
              : null;
          const restated = [
            ...(waitingText
              ? [
                  {
                    type: vocabulary.waitingEventType,
                    payload: {
                      ...vocabulary.waitingPayload,
                      code: "subscription_capacity_unavailable",
                      error: waitingText,
                      waitReason: waitEvaluation.waitReason,
                      actionRequired: subscriptionCapacityWaitNeedsAction(
                        waitEvaluation.waitReason,
                      ),
                      waiterId: waiter.waiterId,
                      generation: waiter.generation,
                      resetKind: scheduled.resetKind,
                      earliestResetAt: waitEvaluation.earliestResetAt?.toISOString() ?? null,
                      nextCheckAt: nextCheckAt.toISOString(),
                    } as Record<string, unknown>,
                  },
                ]
              : []),
            ...(personNotice
              ? [{ type: "session.notification.posted", payload: personNotice }]
              : []),
          ];
          let restatedEvents: SessionEvent[] = [];
          if (restated.length > 0) {
            const insertedEvents = await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  restated.map((event, index) => ({
                    accountId: input.accountId,
                    workspaceId: input.workspaceId,
                    sessionId: input.sessionId,
                    sequence: session.lastSequence + 1 + index,
                    type: event.type,
                    turnId: blockedTurn.id,
                    turnGeneration: blockedTurn.executionGeneration,
                    turnAssociation: "current" as const,
                    occurredAt: now,
                    payload: event.payload,
                  })),
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning();
            restatedEvents = insertedEvents.map(mapEvent);
          }
          // A worker's parent hears the restatement in a new notice (the
          // system-update outbox delivers it), keyed by the waiting event
          // appended with it (always the first restated event, at
          // lastSequence + 1), so it never collides with the arm's notice or
          // an earlier restatement, even when the same text (no reset time
          // known) is told again later in the wait.
          const restatedReasonSequence = waitingText ? session.lastSequence + 1 : undefined;
          const restatement = {
            ...(restatedReasonSequence === undefined ? {} : { restatedReasonSequence }),
            restatedResetsAt: attention?.resetsAt?.toISOString() ?? null,
          };
          const parentNoticeKey =
            restateToAgents && session.parentSessionId
              ? childWaitingCapacityDedupeKey({
                  childSessionId: session.id,
                  waiterId: waiter.waiterId,
                  ...restatement,
                })
              : null;
          if (parentNoticeKey) {
            await enqueueChildWaitingCapacityOutboxTx(tx, input.workspaceId, session, {
              turnId: blockedTurn.id,
              waiterId: waiter.waiterId,
              provider: waiter.provider,
              nextCheckAt,
              resetsAt: attention!.resetsAt,
              waitReason: waitEvaluation.waitReason,
              restatement,
              ...(parentExplanation ? { explanation: parentExplanation } : {}),
            });
          }
          const noticeKey =
            personNotice?.key ??
            parentNoticeKey ??
            (restateToAgents && !session.parentSessionId ? (told?.key ?? null) : null);
          if (noticeKey || releaseMetadata) {
            // The turn remembers what it said and to whom; the person's
            // notification key also serves its withdrawal when the wait ends.
            // The told reset and explanation follow what agents were told
            // (for a worker, the text its parent's notice carries); the shown
            // reason and reset follow the person's notification. Both resets
            // follow one rule; a marker written before keeps its own values
            // until its audience is told again.
            const marker = noticeKey
              ? {
                  ...capacityWaitNoticeMarker(noticeKey, attention!.resetsAt, toldExplanation),
                  ...(restateToAgents || !told ? {} : { resetsAt: told.resetsAt ?? null }),
                  ...(personRestate
                    ? {
                        shownReason: waitEvaluation.waitReason,
                        shownResetsAt: attention!.resetsAt?.toISOString() ?? null,
                      }
                    : told?.shownReason !== undefined
                      ? {
                          shownReason: told.shownReason,
                          shownResetsAt: told.shownResetsAt ?? null,
                        }
                      : {}),
                }
              : null;
            const [noticedTurn] = await tx
              .update(schema.sessionTurns)
              .set({
                metadata: {
                  ...(releaseMetadata ?? blockedTurn.metadata),
                  ...(marker ? { [toldKey]: marker } : {}),
                },
                version: blockedTurn.version + 1,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.id, blockedTurn.id),
                  eq(schema.sessionTurns.status, "waiting_capacity"),
                  isNull(schema.sessionTurns.activeAttemptId),
                ),
              )
              .returning({ id: schema.sessionTurns.id });
            if (!noticedTurn) {
              throw new Error(
                `Core ${vocabulary.label} capacity blocked turn changed during reconcile`,
              );
            }
          }
          return {
            action: "waiting",
            waiter: mapSubscriptionCoreCodexWaiter(row),
            events: restatedEvents,
          } as const;
        }

        // An API-key recheck runs the blocked request itself. Terminal
        // settlement or an explicit release ends its notice, not a trial.
        const noticeWithdrawal =
          waiter.provider === "api_key" ? null : capacityWaitNoticeWithdrawal(blockedTurn.metadata);
        const events = await tx
          .insert(schema.sessionEvents)
          .values(
            withLosslessContentWriteVersion(
              [
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: session.lastSequence + 1,
                  ...vocabulary.resumedEvent(waiter),
                  turnId: blockedTurn.id,
                  turnGeneration: blockedTurn.executionGeneration,
                  turnAssociation: "current",
                  occurredAt: now,
                },
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  sequence: session.lastSequence + 2,
                  type: "session.status.changed",
                  payload: { status: "recovering", reason: vocabulary.statusReason },
                  turnId: blockedTurn.id,
                  turnGeneration: blockedTurn.executionGeneration,
                  turnAssociation: "current",
                  occurredAt: now,
                },
                ...(noticeWithdrawal
                  ? [
                      {
                        accountId: input.accountId,
                        workspaceId: input.workspaceId,
                        sessionId: input.sessionId,
                        sequence: session.lastSequence + 3,
                        ...noticeWithdrawal,
                        turnId: blockedTurn.id,
                        turnGeneration: blockedTurn.executionGeneration,
                        turnAssociation: "current" as const,
                        occurredAt: now,
                      },
                    ]
                  : []),
              ],
              "payload",
              "payloadCodecVersion",
            ),
          )
          .returning();
        const deleted = await rawRows<{ waiter_id: string }>(
          tx,
          sql`delete from subscription_capacity_waiters
            where workspace_id = ${input.workspaceId}::uuid
              and session_id = ${input.sessionId}::uuid
              and waiter_id = ${waiter.waiterId}::uuid and generation = ${waiter.generation}
            returning waiter_id::text as waiter_id`,
        );
        if (deleted.length !== 1)
          throw new Error(`Core ${vocabulary.label} waiter changed during atomic resume`);
        const [recoveringTurn] = await tx
          .update(schema.sessionTurns)
          .set({
            status: "recovering",
            activeAttemptId: null,
            metadata: {
              ...(waiter.provider === "api_key"
                ? metadataWithoutTurnDispatchAttempt(blockedTurn.metadata)
                : withoutCapacityWaitNotice(
                    metadataWithoutTurnDispatchAttempt(blockedTurn.metadata),
                  )),
              // The attempt this release starts reports back to the line
              // when it finds no room downstream (a full sandbox fleet).
              ...(releaseMarker
                ? { [SUBSCRIPTION_CAPACITY_RELEASE_METADATA_KEY]: releaseMarker }
                : {}),
              [CODEX_CAPACITY_RECOVERY_KEY]: {
                ...recovery,
                resumeGeneration: blockedTurn.executionGeneration + 1,
              },
            },
            version: blockedTurn.version + 1,
            finishedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.id, blockedTurn.id),
              eq(schema.sessionTurns.status, "waiting_capacity"),
              isNull(schema.sessionTurns.activeAttemptId),
              eq(schema.sessionTurns.executionGeneration, waiter.blockedTurnGeneration ?? -1),
            ),
          )
          .returning({ id: schema.sessionTurns.id });
        if (!recoveringTurn) {
          throw new Error(
            `Core ${vocabulary.label} capacity blocked turn changed during atomic resume`,
          );
        }
        const [recoveringSession] = await tx
          .update(schema.sessions)
          .set({
            status: "recovering",
            activeTurnId: blockedTurn.id,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.sessions.workspaceId, input.workspaceId),
              eq(schema.sessions.id, input.sessionId),
              eq(schema.sessions.status, "waiting_capacity"),
              eq(schema.sessions.activeTurnId, blockedTurn.id),
            ),
          )
          .returning({ id: schema.sessions.id });
        if (!recoveringSession) {
          throw new Error(`Core ${vocabulary.label} capacity session changed during atomic resume`);
        }
        const parkedAt = await readCapacityWaitParkedAtInTransaction(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: blockedTurn.id,
        });
        return { action: "resumed", events: events.map(mapEvent), parkedAt } as const;
      }),
  );
}

/**
 * A parked turn's standing in its pool's release line, in one read: the
 * line's answer for the ticket it already holds in `line` for this wait (its
 * blocked execution generation), or null when it holds none, and until when
 * its own retry is held (a held turn takes no ticket). Cheap by design: a
 * waiter still in line rechecks with this read alone, without refreshing
 * usage or evaluating placement, so a large backlog in line costs the
 * database little. Null when the turn cannot be read.
 */
export async function readSubscriptionCapacityReleaseState(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number | null;
    line: string;
  },
): Promise<{
  ticket: SubscriptionCapacityReleaseTicket | null;
  retryHeldUntilMs: number | null;
} | null> {
  if (input.executionGeneration === null) return null;
  const lines = schema.capacityReleaseLines;
  const [row] = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) =>
      await tx
        .select({
          metadata: schema.sessionTurns.metadata,
          executionGeneration: schema.sessionTurns.executionGeneration,
          issued_through: lines.issuedThrough,
          admitted_through: lines.admittedThrough,
          advance_from: lines.advanceFrom,
          base_rate: lines.baseRate,
          revision: lines.revision,
          now: sql<Date | string>`clock_timestamp()`,
        })
        .from(schema.sessionTurns)
        .leftJoin(lines, eq(lines.line, input.line))
        .where(
          and(
            eq(schema.sessionTurns.workspaceId, input.workspaceId),
            eq(schema.sessionTurns.sessionId, input.sessionId),
            eq(schema.sessionTurns.id, input.turnId),
          ),
        )
        .limit(1),
  );
  if (!row || row.executionGeneration !== input.executionGeneration) return null;
  const read = capacityReleaseLineRead(row);
  const retryNotBefore = readCodexCapacityRecovery(row.metadata).retryNotBefore;
  const retryHeldUntilMs =
    retryNotBefore && Date.parse(retryNotBefore) > read.nowMs ? Date.parse(retryNotBefore) : null;
  const marker = subscriptionCapacityReleaseFromMetadata(row.metadata);
  if (
    !marker ||
    marker.line !== input.line ||
    marker.executionGeneration !== input.executionGeneration
  ) {
    return { ticket: null, retryHeldUntilMs };
  }
  const admission = capacityReleaseAdmission(read, marker.ticket);
  return {
    ticket: {
      line: marker.line,
      ticket: marker.ticket,
      admitted: admission.admitted,
      admitAtMs: admission.admitAtMs,
    },
    retryHeldUntilMs,
  };
}

async function supersedeSubscriptionCoreCodexCapacityWaitInTransaction(
  tx: SessionActivityDatabase,
  input: {
    session: SequencedSessionRow;
    blockedTurn: typeof schema.sessionTurns.$inferSelect;
    waiter: SubscriptionCoreCodexCapacityWait;
    reason: string;
    now: Date;
  },
): Promise<{
  action: "superseded";
  events: SessionEvent[];
  reason?: string;
  parkedAt?: Date | null;
}> {
  const vocabulary = subscriptionCoreWaitVocabulary(input.waiter.provider);
  const deleted = await rawRows<{ waiter_id: string }>(
    tx,
    sql`delete from subscription_capacity_waiters
      where workspace_id = ${input.session.workspaceId}::uuid
        and session_id = ${input.session.id}::uuid
        and waiter_id = ${input.waiter.waiterId}::uuid and generation = ${input.waiter.generation}
      returning waiter_id::text as waiter_id`,
  );
  if (deleted.length !== 1) return { action: "superseded", events: [] };
  const parkedAt = await readCapacityWaitParkedAtInTransaction(tx, {
    workspaceId: input.session.workspaceId,
    sessionId: input.session.id,
    turnId: input.blockedTurn.id,
  });
  const turnWasCurrent = input.session.activeTurnId === input.blockedTurn.id;
  const terminalTurnStatus = input.session.status === "cancelled" ? "cancelled" : "superseded";
  if (input.blockedTurn.status === "waiting_capacity") {
    const [supersededTurn] = await tx
      .update(schema.sessionTurns)
      .set({
        status: terminalTurnStatus,
        activeAttemptId: null,
        cancelledBy: vocabulary.cancelledBy,
        cancelReason: input.reason,
        version: input.blockedTurn.version + 1,
        finishedAt: input.now,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(schema.sessionTurns.workspaceId, input.session.workspaceId),
          eq(schema.sessionTurns.id, input.blockedTurn.id),
          eq(schema.sessionTurns.status, "waiting_capacity"),
          isNull(schema.sessionTurns.activeAttemptId),
          eq(schema.sessionTurns.executionGeneration, input.waiter.blockedTurnGeneration ?? -1),
        ),
      )
      .returning({ id: schema.sessionTurns.id });
    if (!supersededTurn) {
      throw new Error(
        `Core ${vocabulary.label} capacity blocked turn changed during atomic supersession`,
      );
    }
  }
  const queued = turnWasCurrent
    ? await runnableQueuedTurnExists(tx, {
        accountId: input.session.accountId,
        workspaceId: input.session.workspaceId,
        sessionId: input.session.id,
      })
    : false;
  const nextSessionStatus =
    input.session.status === "cancelled" ? "cancelled" : queued ? "queued" : "idle";
  const eventValues: SessionEventInsertWithPayload[] = [
    {
      accountId: input.session.accountId,
      workspaceId: input.session.workspaceId,
      sessionId: input.session.id,
      sequence: input.session.lastSequence + 1,
      ...vocabulary.supersededEvent(input.waiter, input.reason),
      turnId: input.blockedTurn.id,
      turnGeneration: input.blockedTurn.executionGeneration,
      ...(turnWasCurrent ? { turnAssociation: "current" } : {}),
      occurredAt: input.now,
    },
  ];
  if (turnWasCurrent && input.session.status !== nextSessionStatus) {
    eventValues.push({
      accountId: input.session.accountId,
      workspaceId: input.session.workspaceId,
      sessionId: input.session.id,
      sequence: input.session.lastSequence + 2,
      type: "session.status.changed",
      payload: { status: nextSessionStatus, reason: input.reason },
      turnId: input.blockedTurn.id,
      turnGeneration: input.blockedTurn.executionGeneration,
      turnAssociation: "current",
      occurredAt: input.now,
    });
  }
  const noticeWithdrawal = capacityWaitNoticeWithdrawal(input.blockedTurn.metadata);
  if (noticeWithdrawal) {
    eventValues.push({
      accountId: input.session.accountId,
      workspaceId: input.session.workspaceId,
      sessionId: input.session.id,
      sequence: input.session.lastSequence + eventValues.length + 1,
      ...noticeWithdrawal,
      turnId: input.blockedTurn.id,
      turnGeneration: input.blockedTurn.executionGeneration,
      occurredAt: input.now,
    });
  }
  const inserted = await tx
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        withBoundSessionEventPayloads(eventValues),
        "payload",
        "payloadCodecVersion",
      ),
    )
    .returning();
  const [updatedSession] = await tx
    .update(schema.sessions)
    .set({
      ...(turnWasCurrent ? { status: nextSessionStatus, activeTurnId: null } : {}),
      updatedAt: input.now,
    })
    .where(
      and(
        eq(schema.sessions.workspaceId, input.session.workspaceId),
        eq(schema.sessions.id, input.session.id),
        ...(turnWasCurrent ? [eq(schema.sessions.activeTurnId, input.blockedTurn.id)] : []),
      ),
    )
    .returning({ id: schema.sessions.id });
  if (!updatedSession)
    throw new Error(`Core ${vocabulary.label} capacity session changed during supersession`);
  return { action: "superseded", events: inserted.map(mapEvent), reason: input.reason, parkedAt };
}

/**
 * The trusted empty-subject worker scope the provider-neutral wake outbox
 * requires (its own RLS policy), for exactly one account and workspace, even
 * when the caller runs under a turn's ambient session actor.
 */
export async function withSubscriptionCapacityWakeOutboxScope<T>(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  operation: (tx: Database) => Promise<T>,
): Promise<T> {
  return await withRlsContext(db, scope, (tx) =>
    withPoolWakeServiceScopeInTransaction(tx, () => operation(tx)),
  );
}

/** One workspace whose core waiters were woken; deliver its outbox after commit. */
export type SubscriptionCoreCodexWakeScope = SubscriptionCoreWakeScope;

/**
 * Capacity changed for the account's Codex pool (a quota exhaustion ended, a
 * quarantine cleared, a plan changed, a binding or assignment changed):
 * advance every waiting core Codex waiter's wake revision, record the typed
 * wake in the provider-neutral outbox and the generic session workflow wake
 * in the same transaction. Codex's binding of the provider-neutral
 * `wakeSubscriptionCoreCapacityWaiters`, with its own validation texts.
 * Returns the workspaces whose outbox the caller should drain after commit.
 */
export async function wakeSubscriptionCoreCodexCapacityWaiters(
  db: Database,
  input: {
    accountId: string;
    reason: string;
    workspaceIds?: readonly string[];
    /**
     * Wake only these sessions' waiters (for example a session pin, which
     * changes nothing another session can place on). Requires exactly one
     * workspace in `workspaceIds`.
     */
    sessionIds?: readonly string[];
  },
): Promise<SubscriptionCoreCodexWakeScope[]> {
  if (!/^[a-z][a-z0-9_]{0,127}$/.test(input.reason))
    throw new Error("Core Codex wake reason must be a bounded identifier");
  if (input.sessionIds !== undefined && input.workspaceIds?.length !== 1)
    throw new Error("A session-scoped core Codex wake names exactly one workspace");
  return await wakeSubscriptionCoreCapacityWaiters(
    db,
    SUBSCRIPTION_CORE_CODEX_PROVIDER,
    input,
    enqueueSessionWorkflowWakeInTransaction,
  );
}

/**
 * The same wake for any provider on the core (the generic session workflow
 * wake included). Refused for a provider without a registered binding.
 */
export async function wakeSubscriptionCoreProviderCapacityWaiters(
  db: Database,
  provider: SubscriptionCoreWaiterProvider,
  input: {
    accountId: string;
    reason: string;
    workspaceIds?: readonly string[];
    sessionIds?: readonly string[];
  },
): Promise<SubscriptionCoreWakeScope[]> {
  return await wakeSubscriptionCoreCapacityWaiters(
    db,
    provider,
    input,
    enqueueSessionWorkflowWakeInTransaction,
  );
}
