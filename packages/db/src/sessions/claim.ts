import { omitOutputOnlyHistoryItemFields } from "@opengeni/codex";
import {
  type ConnectionAccountIntent,
  type FirstPartyMcpToolName,
  type LatencyMode,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type ReasoningEffort,
  type ResourceRef,
  ScheduledTaskRunAcceptedExecution,
  type Session,
  SessionGoalSnapshot,
  type SessionMcpApprovalPolicy,
  type SessionSystemUpdate,
  SessionSystemUpdatePayload,
  type SessionTurnSurface,
  type SubscriptionPersonalAuthorityV2,
  TimelineAnnotations,
  TurnExecutionPolicyV1,
  latencyModeForMetadata,
  messageTimeZoneFromTurnMetadata,
  metadataWithCodexCredentialPolicySnapshotV1,
  metadataWithTurnExecutionPolicyV1,
  readCodexCredentialPolicySnapshotV1,
  readTurnExecutionPolicyV1,
  reasoningEffortForMetadata,
  renderSessionSystemUpdateBatch,
  sessionSystemUpdateBatchHistoryItem,
  sessionTurnSurfaceOrNull,
  stableJson,
} from "@opengeni/contracts";
import { and, asc, desc, eq, exists, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  sharedPoolSubscriptionAuthoritySnapshotsInTransaction,
  subscriptionExecutionAuthorityFromTurn,
} from "../accepted-subscription-authority";
import { resolveMcpApprovalRecommendation } from "../capabilities/mcp-config";
import { listEnabledMcpCapabilityServers } from "../capabilities/mcp-servers";
import { readCodexCapacityRecovery } from "../codex-capacity-recovery";
import { connectorActionPolicySnapshotForTurn } from "../connections/connector-actions";
import {
  type Database,
  rawRows,
  retrySessionActivityRls,
  withSessionActivitySavepoint,
} from "../database";
import {
  captureScheduledExternalLinkTurnAuthority,
  inheritExternalLinkTurnAuthority,
} from "../external-link-work";
import { turnHuman } from "../inbox-execution-context";
import { fromPostgresLosslessText, withLosslessContentWriteVersion } from "../lossless-json";
import { WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT } from "../machine-owner-wait";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../mcp-account-bindings";
import { isPauseResponseEventType } from "../pause-response-trigger";
import {
  droppedPersonalGitHubOwner,
  lacksPersonalGitHubForResources,
  ownPersonalGitHubDelegation,
  projectPersonalGitHubDelegationsOntoResources,
} from "../personal-github-delegation-projection";
import {
  markScheduledTaskRunAuthorityRejectedInTransaction,
  scheduledTaskRunCausalHumanInTransaction,
  validateScheduledTargetExecutionAtClaim,
} from "../scheduled-tasks/runs";
import {
  sessionAttemptPendingWritersSql,
  sessionPendingWriterAttemptIdsSql,
} from "../session-attempt-writers";
import { SessionControlInvariantError } from "../session-control/errors";
import { evaluateSessionControl } from "../session-control/effective-control";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { registerSessionTurnAttemptClaim } from "../session-control/attempts";
import { serializeEffectiveSessionControl } from "../session-control/discovery-control";
import { withEffectiveSessionPolicy } from "../session-execution-policy";
import { sessionInputHoldTx } from "../session-input-hold";
import { settleExpiredSessionRealtimeInTransaction } from "../session-realtime";
import { isSessionRealtimeDelegationTurnMetadata } from "../session-realtime-ledger/delegation";
import { SessionTurnAuthorityCopyError, insertSessionTurn } from "../session-turn-creation";
import { parsedPersonalConnectionDelegations } from "../session-turn-mapping";
import {
  WORKER_LOST_STOPPED_ERROR,
  supersedeScheduledFiresBeforeCutover,
  workerLossResumeExpiredFromTurnMetadata,
} from "../session-work-reconciler";
import { subscriptionAuthorityV2OrEmpty } from "../subscription-core-acceptance-authority";
import { readSubscriptionCoreWaiterInTransaction } from "../subscriptions/capacity-waits";
import {
  type FrozenTurnInitiator,
  contextForCausalTurn,
  contextWithFrozenCredentialRestrictions,
  frozenInitiatorForCommandActor,
  frozenScheduledOccurrenceInitiator,
  humanTurnSenderLabel,
  initiatorFromStorage,
} from "../turn-initiator";
import { markVideoGenerationTerminalUpdateInTransaction } from "../video-generation";
import {
  type ConsumedChildEvidence,
  acknowledgeConsumedChildLifecycleNotices,
  consumedChildLifecycleSessionIds,
} from "./child-results";
import {
  CompactionConnectionAccountRefusal,
  unresolvedConnectionAccountsRecord,
} from "./context-compaction";
import { carriesCredentialRestriction } from "./creation";
import { goalSnapshotForAcceptedTurnInTransaction } from "./goal-snapshots";
import { durableUserHistoryItem } from "./history";
import { sessionInputWaitStateTx } from "./input-wait-state";
import { sessionMcpServerMetadataForSessions } from "./mcp-servers";
import { failSessionWorkBeforeAttemptClaim } from "./preclaim-failures";
import type { SessionEventInsertWithPayload } from "./row-types";
import { mapSessionWithoutSkills } from "./session-rows";
import {
  MAX_INTERNAL_UPDATE_BATCH_MEMBERS,
  type SessionWorkTrigger,
  agentCommandCausalActor,
  automationNamesForUpdatesInTransaction,
  frozenClaudeExecutionAuthority,
  frozenXaiExecutionAuthority,
  internalUpdateEventMember,
  pendingInboxReadWindow,
  planInboxBatch,
  recognizedInboxPayload,
  selectQueuedSessionClaimBatch,
  systemUpdateCausalHumanTurnId,
  systemUpdatesInModelOrder,
} from "./system-update-batches";
import { mapSessionSystemUpdate } from "./system-updates";
import {
  isPauseResponseTriggerOf,
  metadataWithTurnDispatchAttempt,
  metadataWithoutSandboxLifecycleWait,
  readTurnDispatchMetadata,
  sandboxLifecycleWaitFromTurnMetadata,
  sandboxLifecycleWaitIsPending,
  sandboxSetupOutcomeUnknownFromTurnMetadata,
  sandboxSetupRecoveryExhaustedFromTurnMetadata,
} from "./turn-metadata";
import {
  findSessionDispatchExpiryReceiptTx,
  isSessionDispatchExpiryReceipt,
} from "./turn-recovery";
import {
  type SessionTurnForExecution,
  latestStartedSessionTurnRow,
  mapSessionTurnForExecution,
} from "./turns";
import {
  isPassiveCommandNotice,
  passiveCommandNoticeSql,
  pendingSystemUpdateWakeClassesTx,
} from "./work-peek";

export type ClaimSessionWorkForAttemptInput = {
  /** Internal worker-build declaration, never request-derived or universally
   * stamped by createDb. Only builds that always reconstruct the warning opt in. */
  filesystemDiscontinuityProtocol?: 1 | 2 | 3 | 4;
  /** Internal worker-build declaration: this build adds the agent
   * instructions layer and channel. Without it, a claim of a chat bound to an
   * agent revision is refused (SQLSTATE 55000, migration 1276). */
  agentInstructionsProtocol?: 1;
  /** Internal worker-build declaration: this build pins organization agent
   * versions (Instructions layer, tool server logins). Without it, a claim of
   * a chat with `agent_version` is refused (SQLSTATE 55000, migration 1505). */
  orgAgentProtocol?: 1;
  sessionId: string;
  workflowId: string;
  workflowRunId: string;
  attemptId: string;
  dispatchId: string;
  trigger: SessionWorkTrigger;
  /** Optional worker-owned mutable-authority fence for pending machine inputs. */
  validatePendingSystemUpdateAuthority?: (
    tx: Database,
    update: SessionSystemUpdate,
  ) => Promise<{ action: "accept" } | { action: "reject"; reason: string }>;
  /**
   * Worker-owned live account resolution for an inference that continues a
   * turn with an account intent (goal continuation, wait wake-up, command or
   * child result, informational input). It resolves the intent exactly as the
   * person's next message would, against the session's current connectors and
   * accounts. Without it, the continuation copies the exact earlier accounts.
   */
  resolveContinuedConnectionAccounts?: (
    tx: Database,
    input: {
      sessionId: string;
      intent: ConnectionAccountIntent;
      /** Connector configuration from the session row this claim already locks.
       * No UI/control/model projection or mutable account authority is reused. */
      session: Pick<
        Session,
        | "tools"
        | "toolPolicy"
        | "resources"
        | "mcpServers"
        | "firstPartyMcpTools"
        | "firstPartyMcpPermissions"
        | "agent"
      >;
    },
  ) => Promise<{
    mcpAccountBindings: McpConnectionAccountBinding[] | null;
    personalConnectionDelegations: McpPersonalConnectionDelegation[];
    /** Connectors the turn runs without because their account cannot be used. */
    gaps?: Array<{ serverId: string; connectionId: string | null; reason: string }>;
  }>;
  /**
   * A requires-action resume first persists its open tool-call result, then
   * re-enters this exact attempt to attach machine input that arrived while the
   * session was blocked. The dispatch metadata freezes the session's durable
   * pending-event sequence at attempt claim; timestamps cannot own this fence
   * because a producer transaction may wait on the session lock. Keeping this
   * opt-in prevents an ordinary activity retry from inserting a system message
   * ahead of the required call/result pair in canonical history.
   */
  attachPendingUpdatesToRunningAttempt?: boolean;
};

export type ClaimSessionWorkForAttemptResult =
  | { action: "claimed"; turn: SessionTurnForExecution }
  | {
      action: "unclaimed";
      reason: "gate-closed" | "no-work" | "stale-approval" | "control-pending" | "dispatch-expired";
    };

/**
 * Scope the worker-build declarations (filesystem discontinuity and agent
 * instructions protocols) to registration, including nested claims. One
 * statement reads the prior values, one sets them and one restores them.
 */
async function withSandboxRecoveryWarningClaimProtocol<T>(
  tx: Database,
  version: 1 | 2 | 3 | 4 | undefined,
  agentInstructionsVersion: 1 | undefined,
  register: () => Promise<T>,
  orgAgentVersion?: 1,
): Promise<T> {
  const [prior] = await rawRows<{
    consent_protocol: string;
    automatic_protocol: string;
    fresh_protocol: string;
    explicit_protocol: string;
    agent_instructions_protocol: string;
    org_agent_protocol: string;
  }>(
    tx,
    sql`select
      coalesce(current_setting('opengeni.filesystem_discontinuity_protocol_v1', true), '') as consent_protocol,
      coalesce(current_setting('opengeni.filesystem_discontinuity_protocol_v2', true), '') as automatic_protocol,
      coalesce(current_setting('opengeni.filesystem_discontinuity_protocol_v3', true), '') as fresh_protocol,
      coalesce(current_setting('opengeni.filesystem_discontinuity_protocol_v4', true), '') as explicit_protocol,
      coalesce(current_setting('opengeni.agent_instructions_protocol_v1', true), '') as agent_instructions_protocol,
      coalesce(current_setting('opengeni.org_agent_protocol_v1', true), '') as org_agent_protocol`,
  );
  // Each protocol version reconstructs every earlier warning kind as well.
  await tx.execute(
    sql`select
      set_config('opengeni.filesystem_discontinuity_protocol_v1', ${version === 1 || version === 2 || version === 3 || version === 4 ? "1" : ""}, true),
      set_config('opengeni.filesystem_discontinuity_protocol_v2', ${version === 2 || version === 3 || version === 4 ? "2" : ""}, true),
      set_config('opengeni.filesystem_discontinuity_protocol_v3', ${version === 3 || version === 4 ? "3" : ""}, true),
      set_config('opengeni.filesystem_discontinuity_protocol_v4', ${version === 4 ? "4" : ""}, true),
      set_config('opengeni.agent_instructions_protocol_v1', ${agentInstructionsVersion === 1 ? "1" : ""}, true),
      set_config('opengeni.org_agent_protocol_v1', ${orgAgentVersion === 1 ? "1" : ""}, true)`,
  );
  let completed = false;
  try {
    const result = await register();
    completed = true;
    return result;
  } finally {
    const restore = tx.execute(
      sql`select
        set_config('opengeni.filesystem_discontinuity_protocol_v1', ${prior?.consent_protocol ?? ""}, true),
        set_config('opengeni.filesystem_discontinuity_protocol_v2', ${prior?.automatic_protocol ?? ""}, true),
        set_config('opengeni.filesystem_discontinuity_protocol_v3', ${prior?.fresh_protocol ?? ""}, true),
        set_config('opengeni.filesystem_discontinuity_protocol_v4', ${prior?.explicit_protocol ?? ""}, true),
        set_config('opengeni.agent_instructions_protocol_v1', ${prior?.agent_instructions_protocol ?? ""}, true),
        set_config('opengeni.org_agent_protocol_v1', ${prior?.org_agent_protocol ?? ""}, true)`,
    );
    if (completed) await restore;
    else await restore.catch(() => undefined); // Claim savepoint rolls back a rejected INSERT.
  }
}

/**
 * Claim and register one inference attempt after a turn worker has accepted the
 * Temporal activity. This is the only transition into `running`: queue choice,
 * execution generation, active attempt identity, dispatch identity, and the
 * session's public state commit atomically under the workspace/session lock.
 */
export async function claimSessionWorkForAttempt(
  db: Database,
  workspaceId: string,
  input: ClaimSessionWorkForAttemptInput,
): Promise<ClaimSessionWorkForAttemptResult> {
  const { sessionId, workflowId } = input;
  return await retrySessionActivityRls(
    db,
    workspaceId,
    {
      stage: "session_attempts.claim",
      eventTypes: ["session.turn.attempt_claimed"],
      maxAttempts: 3,
      // No organization-membership fence, not even shared: the claim never
      // takes that key (no trigger or function it reaches does since the
      // host-MCP authority writers were retired), so it cannot invert the
      // membership -> tenancy -> control -> session prefix. A membership
      // removal racing a claim is caught at execution time: workspace-writer
      // admission, connection and MCP authority revalidate live membership.
    },
    async (scopedDb) =>
      await withSessionActivitySavepoint(scopedDb, async (tx) => {
        const deliverPendingUpdates = async (
          accountId: string,
          turnId: string,
          turnGeneration: number,
          nextSequence: number,
          occurredAt: Date,
          triggerEventId?: string,
          options: {
            supersedeGoalContinuations?: boolean;
            deliverUpdates?: boolean;
            pendingEventSequenceBeforeOrAt?: number;
            commandOnlyMayRun?: boolean;
            receivingTurn?: typeof schema.sessionTurns.$inferSelect;
          } = {},
        ): Promise<{
          receiverContext: typeof schema.sessionTurns.$inferSelect | null;
          selectionNotes: Record<string, string>;
          count: number;
          lastSequence: number;
          triggerEventId: string | null;
          historyItemId: string | null;
          historyItem: Record<string, unknown> | null;
          /** Durable delivery time written to every delivered member. */
          deliveredAt: Date;
          updates: Array<typeof schema.sessionSystemUpdates.$inferSelect>;
          /** Deduped children the delivered batch reports on, in delivery order. */
          childSessionIds: ConsumedChildEvidence[];
          events: SessionEventInsertWithPayload[];
          event: SessionEventInsertWithPayload | null;
        }> => {
          const withinPendingUpdateBoundary =
            options.pendingEventSequenceBeforeOrAt === undefined
              ? undefined
              : exists(
                  tx
                    .select({ value: sql`1` })
                    .from(schema.sessionEvents)
                    .where(
                      and(
                        eq(schema.sessionEvents.workspaceId, workspaceId),
                        eq(schema.sessionEvents.sessionId, sessionId),
                        eq(schema.sessionEvents.type, "system.update.pending"),
                        lte(schema.sessionEvents.sequence, options.pendingEventSequenceBeforeOrAt),
                        sql`${schema.sessionEvents.payload} ->> 'updateId' = ${schema.sessionSystemUpdates.id}::text`,
                      ),
                    ),
                );
          const [agentSteer] =
            options.deliverUpdates === false
              ? []
              : await tx
                  .select()
                  .from(schema.sessionSystemUpdates)
                  .where(
                    and(
                      eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                      eq(schema.sessionSystemUpdates.sessionId, sessionId),
                      eq(schema.sessionSystemUpdates.state, "pending"),
                      eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
                      withinPendingUpdateBoundary,
                    ),
                  )
                  .orderBy(
                    desc(schema.sessionSystemUpdates.createdAt),
                    desc(schema.sessionSystemUpdates.id),
                  )
                  .limit(1)
                  .for("update");
          const supersededGoalUpdates =
            agentSteer || options.supersedeGoalContinuations
              ? await tx
                  .update(schema.sessionSystemUpdates)
                  .set({ state: "superseded" })
                  .where(
                    and(
                      eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                      eq(schema.sessionSystemUpdates.sessionId, sessionId),
                      eq(schema.sessionSystemUpdates.kind, "goal_continuation"),
                      eq(schema.sessionSystemUpdates.state, "pending"),
                      withinPendingUpdateBoundary,
                    ),
                  )
                  .returning({
                    id: schema.sessionSystemUpdates.id,
                    payload: schema.sessionSystemUpdates.payload,
                  })
              : [];
          for (const update of supersededGoalUpdates) {
            const payload = SessionSystemUpdatePayload.parse(update.payload);
            if (payload.type !== "goal_continuation") continue;
            await tx
              .update(schema.sessionGoals)
              .set({
                autoContinuations: 0,
                noProgressStreak: 0,
                updatedAt: occurredAt,
              })
              .where(
                and(
                  eq(schema.sessionGoals.workspaceId, workspaceId),
                  eq(schema.sessionGoals.sessionId, sessionId),
                  eq(schema.sessionGoals.id, payload.goalId),
                  eq(schema.sessionGoals.version, payload.goalVersion),
                  eq(schema.sessionGoals.status, "active"),
                ),
              );
          }
          const supersededGoalUpdateIds = supersededGoalUpdates.map((update) => update.id);
          const ordinary =
            options.deliverUpdates === false
              ? []
              : await tx
                  .select()
                  .from(schema.sessionSystemUpdates)
                  .where(
                    and(
                      eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                      eq(schema.sessionSystemUpdates.sessionId, sessionId),
                      eq(schema.sessionSystemUpdates.state, "pending"),
                      ne(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
                      withinPendingUpdateBoundary,
                    ),
                  )
                  .orderBy(
                    // Command notices are retained context, not a reason to
                    // strand later actionable input behind the read limit. A
                    // passive idle-containment notice sorts after real command
                    // results so it can only ride along, never lead a batch
                    // that the planner then closes on it alone.
                    sql`case when ${passiveCommandNoticeSql()} then 2 when ${schema.sessionSystemUpdates.kind} = 'background_command_result' then 1 else 0 end`,
                    asc(schema.sessionSystemUpdates.createdAt),
                    asc(schema.sessionSystemUpdates.id),
                  )
                  .limit(MAX_INTERNAL_UPDATE_BATCH_MEMBERS + (agentSteer ? 0 : 1))
                  .for("update");
          const updates = pendingInboxReadWindow(
            agentSteer ? [agentSteer, ...ordinary] : ordinary,
            options.supersedeGoalContinuations === true,
          );
          if (updates.length === 0 && supersededGoalUpdateIds.length === 0) {
            return {
              receiverContext: null,
              selectionNotes: {},
              count: 0,
              lastSequence: nextSequence - 1,
              triggerEventId: null,
              historyItemId: null,
              historyItem: null,
              deliveredAt: occurredAt,
              updates: [],
              childSessionIds: [],
              events: [],
              event: null,
            };
          }
          const validUpdates: typeof updates = [];
          const cancelledUpdateIds: string[] = [];
          const scheduledTaskInactiveUpdateIds: string[] = [];
          const authorityRejectedUpdateIds: string[] = [];
          const unrecognizedUpdateIds: string[] = [];
          // Retained so later consumers of the delivered batch (the child
          // read-fence advance) reuse this exact validation instead of parsing
          // the same payloads a second time.
          const parsedPayloadsById = new Map<string, SessionSystemUpdatePayload>();
          for (const update of updates) {
            // A kind or payload this image cannot parse is a bounded, visible
            // condition, never an endless re-peek: mark that one row failed
            // and record `unrecognized_kind` on the timeline; the rest of the
            // batch is claimed normally.
            const parsedPayload = recognizedInboxPayload(update);
            if (parsedPayload) parsedPayloadsById.set(update.id, parsedPayload);
            if (!parsedPayload) {
              await tx
                .update(schema.sessionSystemUpdates)
                .set({ state: "failed" })
                .where(eq(schema.sessionSystemUpdates.id, update.id));
              unrecognizedUpdateIds.push(update.id);
              continue;
            }
            const scheduledAuthorityDenial = update.scheduledTaskRunId
              ? await validateScheduledTargetExecutionAtClaim(tx as unknown as Database, {
                  accountId,
                  workspaceId,
                  session: session!,
                  runId: update.scheduledTaskRunId,
                })
              : null;
            if (update.scheduledTaskRunId && scheduledAuthorityDenial) {
              const scheduledTaskInactive =
                scheduledAuthorityDenial === "scheduled_task_inactive_before_claim";
              if (!scheduledTaskInactive) {
                await markScheduledTaskRunAuthorityRejectedInTransaction(
                  tx as unknown as Database,
                  {
                    workspaceId,
                    sessionId,
                    runId: update.scheduledTaskRunId,
                    error: scheduledAuthorityDenial,
                  },
                );
              }
              await tx
                .update(schema.sessionSystemUpdates)
                .set({ state: scheduledTaskInactive ? "cancelled" : "failed" })
                .where(eq(schema.sessionSystemUpdates.id, update.id));
              if (scheduledTaskInactive) {
                scheduledTaskInactiveUpdateIds.push(update.id);
              } else {
                authorityRejectedUpdateIds.push(update.id);
              }
              continue;
            }
            if (input.validatePendingSystemUpdateAuthority) {
              const validation = await input.validatePendingSystemUpdateAuthority(
                tx as unknown as Database,
                mapSessionSystemUpdate(update),
              );
              if (validation.action === "reject") {
                await tx
                  .update(schema.sessionSystemUpdates)
                  // Classification is immutable accepted content. Authority
                  // rejection is represented by the lifecycle state and its
                  // cancellation evidence, not by rewriting the occurrence.
                  .set({ state: "failed" })
                  .where(eq(schema.sessionSystemUpdates.id, update.id));
                authorityRejectedUpdateIds.push(update.id);
                continue;
              }
            }
            const payload = update.payload;
            if (payload.type === "goal_continuation") {
              const goalId = typeof payload.goalId === "string" ? payload.goalId : null;
              const goalVersion =
                typeof payload.goalVersion === "number" ? payload.goalVersion : null;
              const [goal] = goalId
                ? await tx
                    .select({
                      status: schema.sessionGoals.status,
                      version: schema.sessionGoals.version,
                    })
                    .from(schema.sessionGoals)
                    .where(
                      and(
                        eq(schema.sessionGoals.workspaceId, workspaceId),
                        eq(schema.sessionGoals.sessionId, sessionId),
                        eq(schema.sessionGoals.id, goalId),
                      ),
                    )
                    .for("update")
                    .limit(1)
                : [];
              if (!goal || goal.status !== "active" || goal.version !== goalVersion) {
                await tx
                  .update(schema.sessionSystemUpdates)
                  .set({ state: "cancelled" })
                  .where(eq(schema.sessionSystemUpdates.id, update.id));
                cancelledUpdateIds.push(update.id);
                continue;
              }
            }
            validUpdates.push(update);
          }
          // Command results alone start a turn only under a held wait, and an
          // idle-containment notice never does: when every input that opened
          // the claim was rejected above, the notice waits for the next turn.
          if (
            validUpdates.every((update) => update.kind === "background_command_result") &&
            (options.commandOnlyMayRun === false ||
              (options.commandOnlyMayRun === true && validUpdates.every(isPassiveCommandNotice)))
          ) {
            validUpdates.length = 0;
          }
          const planned = await planInboxBatch(
            tx as unknown as Database,
            session!,
            validUpdates,
            options.receivingTurn,
          );
          const deliverable = planned.updates;
          if (deliverable.length === 0) {
            let sequence = nextSequence - 1;
            const cancellationEvents: SessionEventInsertWithPayload[] = [];
            if (supersededGoalUpdateIds.length > 0) {
              cancellationEvents.push({
                accountId,
                workspaceId,
                sessionId,
                turnId: options.supersedeGoalContinuations ? turnId : null,
                turnGeneration: options.supersedeGoalContinuations ? turnGeneration : null,
                turnAttemptId: options.supersedeGoalContinuations ? input.attemptId : null,
                turnAssociation: options.supersedeGoalContinuations ? "current" : null,
                sequence: ++sequence,
                type: "system.update.cancelled" as const,
                payload: {
                  updateIds: supersededGoalUpdateIds,
                  count: supersededGoalUpdateIds.length,
                  reason: "superseded_by_authoritative_input",
                },
                occurredAt,
              });
            }
            if (cancelledUpdateIds.length > 0) {
              cancellationEvents.push({
                accountId,
                workspaceId,
                sessionId,
                // No receiving turn exists when every candidate was
                // cancelled before a model batch could be persisted.
                turnId: null,
                turnGeneration: null,
                turnAttemptId: null,
                turnAssociation: null,
                sequence: ++sequence,
                type: "system.update.cancelled" as const,
                payload: {
                  updateIds: cancelledUpdateIds,
                  count: cancelledUpdateIds.length,
                  reason: "stale_goal_continuation",
                },
                occurredAt,
              });
            }
            if (scheduledTaskInactiveUpdateIds.length > 0) {
              cancellationEvents.push({
                accountId,
                workspaceId,
                sessionId,
                turnId: null,
                turnGeneration: null,
                turnAttemptId: null,
                turnAssociation: null,
                sequence: ++sequence,
                type: "system.update.cancelled" as const,
                payload: {
                  updateIds: scheduledTaskInactiveUpdateIds,
                  count: scheduledTaskInactiveUpdateIds.length,
                  reason: "scheduled_task_inactive",
                },
                occurredAt,
              });
            }
            if (authorityRejectedUpdateIds.length > 0) {
              cancellationEvents.push({
                accountId,
                workspaceId,
                sessionId,
                turnId: null,
                turnGeneration: null,
                turnAttemptId: null,
                turnAssociation: null,
                sequence: ++sequence,
                type: "system.update.cancelled" as const,
                payload: {
                  updateIds: authorityRejectedUpdateIds,
                  count: authorityRejectedUpdateIds.length,
                  reason: "stale_execution_authority",
                },
                occurredAt,
              });
            }
            if (unrecognizedUpdateIds.length > 0) {
              cancellationEvents.push({
                accountId,
                workspaceId,
                sessionId,
                turnId: null,
                turnGeneration: null,
                turnAttemptId: null,
                turnAssociation: null,
                sequence: ++sequence,
                type: "system.update.cancelled" as const,
                payload: {
                  updateIds: unrecognizedUpdateIds,
                  count: unrecognizedUpdateIds.length,
                  reason: "unrecognized_kind",
                },
                occurredAt,
              });
            }
            return {
              receiverContext: null,
              selectionNotes: {},
              count: 0,
              lastSequence: sequence,
              triggerEventId: null,
              historyItemId: null,
              historyItem: null,
              deliveredAt: occurredAt,
              updates: [],
              childSessionIds: [],
              events: cancellationEvents,
              event: null,
            };
          }
          const modelOrdered = systemUpdatesInModelOrder(deliverable);
          const automationNames = await automationNamesForUpdatesInTransaction(
            tx as unknown as Database,
            workspaceId,
            deliverable,
          );
          const historyItemId = crypto.randomUUID();
          const historyItem = sessionSystemUpdateBatchHistoryItem(
            modelOrdered.map((update) => mapSessionSystemUpdate(update)),
            undefined,
            { deliveredAt: occurredAt, selectionNotes: planned.selectionNotes },
          ) as Record<string, unknown>;
          await tx
            .update(schema.sessionSystemUpdates)
            .set({
              state: "delivered",
              deliveredTurnId: turnId,
              deliveredHistoryItemId: historyItemId,
              deliveredAt: occurredAt,
            })
            .where(
              and(
                eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, sessionId),
                inArray(
                  schema.sessionSystemUpdates.id,
                  deliverable.map((update) => update.id),
                ),
              ),
            );
          for (const update of deliverable) {
            const payload = SessionSystemUpdatePayload.parse(update.payload);
            if (payload.type !== "media_generation_result") continue;
            const marked = await markVideoGenerationTerminalUpdateInTransaction(
              tx as unknown as Database,
              {
                workspaceId,
                operationId: payload.operationId,
                state: "delivered",
                updateId: update.id,
              },
            );
            if (!marked) {
              throw new Error("Video generation terminal update lost its delivery lease");
            }
          }
          const eventId = triggerEventId ?? crypto.randomUUID();
          let sequence = nextSequence - 1;
          const events: SessionEventInsertWithPayload[] = [];
          if (supersededGoalUpdateIds.length > 0) {
            events.push({
              accountId,
              workspaceId,
              sessionId,
              turnId,
              turnGeneration,
              turnAttemptId: input.attemptId,
              turnAssociation: "current",
              sequence: ++sequence,
              type: "system.update.cancelled",
              payload: {
                updateIds: supersededGoalUpdateIds,
                count: supersededGoalUpdateIds.length,
                reason: "superseded_by_authoritative_input",
              },
              occurredAt,
            });
          }
          if (cancelledUpdateIds.length > 0) {
            events.push({
              accountId,
              workspaceId,
              sessionId,
              turnId,
              turnGeneration,
              turnAttemptId: input.attemptId,
              turnAssociation: "current",
              sequence: ++sequence,
              type: "system.update.cancelled",
              payload: {
                updateIds: cancelledUpdateIds,
                count: cancelledUpdateIds.length,
                reason: "stale_goal_continuation",
              },
              occurredAt,
            });
          }
          if (scheduledTaskInactiveUpdateIds.length > 0) {
            events.push({
              accountId,
              workspaceId,
              sessionId,
              turnId,
              turnGeneration,
              turnAttemptId: input.attemptId,
              turnAssociation: "current",
              sequence: ++sequence,
              type: "system.update.cancelled",
              payload: {
                updateIds: scheduledTaskInactiveUpdateIds,
                count: scheduledTaskInactiveUpdateIds.length,
                reason: "scheduled_task_inactive",
              },
              occurredAt,
            });
          }
          if (authorityRejectedUpdateIds.length > 0) {
            events.push({
              accountId,
              workspaceId,
              sessionId,
              turnId,
              turnGeneration,
              turnAttemptId: input.attemptId,
              turnAssociation: "current",
              sequence: ++sequence,
              type: "system.update.cancelled",
              payload: {
                updateIds: authorityRejectedUpdateIds,
                count: authorityRejectedUpdateIds.length,
                reason: "stale_execution_authority",
              },
              occurredAt,
            });
          }
          if (unrecognizedUpdateIds.length > 0) {
            events.push({
              accountId,
              workspaceId,
              sessionId,
              turnId,
              turnGeneration,
              turnAttemptId: input.attemptId,
              turnAssociation: "current",
              sequence: ++sequence,
              type: "system.update.cancelled",
              payload: {
                updateIds: unrecognizedUpdateIds,
                count: unrecognizedUpdateIds.length,
                reason: "unrecognized_kind",
              },
              occurredAt,
            });
          }
          const event: SessionEventInsertWithPayload = {
            id: eventId,
            accountId,
            workspaceId,
            sessionId,
            turnId,
            turnGeneration,
            turnAttemptId: input.attemptId,
            turnAssociation: "current",
            sequence: ++sequence,
            type: "system.update.delivered",
            payload: {
              updateIds: deliverable.map((update) => update.id),
              historyItemId,
              count: deliverable.length,
              classifications: [...new Set(deliverable.map((update) => update.classification))],
              members: modelOrdered.map((update) =>
                internalUpdateEventMember(update, automationNames),
              ),
            },
            occurredAt,
          };
          events.push(event);
          return {
            receiverContext: planned.receiverContext,
            selectionNotes: planned.selectionNotes,
            count: deliverable.length,
            lastSequence: sequence,
            triggerEventId: eventId,
            historyItemId,
            historyItem,
            deliveredAt: occurredAt,
            updates: deliverable,
            childSessionIds: consumedChildLifecycleSessionIds(deliverable, parsedPayloadsById),
            events,
            event,
          };
        };

        const persistDeliveredUpdateBatch = async (
          delivered: Awaited<ReturnType<typeof deliverPendingUpdates>>,
          accountId: string,
          turnId: string,
          goalSnapshot?: SessionGoalSnapshot,
          historyItemOverride?: Record<string, unknown>,
        ): Promise<void> => {
          if (!delivered.historyItemId || !delivered.historyItem) {
            if (delivered.count !== 0) {
              throw new Error("Delivered machine-input batch has no model-memory item");
            }
            return;
          }
          const [{ position } = { position: 0 }] = await tx
            .select({
              position: sql<number>`coalesce(max(${schema.sessionHistoryItems.position}), -1) + 1`,
            })
            .from(schema.sessionHistoryItems)
            .where(
              and(
                eq(schema.sessionHistoryItems.workspaceId, workspaceId),
                eq(schema.sessionHistoryItems.sessionId, sessionId),
              ),
            );
          await tx.insert(schema.sessionHistoryItems).values(
            withLosslessContentWriteVersion(
              {
                id: delivered.historyItemId,
                accountId,
                workspaceId,
                sessionId,
                turnId,
                position: Number(position),
                item: omitOutputOnlyHistoryItemFields(
                  historyItemOverride ??
                    (goalSnapshot
                      ? sessionSystemUpdateBatchHistoryItem(
                          systemUpdatesInModelOrder(delivered.updates).map((update) =>
                            mapSessionSystemUpdate(update),
                          ),
                          goalSnapshot,
                          {
                            deliveredAt: delivered.deliveredAt,
                            selectionNotes: delivered.selectionNotes,
                          },
                        )
                      : delivered.historyItem),
                ),
              },
              "item",
              "itemCodecVersion",
            ),
          );
        };

        // Capacity settlement and resume use session -> turn after their
        // workspace rotation lock. Claiming must preserve that shared order:
        // taking a queued turn first can deadlock with a settlement that owns
        // the session and is waiting for the same turn.
        const workspaceControl = await lockWorkspaceInferenceControl(
          tx as unknown as Database,
          workspaceId,
          "share",
        );
        const prefix = await lockSessionEventWriteRows(tx as unknown as Database, {
          workspaceId,
          controlLock: "already_locked",
          sessionIds: [sessionId],
        });
        const effectiveControl = await evaluateSessionControl(
          tx as unknown as Database,
          workspaceId,
          sessionId,
          { workspaceControl },
        );
        let session = prefix.sessions[0];
        if (!session) return { action: "unclaimed", reason: "no-work" };
        // Timeout recovery and claim own the same session fence. If recovery
        // won before this attempt existed, a delayed activity may not create
        // its owner (or consume machine input) after Temporal abandoned it.
        const expiryIdentity = {
          accountId: session.accountId,
          workspaceId,
          sessionId,
          attemptId: input.attemptId,
        };
        const expiredDispatch = await findSessionDispatchExpiryReceiptTx(
          tx as unknown as Database,
          expiryIdentity,
        );
        if (isSessionDispatchExpiryReceipt(expiredDispatch, expiryIdentity)) {
          return { action: "unclaimed", reason: "dispatch-expired" };
        }
        // Work and realtime may coexist, but claim remains the lazy lifecycle
        // cleanup point for an expired voice lease.
        session = await settleExpiredSessionRealtimeInTransaction(tx, session);
        if (effectiveControl.state !== "active" || session.admissionBlock != null) {
          return { action: "unclaimed", reason: "gate-closed" };
        }
        // A schedule fire from before the session-work cutover is weeks-old
        // stranded work, whatever woke the session now (a Resume, a
        // settlement-only wake, a new message): it is dropped before
        // admission, never delivered.
        await supersedeScheduledFiresBeforeCutover(tx as unknown as Database, {
          accountId: session.accountId,
          workspaceId,
          sessionId,
        });
        // Quiescence is a session-wide admission fence, not a property of one
        // queue row. The user may delete/reorder the original Steer replacement
        // while its predecessor is still stopping, and recovery/internal-update
        // claimers must remain blocked just the same. The session lock serializes
        // this read with markSessionAttemptQuiesced's receipt transaction.
        const [unquiescedInterruption] = await tx
          .select({ attemptId: schema.sessionAttemptInterruptions.attemptId })
          .from(schema.sessionAttemptInterruptions)
          .innerJoin(
            schema.sessionTurnAttempts,
            and(
              eq(
                schema.sessionTurnAttempts.workspaceId,
                schema.sessionAttemptInterruptions.workspaceId,
              ),
              eq(schema.sessionTurnAttempts.id, schema.sessionAttemptInterruptions.attemptId),
            ),
          )
          .where(
            and(
              eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
              eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
              inArray(schema.sessionAttemptInterruptions.state, [
                "pending",
                "delivered",
                "acknowledged",
                "settled",
                "rejected_stale",
              ]),
              isNull(schema.sessionTurnAttempts.quiescedAt),
            ),
          )
          .orderBy(desc(schema.sessionAttemptInterruptions.requestedAt))
          .limit(1);
        // Only a session with an unsettled admission or an active retained
        // process can have a pending writer. Most have neither, and then the
        // exact predicate below (mostly planning cost) need not run.
        const [writerCandidates] = await tx.execute<{ present: boolean }>(sql`
          select exists ${sessionPendingWriterAttemptIdsSql({ workspaceId, sessionId })} as present
        `);
        const [unsettledWriters] = writerCandidates?.present
          ? await tx.execute<{ pending: boolean }>(sql`
              select exists (
                select 1 from session_turn_attempts attempt
                where attempt.workspace_id = ${workspaceId}
                  and attempt.session_id = ${sessionId}
                  and attempt.state = 'closed'
                  and attempt.quiesced_at is null
                  and attempt.id in ${sessionPendingWriterAttemptIdsSql({ workspaceId, sessionId })}
                  and ${sessionAttemptPendingWritersSql(sql`attempt`, "inference")}
              ) as pending
            `)
          : [];
        if (unquiescedInterruption || unsettledWriters?.pending) {
          return { action: "unclaimed", reason: "control-pending" };
        }
        const registerAttempt = async (turn: typeof schema.sessionTurns.$inferSelect) => {
          const policyRows = await tx
            .select({
              serverId: schema.sessionMcpServers.serverId,
              requireApproval: schema.sessionMcpServers.requireApproval,
            })
            .from(schema.sessionMcpServers)
            .where(
              and(
                eq(schema.sessionMcpServers.workspaceId, workspaceId),
                eq(schema.sessionMcpServers.sessionId, sessionId),
              ),
            )
            .orderBy(asc(schema.sessionMcpServers.serverId));
          const mcpApprovalPolicies: Record<string, SessionMcpApprovalPolicy> = Object.fromEntries(
            policyRows.map((row) => [row.serverId, row.requireApproval ?? false]),
          );
          const inheritedPolicies = session.mcpApprovalPolicies ?? {};
          if (Object.keys(inheritedPolicies).length > 0) {
            const enabled = await listEnabledMcpCapabilityServers(
              tx as unknown as Database,
              workspaceId,
            );
            for (const server of enabled) {
              if (
                Object.hasOwn(inheritedPolicies, server.id) &&
                !Object.hasOwn(mcpApprovalPolicies, server.id)
              ) {
                mcpApprovalPolicies[server.id] =
                  resolveMcpApprovalRecommendation(
                    inheritedPolicies[server.id],
                    server.approvalFloor,
                  ) ?? false;
              }
            }
          }
          // Re-entering an attempt that is already claimed (attaching pending
          // updates to a running attempt, or replaying its claim) keeps the
          // connector policies it froze when first claimed. A tool the attempt
          // ran since can change those policies, for example an approved
          // GitHub action policy update; the change applies from the next
          // attempt, as every later policy change does.
          const [claimedAttempt] = await tx
            .select({ connectorActionPolicies: schema.sessionTurnAttempts.connectorActionPolicies })
            .from(schema.sessionTurnAttempts)
            .where(
              and(
                eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
                eq(schema.sessionTurnAttempts.id, input.attemptId),
              ),
            )
            .limit(1);
          const connectorPolicyRows =
            claimedAttempt?.connectorActionPolicies ??
            (await connectorActionPolicySnapshotForTurn(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId,
              bindings: turn.mcpAccountBindings,
            }));
          // New queued, compaction, and internal-update executions are born
          // while the locked session still has no active-turn pointer. Publish
          // that ownership edge before freezing governance so the database
          // functions can require the complete exact-current-attempt chain.
          // The enclosing transaction keeps this invisible unless every later
          // claim/event/session settlement step succeeds.
          if (session.activeTurnId !== turn.id) {
            if (session.activeTurnId !== null) {
              throw new SessionControlInvariantError(
                `Attempt ${input.attemptId} cannot replace active turn ${session.activeTurnId}`,
              );
            }
            const [claimedSession] = await tx
              .update(schema.sessions)
              .set({ activeTurnId: turn.id })
              .where(
                and(
                  eq(schema.sessions.accountId, session.accountId),
                  eq(schema.sessions.workspaceId, workspaceId),
                  eq(schema.sessions.id, sessionId),
                  isNull(schema.sessions.activeTurnId),
                ),
              )
              .returning({ id: schema.sessions.id });
            if (!claimedSession) {
              throw new SessionControlInvariantError(
                `Attempt ${input.attemptId} could not establish active turn ${turn.id}`,
              );
            }
          }
          const attempt = await withSandboxRecoveryWarningClaimProtocol(
            tx,
            input.filesystemDiscontinuityProtocol,
            input.agentInstructionsProtocol,
            () =>
              registerSessionTurnAttemptClaim(tx as unknown as Database, {
                id: input.attemptId,
                accountId: session.accountId,
                workspaceId,
                sessionId,
                turnId: turn.id,
                executionGeneration: turn.executionGeneration,
                temporalWorkflowId: workflowId,
                temporalWorkflowRunId: input.workflowRunId,
                temporalActivityId: input.dispatchId,
                verifiedControlRevision: Number(workspaceControl.revision),
                authorityEpoch: session.authorityEpoch,
                authorityVisibility: session.visibility as "user_private" | "workspace_shared",
                authorityOwnerOrganizationMembershipId:
                  session.ownerOrganizationMembershipId ?? null,
                personalResourceProtocolVersion: turn.personalResourceProtocolVersion,
                mcpApprovalPolicies,
                connectorActionPolicies: connectorPolicyRows,
              }),
            input.orgAgentProtocol,
          );
          // Freeze governance only after this exact attempt is durably claimed,
          // while the claim transaction still owns the session/turn/attempt
          // locks. Policies resolve as the turn starts running (a queued turn
          // sees what was activated while it waited); once a turn has run,
          // its later attempts keep that snapshot and later activation
          // applies to the next turn.
          await tx.execute(sql`
            SELECT snapshot.id
            FROM workspace_instruction_policy_get_or_create_snapshot(
              ${session.accountId}::uuid,
              ${workspaceId}::uuid,
              ${sessionId}::uuid,
              ${turn.id}::uuid,
              ${input.attemptId}::uuid,
              ${turn.executionGeneration}
            ) snapshot
          `);
          const initiatingHumanSubjectId =
            turn.initiatingHumanSubjectId ??
            (turn.initiatorKind === "subject" ? turn.initiatorSubjectId : null);
          if (initiatingHumanSubjectId) {
            await tx.execute(sql`
              SELECT snapshot.id
              FROM preference_registry_get_or_create_snapshot(
                ${session.accountId}::uuid,
                ${workspaceId}::uuid,
                ${sessionId}::uuid,
                ${turn.id}::uuid,
                ${input.attemptId}::uuid,
                ${turn.executionGeneration}
              ) snapshot
            `);
            // The preference function applies the immutable initiating human
            // only transaction-locally. Clear it before the rest of claim
            // settlement so no unrelated subject-scoped read inherits it.
            await tx.execute(sql`SELECT set_config('opengeni.subject_id', '', true)`);
          }
          return attempt;
        };
        const rejectScheduledTurnBeforeNewAttempt = async (
          turn: typeof schema.sessionTurns.$inferSelect,
          denial: string,
        ): Promise<ClaimSessionWorkForAttemptResult> => {
          if (!turn.scheduledTaskRunId) {
            throw new SessionControlInvariantError(
              `Turn ${turn.id} has no scheduled run for authority rejection`,
            );
          }
          await markScheduledTaskRunAuthorityRejectedInTransaction(tx as unknown as Database, {
            workspaceId,
            sessionId,
            runId: turn.scheduledTaskRunId,
            error: denial,
          });
          await tx
            .update(schema.sessionSystemUpdates)
            .set({ state: "failed" })
            .where(
              and(
                eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, sessionId),
                eq(schema.sessionSystemUpdates.scheduledTaskRunId, turn.scheduledTaskRunId),
                eq(schema.sessionSystemUpdates.state, "pending"),
              ),
            );
          const settled = await failSessionWorkBeforeAttemptClaim(
            tx as unknown as Database,
            workspaceId,
            {
              accountId: session.accountId,
              sessionId,
              workflowId,
              trigger: input.trigger,
              error: denial,
            },
          );
          if (settled.action === "stale") {
            throw new SessionControlInvariantError(
              `Scheduled authority rejection for turn ${turn.id} lost its pre-attempt settlement`,
            );
          }
          return { action: "unclaimed", reason: "no-work" };
        };
        if (session.activeTurnId !== null) {
          const [activeTurnPreview] = await tx
            .select()
            .from(schema.sessionTurns)
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, workspaceId),
                eq(schema.sessionTurns.sessionId, sessionId),
                eq(schema.sessionTurns.id, session.activeTurnId),
              ),
            )
            .limit(1);
          const activeLocks = await lockSessionEventWriteRows(tx as unknown as Database, {
            workspaceId,
            controlLock: "already_locked",
            workspaceLock: "already_locked",
            turnIds: [session.activeTurnId],
            attemptIds: activeTurnPreview?.activeAttemptId
              ? [activeTurnPreview.activeAttemptId]
              : [],
          });
          const activeTurn = activeLocks.turns[0];
          if (
            !activeTurn ||
            activeTurn.sessionId !== sessionId ||
            activeTurn.accountId !== session.accountId ||
            (activeTurn.activeAttemptId !== null &&
              !activeLocks.attempts.some(
                (attempt) =>
                  attempt.id === activeTurn.activeAttemptId &&
                  attempt.sessionId === sessionId &&
                  attempt.turnId === activeTurn.id &&
                  attempt.accountId === session.accountId,
              ))
          ) {
            throw new Error(
              `Session ${sessionId} points to invalid active turn ownership ${session.activeTurnId}`,
            );
          }
          await goalSnapshotForAcceptedTurnInTransaction(tx as unknown as Database, activeTurn);
          const parsedDispatch = readTurnDispatchMetadata(activeTurn?.metadata);
          if (parsedDispatch.kind === "malformed") {
            throw new Error(`Malformed turn dispatch metadata: ${parsedDispatch.reason}`);
          }
          const [pendingInterruption] = activeTurn?.activeAttemptId
            ? await tx
                .select({ id: schema.sessionAttemptInterruptions.id })
                .from(schema.sessionAttemptInterruptions)
                .where(
                  and(
                    eq(schema.sessionAttemptInterruptions.workspaceId, workspaceId),
                    eq(schema.sessionAttemptInterruptions.sessionId, sessionId),
                    eq(schema.sessionAttemptInterruptions.attemptId, activeTurn.activeAttemptId),
                    inArray(schema.sessionAttemptInterruptions.state, [
                      "pending",
                      "delivered",
                      "acknowledged",
                    ]),
                  ),
                )
                .limit(1)
            : [];
          if (pendingInterruption) {
            return { action: "unclaimed", reason: "control-pending" };
          }
          if (
            activeTurn?.status === "running" &&
            activeTurn.activeAttemptId === input.attemptId &&
            parsedDispatch.attempt?.id === input.dispatchId
          ) {
            if (input.attachPendingUpdatesToRunningAttempt) {
              const now = new Date();
              let pendingEventSequenceBeforeOrAt =
                parsedDispatch.attempt?.pendingUpdateBoundarySequence;
              if (pendingEventSequenceBeforeOrAt === undefined) {
                // During a rolling deploy, an old worker can claim this resume
                // before dispatch metadata includes the new boundary, then a
                // new worker can retry the same exact running attempt. The
                // durable response event is the conservative compatibility
                // fence: it includes input already pending before the response
                // without consuming input that arrived after the user resumed.
                const [legacyResumeTrigger] = await tx
                  .select({
                    sequence: schema.sessionEvents.sequence,
                    type: schema.sessionEvents.type,
                  })
                  .from(schema.sessionEvents)
                  .where(
                    and(
                      eq(schema.sessionEvents.workspaceId, workspaceId),
                      eq(schema.sessionEvents.sessionId, sessionId),
                      eq(schema.sessionEvents.id, parsedDispatch.attempt!.triggerEventId),
                    ),
                  )
                  .limit(1);
                if (!legacyResumeTrigger || !isPauseResponseEventType(legacyResumeTrigger.type)) {
                  throw new SessionControlInvariantError(
                    `Running turn ${activeTurn.id} has no pending-update attempt boundary`,
                  );
                }
                pendingEventSequenceBeforeOrAt = legacyResumeTrigger.sequence;
              }
              const delivered = await deliverPendingUpdates(
                session.accountId,
                activeTurn.id,
                activeTurn.executionGeneration,
                session.lastSequence + 1,
                now,
                undefined,
                {
                  pendingEventSequenceBeforeOrAt,
                  receivingTurn: activeTurn,
                },
              );
              await persistDeliveredUpdateBatch(delivered, session.accountId, activeTurn.id);
              await acknowledgeConsumedChildLifecycleNotices(tx as unknown as Database, {
                workspaceId,
                sessionId,
                subjectId:
                  activeTurn.initiatingHumanSubjectId ??
                  (activeTurn.initiatorKind === "subject" ? activeTurn.initiatorSubjectId : null),
                childSessionIds: delivered.childSessionIds,
              });
              if (delivered.events.length > 0) {
                await tx
                  .insert(schema.sessionEvents)
                  .values(
                    withLosslessContentWriteVersion(
                      delivered.events,
                      "payload",
                      "payloadCodecVersion",
                    ),
                  );
              }
            }
            await registerAttempt(activeTurn);
            return {
              action: "claimed",
              turn: mapSessionTurnForExecution(activeTurn),
            };
          }
          if (activeTurn?.status === "requires_action") {
            if (input.trigger.kind !== "approval") {
              return { action: "unclaimed", reason: "no-work" };
            }
            const advancesApproval = await isPauseResponseTriggerOf(
              tx as unknown as Database,
              workspaceId,
              sessionId,
              activeTurn,
              input.trigger.triggerEventId,
            );
            if (!advancesApproval) {
              return { action: "unclaimed", reason: "stale-approval" };
            }
            if (activeTurn.scheduledTaskRunId) {
              const denial = await validateScheduledTargetExecutionAtClaim(
                tx as unknown as Database,
                {
                  accountId: session.accountId,
                  workspaceId,
                  session,
                  runId: activeTurn.scheduledTaskRunId,
                },
              );
              if (denial) return await rejectScheduledTurnBeforeNewAttempt(activeTurn, denial);
            }
            if (parsedDispatch.generation >= Number.MAX_SAFE_INTEGER) {
              throw new Error("Turn dispatch generation exhausted; refusing to wrap or reuse it");
            }
            const now = new Date();
            const dispatchGeneration = parsedDispatch.generation + 1;
            await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
            const [resumed] = await tx
              .update(schema.sessionTurns)
              .set({
                status: "running",
                triggerEventId: input.trigger.triggerEventId,
                temporalWorkflowId: workflowId,
                executionGeneration: sql`${schema.sessionTurns.executionGeneration} + 1`,
                activeAttemptId: input.attemptId,
                metadata: metadataWithTurnDispatchAttempt(activeTurn.metadata, {
                  id: input.dispatchId,
                  generation: dispatchGeneration,
                  triggerEventId: input.trigger.triggerEventId,
                  pendingUpdateBoundarySequence: session.lastSequence,
                }),
                version: sql`${schema.sessionTurns.version} + 1`,
                startedAt: now,
                finishedAt: null,
                updatedAt: now,
              })
              .where(eq(schema.sessionTurns.id, activeTurn.id))
              .returning();
            if (!resumed) throw new Error(`Approval turn not found: ${activeTurn.id}`);
            await tx
              .update(schema.sessions)
              .set({ status: "running", updatedAt: now })
              .where(eq(schema.sessions.id, sessionId));
            await registerAttempt(resumed);
            return {
              action: "claimed",
              // The previous attempt ended cleanly at the pause; nothing was cut off.
              turn: { ...mapSessionTurnForExecution(resumed), resumedFromPause: true },
            };
          }
          if (activeTurn?.status === "recovering" || activeTurn?.status === "waiting_capacity") {
            if (input.trigger.kind !== "next") {
              return { action: "unclaimed", reason: "stale-approval" };
            }
            if (activeTurn.status === "recovering") {
              // Unknown dispatch cannot replay an unwound helper. Positive
              // non-dispatch also cannot replenish its exhausted budget.
              // Control reconciliation clears uncertainty only after exact
              // physical completion. Wakes or loss cannot reset exhaustion.
              if (
                sandboxSetupOutcomeUnknownFromTurnMetadata(activeTurn.metadata) ||
                sandboxSetupRecoveryExhaustedFromTurnMetadata(activeTurn.metadata)
              ) {
                return { action: "unclaimed", reason: "no-work" };
              }
              const lifecycleWait = sandboxLifecycleWaitFromTurnMetadata(activeTurn.metadata);
              if (lifecycleWait) {
                const [lease] = await tx
                  .select({
                    leaseEpoch: schema.sandboxLeases.leaseEpoch,
                    liveness: schema.sandboxLeases.liveness,
                    rotationRequestedAt: schema.sandboxLeases.rotationRequestedAt,
                  })
                  .from(schema.sandboxLeases)
                  .where(
                    and(
                      eq(schema.sandboxLeases.workspaceId, workspaceId),
                      eq(schema.sandboxLeases.sandboxGroupId, lifecycleWait.sandboxGroupId),
                    ),
                  )
                  .limit(1);
                if (sandboxLifecycleWaitIsPending(lifecycleWait, lease)) {
                  return { action: "unclaimed", reason: "no-work" };
                }
              }
            }
            if (activeTurn.status === "waiting_capacity") {
              // A shared-core waiter of any provider (the only kind written after its cutover).
              const coreWaiter = await readSubscriptionCoreWaiterInTransaction(
                tx as unknown as Database,
                {
                  workspaceId,
                  sessionId,
                },
              );

              if (coreWaiter) {
                return { action: "unclaimed", reason: "no-work" };
              }
            }
            if (activeTurn.scheduledTaskRunId) {
              const denial = await validateScheduledTargetExecutionAtClaim(
                tx as unknown as Database,
                {
                  accountId: session.accountId,
                  workspaceId,
                  session,
                  runId: activeTurn.scheduledTaskRunId,
                },
              );
              if (denial) return await rejectScheduledTurnBeforeNewAttempt(activeTurn, denial);
            }
            if (
              activeTurn.status === "recovering" &&
              workerLossResumeExpiredFromTurnMetadata(activeTurn.metadata) ===
                activeTurn.executionGeneration
            ) {
              // The stranded-chat repair found this worker loss unresumed past
              // its window and woke it only so the reconciliation could
              // settle the dead worker's requests. It is not run again: it
              // settles as stopped, and the person continues by sending a
              // message. Pause and blocker waits never set this marker.
              const settled = await failSessionWorkBeforeAttemptClaim(
                tx as unknown as Database,
                workspaceId,
                {
                  accountId: session.accountId,
                  sessionId,
                  workflowId,
                  trigger: input.trigger,
                  error: WORKER_LOST_STOPPED_ERROR,
                  failureCode: "worker_lost",
                },
              );
              if (settled.action === "stale") {
                throw new SessionControlInvariantError(
                  `Stale worker loss for turn ${activeTurn.id} lost its pre-attempt settlement`,
                );
              }
              return { action: "unclaimed", reason: "no-work" };
            }
            if (parsedDispatch.generation >= Number.MAX_SAFE_INTEGER) {
              throw new Error("Turn dispatch generation exhausted; refusing to wrap or reuse it");
            }
            const now = new Date();
            const dispatchGeneration = parsedDispatch.generation + 1;
            await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
            if (readCodexCapacityRecovery(activeTurn.metadata).apiKeyRecheck) {
              await tx.execute(sql`set local opengeni.api_key_capacity_claim_v1 = '1'`);
            }
            const [resumed] = await tx
              .update(schema.sessionTurns)
              .set({
                status: "running",
                temporalWorkflowId: workflowId,
                executionGeneration: sql`${schema.sessionTurns.executionGeneration} + 1`,
                activeAttemptId: input.attemptId,
                metadata: metadataWithTurnDispatchAttempt(
                  metadataWithoutSandboxLifecycleWait(activeTurn.metadata),
                  {
                    id: input.dispatchId,
                    generation: dispatchGeneration,
                    triggerEventId: activeTurn.triggerEventId,
                    pendingUpdateBoundarySequence: session.lastSequence,
                  },
                ),
                version: sql`${schema.sessionTurns.version} + 1`,
                startedAt: now,
                finishedAt: null,
                updatedAt: now,
              })
              .where(eq(schema.sessionTurns.id, activeTurn.id))
              .returning();
            if (!resumed) throw new Error(`Recovering turn not found: ${activeTurn.id}`);
            await tx
              .update(schema.sessions)
              .set({
                status: "running",
                updatedAt: now,
              })
              .where(eq(schema.sessions.id, sessionId));
            await registerAttempt(resumed);
            return {
              action: "claimed",
              turn: mapSessionTurnForExecution(resumed),
            };
          }
          if (activeTurn?.status === "running") {
            return { action: "unclaimed", reason: "no-work" };
          }
          throw new Error(
            `Session ${sessionId} has non-runnable active turn ${session.activeTurnId} (${activeTurn?.status ?? "missing"})`,
          );
        }

        // Row Steer deliberately detaches the superseded logical turn from the
        // session before its exact executing attempt has acknowledged the
        // interruption. The first-class live attempt remains the sandbox/write
        // owner during that short interval. Never let the replacement claim
        // until settlement closes that owner; otherwise the live-session
        // uniqueness fence would surface as an opaque database error and, more
        // importantly, two attempts could contend for the same session state.
        const [detachedLiveAttemptPreview] = await tx
          .select({
            id: schema.sessionTurnAttempts.id,
            turnId: schema.sessionTurnAttempts.turnId,
          })
          .from(schema.sessionTurnAttempts)
          .where(
            and(
              eq(schema.sessionTurnAttempts.workspaceId, workspaceId),
              eq(schema.sessionTurnAttempts.sessionId, sessionId),
              inArray(schema.sessionTurnAttempts.state, ["claimed", "running"]),
            ),
          )
          .limit(1);
        const detachedLocks = detachedLiveAttemptPreview
          ? await lockSessionEventWriteRows(tx as unknown as Database, {
              workspaceId,
              controlLock: "already_locked",
              workspaceLock: "already_locked",
              turnIds: [detachedLiveAttemptPreview.turnId],
              attemptIds: [detachedLiveAttemptPreview.id],
            })
          : null;
        const detachedLiveAttempt = detachedLocks?.attempts[0];
        const detachedTurn = detachedLocks?.turns[0];
        if (detachedLiveAttemptPreview) {
          if (
            !detachedLiveAttempt ||
            !detachedTurn ||
            detachedLiveAttempt.accountId !== session.accountId ||
            detachedLiveAttempt.sessionId !== sessionId ||
            detachedLiveAttempt.turnId !== detachedTurn.id ||
            detachedTurn.accountId !== session.accountId ||
            detachedTurn.sessionId !== sessionId
          ) {
            throw new Error(
              `Detached live attempt ${detachedLiveAttemptPreview.id} lost ownership`,
            );
          }
          return { action: "unclaimed", reason: "control-pending" };
        }

        if (input.trigger.kind === "approval") {
          return { action: "unclaimed", reason: "stale-approval" };
        }

        const [pendingAgentSteer] = await tx
          .select({ id: schema.sessionSystemUpdates.id })
          .from(schema.sessionSystemUpdates)
          .where(
            and(
              eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
              eq(schema.sessionSystemUpdates.sessionId, sessionId),
              eq(schema.sessionSystemUpdates.kind, "agent_steer_instruction"),
              eq(schema.sessionSystemUpdates.state, "pending"),
            ),
          )
          .orderBy(
            desc(schema.sessionSystemUpdates.createdAt),
            desc(schema.sessionSystemUpdates.id),
          )
          .limit(1)
          .for("update");
        // A human/API Steer is the newest explicit replacement direction. It
        // must claim next even when an older Agent Steer is pending; the
        // internal instruction is delivered as context on that same human turn
        // instead of manufacturing another system inference ahead of it.
        // Ordinary queued sends retain the established Agent-Steer priority.
        const { batch: queuedBatch, waiting: waitingMessages } =
          await selectQueuedSessionClaimBatch(
            tx as unknown as Database,
            session,
            Boolean(pendingAgentSteer),
          );
        const queuedTurnRow = queuedBatch.at(-1);
        for (const member of queuedBatch) {
          await goalSnapshotForAcceptedTurnInTransaction(tx as unknown as Database, member);
        }
        const queuedTurn = queuedTurnRow
          ? {
              id: queuedTurnRow.id,
              trigger_event_id: queuedTurnRow.triggerEventId,
              metadata: queuedTurnRow.metadata,
            }
          : undefined;
        const id = queuedTurn?.id;
        if (!id) {
          // Manual compaction is a first-class maintenance execution, never
          // prompt queue work. A waiting human/API prompt stays ahead because
          // its normal turn will consume the same durable request before its
          // first model call. Only an otherwise-idle session creates this
          // born-running execution so compaction happens immediately without a
          // fake conversation message, tools, or sandbox work.
          if (session.compactRequested) {
            const now = new Date();
            const turnId = crypto.randomUUID();
            const triggerEventId = crypto.randomUUID();
            const dispatchGeneration = 1;
            const compactionInitiator: FrozenTurnInitiator = {
              initiator: {
                kind: "service",
                subjectId: "compaction",
                label: "Opengeni compaction",
              },
              context: {},
            };
            const [{ position } = { position: 1 }] = await tx
              .select({
                position: sql<number>`coalesce(max(${schema.sessionTurns.position}), 0) + 1`,
              })
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, workspaceId),
                  eq(schema.sessionTurns.sessionId, sessionId),
                ),
              );
            const latestStarted = await latestStartedSessionTurnRow(
              tx as unknown as Database,
              workspaceId,
              sessionId,
            );
            const [effectivePolicy] = await withEffectiveSessionPolicy(
              tx as unknown as Database,
              workspaceId,
              [session],
            );
            const compactionInitiatingHumanSubjectId =
              latestStarted?.initiatingHumanSubjectId ??
              (latestStarted?.initiatorKind === "subject"
                ? latestStarted.initiatorSubjectId
                : null);
            // Compaction continues the turn it compacts after, so it runs with
            // that person's current connection accounts, resolved like an
            // internal update continuing the same turn. The request then
            // carries the same connector and personal tools as the turn before
            // it and reuses its cached prompt prefix. A carried principal that
            // is not the turn's person, or not a private session's owner, never
            // lends personal accounts. A compaction turn cannot carry an
            // external link's permission ceiling or a credential restriction
            // forward, so a turn with either gives it no connection accounts
            // and no intent at all.
            let compactionPersonalConnectionDelegations: McpPersonalConnectionDelegation[] = [];
            let compactionMcpAccountBindings: McpConnectionAccountBinding[] = [];
            let compactionConnectionAccountMetadata: Record<string, unknown> = {};
            // A stored intent the current schema no longer reads lends nothing
            // and is not carried forward; it never fails the claim.
            let compactionConnectionAccountIntent: ConnectionAccountIntent | null = null;
            try {
              compactionConnectionAccountIntent = latestStarted
                ? parseConnectionAccountIntent(latestStarted.connectionAccountIntent)
                : null;
            } catch (error) {
              compactionConnectionAccountMetadata = {
                connectionAccountsUnresolved: unresolvedConnectionAccountsRecord(error),
              };
            }
            // In a savepoint, so a failed read lends nothing instead of
            // failing the claim.
            const compactedTurnHasNoExternalLink = async (compactedTurnId: string) => {
              try {
                const rows = await tx.transaction(
                  async (savepoint) =>
                    await savepoint.execute<{ present: number }>(sql`
                      select 1 as present from external_link_turn_authorities
                      where account_id = ${session.accountId}
                        and workspace_id = ${workspaceId}
                        and turn_id = ${compactedTurnId}
                      limit 1
                    `),
                );
                return rows.length === 0;
              } catch (error) {
                compactionConnectionAccountMetadata = {
                  connectionAccountsUnresolved: unresolvedConnectionAccountsRecord(error),
                };
                return false;
              }
            };
            const compactionAuthorityBorrowable =
              latestStarted !== null &&
              compactionConnectionAccountIntent !== null &&
              !carriesCredentialRestriction(
                latestStarted.initiatorContext,
                latestStarted.metadata,
              ) &&
              !carriesCredentialRestriction(null, session.metadata) &&
              (await compactedTurnHasNoExternalLink(latestStarted.id));
            if (
              compactionAuthorityBorrowable &&
              compactionConnectionAccountIntent &&
              input.resolveContinuedConnectionAccounts
            ) {
              const resolveContinuedConnectionAccounts = input.resolveContinuedConnectionAccounts;
              const claimedSession = session;
              const principal = compactionConnectionAccountIntent.principal;
              const principalMayLend =
                principal.kind === "subject" &&
                principal.subjectId === compactionInitiatingHumanSubjectId &&
                (claimedSession.visibility !== "user_private" ||
                  principal.subjectId === claimedSession.ownerSubjectId?.trim());
              const intent: ConnectionAccountIntent =
                principal.kind === "subject" && !principalMayLend
                  ? { ...compactionConnectionAccountIntent, principal: { kind: "none" } }
                  : compactionConnectionAccountIntent;
              const lendingSubjectId =
                intent.principal.kind === "subject" ? intent.principal.subjectId : null;
              try {
                // A savepoint, so a failed resolution leaves the claim usable.
                // Maintenance is never blocked by connection accounts: without
                // them it runs as before, with only the session's shared tools.
                const resolved = await tx.transaction(async (savepoint) => {
                  const connectorMetadata = await sessionMcpServerMetadataForSessions(
                    savepoint as unknown as Database,
                    workspaceId,
                    [sessionId],
                  );
                  const result = await resolveContinuedConnectionAccounts(
                    savepoint as unknown as Database,
                    {
                      sessionId,
                      session: mapSessionWithoutSkills(
                        claimedSession,
                        serializeEffectiveSessionControl(effectiveControl),
                        connectorMetadata.get(sessionId) ?? [],
                      ),
                      intent,
                    },
                  );
                  const delegations = parsedPersonalConnectionDelegations(
                    result.personalConnectionDelegations,
                    `session_turns:${workspaceId}:${sessionId}:${turnId}:compaction`,
                  );
                  const bindings = parseAcceptedMcpAccountBindings(result.mcpAccountBindings) ?? [];
                  if (
                    delegations.some(
                      (delegation) => delegation.ownerSubjectId !== lendingSubjectId,
                    ) ||
                    bindings.some(
                      (binding) =>
                        binding.subjectScope === "subject" &&
                        binding.ownerSubjectId !== lendingSubjectId,
                    )
                  ) {
                    throw new CompactionConnectionAccountRefusal();
                  }
                  return { delegations, bindings, gaps: (result.gaps ?? []).slice(0, 32) };
                });
                compactionPersonalConnectionDelegations = resolved.delegations;
                compactionMcpAccountBindings = resolved.bindings;
                if (resolved.gaps.length > 0) {
                  compactionConnectionAccountMetadata = { connectionAccountGaps: resolved.gaps };
                }
              } catch (error) {
                // A lost connection fails the turn insert below instead. The
                // worker reports this record; it never carries the message.
                compactionConnectionAccountMetadata = {
                  connectionAccountsUnresolved: unresolvedConnectionAccountsRecord(error),
                };
              }
            }
            await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
            const sharedCompactionPool = latestStarted
              ? null
              : await sharedPoolSubscriptionAuthoritySnapshotsInTransaction(
                  tx as unknown as Database,
                  workspaceId,
                );
            const compactionIntent = compactionAuthorityBorrowable
              ? compactionConnectionAccountIntent
              : null;
            type CompactionAccounts = {
              delegations: McpPersonalConnectionDelegation[];
              bindings: McpConnectionAccountBinding[];
              metadata: Record<string, unknown>;
            };
            const insertCompactionTurn = async (writer: typeof tx, accounts: CompactionAccounts) =>
              await insertSessionTurn(writer as unknown as Database, {
                turn: {
                  id: turnId,
                  accountId: session.accountId,
                  workspaceId,
                  sessionId,
                  triggerEventId,
                  temporalWorkflowId: workflowId,
                  status: "running",
                  executionGeneration: 1,
                  activeAttemptId: input.attemptId,
                  position: Number(position),
                  prompt: "",
                  resources: [],
                  tools: [],
                  model: effectivePolicy!.model,
                  reasoningEffort: reasoningEffortForMetadata(
                    { reasoningEffort: effectivePolicy!.reasoningEffort },
                    session.reasoningEffort as ReasoningEffort,
                  ),
                  latencyMode: latencyModeForMetadata(
                    { latencyMode: effectivePolicy!.latencyMode },
                    session.latencyMode as LatencyMode,
                  ),
                  sandboxBackend: latestStarted?.sandboxBackend ?? session.sandboxBackend,
                  sandboxOs: latestStarted?.sandboxOs ?? session.sandboxOs,
                  metadata: metadataWithTurnDispatchAttempt(
                    {
                      executionKind: "context_compaction",
                      ...accounts.metadata,
                    },
                    {
                      id: input.dispatchId,
                      generation: dispatchGeneration,
                      triggerEventId,
                    },
                  ),
                  startedAt: now,
                  createdAt: now,
                  updatedAt: now,
                },
                origin: {
                  source: "compaction",
                  // Maintenance continues the session's work; keep the
                  // surface of the turn it compacts after.
                  surface: sessionTurnSurfaceOrNull(latestStarted?.surface),
                  // Inherited by the database from the session's latest turn.
                  billingOrigin: null,
                },
                authority: {
                  initiator: compactionInitiator,
                  initiatingHumanSubjectId: compactionInitiatingHumanSubjectId,
                  personalConnectionDelegations: accounts.delegations,
                  mcpAccountBindings: accounts.bindings,
                  // Only a borrowable turn's intent is carried, so later
                  // work continuing this compaction never resolves accounts
                  // the compacted turn could not lend.
                  connectionAccountIntent: compactionIntent,
                  xaiProviderAccountAuthoritySnapshot:
                    latestStarted?.xaiProviderAccountAuthoritySnapshot ?? sharedCompactionPool!.xai,
                  claudeProviderAccountAuthoritySnapshot:
                    latestStarted?.claudeProviderAccountAuthoritySnapshot ??
                    sharedCompactionPool!.claude,
                  // The immutable v2 accepted authority of the turn this
                  // compacts after. A session with no started turn, or one
                  // whose turn predates v2 authority, has none: the empty
                  // value, shared capacity only.
                  subscriptionAuthority: subscriptionAuthorityV2OrEmpty(
                    latestStarted?.subscriptionAuthority,
                  ),
                  executionContextTurnId: null,
                  scheduledTaskRunId: null,
                },
                distinguishAuthorityCopyFailure: true,
              });
            let compactionTurn: Awaited<ReturnType<typeof insertCompactionTurn>> | undefined;
            if (
              compactionPersonalConnectionDelegations.length > 0 ||
              compactionMcpAccountBindings.length > 0
            ) {
              try {
                // Acceptance re-checks live authority in the turn's triggers.
                // A refusal falls back to no accounts instead of failing the
                // claim, so the pending request can still run.
                // The causal-human binding the insert sets is savepoint-local:
                // it stays set for the rest of the claim once released (as on
                // the internal-update path) and is rolled back on refusal.
                compactionTurn = await tx.transaction(
                  async (savepoint) =>
                    await insertCompactionTurn(savepoint as unknown as typeof tx, {
                      delegations: compactionPersonalConnectionDelegations,
                      bindings: compactionMcpAccountBindings,
                      metadata: compactionConnectionAccountMetadata,
                    }),
                );
              } catch (error) {
                // Only the acceptance triggers' refusal falls back. A failed
                // authority copy fails the claim, as it did when the copy ran
                // after the savepoint.
                if (error instanceof SessionTurnAuthorityCopyError) throw error.cause;
                compactionTurn = undefined;
                compactionConnectionAccountMetadata = {
                  connectionAccountsUnresolved: unresolvedConnectionAccountsRecord(
                    error,
                    "acceptance_refused",
                  ),
                };
              }
            }
            compactionTurn ??= await insertCompactionTurn(tx, {
              delegations: [],
              bindings: [],
              metadata: compactionConnectionAccountMetadata,
            });
            await registerAttempt(compactionTurn);
            const [requestedEvent] = await tx
              .insert(schema.sessionEvents)
              .values(
                withLosslessContentWriteVersion(
                  {
                    id: triggerEventId,
                    accountId: session.accountId,
                    workspaceId,
                    sessionId,
                    turnId,
                    turnGeneration: compactionTurn.executionGeneration,
                    turnAttemptId: input.attemptId,
                    turnAssociation: "current",
                    sequence: session.lastSequence + 1,
                    type: "session.context.compaction.requested",
                    payload: {
                      // A worker-requested idle checkpoint is labeled
                      // proactive; /compact and older unlabeled requests
                      // remain operator.
                      trigger: session.compactRequestTrigger ?? "operator",
                      initiator: compactionInitiator.initiator,
                    },
                    occurredAt: now,
                  },
                  "payload",
                  "payloadCodecVersion",
                ),
              )
              .returning();
            if (!requestedEvent) {
              throw new Error("Failed to create context compaction trigger event");
            }
            await tx
              .update(schema.sessions)
              .set({
                status: "running",
                activeTurnId: turnId,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.sessions.workspaceId, workspaceId),
                  eq(schema.sessions.id, sessionId),
                ),
              );
            return {
              action: "claimed",
              turn: mapSessionTurnForExecution(compactionTurn),
            };
          }

          // Machine updates that were already pending at a terminal compaction
          // failure must not turn it into an autonomous retry loop: they stay
          // held and attach to the next human/API, Steer, explicitly requested
          // Compact, or newer machine input. Input committed after the failure
          // is new truth; it makes one attempt and the held backlog rides along.
          const inputHold = pendingAgentSteer
            ? null
            : await sessionInputHoldTx(tx as unknown as Database, workspaceId, sessionId);
          const commandWait = await sessionInputWaitStateTx(tx, workspaceId, sessionId, session);
          const wakeClasses = await pendingSystemUpdateWakeClassesTx(tx, workspaceId, sessionId, {
            hold: inputHold,
          });
          if (
            !wakeClasses.immediate &&
            !wakeClasses.deferred &&
            !(wakeClasses.command && commandWait.disposition === "held")
          ) {
            return { action: "unclaimed", reason: "no-work" };
          }

          const pendingUpdates = await tx
            .select({ id: schema.sessionSystemUpdates.id })
            .from(schema.sessionSystemUpdates)
            .where(
              and(
                eq(schema.sessionSystemUpdates.workspaceId, workspaceId),
                eq(schema.sessionSystemUpdates.sessionId, sessionId),
                eq(schema.sessionSystemUpdates.state, "pending"),
              ),
            )
            .limit(1)
            .for("update");
          if (pendingUpdates.length === 0) {
            return { action: "unclaimed", reason: "no-work" };
          }

          const now = new Date();
          const turnId = crypto.randomUUID();
          const triggerEventId = crypto.randomUUID();
          const [{ position } = { position: 1 }] = await tx
            .select({
              position: sql<number>`coalesce(max(${schema.sessionTurns.position}), 0) + 1`,
            })
            .from(schema.sessionTurns)
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, workspaceId),
                eq(schema.sessionTurns.sessionId, sessionId),
              ),
            );
          const delivered = await deliverPendingUpdates(
            session.accountId,
            turnId,
            1,
            session.lastSequence + 1,
            now,
            triggerEventId,
            { commandOnlyMayRun: commandWait.disposition === "held" },
          );
          if (delivered.count === 0) {
            if (delivered.events.length > 0) {
              await tx
                .insert(schema.sessionEvents)
                .values(
                  withLosslessContentWriteVersion(
                    delivered.events,
                    "payload",
                    "payloadCodecVersion",
                  ),
                );
              await tx
                .update(schema.sessions)
                .set({
                  status: "idle",
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(schema.sessions.workspaceId, workspaceId),
                    eq(schema.sessions.id, sessionId),
                  ),
                );
            }
            return { action: "unclaimed", reason: "no-work" };
          }
          const goalUpdate = delivered.updates.find(
            (update) => update.payload.type === "goal_continuation",
          );
          const pureGoalUpdate =
            delivered.updates.length > 0 &&
            delivered.updates.every((update) => update.payload.type === "goal_continuation")
              ? goalUpdate
              : undefined;
          const agentSteerUpdate = delivered.updates.find(
            (update) => update.kind === "agent_steer_instruction",
          );
          // Goal policy/routing survives unrelated coalesced notices. Only an
          // Agent Steer is a stronger causal command and therefore suppresses
          // goal routing for this inference.
          const routingGoalUpdate = agentSteerUpdate ? undefined : goalUpdate;
          const agentCommandUpdate =
            agentSteerUpdate ?? delivered.updates.find((update) => update.kind === "agent_message");
          const internalUpdateInitiator = (provenanceError?: string): FrozenTurnInitiator => ({
            initiator: {
              kind: "service",
              subjectId: "internal-update",
              label: "Opengeni internal update",
            },
            context: {
              updateIds: delivered.updates.map((update) => update.id),
              ...(provenanceError ? { provenanceError } : {}),
            },
          });
          let internalInitiator: FrozenTurnInitiator;
          const receiverContext = delivered.receiverContext;
          const authorityUpdate = delivered.updates[0];
          if (!authorityUpdate) throw new Error("Delivered update batch has no authority source");
          const frozenPersonalConnectionDelegations = parsedPersonalConnectionDelegations(
            receiverContext?.personalConnectionDelegations ??
              authorityUpdate.personalConnectionDelegations,
            `session_system_updates:${workspaceId}:${sessionId}:${authorityUpdate.id}`,
          );
          // The receiving context's own authority already fits this session;
          // a sender's (an agent message or steer) is fitted to its repositories.
          let internalPersonalConnectionDelegations = receiverContext
            ? frozenPersonalConnectionDelegations
            : projectPersonalGitHubDelegationsOntoResources(
                frozenPersonalConnectionDelegations,
                session.resources,
              );
          const droppedGitHubOwner = receiverContext
            ? null
            : droppedPersonalGitHubOwner(
                frozenPersonalConnectionDelegations,
                internalPersonalConnectionDelegations,
              );
          const internalXaiAuthority = receiverContext
            ? subscriptionExecutionAuthorityFromTurn(receiverContext, "xai")
            : frozenXaiExecutionAuthority(authorityUpdate);
          const internalClaudeAuthority = receiverContext
            ? subscriptionExecutionAuthorityFromTurn(receiverContext, "claude")
            : frozenClaudeExecutionAuthority(authorityUpdate);
          // Informational input retains the receiving context. Explicit control
          // and restricted/foreign requests retain their admitted source.
          if (receiverContext) {
            internalInitiator = {
              initiator: {
                kind: "service",
                subjectId: "internal-update",
                label: "Opengeni internal update",
              },
              initiatingHumanSubjectId: turnHuman(receiverContext),
              context: contextForCausalTurn(
                {},
                {
                  initiator: initiatorFromStorage(
                    receiverContext.initiatorKind,
                    receiverContext.initiatorSubjectId,
                    receiverContext.initiatorContext,
                  ),
                  context: receiverContext.initiatorContext,
                },
                { sessionId, turnId: receiverContext.id },
              ),
            };
          } else if (agentCommandUpdate) {
            const actor = agentCommandCausalActor(agentCommandUpdate);
            if (!actor) {
              // Corrupt/hand-inserted historical rows must not wedge every
              // recovery claim forever. Fail closed to a named service actor
              // while retaining a bounded, non-secret diagnostic marker.
              internalInitiator = internalUpdateInitiator(
                `${agentCommandUpdate.kind === "agent_message" ? "agent_message" : "agent_steer"}_lineage_incomplete`,
              );
            } else {
              try {
                internalInitiator = await frozenInitiatorForCommandActor(
                  tx as unknown as Database,
                  workspaceId,
                  {
                    type: "agent_attempt",
                    sessionId: actor.sessionId,
                    turnId: actor.turnId,
                    attemptId: actor.attemptId,
                    executionGeneration: actor.executionGeneration,
                  },
                );
              } catch (error) {
                if (
                  error instanceof Error &&
                  error.message.startsWith("Agent initiator turn not found:")
                ) {
                  internalInitiator = internalUpdateInitiator(
                    `${agentCommandUpdate.kind === "agent_message" ? "agent_message" : "agent_steer"}_source_turn_missing`,
                  );
                } else {
                  throw error;
                }
              }
            }
          } else if (pureGoalUpdate) {
            internalInitiator = {
              initiator: {
                kind: "service",
                subjectId: "goal-continuation",
                label: "Opengeni goal continuation",
              },
              context: {
                updateIds: delivered.updates.map((update) => update.id),
                ...(typeof pureGoalUpdate.payload.goalId === "string"
                  ? { goalId: pureGoalUpdate.payload.goalId }
                  : {}),
              },
            };
          } else if (
            delivered.updates.length > 0 &&
            delivered.updates.every((update) => update.kind === "scheduled_occurrence")
          ) {
            internalInitiator = {
              initiator: {
                kind: "service",
                subjectId: "scheduler",
                label: "OpenGeni scheduler",
              },
              context: {
                updateIds: delivered.updates.map((update) => update.id),
                scheduledRunIds: delivered.updates.map((update) => update.sourceId),
              },
            };
          } else {
            internalInitiator = internalUpdateInitiator();
          }
          // Batch identity belongs to this accepted inference, not its sender's
          // earlier batch. Preserve every other frozen service/agent context key.
          internalInitiator.context = {
            ...internalInitiator.context,
            updateIds: delivered.updates.map((update) => update.id),
          };
          if (delivered.event) {
            delivered.event.payload = {
              ...(delivered.event.payload as Record<string, unknown>),
              initiator: internalInitiator.initiator,
            };
          }
          const goalPolicy =
            routingGoalUpdate?.payload.policy &&
            typeof routingGoalUpdate.payload.policy === "object"
              ? (routingGoalUpdate.payload.policy as Record<string, unknown>)
              : null;
          let frozenTurnExecutionPolicy = goalPolicy?.turnExecutionPolicy
            ? TurnExecutionPolicyV1.parse(goalPolicy.turnExecutionPolicy)
            : null;
          const latestStarted = await latestStartedSessionTurnRow(
            tx as unknown as Database,
            workspaceId,
            sessionId,
          );
          const [effectivePolicy] = await withEffectiveSessionPolicy(
            tx as unknown as Database,
            workspaceId,
            [session],
          );
          let model =
            typeof goalPolicy?.model === "string" ? goalPolicy.model : effectivePolicy!.model;
          let reasoningEffort = reasoningEffortForMetadata(
            {
              reasoningEffort: goalPolicy?.reasoningEffort ?? effectivePolicy!.reasoningEffort,
            },
            session.reasoningEffort as ReasoningEffort,
          );
          let latencyMode = latencyModeForMetadata(
            {
              latencyMode: goalPolicy?.latencyMode ?? effectivePolicy!.latencyMode,
            },
            session.latencyMode as LatencyMode,
          );
          let tools = Array.isArray(goalPolicy?.tools)
            ? goalPolicy.tools
            : (receiverContext?.tools ?? latestStarted?.tools ?? session.tools);
          let sandboxBackend =
            typeof goalPolicy?.sandboxBackend === "string"
              ? goalPolicy.sandboxBackend
              : (latestStarted?.sandboxBackend ?? session.sandboxBackend);
          const scheduledTaskRunId = delivered.updates[0]?.scheduledTaskRunId ?? null;
          // A scheduled occurrence or another agent's message is a new request;
          // any other machine input continues the session's latest surface.
          const internalSurface: SessionTurnSurface | null = scheduledTaskRunId
            ? "scheduled"
            : agentCommandUpdate
              ? "agent"
              : sessionTurnSurfaceOrNull(latestStarted?.surface);
          let scheduledEffectiveMcpServerIds: string[] | null = null;
          let scheduledFirstPartyMcpTools: FirstPartyMcpToolName[] | null = null;
          let scheduledConnectionAccountIntent: ConnectionAccountIntent | null = null;
          // A caller's credential ceiling carried by a scheduled policy that no
          // longer describes the turn's model settings (see below).
          let scheduledCredentialRestriction = false;
          let sandboxOs = latestStarted?.sandboxOs ?? session.sandboxOs;
          if (scheduledTaskRunId) {
            const [scheduledRun] = await tx
              .select({
                acceptedExecutionSnapshot: schema.scheduledTaskRuns.acceptedExecutionSnapshot,
              })
              .from(schema.scheduledTaskRuns)
              .where(
                and(
                  eq(schema.scheduledTaskRuns.id, scheduledTaskRunId),
                  eq(schema.scheduledTaskRuns.accountId, session.accountId),
                  eq(schema.scheduledTaskRuns.workspaceId, workspaceId),
                  eq(schema.scheduledTaskRuns.sessionId, sessionId),
                ),
              )
              .limit(1);
            if (!scheduledRun?.acceptedExecutionSnapshot) {
              throw new Error("scheduled turn is missing accepted execution truth");
            }
            const accepted = ScheduledTaskRunAcceptedExecution.parse(
              scheduledRun.acceptedExecutionSnapshot,
            );
            scheduledConnectionAccountIntent = accepted.connectionAccountIntent ?? null;
            // A task's accepted service provenance is immutable, just like
            // its execution policy. Never consult a mutable task or borrow
            // the session creator's human for this occurrence.
            if (delivered.updates.every((update) => update.kind === "scheduled_occurrence")) {
              internalInitiator = frozenScheduledOccurrenceInitiator(
                accepted.task,
                internalInitiator,
              );
              if (delivered.event) {
                delivered.event.payload = {
                  ...(delivered.event.payload as Record<string, unknown>),
                  initiator: internalInitiator.initiator,
                };
              }
            }
            frozenTurnExecutionPolicy = accepted.turnExecutionPolicy
              ? TurnExecutionPolicyV1.parse(accepted.turnExecutionPolicy)
              : null;
            const targetPolicy = accepted.targetSessionExecution;
            if (targetPolicy) {
              scheduledEffectiveMcpServerIds = targetPolicy.effectiveMcpServerIds;
              scheduledFirstPartyMcpTools =
                targetPolicy.effectiveFirstPartyMcpTools ?? targetPolicy.firstPartyMcpTools;
              const targetMcpServers = await tx
                .select({ id: schema.sessionMcpServers.serverId })
                .from(schema.sessionMcpServers)
                .where(
                  and(
                    eq(schema.sessionMcpServers.workspaceId, workspaceId),
                    eq(schema.sessionMcpServers.sessionId, sessionId),
                  ),
                )
                .orderBy(asc(schema.sessionMcpServers.serverId));
              if (
                targetPolicy.sessionId !== sessionId ||
                (targetPolicy.visibility !== session.visibility &&
                  !(
                    targetPolicy.visibility === "user_private" &&
                    session.visibility === "workspace_shared"
                  )) ||
                targetPolicy.authorityEpoch < session.executionAuthorityEpoch ||
                targetPolicy.authorityEpoch > session.authorityEpoch ||
                stableJson(targetPolicy.firstPartyMcpTools) !==
                  stableJson(session.firstPartyMcpTools) ||
                stableJson(targetPolicy.firstPartyMcpPermissions) !==
                  stableJson(session.firstPartyMcpPermissions ?? null) ||
                stableJson(targetPolicy.toolPolicy) !== stableJson(session.toolPolicy) ||
                stableJson(targetPolicy.mcpServerIds) !==
                  stableJson(targetMcpServers.map((server) => server.id)) ||
                targetPolicy.toolPolicyVersion !== session.toolPolicyVersion ||
                targetPolicy.rigId !== (session.rigId ?? null) ||
                targetPolicy.rigVersionId !== (session.rigVersionId ?? null) ||
                targetPolicy.maxNestedAgentDepthOverride !==
                  (session.maxNestedAgentDepthOverride ?? null) ||
                targetPolicy.effectiveMaxNestedAgentDepth !== session.effectiveMaxNestedAgentDepth
              ) {
                throw new Error("scheduled target execution session authority changed");
              }
              // The turn runs on the chat's model settings as they are when
              // it is created, like every other turn in this chat. The
              // settings accepted at admission only admitted the occurrence:
              // one held behind other work follows a later model switch.
              // Tools, sandbox and authority stay exactly as accepted.
              model = effectivePolicy!.model;
              reasoningEffort = reasoningEffortForMetadata(
                { reasoningEffort: effectivePolicy!.reasoningEffort },
                session.reasoningEffort as ReasoningEffort,
              );
              latencyMode = latencyModeForMetadata(
                { latencyMode: effectivePolicy!.latencyMode },
                session.latencyMode as LatencyMode,
              );
              if (
                model !== targetPolicy.model ||
                reasoningEffort !== targetPolicy.reasoningEffort ||
                latencyMode !== targetPolicy.latencyMode
              ) {
                // The accepted policy was resolved for the earlier settings.
                // The worker resolves this turn's policy from its model, as
                // for any other turn in the chat; a caller's credential
                // ceiling on the occurrence still applies.
                scheduledCredentialRestriction =
                  frozenTurnExecutionPolicy?.credentialRestriction === "developer_setup";
                frozenTurnExecutionPolicy = null;
              }
              tools = targetPolicy.tools;
              sandboxBackend = targetPolicy.sandboxBackend;
              sandboxOs = targetPolicy.sandboxOs;
            } else {
              model = accepted.resolvedModel;
              reasoningEffort = accepted.resolvedReasoningEffort;
              latencyMode = accepted.resolvedLatencyMode;
              tools = accepted.resolvedTools;
              sandboxBackend = accepted.resolvedSandboxBackend;
              sandboxOs = accepted.resolvedSandboxOs;
            }
          }
          const scheduledTaskCausalHuman = scheduledTaskRunId
            ? await scheduledTaskRunCausalHumanInTransaction(tx as unknown as Database, {
                accountId: session.accountId,
                workspaceId,
                runId: scheduledTaskRunId,
              })
            : null;
          let initiatingHumanSubjectId =
            internalInitiator.initiatingHumanSubjectId ??
            (internalInitiator.initiator.kind === "subject"
              ? internalInitiator.initiator.subjectId
              : null);
          const connectionAuthoritySubjectValue =
            !receiverContext &&
            authorityUpdate.lineage &&
            typeof authorityUpdate.lineage === "object" &&
            !Array.isArray(authorityUpdate.lineage)
              ? (authorityUpdate.lineage as Record<string, unknown>).connectionAuthoritySubjectId
              : null;
          const connectionAuthoritySubjectId =
            typeof connectionAuthoritySubjectValue === "string" &&
            connectionAuthoritySubjectValue.trim().length > 0
              ? connectionAuthoritySubjectValue
              : null;
          if (connectionAuthoritySubjectId) {
            if (
              initiatingHumanSubjectId &&
              initiatingHumanSubjectId !== connectionAuthoritySubjectId
            ) {
              throw new Error(
                "system-update connection authority subject does not match turn provenance",
              );
            }
            initiatingHumanSubjectId = connectionAuthoritySubjectId;
          }
          const causalHumanTurnId =
            receiverContext?.id ??
            delivered.updates
              .map((update) => systemUpdateCausalHumanTurnId(update))
              .find((causalTurnId): causalTurnId is string => causalTurnId !== null);
          // The account intent this inference continues: the receiving
          // context's, or the causal turn's in this session. A scheduled
          // occurrence was resolved at its own admission. Another agent's
          // message or Steer outside a receiving context acts with its
          // sender's exact accounts; delivered into this session's receiving
          // context it runs on that context's authority, so it continues the
          // context's intent like any other input there. Copying the context's
          // accounts instead would keep a chat driven by agent messages on the
          // accounts its person had at their last message, including a
          // superseded connection generation after a reconnect.
          let continuedConnectionAccountIntent: ConnectionAccountIntent | null =
            receiverContext && !scheduledTaskRunId
              ? parseConnectionAccountIntent(receiverContext.connectionAccountIntent)
              : null;
          if (causalHumanTurnId) {
            // Child lifecycle notices freeze the parent turn that spawned the
            // child. Resolve that exact row on the receiving parent session;
            // never substitute the latest human turn, whose authority may be
            // unrelated by the time the child finishes.
            const [causalTurn] = await tx
              .select({
                initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
                initiatorKind: schema.sessionTurns.initiatorKind,
                initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
                initiatorContext: schema.sessionTurns.initiatorContext,
                connectionAccountIntent: schema.sessionTurns.connectionAccountIntent,
              })
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, workspaceId),
                  eq(schema.sessionTurns.sessionId, sessionId),
                  eq(schema.sessionTurns.id, causalHumanTurnId),
                ),
              )
              .limit(1);
            if (causalTurn && !receiverContext && !scheduledTaskRunId && !agentCommandUpdate) {
              continuedConnectionAccountIntent = parseConnectionAccountIntent(
                causalTurn.connectionAccountIntent,
              );
            }
            if (causalTurn) {
              internalInitiator.context = contextForCausalTurn(
                internalInitiator.context,
                {
                  initiator: initiatorFromStorage(
                    causalTurn.initiatorKind,
                    causalTurn.initiatorSubjectId,
                    causalTurn.initiatorContext,
                  ),
                  context: causalTurn.initiatorContext,
                },
                { sessionId, turnId: causalHumanTurnId },
              );
            }
            const causalHumanSubjectId =
              causalTurn?.initiatingHumanSubjectId ??
              (causalTurn?.initiatorKind === "subject" ? causalTurn.initiatorSubjectId : null);
            if (causalHumanSubjectId) {
              if (initiatingHumanSubjectId && initiatingHumanSubjectId !== causalHumanSubjectId) {
                throw new Error("system-update causal human does not match turn provenance");
              }
              initiatingHumanSubjectId = causalHumanSubjectId;
            }
          }
          if (internalXaiAuthority.subjectId) {
            if (
              initiatingHumanSubjectId &&
              initiatingHumanSubjectId !== internalXaiAuthority.subjectId
            ) {
              throw new Error("xAI system-update subject does not match turn provenance");
            }
            initiatingHumanSubjectId = internalXaiAuthority.subjectId;
          }
          if (internalClaudeAuthority.subjectId) {
            if (
              initiatingHumanSubjectId &&
              initiatingHumanSubjectId !== internalClaudeAuthority.subjectId
            ) {
              throw new Error("xAI system-update subject does not match turn provenance");
            }
            initiatingHumanSubjectId = internalClaudeAuthority.subjectId;
          }
          if (scheduledTaskCausalHuman) {
            if (initiatingHumanSubjectId && initiatingHumanSubjectId !== scheduledTaskCausalHuman) {
              throw new Error("scheduled personal-resource subject does not match turn provenance");
            }
            initiatingHumanSubjectId = scheduledTaskCausalHuman;
          }
          if (session.visibility === "user_private") {
            const privateOwnerSubjectId = session.ownerSubjectId?.trim() ?? "";
            if (!privateOwnerSubjectId || !session.ownerOrganizationMembershipId) {
              throw new Error("Private internal update has incomplete session owner authority");
            }
            if (initiatingHumanSubjectId && initiatingHumanSubjectId !== privateOwnerSubjectId) {
              throw new Error("Private internal update subject does not match the session owner");
            }
            // This is the immutable owner frozen on the locked target session,
            // not an ambient request subject. The attempt snapshot below also
            // freezes the same visibility/owner-membership authority tuple.
            initiatingHumanSubjectId = privateOwnerSubjectId;
          }
          // A sender's Your GitHub that didn't fit, or a sender without one,
          // would leave this chat's personal repositories without Git access:
          // keep what the same person gave this chat in their latest message.
          // Scheduled runs keep exactly what their schedule admitted.
          const ownGitHubSubjectId =
            receiverContext || scheduledTaskRunId
              ? null
              : (droppedGitHubOwner ??
                (lacksPersonalGitHubForResources(
                  internalPersonalConnectionDelegations,
                  session.resources,
                )
                  ? initiatingHumanSubjectId
                  : null));
          if (ownGitHubSubjectId) {
            // Only the person's latest own message counts: if they sent it
            // without Your GitHub, nothing older is brought back.
            const recent = await tx
              .select({
                id: schema.sessionTurns.id,
                delegations: schema.sessionTurns.personalConnectionDelegations,
              })
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, workspaceId),
                  eq(schema.sessionTurns.sessionId, sessionId),
                  eq(schema.sessionTurns.initiatorKind, "subject"),
                  eq(schema.sessionTurns.initiatingHumanSubjectId, ownGitHubSubjectId),
                ),
              )
              .orderBy(desc(schema.sessionTurns.position))
              .limit(1);
            const history = recent.flatMap((row) => {
              // One unreadable old snapshot must not stop this turn starting.
              try {
                return [
                  parsedPersonalConnectionDelegations(
                    row.delegations,
                    `session_turns:${workspaceId}:${sessionId}:own-github`,
                  ),
                ];
              } catch {
                console.warn(
                  `[session-claim] skipped unreadable Your GitHub snapshot on turn ${row.id}`,
                );
                return [];
              }
            });
            const own = ownPersonalGitHubDelegation(history, ownGitHubSubjectId, session.resources);
            if (own)
              internalPersonalConnectionDelegations = [
                ...internalPersonalConnectionDelegations,
                own,
              ];
          }
          let acceptedPersonalConnectionDelegations = internalPersonalConnectionDelegations;
          let acceptedMcpAccountBindings = parseAcceptedMcpAccountBindings(
            receiverContext
              ? receiverContext.mcpAccountBindings
              : authorityUpdate.mcpAccountBindings,
          );
          let connectionAccountGaps: Array<{
            serverId: string;
            connectionId: string | null;
            reason: string;
          }> = [];
          if (continuedConnectionAccountIntent && input.resolveContinuedConnectionAccounts) {
            // Continuing work uses the person's current accounts, resolved
            // exactly as their next message with the same picks would be. A
            // carried principal that is not this turn's initiating person
            // (for example a private session's owner) never lends its personal
            // accounts: the turn resolves shared accounts only.
            const principal = continuedConnectionAccountIntent.principal;
            const connectorMetadata = await sessionMcpServerMetadataForSessions(
              tx as unknown as Database,
              workspaceId,
              [sessionId],
            );
            const resolved = await input.resolveContinuedConnectionAccounts(
              tx as unknown as Database,
              {
                sessionId,
                session: mapSessionWithoutSkills(
                  session,
                  serializeEffectiveSessionControl(effectiveControl),
                  connectorMetadata.get(sessionId) ?? [],
                ),
                intent:
                  principal.kind === "subject" && principal.subjectId !== initiatingHumanSubjectId
                    ? { ...continuedConnectionAccountIntent, principal: { kind: "none" } }
                    : continuedConnectionAccountIntent,
              },
            );
            acceptedPersonalConnectionDelegations = parsedPersonalConnectionDelegations(
              resolved.personalConnectionDelegations,
              `session_turns:${workspaceId}:${sessionId}:${turnId}:continued`,
            );
            acceptedMcpAccountBindings = parseAcceptedMcpAccountBindings(
              resolved.mcpAccountBindings,
            );
            connectionAccountGaps = (resolved.gaps ?? []).slice(0, 32);
          }
          if (acceptedPersonalConnectionDelegations.length > 0) {
            if (!initiatingHumanSubjectId) {
              throw new Error("Personal connection acceptance requires an initiating human");
            }
            if (
              acceptedPersonalConnectionDelegations.some(
                (delegation) => delegation.ownerSubjectId !== initiatingHumanSubjectId,
              )
            ) {
              throw new Error(
                "Personal connection owner does not match the causal initiating human",
              );
            }
          }
          // Private producer lineage survives source-turn cleanup and every
          // coalesced message, including a later restricted sender. A frozen
          // goal/schedule model policy cannot remove this inherited ceiling.
          const initialCredentialPolicy = readTurnExecutionPolicyV1(session.metadata);
          const receivingCredentialPolicy = readTurnExecutionPolicyV1(receiverContext?.metadata);
          internalInitiator.context = contextWithFrozenCredentialRestrictions(
            internalInitiator.context,
            [
              ...delivered.updates.map((update) => update.lineage),
              receivingCredentialPolicy.kind === "valid" &&
              receivingCredentialPolicy.policy.credentialRestriction === "developer_setup"
                ? { credentialRestriction: "developer_setup" }
                : undefined,
              initialCredentialPolicy.kind === "valid" &&
              initialCredentialPolicy.policy.credentialRestriction === "developer_setup"
                ? { credentialRestriction: "developer_setup" }
                : undefined,
              scheduledCredentialRestriction
                ? { credentialRestriction: "developer_setup" }
                : undefined,
            ],
          );
          if (
            internalInitiator.context.credentialRestriction === "developer_setup" &&
            frozenTurnExecutionPolicy
          ) {
            frozenTurnExecutionPolicy = {
              ...frozenTurnExecutionPolicy,
              credentialRestriction: "developer_setup",
            };
          }
          // Internal record of connectors this continued turn runs without
          // (never model context): their account can no longer be used.
          const connectionAccountGapMetadata =
            connectionAccountGaps.length > 0 ? { connectionAccountGaps } : {};
          const baseInternalTurnMetadata = frozenTurnExecutionPolicy
            ? metadataWithTurnExecutionPolicyV1(
                {
                  internalUpdateCount: delivered.count,
                  ...(routingGoalUpdate ? { goalId: routingGoalUpdate.payload.goalId } : {}),
                  ...(scheduledEffectiveMcpServerIds ? { scheduledEffectiveMcpServerIds } : {}),
                  ...(scheduledFirstPartyMcpTools ? { scheduledFirstPartyMcpTools } : {}),
                  ...connectionAccountGapMetadata,
                },
                frozenTurnExecutionPolicy,
              )
            : {
                internalUpdateCount: delivered.count,
                ...(routingGoalUpdate ? { goalId: routingGoalUpdate.payload.goalId } : {}),
                ...(scheduledEffectiveMcpServerIds ? { scheduledEffectiveMcpServerIds } : {}),
                ...(scheduledFirstPartyMcpTools ? { scheduledFirstPartyMcpTools } : {}),
                ...connectionAccountGapMetadata,
              };
          const continuationCodexPolicy = routingGoalUpdate
            ? readCodexCredentialPolicySnapshotV1(routingGoalUpdate.lineage)
            : { kind: "absent" as const };
          const acceptedInternalTurnMetadata =
            continuationCodexPolicy.kind === "valid"
              ? metadataWithCodexCredentialPolicySnapshotV1(
                  baseInternalTurnMetadata,
                  continuationCodexPolicy.policy,
                )
              : baseInternalTurnMetadata;
          // v2 accepted authority for every provider on the shared core (M3
          // PR 2a, 3b; M4 X2b): a pure goal continuation inherits the exact causal turn's frozen value when
          // that turn's human is this turn's human. Every other delivery
          // copies, exactly as its v1 pools: the receiving context turn's
          // value for informational input, otherwise the value frozen on the
          // delivered update (agent messages and Steer, child results,
          // background results, scheduled occurrences; a batch only shares a
          // turn when those values are equal). Nothing is recomputed; once
          // the cutover is active a missing value is the empty value.
          const goalCausalTurnId = pureGoalUpdate
            ? systemUpdateCausalHumanTurnId(pureGoalUpdate)
            : null;
          let internalSubscriptionAuthority: SubscriptionPersonalAuthorityV2 | null = null;
          if (!pureGoalUpdate) {
            internalSubscriptionAuthority = receiverContext
              ? (receiverContext.subscriptionAuthority ?? null)
              : (authorityUpdate.subscriptionAuthority ?? null);
          }
          if (goalCausalTurnId && initiatingHumanSubjectId) {
            const [goalCausalTurn] = await tx
              .select({
                subscriptionAuthority: schema.sessionTurns.subscriptionAuthority,
                initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
              })
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, workspaceId),
                  eq(schema.sessionTurns.sessionId, sessionId),
                  eq(schema.sessionTurns.id, goalCausalTurnId),
                ),
              )
              .limit(1);
            if (
              goalCausalTurn?.subscriptionAuthority != null &&
              goalCausalTurn.initiatingHumanSubjectId === initiatingHumanSubjectId
            ) {
              internalSubscriptionAuthority = goalCausalTurn.subscriptionAuthority;
            }
          }
          internalSubscriptionAuthority = subscriptionAuthorityV2OrEmpty(
            internalSubscriptionAuthority,
          );
          await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
          // Its delivered updates already name this turn, so the subscription
          // compatibility copy resolves the delivery path's sources.
          const internalTurn = await insertSessionTurn(tx as unknown as Database, {
            turn: {
              id: turnId,
              accountId: session.accountId,
              workspaceId,
              sessionId,
              triggerEventId,
              temporalWorkflowId: workflowId,
              status: "running",
              executionGeneration: 1,
              activeAttemptId: input.attemptId,
              position: Number(position),
              prompt: "Process the delivered internal session updates.",
              resources: [],
              tools,
              model,
              reasoningEffort,
              latencyMode,
              sandboxBackend,
              sandboxOs,
              metadata: metadataWithTurnDispatchAttempt(acceptedInternalTurnMetadata, {
                id: input.dispatchId,
                generation: 1,
                triggerEventId,
              }),
              startedAt: now,
              createdAt: now,
              updatedAt: now,
            },
            origin: {
              source: routingGoalUpdate ? "goal" : "system",
              surface: internalSurface,
              // Inherited by the database from the session's latest turn.
              billingOrigin: null,
            },
            authority: {
              initiator: internalInitiator,
              initiatingHumanSubjectId,
              personalConnectionDelegations: acceptedPersonalConnectionDelegations,
              mcpAccountBindings: acceptedMcpAccountBindings,
              connectionAccountIntent:
                continuedConnectionAccountIntent ?? scheduledConnectionAccountIntent,
              xaiProviderAccountAuthoritySnapshot: internalXaiAuthority.snapshot,
              claudeProviderAccountAuthoritySnapshot: internalClaudeAuthority.snapshot,
              subscriptionAuthority: internalSubscriptionAuthority,
              executionContextTurnId: receiverContext?.id ?? null,
              scheduledTaskRunId,
            },
          });
          const frozenGoalSnapshot = SessionGoalSnapshot.parse(internalTurn.goalSnapshot);
          let goalContinuationHistoryItem: Record<string, unknown> | undefined;
          if (routingGoalUpdate) {
            const continuation = SessionSystemUpdatePayload.parse(routingGoalUpdate.payload);
            if (continuation.type !== "goal_continuation") {
              throw new Error("Goal-owned turn has no goal continuation payload");
            }
            const contextualUpdates = delivered.updates
              .filter((update) => update.payload.type !== "goal_continuation")
              .map((update) => mapSessionSystemUpdate(update));
            goalContinuationHistoryItem = durableUserHistoryItem(
              continuation.prompt,
              [],
              [],
              contextualUpdates.length > 0
                ? renderSessionSystemUpdateBatch(contextualUpdates, {
                    deliveredAt: delivered.deliveredAt,
                    selectionNotes: delivered.selectionNotes,
                  })
                : undefined,
              frozenGoalSnapshot,
              internalTurn.createdAt,
            );
          }
          const scheduledOccurrenceHistoryItem =
            !routingGoalUpdate &&
            delivered.updates.length > 0 &&
            delivered.updates.every((update) => update.kind === "scheduled_occurrence")
              ? sessionSystemUpdateBatchHistoryItem(
                  delivered.updates.map((update) => mapSessionSystemUpdate(update)),
                  frozenGoalSnapshot,
                  { promoteScheduledOccurrenceToUser: true, deliveredAt: delivered.deliveredAt },
                )
              : undefined;
          await persistDeliveredUpdateBatch(
            delivered,
            session.accountId,
            internalTurn.id,
            frozenGoalSnapshot,
            goalContinuationHistoryItem ?? scheduledOccurrenceHistoryItem,
          );
          if (scheduledTaskRunId) {
            await captureScheduledExternalLinkTurnAuthority(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId,
              sessionId,
              turnId: internalTurn.id,
              runId: scheduledTaskRunId,
            });
          } else if (
            agentCommandUpdate &&
            !receiverContext &&
            agentCommandCausalActor(agentCommandUpdate)
          ) {
            await inheritExternalLinkTurnAuthority(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId,
              sessionId,
              turnId: internalTurn.id,
              sourceTurnId: agentCommandCausalActor(agentCommandUpdate)!.turnId,
              kind: "agent",
            });
          } else if (!receiverContext && causalHumanTurnId && initiatingHumanSubjectId) {
            await inheritExternalLinkTurnAuthority(tx as unknown as Database, {
              accountId: session.accountId,
              workspaceId,
              sessionId,
              turnId: internalTurn.id,
              sourceTurnId: causalHumanTurnId,
              kind: "causal",
            });
          }
          // The batch is now durable model memory. Every child it reports on has
          // been carried to this turn's initiating human, so their read fence on
          // those children advances with the same commit.
          await acknowledgeConsumedChildLifecycleNotices(tx as unknown as Database, {
            workspaceId,
            sessionId,
            subjectId: initiatingHumanSubjectId,
            childSessionIds: delivered.childSessionIds,
          });
          await registerAttempt(internalTurn);
          if (!delivered.event) throw new Error("Delivered update batch has no durable event");
          await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(delivered.events, "payload", "payloadCodecVersion"),
            );
          if (goalUpdate && typeof goalUpdate.payload.goalId === "string") {
            // `auto_continuations` counts consecutive continuations that
            // consumed NO external input. This claim binds the exact batch:
            // when any other member (child result, agent message, schedule,
            // Steer) rides along, this goal turn consumed input, so the streak
            // and the idle backoff start over. A pure continuation keeps the
            // count the evaluator incremented at materialization.
            const consumedExternalInput = delivered.updates.some(
              (update) => update.kind !== "goal_continuation",
            );
            await tx
              .update(schema.sessionGoals)
              .set({
                lastContinuationTurnId: internalTurn.id,
                ...(consumedExternalInput ? { autoContinuations: 0, noProgressStreak: 0 } : {}),
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.sessionGoals.workspaceId, workspaceId),
                  eq(schema.sessionGoals.sessionId, sessionId),
                  eq(schema.sessionGoals.id, goalUpdate.payload.goalId),
                  eq(schema.sessionGoals.status, "active"),
                ),
              );
          }
          await tx
            .update(schema.sessions)
            .set({
              status: "running",
              activeTurnId: internalTurn.id,
              updatedAt: now,
            })
            .where(
              and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)),
            );
          return {
            action: "claimed",
            turn: mapSessionTurnForExecution(internalTurn),
          };
        }
        // The database guard makes this function the only supported
        // queued-to-running transition. Raw or stale claimers cannot bypass the
        // generation/active-pointer transaction.
        const now = new Date();
        const queuedDispatch = readTurnDispatchMetadata(queuedTurn?.metadata);
        if (queuedDispatch.kind === "malformed") {
          throw new Error(`Malformed turn dispatch metadata: ${queuedDispatch.reason}`);
        }
        if (queuedDispatch.generation >= Number.MAX_SAFE_INTEGER) {
          throw new Error("Turn dispatch generation exhausted; refusing to wrap or reuse it");
        }
        const dispatchGeneration = queuedDispatch.generation + 1;
        await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
        const [row] = await tx
          .update(schema.sessionTurns)
          .set({
            status: "running",
            temporalWorkflowId: workflowId,
            executionGeneration: sql`${schema.sessionTurns.executionGeneration} + 1`,
            activeAttemptId: input.attemptId,
            metadata: metadataWithTurnDispatchAttempt(queuedTurn?.metadata, {
              id: input.dispatchId,
              generation: dispatchGeneration,
              triggerEventId: queuedTurn!.trigger_event_id,
            }),
            version: sql`${schema.sessionTurns.version} + 1`,
            startedAt: now,
            updatedAt: now,
          })
          .where(
            and(eq(schema.sessionTurns.workspaceId, workspaceId), eq(schema.sessionTurns.id, id)),
          )
          .returning();
        if (!row) {
          throw new Error(`Session turn not found: ${id}`);
        }
        await registerAttempt(row);
        const [{ historyPosition } = { historyPosition: 0 }] = await tx
          .select({
            historyPosition: sql<number>`coalesce(max(${schema.sessionHistoryItems.position}), -1) + 1`,
          })
          .from(schema.sessionHistoryItems)
          .where(
            and(
              eq(schema.sessionHistoryItems.workspaceId, workspaceId),
              eq(schema.sessionHistoryItems.sessionId, sessionId),
            ),
          );
        // Messages that waited for this machine's owner come first, in the
        // order they were sent, marked as such; then the claimed batch.
        const waitingHistory = waitingMessages.map((waitingTurn) => ({
          historyTurn: waitingTurn,
          modelContext: [WAITED_FOR_MACHINE_OWNER_MODEL_CONTEXT, waitingTurn.modelContext?.trim()]
            .filter(Boolean)
            .join("\n\n"),
          goalSnapshot: undefined,
        }));
        const historyTurns = [
          ...waitingHistory,
          ...[...queuedBatch.slice(0, -1), row].map((historyTurn) => ({
            historyTurn,
            modelContext: historyTurn.modelContext,
            goalSnapshot: SessionGoalSnapshot.parse(historyTurn.goalSnapshot),
          })),
        ];
        await tx.insert(schema.sessionHistoryItems).values(
          historyTurns.map(({ historyTurn, modelContext, goalSnapshot }, index) =>
            withLosslessContentWriteVersion(
              {
                accountId: session.accountId,
                workspaceId,
                sessionId,
                turnId: historyTurn.id,
                position: Number(historyPosition) + index,
                // Distinguish new attachment rows from the pre-pin history a
                // rolling upgrade has to replay once, without these new rows.
                pastedTextProjection:
                  Array.isArray(historyTurn.resources) && historyTurn.resources.length > 0
                    ? {}
                    : null,
                item: omitOutputOnlyHistoryItemFields(
                  durableUserHistoryItem(
                    fromPostgresLosslessText(historyTurn.prompt, historyTurn.promptCodecVersion),
                    Array.isArray(historyTurn.resources)
                      ? (historyTurn.resources as ResourceRef[])
                      : [],
                    TimelineAnnotations.parse(historyTurn.annotations),
                    modelContext,
                    goalSnapshot,
                    // Acceptance time, not claim time: a queued message keeps the
                    // moment the user sent it.
                    historyTurn.createdAt,
                    humanTurnSenderLabel(historyTurn),
                    // The sender's zone frozen in the turn at acceptance.
                    messageTimeZoneFromTurnMetadata(historyTurn.metadata),
                  ),
                ),
              },
              "item",
              "itemCodecVersion",
            ),
          ),
        );
        // Both the waiting messages and the batch's earlier members are
        // delivered with this turn and never run on their own.
        const consumed = [...waitingMessages, ...queuedBatch.slice(0, -1)];
        const consumedEvents: SessionEventInsertWithPayload[] = consumed.map((member, index) => ({
          accountId: session.accountId,
          workspaceId,
          sessionId,
          turnId: member.id,
          sequence: session.lastSequence + index + 1,
          type: "turn.superseded",
          payload: { reason: "steer", targetTurnId: row.id, beforeAttempt: true },
          occurredAt: now,
        }));
        if (consumed.length > 0) {
          await tx
            .update(schema.sessionTurns)
            .set({
              status: "superseded",
              version: sql`${schema.sessionTurns.version} + 1`,
              finishedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, workspaceId),
                inArray(
                  schema.sessionTurns.id,
                  consumed.map((member) => member.id),
                ),
              ),
            );
        }
        const providerDelegatedTurn = isSessionRealtimeDelegationTurnMetadata(row.metadata);
        // Cross-session updates are already projected through
        // delegation.context.append. Keep them pending instead of consuming
        // them as hidden context on the provider-delegated ordinary turn. The
        // exact human delegation still supersedes a pending goal continuation,
        // just like any other accepted human turn.
        const delivered = providerDelegatedTurn
          ? await deliverPendingUpdates(
              session.accountId,
              row.id,
              row.executionGeneration,
              session.lastSequence + consumed.length + 1,
              now,
              undefined,
              { supersedeGoalContinuations: true, deliverUpdates: false },
            )
          : await deliverPendingUpdates(
              session.accountId,
              row.id,
              row.executionGeneration,
              session.lastSequence + consumed.length + 1,
              now,
              undefined,
              {
                supersedeGoalContinuations: true,
                receivingTurn: row,
              },
            );
        await persistDeliveredUpdateBatch(delivered, session.accountId, row.id);
        // Same fence advance for a queued human/API turn that coalesced child
        // lifecycle notices into its own inference.
        await acknowledgeConsumedChildLifecycleNotices(tx as unknown as Database, {
          workspaceId,
          sessionId,
          subjectId:
            row.initiatingHumanSubjectId ??
            (row.initiatorKind === "subject" ? row.initiatorSubjectId : null),
          childSessionIds: delivered.childSessionIds,
        });
        if (consumedEvents.length + delivered.events.length > 0) {
          await tx
            .insert(schema.sessionEvents)
            .values(
              withLosslessContentWriteVersion(
                [...consumedEvents, ...delivered.events],
                "payload",
                "payloadCodecVersion",
              ),
            );
        }
        await tx
          .update(schema.sessions)
          .set({
            status: "running",
            activeTurnId: row.id,
            queueVersion: session.queueVersion + 1,
            updatedAt: now,
          })
          .where(
            and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)),
          );
        return { action: "claimed", turn: mapSessionTurnForExecution(row) };
      }),
  );
}
