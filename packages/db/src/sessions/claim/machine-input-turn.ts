import * as schema from "../../schema";
import { refreshAgentTaskNews } from "../../agent-tasks/deliver";
import {
  type ConnectionAccountIntent,
  type FirstPartyMcpToolName,
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  type LatencyMode,
  type ReasoningEffort,
  ScheduledTaskRunAcceptedExecution,
  SessionGoalSnapshot,
  type SessionTurnSurface,
  type SubscriptionPersonalAuthorityV2,
  TurnExecutionPolicyV1,
  latencyModeForMetadata,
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
import { and, asc, eq, sql } from "drizzle-orm";
import { subscriptionExecutionAuthorityFromTurn } from "../../accepted-subscription-authority";
import {
  captureScheduledExternalLinkTurnAuthority,
  inheritExternalLinkTurnAuthority,
} from "../../external-link-work";
import { turnHuman } from "../../inbox-execution-context";
import { withLosslessContentWriteVersion } from "../../lossless-json";
import {
  parseAcceptedMcpAccountBindings,
  parseConnectionAccountIntent,
} from "../../mcp-account-bindings";
import {
  lacksPersonalGitHubForResources,
  narrowedPersonalGitHubOwner,
  ownPersonalGitHubDelegation,
  projectPersonalGitHubDelegationsOntoResources,
  withOwnPersonalGitHubDelegation,
} from "../../personal-github-delegation-projection";
import { scheduledTaskRunCausalHumanInTransaction } from "../../scheduled-tasks/runs";
import { serializeEffectiveSessionControl } from "../../session-control/discovery-control";
import { withEffectiveSessionPolicy } from "../../session-execution-policy";
import { sessionInputHoldTx } from "../../session-input-hold";
import { insertSessionTurn } from "../../session-turn-creation";
import { parsedPersonalConnectionDelegations } from "../../session-turn-mapping";
import { namedSubjectLeftWorkspace } from "../../workspaces/authority";
import { subscriptionAuthorityV2OrEmpty } from "../../subscription-core-acceptance-authority";
import {
  type FrozenTurnInitiator,
  contextForCausalTurn,
  contextWithFrozenCredentialRestrictions,
  frozenInitiatorForCommandActor,
  frozenScheduledOccurrenceInitiator,
  initiatorFromStorage,
} from "../../turn-initiator";
import { acknowledgeConsumedChildLifecycleNotices } from "../child-results";
import {
  earlierPromptHistory,
  insertPromptHistory,
  retireEarlierMessages,
} from "../earlier-messages";
import { durableUserHistoryItem } from "../history";
import { sessionInputWaitStateTx } from "../input-wait-state";
import { sessionMcpServerMetadataForSessions } from "../mcp-servers";
import { latestOwnMessageDelegations } from "../own-messages";
import { mapSessionWithoutSkills } from "../session-rows";
import {
  agentCommandCausalActor,
  frozenClaudeExecutionAuthority,
  frozenXaiExecutionAuthority,
  systemUpdateCausalHumanTurnId,
  type QueuedSessionClaim,
} from "../system-update-batches";
import { mapSessionSystemUpdate } from "../system-updates";
import { namingRefusedUpdate, whileAdmitting } from "../update-refusal";
import { metadataWithTurnDispatchAttempt } from "../turn-metadata";
import { latestStartedSessionTurnRow, mapSessionTurnForExecution } from "../turns";
import { pendingSystemUpdateWakeClassesTx } from "../work-peek";
import type { SessionEventInsertWithPayload } from "../row-types";
import type { ClaimScope } from "./scope";
import type { ClaimSessionWorkForAttemptResult } from "./contract";
import { deliverPendingUpdates, persistDeliveredUpdateBatch } from "./deliver-updates";
import { registerAttempt } from "./register-attempt";
import type { McpPersonalConnectionDelegation } from "@opengeni/contracts";
import type { DeliveredInput, DeliveredUpdate } from "./deliver-updates";

type ConnectionAccountGap = { serverId: string; connectionId: string | null; reason: string };

/** Who this turn acts for: the turn it continues, the agent that sent the input, the goal or the scheduler. */
async function initiatorOfDeliveredInput({
  tx,
  workspaceId,
  sessionId,
  delivered,
  pureGoalUpdate,
  agentCommandUpdate,
  receiverContext,
}: {
  tx: ClaimScope["tx"];
  workspaceId: string;
  sessionId: string;
  delivered: DeliveredInput;
  pureGoalUpdate: DeliveredUpdate | undefined;
  agentCommandUpdate: DeliveredUpdate | undefined;
  receiverContext: DeliveredInput["receiverContext"];
}) {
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
        internalInitiator = await frozenInitiatorForCommandActor(tx, workspaceId, {
          type: "agent_attempt",
          sessionId: actor.sessionId,
          turnId: actor.turnId,
          attemptId: actor.attemptId,
          executionGeneration: actor.executionGeneration,
        });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Agent initiator turn not found:")) {
          internalInitiator = internalUpdateInitiator(
            `${agentCommandUpdate.kind === "agent_message" ? "agent_message" : "agent_steer"}_source_turn_missing`,
          );
        } else {
          throw namingRefusedUpdate(agentCommandUpdate, error);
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
  return { internalInitiator };
}

/** The model settings, tools and sandbox of the turn: the goal's, the chat's, or those a schedule accepted. */
async function resolveTurnPolicy({
  tx,
  workspaceId,
  session,
  sessionId,
  delivered,
  routingGoalUpdate,
  agentCommandUpdate,
  receiverContext,
  internalInitiator,
}: {
  tx: ClaimScope["tx"];
  workspaceId: string;
  session: ClaimScope["session"];
  sessionId: string;
  delivered: DeliveredInput;
  routingGoalUpdate: DeliveredUpdate | undefined;
  agentCommandUpdate: DeliveredUpdate | undefined;
  receiverContext: DeliveredInput["receiverContext"];
  internalInitiator: FrozenTurnInitiator;
}) {
  const goalPolicy =
    routingGoalUpdate?.payload.policy && typeof routingGoalUpdate.payload.policy === "object"
      ? (routingGoalUpdate.payload.policy as Record<string, unknown>)
      : null;
  let frozenTurnExecutionPolicy = goalPolicy?.turnExecutionPolicy
    ? whileAdmitting(routingGoalUpdate, () =>
        TurnExecutionPolicyV1.parse(goalPolicy.turnExecutionPolicy),
      )
    : null;
  const latestStarted = await latestStartedSessionTurnRow(tx, workspaceId, sessionId);
  const [effectivePolicy] = await withEffectiveSessionPolicy(tx, workspaceId, [session]);
  let model = typeof goalPolicy?.model === "string" ? goalPolicy.model : effectivePolicy!.model;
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
  const authorityUpdate = delivered.updates[0];
  const scheduledTaskRunId = authorityUpdate?.scheduledTaskRunId ?? null;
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
      throw namingRefusedUpdate(
        authorityUpdate,
        new Error("scheduled turn is missing accepted execution truth"),
      );
    }
    const accepted = whileAdmitting(authorityUpdate, () =>
      ScheduledTaskRunAcceptedExecution.parse(scheduledRun.acceptedExecutionSnapshot),
    );
    scheduledConnectionAccountIntent = accepted.connectionAccountIntent ?? null;
    // A task's accepted service provenance is immutable, just like
    // its execution policy. Never consult a mutable task or borrow
    // the session creator's human for this occurrence.
    if (delivered.updates.every((update) => update.kind === "scheduled_occurrence")) {
      internalInitiator = frozenScheduledOccurrenceInitiator(accepted.task, internalInitiator);
      if (delivered.event) {
        delivered.event.payload = {
          ...(delivered.event.payload as Record<string, unknown>),
          initiator: internalInitiator.initiator,
        };
      }
    }
    frozenTurnExecutionPolicy = accepted.turnExecutionPolicy
      ? whileAdmitting(authorityUpdate, () =>
          TurnExecutionPolicyV1.parse(accepted.turnExecutionPolicy),
        )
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
            targetPolicy.visibility === "user_private" && session.visibility === "workspace_shared"
          )) ||
        targetPolicy.authorityEpoch < session.executionAuthorityEpoch ||
        targetPolicy.authorityEpoch > session.authorityEpoch ||
        stableJson(targetPolicy.firstPartyMcpTools) !== stableJson(session.firstPartyMcpTools) ||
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
        // This compares with the chat as it is now, so it may be the chat that
        // changed: the update is not named.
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
  return {
    frozenTurnExecutionPolicy,
    model,
    reasoningEffort,
    latencyMode,
    tools,
    sandboxBackend,
    scheduledTaskRunId,
    internalSurface,
    scheduledEffectiveMcpServerIds,
    scheduledFirstPartyMcpTools,
    scheduledConnectionAccountIntent,
    scheduledCredentialRestriction,
    sandboxOs,
    internalInitiator,
  };
}

/** The one person this input goes back to. Two sources that name different people are an error. */
async function resolveCausalHuman({
  tx,
  workspaceId,
  session,
  sessionId,
  delivered,
  agentCommandUpdate,
  receiverContext,
  authorityUpdate,
  internalXaiAuthority,
  internalClaudeAuthority,
  internalInitiator,
  scheduledTaskRunId,
}: {
  tx: ClaimScope["tx"];
  workspaceId: string;
  session: ClaimScope["session"];
  sessionId: string;
  delivered: DeliveredInput;
  agentCommandUpdate: DeliveredUpdate | undefined;
  receiverContext: DeliveredInput["receiverContext"];
  authorityUpdate: DeliveredUpdate;
  internalXaiAuthority: { subjectId: string | null };
  internalClaudeAuthority: { subjectId: string | null };
  internalInitiator: FrozenTurnInitiator;
  scheduledTaskRunId: string | null;
}) {
  const scheduledTaskCausalHuman = scheduledTaskRunId
    ? await whileAdmitting(authorityUpdate, () =>
        scheduledTaskRunCausalHumanInTransaction(tx, {
          accountId: session.accountId,
          workspaceId,
          runId: scheduledTaskRunId,
        }),
      )
    : null;
  let initiatingHumanSubjectId =
    internalInitiator.initiatingHumanSubjectId ??
    (internalInitiator.initiator.kind === "subject" ? internalInitiator.initiator.subjectId : null);
  const causalHumanTurnId =
    receiverContext?.id ??
    delivered.updates
      .map((update) => systemUpdateCausalHumanTurnId(update))
      .find((causalTurnId): causalTurnId is string => causalTurnId !== null);
  // Provenance that contradicts itself is the lead update's own fault only
  // when every part of it came from that update; a batch member's causal
  // turn or caller leaves the failure unnamed.
  const provenanceSource =
    !receiverContext &&
    (!agentCommandUpdate || agentCommandUpdate === authorityUpdate) &&
    (!causalHumanTurnId || systemUpdateCausalHumanTurnId(authorityUpdate) === causalHumanTurnId)
      ? authorityUpdate
      : null;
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
    if (initiatingHumanSubjectId && initiatingHumanSubjectId !== connectionAuthoritySubjectId) {
      throw namingRefusedUpdate(
        provenanceSource,
        new Error("system-update connection authority subject does not match turn provenance"),
      );
    }
    initiatingHumanSubjectId = connectionAuthoritySubjectId;
  }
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
      continuedConnectionAccountIntent = whileAdmitting(provenanceSource, () =>
        parseConnectionAccountIntent(causalTurn.connectionAccountIntent),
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
        throw namingRefusedUpdate(
          provenanceSource,
          new Error("system-update causal human does not match turn provenance"),
        );
      }
      initiatingHumanSubjectId = causalHumanSubjectId;
    }
  }
  if (internalXaiAuthority.subjectId) {
    if (initiatingHumanSubjectId && initiatingHumanSubjectId !== internalXaiAuthority.subjectId) {
      throw namingRefusedUpdate(
        provenanceSource,
        new Error("xAI system-update subject does not match turn provenance"),
      );
    }
    initiatingHumanSubjectId = internalXaiAuthority.subjectId;
  }
  if (internalClaudeAuthority.subjectId) {
    if (
      initiatingHumanSubjectId &&
      initiatingHumanSubjectId !== internalClaudeAuthority.subjectId
    ) {
      throw namingRefusedUpdate(
        provenanceSource,
        new Error("xAI system-update subject does not match turn provenance"),
      );
    }
    initiatingHumanSubjectId = internalClaudeAuthority.subjectId;
  }
  if (scheduledTaskCausalHuman) {
    if (initiatingHumanSubjectId && initiatingHumanSubjectId !== scheduledTaskCausalHuman) {
      throw namingRefusedUpdate(
        provenanceSource,
        new Error("scheduled personal-resource subject does not match turn provenance"),
      );
    }
    initiatingHumanSubjectId = scheduledTaskCausalHuman;
  }
  if (session.visibility === "user_private") {
    const privateOwnerSubjectId = session.ownerSubjectId?.trim() ?? "";
    if (!privateOwnerSubjectId || !session.ownerOrganizationMembershipId) {
      throw new Error("Private internal update has incomplete session owner authority");
    }
    if (initiatingHumanSubjectId && initiatingHumanSubjectId !== privateOwnerSubjectId) {
      // The chat's owner may be what is wrong, so the update is not named.
      throw new Error("Private internal update subject does not match the session owner");
    }
    // This is the immutable owner frozen on the locked target session,
    // not an ambient request subject. The attempt snapshot below also
    // freezes the same visibility/owner-membership authority tuple.
    initiatingHumanSubjectId = privateOwnerSubjectId;
  }
  return {
    initiatingHumanSubjectId,
    causalHumanTurnId,
    continuedConnectionAccountIntent,
    provenanceSource,
  };
}

/** Keeps the access to this chat's repositories that the same person gave in their latest message. */
async function loadOwnGitHubDelegation({
  tx,
  workspaceId,
  session,
  sessionId,
  receiverContext,
  internalPersonalConnectionDelegations,
  narrowedGitHubOwner,
  partialGitHubAccess,
  scheduledTaskRunId,
  initiatingHumanSubjectId,
}: {
  tx: ClaimScope["tx"];
  workspaceId: string;
  session: ClaimScope["session"];
  sessionId: string;
  receiverContext: DeliveredInput["receiverContext"];
  internalPersonalConnectionDelegations: McpPersonalConnectionDelegation[];
  narrowedGitHubOwner: string | null;
  partialGitHubAccess: boolean;
  scheduledTaskRunId: string | null;
  initiatingHumanSubjectId: string | null;
}) {
  // A sender's Your GitHub that doesn't cover every repository, or a sender
  // without one, would leave this chat's personal repositories without Git
  // access: keep what the same person gave this chat in their latest message.
  // Scheduled runs keep exactly what their schedule admitted.
  const ownGitHubSubjectId =
    receiverContext || scheduledTaskRunId
      ? null
      : (narrowedGitHubOwner ??
        (lacksPersonalGitHubForResources(internalPersonalConnectionDelegations, session.resources)
          ? initiatingHumanSubjectId
          : null));
  if (ownGitHubSubjectId) {
    const history = await latestOwnMessageDelegations({
      db: tx,
      workspaceId,
      sessionId,
      subjectId: ownGitHubSubjectId,
    });
    const own = ownPersonalGitHubDelegation(
      history,
      ownGitHubSubjectId,
      session.resources,
      partialGitHubAccess,
    );
    internalPersonalConnectionDelegations = withOwnPersonalGitHubDelegation(
      internalPersonalConnectionDelegations,
      own,
    );
  }
  return { internalPersonalConnectionDelegations };
}

/** The connection accounts the turn starts with, resolved again for the person it continues for. */
async function acceptConnectionAccounts({
  tx,
  workspaceId,
  input,
  session,
  effectiveControl,
  sessionId,
  turnId,
  receiverContext,
  authorityUpdate,
  internalPersonalConnectionDelegations,
  scheduledTaskRunId,
  initiatingHumanSubjectId,
  continuedConnectionAccountIntent,
  provenanceSource,
}: {
  tx: ClaimScope["tx"];
  workspaceId: string;
  input: ClaimScope["input"];
  session: ClaimScope["session"];
  effectiveControl: ClaimScope["effectiveControl"];
  sessionId: string;
  turnId: string;
  receiverContext: DeliveredInput["receiverContext"];
  authorityUpdate: DeliveredUpdate;
  internalPersonalConnectionDelegations: McpPersonalConnectionDelegation[];
  scheduledTaskRunId: string | null;
  initiatingHumanSubjectId: string | null;
  continuedConnectionAccountIntent: ConnectionAccountIntent | null;
  provenanceSource: DeliveredUpdate | null;
}) {
  let acceptedPersonalConnectionDelegations = internalPersonalConnectionDelegations;
  let acceptedMcpAccountBindings = whileAdmitting(receiverContext ? null : authorityUpdate, () =>
    parseAcceptedMcpAccountBindings(
      receiverContext ? receiverContext.mcpAccountBindings : authorityUpdate.mcpAccountBindings,
    ),
  );
  let connectionAccountGaps: ConnectionAccountGap[] = [];
  let personLeft: Promise<boolean> | undefined;
  const initiatingPersonLeft = async () =>
    initiatingHumanSubjectId !== null &&
    (await (personLeft ??= namedSubjectLeftWorkspace(tx, {
      accountId: session.accountId,
      workspaceId,
      subjectId: initiatingHumanSubjectId,
    })));
  if (continuedConnectionAccountIntent && input.resolveContinuedConnectionAccounts) {
    // Continuing work uses the person's current accounts, resolved
    // exactly as their next message with the same picks would be. A
    // carried principal that is not this turn's initiating person
    // (for example a private session's owner) never lends its personal
    // accounts: the turn resolves shared accounts only. Nor does a person who
    // has left, whose repositories the resolution would refuse as a whole;
    // without repositories it lends nothing of theirs by itself.
    const principal = continuedConnectionAccountIntent.principal;
    const mayLend =
      principal.kind === "none" ||
      (principal.subjectId === initiatingHumanSubjectId &&
        !(
          lacksPersonalGitHubForResources([], session.resources) && (await initiatingPersonLeft())
        ));
    const connectorMetadata = await sessionMcpServerMetadataForSessions(tx, workspaceId, [
      sessionId,
    ]);
    const resolved = await input.resolveContinuedConnectionAccounts(tx, {
      sessionId,
      session: mapSessionWithoutSkills(
        session,
        serializeEffectiveSessionControl(effectiveControl),
        connectorMetadata.get(sessionId) ?? [],
      ),
      intent: mayLend
        ? continuedConnectionAccountIntent
        : { ...continuedConnectionAccountIntent, principal: { kind: "none" } },
    });
    acceptedPersonalConnectionDelegations = parsedPersonalConnectionDelegations(
      resolved.personalConnectionDelegations,
      `session_turns:${workspaceId}:${sessionId}:${turnId}:continued`,
    );
    acceptedMcpAccountBindings = parseAcceptedMcpAccountBindings(resolved.mcpAccountBindings);
    connectionAccountGaps = (resolved.gaps ?? []).slice(0, 32);
  }
  // Work already accepted for a person who has left since (suspended,
  // offboarded or removed), such as a child's result or a goal, still starts,
  // without their own connections. An agent's message or Steer for them never
  // gets here (`refusalOfMessageFromPersonWhoLeft`), and a receiving context
  // that carries such connections is not used for them (`planInboxBatch`).
  // The database refuses to accept those for them, which would hold up
  // the whole chat. A scheduled run copies connections accepted before.
  if (
    !scheduledTaskRunId &&
    acceptedPersonalConnectionDelegations.length > 0 &&
    (await initiatingPersonLeft())
  ) {
    acceptedPersonalConnectionDelegations = [];
    acceptedMcpAccountBindings =
      acceptedMcpAccountBindings?.filter((binding) => binding.subjectScope !== "subject") ?? null;
  }
  if (acceptedPersonalConnectionDelegations.length > 0) {
    // Accounts resolved again for this turn are not the update's data.
    const delegationSource =
      acceptedPersonalConnectionDelegations === internalPersonalConnectionDelegations
        ? provenanceSource
        : null;
    if (!initiatingHumanSubjectId) {
      throw namingRefusedUpdate(
        delegationSource,
        new Error("Personal connection acceptance requires an initiating human"),
      );
    }
    if (
      acceptedPersonalConnectionDelegations.some(
        (delegation) => delegation.ownerSubjectId !== initiatingHumanSubjectId,
      )
    ) {
      throw namingRefusedUpdate(
        delegationSource,
        new Error("Personal connection owner does not match the causal initiating human"),
      );
    }
  }
  return {
    acceptedPersonalConnectionDelegations,
    acceptedMcpAccountBindings,
    connectionAccountGaps,
  };
}

/** The metadata frozen on the new turn. */
function internalTurnMetadata({
  delivered,
  routingGoalUpdate,
  frozenTurnExecutionPolicy,
  scheduledEffectiveMcpServerIds,
  scheduledFirstPartyMcpTools,
  connectionAccountGaps,
}: {
  delivered: DeliveredInput;
  routingGoalUpdate: DeliveredUpdate | undefined;
  frozenTurnExecutionPolicy: TurnExecutionPolicyV1 | null;
  scheduledEffectiveMcpServerIds: string[] | null;
  scheduledFirstPartyMcpTools: FirstPartyMcpToolName[] | null;
  connectionAccountGaps: ConnectionAccountGap[];
}) {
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
  return { acceptedInternalTurnMetadata };
}

/** The subscription authority the turn inherits, never recomputed. */
async function inheritSubscriptionAuthority({
  tx,
  workspaceId,
  sessionId,
  pureGoalUpdate,
  receiverContext,
  authorityUpdate,
  initiatingHumanSubjectId,
}: {
  tx: ClaimScope["tx"];
  workspaceId: string;
  sessionId: string;
  pureGoalUpdate: DeliveredUpdate | undefined;
  receiverContext: DeliveredInput["receiverContext"];
  authorityUpdate: DeliveredUpdate;
  initiatingHumanSubjectId: string | null;
}) {
  // v2 accepted authority for every provider on the shared core (M3
  // PR 2a, 3b; M4 X2b): a pure goal continuation inherits the exact causal turn's frozen value when
  // that turn's human is this turn's human. Every other delivery
  // copies, exactly as its v1 pools: the receiving context turn's
  // value for informational input, otherwise the value frozen on the
  // delivered update (agent messages and Steer, child results,
  // background results, scheduled occurrences; a batch only shares a
  // turn when those values are equal). Nothing is recomputed; once
  // the cutover is active a missing value is the empty value.
  const goalCausalTurnId = pureGoalUpdate ? systemUpdateCausalHumanTurnId(pureGoalUpdate) : null;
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
  internalSubscriptionAuthority = subscriptionAuthorityV2OrEmpty(internalSubscriptionAuthority);
  return { internalSubscriptionAuthority };
}

/** The model memory of a goal continuation or a scheduled occurrence, when the batch is one. */
function deliveredHistoryItem({
  delivered,
  routingGoalUpdate,
  internalTurn,
  frozenGoalSnapshot,
  interruptsChat,
}: {
  delivered: DeliveredInput;
  routingGoalUpdate: DeliveredUpdate | undefined;
  internalTurn: typeof schema.sessionTurns.$inferSelect;
  frozenGoalSnapshot: SessionGoalSnapshot;
  interruptsChat: boolean;
}) {
  let goalContinuationHistoryItem: Record<string, unknown> | undefined;
  if (routingGoalUpdate) {
    const continuation = mapSessionSystemUpdate(routingGoalUpdate).payload;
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
          {
            promoteScheduledOccurrenceToUser: true,
            deliveredAt: delivered.deliveredAt,
            interruptsChat,
          },
        )
      : undefined;
  return { goalContinuationHistoryItem, scheduledOccurrenceHistoryItem };
}

/** Carries the external link rights of the turn or schedule that caused this one. */
async function copyExternalLinkAuthority({
  tx,
  workspaceId,
  session,
  sessionId,
  agentCommandUpdate,
  receiverContext,
  scheduledTaskRunId,
  initiatingHumanSubjectId,
  causalHumanTurnId,
  internalTurn,
}: {
  tx: ClaimScope["tx"];
  workspaceId: string;
  session: ClaimScope["session"];
  sessionId: string;
  agentCommandUpdate: DeliveredUpdate | undefined;
  receiverContext: DeliveredInput["receiverContext"];
  scheduledTaskRunId: string | null;
  initiatingHumanSubjectId: string | null;
  causalHumanTurnId: string | undefined;
  internalTurn: typeof schema.sessionTurns.$inferSelect;
}) {
  if (scheduledTaskRunId) {
    await captureScheduledExternalLinkTurnAuthority(tx, {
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
    await inheritExternalLinkTurnAuthority(tx, {
      accountId: session.accountId,
      workspaceId,
      sessionId,
      turnId: internalTurn.id,
      sourceTurnId: agentCommandCausalActor(agentCommandUpdate)!.turnId,
      kind: "agent",
    });
  } else if (!receiverContext && causalHumanTurnId && initiatingHumanSubjectId) {
    await inheritExternalLinkTurnAuthority(tx, {
      accountId: session.accountId,
      workspaceId,
      sessionId,
      turnId: internalTurn.id,
      sourceTurnId: causalHumanTurnId,
      kind: "causal",
    });
  }
}

/** Creates and claims a turn for pending machine input: an agent's Steer or message, a goal continuation, a schedule, a child or command result. */
export async function claimMachineInputTurn(
  scope: ClaimScope,
  claimed: {
    earlierMessages: QueuedSessionClaim["before"];
    withdrawnMessages: QueuedSessionClaim["withdrawn"];
    interruptingRunUpdateId: QueuedSessionClaim["interruptingRunUpdateId"];
  },
): Promise<ClaimSessionWorkForAttemptResult> {
  const { tx, workspaceId, input, session, effectiveControl } = scope;
  const { sessionId, workflowId } = input;
  const { earlierMessages, withdrawnMessages } = claimed;
  // Machine updates that were already pending at a terminal compaction
  // failure must not turn it into an autonomous retry loop: they stay
  // held and attach to the next human/API, Steer, explicitly requested
  // Compact, or newer machine input. Input committed after the failure
  // is new truth; it makes one attempt and the held backlog rides along.
  // A Stop and a claim refused for good hold input the same way.
  const inputHold = await sessionInputHoldTx(tx, workspaceId, sessionId);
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
  const refreshed = await refreshAgentTaskNews(tx, session, null, session.lastSequence + 1);
  const startNone = async (events: SessionEventInsertWithPayload[]) => {
    if (events.length > 0) {
      await tx
        .insert(schema.sessionEvents)
        .values(withLosslessContentWriteVersion(events, "payload", "payloadCodecVersion"));
    }
    if (events.length + refreshed.events > 0) {
      await tx
        .update(schema.sessions)
        .set({ status: "idle", updatedAt: now })
        .where(
          and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)),
        );
    }
    return { action: "unclaimed", reason: "no-work" } as const;
  };
  if (refreshed.held) return await startNone([]);
  const delivered = await deliverPendingUpdates(
    scope,
    session.accountId,
    turnId,
    1,
    session.lastSequence + refreshed.events + 1,
    now,
    triggerEventId,
    {
      commandOnlyMayRun: commandWait.disposition === "held",
      firstUpdateId: claimed.interruptingRunUpdateId,
      taskNews: refreshed.news,
    },
  );
  if (delivered.count === 0) return await startNone(delivered.events);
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
  const receiverContext = delivered.receiverContext;
  const authorityUpdate = delivered.updates[0];
  if (!authorityUpdate) throw new Error("Delivered update batch has no authority source");
  // Whose data a refusal below blames. Without a receiving context the
  // batch runs on its lead update's own authority; with one the data
  // is the session's, so a failure names no update.
  const authoritySource = receiverContext ? null : authorityUpdate;
  const frozenPersonalConnectionDelegations = whileAdmitting(authoritySource, () =>
    parsedPersonalConnectionDelegations(
      receiverContext?.personalConnectionDelegations ??
        authorityUpdate.personalConnectionDelegations,
      `session_system_updates:${workspaceId}:${sessionId}:${authorityUpdate.id}`,
    ),
  );
  const partialGitHubAccess = input.personalGitHubPartialAccess === true;
  // The receiving context's own authority already fits this session;
  // a sender's (an agent message or steer) is fitted to its repositories.
  let internalPersonalConnectionDelegations = receiverContext
    ? frozenPersonalConnectionDelegations
    : projectPersonalGitHubDelegationsOntoResources(
        frozenPersonalConnectionDelegations,
        session.resources,
        partialGitHubAccess,
      );
  const narrowedGitHubOwner = receiverContext
    ? null
    : narrowedPersonalGitHubOwner(
        frozenPersonalConnectionDelegations,
        internalPersonalConnectionDelegations,
        session.resources,
      );
  const internalXaiAuthority = receiverContext
    ? subscriptionExecutionAuthorityFromTurn(receiverContext, "xai")
    : whileAdmitting(authorityUpdate, () => frozenXaiExecutionAuthority(authorityUpdate));
  const internalClaudeAuthority = receiverContext
    ? subscriptionExecutionAuthorityFromTurn(receiverContext, "claude")
    : whileAdmitting(authorityUpdate, () => frozenClaudeExecutionAuthority(authorityUpdate));
  let { internalInitiator } = await initiatorOfDeliveredInput({
    tx,
    workspaceId,
    sessionId,
    delivered,
    pureGoalUpdate,
    agentCommandUpdate,
    receiverContext,
  });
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
  const turnPolicy = await resolveTurnPolicy({
    tx,
    workspaceId,
    session,
    sessionId,
    delivered,
    routingGoalUpdate,
    agentCommandUpdate,
    receiverContext,
    internalInitiator,
  });
  const {
    model,
    reasoningEffort,
    latencyMode,
    tools,
    sandboxBackend,
    scheduledTaskRunId,
    internalSurface,
    scheduledEffectiveMcpServerIds,
    scheduledFirstPartyMcpTools,
    scheduledConnectionAccountIntent,
    scheduledCredentialRestriction,
    sandboxOs,
  } = turnPolicy;
  let { frozenTurnExecutionPolicy } = turnPolicy;
  internalInitiator = turnPolicy.internalInitiator;
  const {
    initiatingHumanSubjectId,
    causalHumanTurnId,
    continuedConnectionAccountIntent,
    provenanceSource,
  } = await resolveCausalHuman({
    tx,
    workspaceId,
    session,
    sessionId,
    delivered,
    agentCommandUpdate,
    receiverContext,
    authorityUpdate,
    internalXaiAuthority,
    internalClaudeAuthority,
    internalInitiator,
    scheduledTaskRunId,
  });
  const ownGitHubDelegation = await loadOwnGitHubDelegation({
    tx,
    workspaceId,
    session,
    sessionId,
    receiverContext,
    internalPersonalConnectionDelegations,
    narrowedGitHubOwner,
    partialGitHubAccess,
    scheduledTaskRunId,
    initiatingHumanSubjectId,
  });
  internalPersonalConnectionDelegations = ownGitHubDelegation.internalPersonalConnectionDelegations;
  const {
    acceptedPersonalConnectionDelegations,
    acceptedMcpAccountBindings,
    connectionAccountGaps,
  } = await acceptConnectionAccounts({
    tx,
    workspaceId,
    input,
    session,
    effectiveControl,
    sessionId,
    turnId,
    receiverContext,
    authorityUpdate,
    internalPersonalConnectionDelegations,
    scheduledTaskRunId,
    initiatingHumanSubjectId,
    continuedConnectionAccountIntent,
    provenanceSource,
  });
  // Private producer lineage survives source-turn cleanup and every
  // coalesced message, including a later restricted sender. A frozen
  // goal/schedule model policy cannot remove this inherited ceiling.
  const initialCredentialPolicy = readTurnExecutionPolicyV1(session.metadata);
  const receivingCredentialPolicy = readTurnExecutionPolicyV1(receiverContext?.metadata);
  internalInitiator.context = contextWithFrozenCredentialRestrictions(internalInitiator.context, [
    ...delivered.updates.map((update) => update.lineage),
    receivingCredentialPolicy.kind === "valid" &&
    receivingCredentialPolicy.policy.credentialRestriction === "developer_setup"
      ? { credentialRestriction: "developer_setup" }
      : undefined,
    initialCredentialPolicy.kind === "valid" &&
    initialCredentialPolicy.policy.credentialRestriction === "developer_setup"
      ? { credentialRestriction: "developer_setup" }
      : undefined,
    scheduledCredentialRestriction ? { credentialRestriction: "developer_setup" } : undefined,
  ]);
  if (delivered.limitedCredential) {
    internalInitiator.context = {
      ...internalInitiator.context,
      [LIMITED_CREDENTIAL_CONTEXT_KEY]: true,
    };
  }
  if (
    internalInitiator.context.credentialRestriction === "developer_setup" &&
    frozenTurnExecutionPolicy
  ) {
    frozenTurnExecutionPolicy = {
      ...frozenTurnExecutionPolicy,
      credentialRestriction: "developer_setup",
    };
  }
  const { acceptedInternalTurnMetadata } = internalTurnMetadata({
    delivered,
    routingGoalUpdate,
    frozenTurnExecutionPolicy,
    scheduledEffectiveMcpServerIds,
    scheduledFirstPartyMcpTools,
    connectionAccountGaps,
  });
  const { internalSubscriptionAuthority } = await inheritSubscriptionAuthority({
    tx,
    workspaceId,
    sessionId,
    pureGoalUpdate,
    receiverContext,
    authorityUpdate,
    initiatingHumanSubjectId,
  });
  await tx.execute(sql`set local opengeni.session_inference_claim = '1'`);
  // Its delivered updates already name this turn, so the subscription
  // compatibility copy resolves the delivery path's sources.
  const internalTurn = await insertSessionTurn(tx, {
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
      connectionAccountIntent: continuedConnectionAccountIntent ?? scheduledConnectionAccountIntent,
      xaiProviderAccountAuthoritySnapshot: internalXaiAuthority.snapshot,
      claudeProviderAccountAuthoritySnapshot: internalClaudeAuthority.snapshot,
      subscriptionAuthority: internalSubscriptionAuthority,
      executionContextTurnId: receiverContext?.id ?? null,
      scheduledTaskRunId,
    },
  });
  const frozenGoalSnapshot = SessionGoalSnapshot.parse(internalTurn.goalSnapshot);
  const { goalContinuationHistoryItem, scheduledOccurrenceHistoryItem } = deliveredHistoryItem({
    delivered,
    routingGoalUpdate,
    internalTurn,
    frozenGoalSnapshot,
    interruptsChat:
      claimed.interruptingRunUpdateId !== null &&
      delivered.updates.some((update) => update.id === claimed.interruptingRunUpdateId),
  });
  // Refused Steers given before this Agent Steer are read before it.
  await insertPromptHistory(tx, session, await earlierPromptHistory(tx, earlierMessages));
  const retiredEvents = await retireEarlierMessages(tx, session, {
    read: earlierMessages.map(({ turn }) => turn),
    withdrawn: withdrawnMessages,
    targetTurnId: internalTurn.id,
    firstSequence: delivered.lastSequence + 1,
    now,
  });
  await persistDeliveredUpdateBatch(
    scope,
    delivered,
    session.accountId,
    internalTurn.id,
    frozenGoalSnapshot,
    goalContinuationHistoryItem ?? scheduledOccurrenceHistoryItem,
  );
  await copyExternalLinkAuthority({
    tx,
    workspaceId,
    session,
    sessionId,
    agentCommandUpdate,
    receiverContext,
    scheduledTaskRunId,
    initiatingHumanSubjectId,
    causalHumanTurnId,
    internalTurn,
  });
  // The batch is now durable model memory. Every child it reports on has
  // been carried to this turn's initiating human, so their read fence on
  // those children advances with the same commit.
  await acknowledgeConsumedChildLifecycleNotices(tx, {
    workspaceId,
    sessionId,
    subjectId: initiatingHumanSubjectId,
    childSessionIds: delivered.childSessionIds,
  });
  await registerAttempt(scope, internalTurn);
  if (!delivered.event) throw new Error("Delivered update batch has no durable event");
  await tx
    .insert(schema.sessionEvents)
    .values(
      withLosslessContentWriteVersion(
        [...delivered.events, ...retiredEvents],
        "payload",
        "payloadCodecVersion",
      ),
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
      ...(retiredEvents.length > 0 ? { queueVersion: session.queueVersion + 1 } : {}),
      updatedAt: now,
    })
    .where(and(eq(schema.sessions.workspaceId, workspaceId), eq(schema.sessions.id, sessionId)));
  return {
    action: "claimed",
    turn: mapSessionTurnForExecution(internalTurn),
  };
}
