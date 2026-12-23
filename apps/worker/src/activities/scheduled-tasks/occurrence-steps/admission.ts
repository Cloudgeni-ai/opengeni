import type { Settings } from "@opengeni/config";
import {
  FIRST_PARTY_MCP_TOOL_CAPABILITIES,
  type FirstPartyMcpToolName,
  type Permission,
  EMPTY_SUBSCRIPTION_PERSONAL_AUTHORITY_V2,
  type Rig,
  type ScheduledTask,
  type ToolRef,
} from "@opengeni/contracts";
import {
  agentRunAdmissionDenial,
  fundedBillingOrigin,
  openGeniSlackBotMetadata,
  requireOpenGeniSlackBotConnection,
  scheduledModelNeedsPersonalAccount,
} from "@opengeni/core";
import {
  type Database,
  checkSessionUsageLimitAdmission,
  getRig,
  type getScheduledTargetSessionExecution,
  getScheduledTaskClaudeProviderAccountAuthoritySnapshot,
  type getScheduledTaskRevisionAuthority,
  getScheduledTaskSubscriptionAuthority,
  getScheduledTaskXaiProviderAccountAuthoritySnapshot,
  getSessionByCreateIdempotencyKey,
  readScheduledTaskBillingOrigin,
  requireSession,
} from "@opengeni/db";
import type { scheduledAlertOccurrenceIdentity } from "../../../scheduled-alert-occurrence";
import { resolveIncidentTelemetryResponderMetadata } from "../../incident-telemetry-authority";
import {
  evaluateIncidentTelemetryPreflight,
  type incidentTelemetryPreflightDeclaration,
} from "../../incident-telemetry-preflight";
import type { ControlActivityServices, DispatchScheduledTaskRunInput } from "../../types";
import type { RefuseAdmission } from "./admission-contract";
import type { OccurrenceConnections } from "./connections";
import type { OccurrenceExecution } from "./execution";

/** The sandbox environment a new chat is bound to, and whether an incident responder has the telemetry it needs. */
export async function admitOccurrenceRig({
  db,
  task,
  structuredAlertOccurrence,
  alertOccurrence,
  alertResponderSessionCreateIdempotencyKey,
  incidentDeclaration,
  taskAuthoritySubjectId,
  refuseAdmission,
  settings,
  taskTools,
  firstPartyMcpTools,
  firstPartyMcpPermissions,
  generatedTarget,
  taskPersonalConnectionDelegations,
  targetSessionExecution,
}: {
  db: Database;
  task: ScheduledTask;
  structuredAlertOccurrence: ReturnType<typeof scheduledAlertOccurrenceIdentity>;
  alertOccurrence: ReturnType<typeof scheduledAlertOccurrenceIdentity>;
  alertResponderSessionCreateIdempotencyKey: string | null;
  incidentDeclaration: ReturnType<typeof incidentTelemetryPreflightDeclaration>;
  taskAuthoritySubjectId: string | null;
  refuseAdmission: RefuseAdmission;
  settings: Settings;
  taskTools: ToolRef[];
  firstPartyMcpTools: FirstPartyMcpToolName[];
  firstPartyMcpPermissions: Permission[];
  generatedTarget: boolean;
  taskPersonalConnectionDelegations: OccurrenceConnections["taskPersonalConnectionDelegations"];
  targetSessionExecution: OccurrenceExecution["targetSessionExecution"];
}) {
  const acceptedRig =
    generatedTarget && task.rigId
      ? await getRig(
          db,
          {
            accountId: task.accountId,
            workspaceId: task.workspaceId,
            subjectId: taskAuthoritySubjectId ?? task.createdBy.subjectId,
          },
          task.rigId,
        )
      : null;
  if (generatedTarget && task.rigId && (!acceptedRig || !acceptedRig.activeVersion)) {
    return {
      exit: await refuseAdmission(
        "rig_version_unavailable",
        false,
        `sandbox environment has no active version to bind: ${task.rigId}`,
      ),
    };
  }
  let incidentPreflightRequired = incidentDeclaration.action === "required";
  if (incidentPreflightRequired) {
    const existingSessionId =
      task.runMode === "existing_session" ? task.targetSessionId : task.reusableSessionId;
    const canonicalAlertSession =
      task.runMode === "new_session_per_run" && alertOccurrence
        ? await getSessionByCreateIdempotencyKey(
            db,
            task.workspaceId,
            alertResponderSessionCreateIdempotencyKey!,
          )
        : null;
    const responderSession = existingSessionId
      ? await requireSession(db, task.workspaceId, existingSessionId)
      : canonicalAlertSession;
    const responder = await resolveIncidentTelemetryResponderMetadata({
      db,
      settings,
      task,
      session: responderSession,
      personalConnectionDelegations: taskPersonalConnectionDelegations,
      plannedTools: taskTools,
      personalResourceAuthoritySubjectId: taskAuthoritySubjectId,
      executionPolicy: targetSessionExecution
        ? {
            tools: targetSessionExecution.tools,
            firstPartyMcpTools:
              targetSessionExecution.effectiveFirstPartyMcpTools ??
              targetSessionExecution.firstPartyMcpTools,
            firstPartyMcpPermissions: targetSessionExecution.firstPartyMcpPermissions,
            rigId: targetSessionExecution.rigId,
            rigVersionId: targetSessionExecution.rigVersionId,
            toolPolicy: targetSessionExecution.toolPolicy,
            mcpServerIds: targetSessionExecution.mcpServerIds,
            toolPolicyVersion: targetSessionExecution.toolPolicyVersion,
          }
        : {
            tools: taskTools,
            firstPartyMcpTools,
            firstPartyMcpPermissions,
            rigId: acceptedRig?.id ?? null,
            rigVersionId: acceptedRig?.activeVersion?.id ?? null,
            toolPolicy: responderSession?.toolPolicy ?? {
              mode: "explicit",
              inheritedFromSessionId: null,
            },
            mcpServerIds: [],
            toolPolicyVersion: responderSession?.toolPolicyVersion ?? null,
          },
    });
    const preflight = evaluateIncidentTelemetryPreflight({
      agentConfig: task.agentConfig,
      incidentTriggered: structuredAlertOccurrence !== null,
      alertOccurrenceLabels: structuredAlertOccurrence?.labels ?? null,
      responder,
    });
    if (preflight.action === "blocked") return { exit: preflight };
    incidentPreflightRequired = preflight.action === "ready";
  }
  return { exit: null, acceptedRig, incidentPreflightRequired };
}

/** Whose subscription, Slack bot and personal resources the run uses, and whether credits and limits allow it now. */
export async function admitOccurrenceAuthority({
  input,
  baseService,
  db,
  task,
  taskRevisionAuthority,
  taskAuthoritySubjectId,
  refuseAdmission,
  acceptedTargetSessionId,
  targetSessionExecutionBase,
  settings,
  model,
  firstPartyMcpTools,
  generatedTarget,
  acceptedPersonalMachine,
  targetSessionExecution,
  acceptedRig,
}: {
  input: DispatchScheduledTaskRunInput;
  baseService: ControlActivityServices;
  db: Database;
  task: ScheduledTask;
  taskRevisionAuthority: Awaited<ReturnType<typeof getScheduledTaskRevisionAuthority>>;
  taskAuthoritySubjectId: string | null;
  refuseAdmission: RefuseAdmission;
  acceptedTargetSessionId: string | null;
  targetSessionExecutionBase: Awaited<ReturnType<typeof getScheduledTargetSessionExecution>>;
  settings: Settings;
  model: string;
  firstPartyMcpTools: FirstPartyMcpToolName[];
  generatedTarget: boolean;
  acceptedPersonalMachine: boolean;
  targetSessionExecution: OccurrenceExecution["targetSessionExecution"];
  acceptedRig: Rig | null;
}) {
  const taskXaiProviderAccountAuthoritySnapshot =
    await getScheduledTaskXaiProviderAccountAuthoritySnapshot(db, task.workspaceId, task.id);
  const taskClaudeProviderAccountAuthoritySnapshot =
    await getScheduledTaskClaudeProviderAccountAuthoritySnapshot(db, task.workspaceId, task.id);
  // Codex v2 (M3 PR 3b, EP-T15): the task's value frozen at creation,
  // copied by every firing; empty when another person authorized the
  // current revision. Never recomputed from current membership.
  const taskSubscriptionAuthority = await getScheduledTaskSubscriptionAuthority(db, {
    workspaceId: task.workspaceId,
    taskId: task.id,
    revisionAuthorizerSubjectId: taskRevisionAuthority?.subjectId ?? null,
    taskAuthorityRevision: task.authorityRevision,
  });
  // A scheduled bot selection was authorized when the task was written,
  // but connection status and tenant/role binding are mutable. Revalidate
  // before any session/model cost and never fall back to a personal Slack
  // OAuth grant when the selected bot has been revoked or changed.
  const slackBotConnection = task.agentConfig.slackBotConnectionId
    ? await requireOpenGeniSlackBotConnection(
        db,
        task.workspaceId,
        task.agentConfig.slackBotConnectionId,
      )
    : null;
  const slackBotMetadata = slackBotConnection
    ? openGeniSlackBotMetadata(slackBotConnection.metadata)
    : null;
  if (slackBotConnection && !slackBotMetadata) {
    throw new Error("Opengeni Slack bot connection metadata is invalid");
  }
  const xaiAuthoritySubjectId =
    taskXaiProviderAccountAuthoritySnapshot.scope === "user" && task.createdBy.kind === "subject"
      ? task.createdBy.subjectId
      : null;
  if (taskXaiProviderAccountAuthoritySnapshot.scope === "user" && !xaiAuthoritySubjectId) {
    return {
      exit: await refuseAdmission(
        "scheduled_authority_unavailable",
        false,
        "scheduled user-scoped xAI authority has no causal human",
      ),
    };
  }
  if (
    xaiAuthoritySubjectId &&
    taskAuthoritySubjectId &&
    xaiAuthoritySubjectId !== taskAuthoritySubjectId
  ) {
    return {
      exit: await refuseAdmission(
        "scheduled_authority_unavailable",
        false,
        "scheduled authority classes have different causal humans",
      ),
    };
  }
  const claudeAuthoritySubjectId =
    taskClaudeProviderAccountAuthoritySnapshot.scope === "user" && task.ownerSubjectId
      ? task.ownerSubjectId
      : null;
  if (taskClaudeProviderAccountAuthoritySnapshot.scope === "user" && !claudeAuthoritySubjectId) {
    return {
      exit: await refuseAdmission(
        "scheduled_authority_unavailable",
        false,
        "scheduled user-scoped Claude authority has no causal human",
      ),
    };
  }
  if (
    claudeAuthoritySubjectId &&
    taskAuthoritySubjectId &&
    claudeAuthoritySubjectId !== taskAuthoritySubjectId
  ) {
    return {
      exit: await refuseAdmission(
        "scheduled_authority_unavailable",
        false,
        "scheduled authority classes have different causal humans",
      ),
    };
  }
  const causalHumanSubjectId =
    taskAuthoritySubjectId ?? xaiAuthoritySubjectId ?? claudeAuthoritySubjectId;
  // A chat started for a task nobody owns has no person to notify or
  // call, so it is not offered those tools. Its session keeps this exact
  // list instead of following the defaults again at each turn.
  const unreachableHuman = generatedTarget && !causalHumanSubjectId;
  if (unreachableHuman)
    firstPartyMcpTools = firstPartyMcpTools.filter(
      (tool) => FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool] !== "notifications",
    );
  if (
    xaiAuthoritySubjectId &&
    claudeAuthoritySubjectId &&
    xaiAuthoritySubjectId !== claudeAuthoritySubjectId
  )
    return {
      exit: await refuseAdmission(
        "scheduled_authority_unavailable",
        false,
        "scheduled subscription pools have different causal humans",
      ),
    };
  // Workspace/organization Rigs run through ordinary
  // workspace authority; only a user-owned resource needs the exact frozen
  // human, and the database admission fence re-proves the same rule for
  // existing/warm targets.
  // A personal machine additionally needs that human to be the machine's owner.
  const personalResourceSelected = acceptedRig?.scope === "user" || acceptedPersonalMachine;
  if (
    (personalResourceSelected && !causalHumanSubjectId) ||
    (acceptedPersonalMachine && causalHumanSubjectId !== task.ownerSubjectId)
  ) {
    return {
      exit: await refuseAdmission(
        "scheduled_authority_unavailable",
        false,
        "scheduled personal-resource execution has no causal human",
      ),
    };
  }
  // A new chat on a model that only an account this run may not use serves
  // would fail on its first request, every time.
  if (
    generatedTarget &&
    (await scheduledModelNeedsPersonalAccount(db, settings, {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      model,
      subjectId: task.ownerSubjectId,
      acceptedPersonalAuthority:
        taskSubscriptionAuthority ?? EMPTY_SUBSCRIPTION_PERSONAL_AUTHORITY_V2,
    }))
  )
    return {
      exit: await refuseAdmission(
        "scheduled_model_unavailable",
        false,
        "Only a personal account this run may not use serves the selected model.",
      ),
    };
  const admissionDenial = await agentRunAdmissionDenial(
    { ...baseService, settings },
    {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      model: targetSessionExecution?.model ?? model,
      requestedAgentRuns: input.agentRunUsageIdempotencyKey ? 0 : 1,
      initiatingHumanSubjectId: causalHumanSubjectId,
      // Runs are billed as whoever set the task up.
      // An internal (legacy) account stays app even for a task it can't see.
      billingOrigin: async () =>
        fundedBillingOrigin(
          task.accountId,
          await readScheduledTaskBillingOrigin(db, {
            accountId: task.accountId,
            workspaceId: task.workspaceId,
            taskId: task.id,
          }),
        ),
    },
  );
  if (admissionDenial) {
    if (admissionDenial === "account_denied") {
      // Skipped, never failed: the task keeps its status and runs again
      // as soon as the decision is reversed.
      return {
        exit: await refuseAdmission(
          "account_denied",
          true,
          "the organization is denied after a review",
        ),
      };
    }
    if (admissionDenial === "subscription_unavailable") {
      return {
        exit: await refuseAdmission(
          "scheduled_model_unavailable",
          false,
          "The selected subscription model is unavailable to this person.",
        ),
      };
    }
    if (admissionDenial === "subscription_api_unavailable") {
      return {
        exit: await refuseAdmission(
          "scheduled_model_unavailable",
          false,
          "Connected subscriptions are unavailable for API use; choose a credit-billed model.",
        ),
      };
    }
    // Credits and monthly limits clear on their own (top-up, new period):
    // skip this occurrence visibly; a later one is admitted normally.
    // A run receipt records API work without credits, an own key
    // without paid credit for its fee, and an own subscription without a
    // paid plan, as out of credits.
    return {
      exit: await refuseAdmission(
        admissionDenial === "api_credits_required" ||
          admissionDenial === "byok_paid_credit_required" ||
          admissionDenial === "byok_upgrade_required" ||
          admissionDenial === "subscription_plan_required"
          ? "insufficient_credits"
          : admissionDenial,
        true,
        "agent run admission denied",
      ),
    };
  }
  if (acceptedTargetSessionId && targetSessionExecutionBase) {
    // An occurrence that targets an existing task tree counts against
    // that task's usage limit. A reached limit skips the occurrence
    // visibly (no message, turn or wake is appended) until a person raises
    // or clears the limit; an unreadable state throws for activity retry,
    // never admitting as unlimited.
    const usageLimit = await checkSessionUsageLimitAdmission(db, {
      accountId: task.accountId,
      workspaceId: task.workspaceId,
      sessionId: acceptedTargetSessionId,
      runtime: true,
    });
    if (!usageLimit.allowed) {
      return {
        exit: await refuseAdmission(
          "session_usage_limit",
          true,
          "the target task reached its usage limit",
        ),
      };
    }
  }
  return {
    exit: null,
    taskXaiProviderAccountAuthoritySnapshot,
    taskClaudeProviderAccountAuthoritySnapshot,
    taskSubscriptionAuthority,
    slackBotConnection,
    slackBotMetadata,
    xaiAuthoritySubjectId,
    claudeAuthoritySubjectId,
    causalHumanSubjectId,
    unreachableHuman,
    firstPartyMcpTools,
  };
}
