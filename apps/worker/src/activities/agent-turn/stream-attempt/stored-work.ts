import { isGitHubGatewayApprovalId, listTurnGitHubGatewayApprovals } from "@opengeni/db";
import { CodemodeAttemptDispatcher } from "../../codemode-dispatcher";
import {
  githubGatewayApproval,
  githubGatewayContinuationNote,
} from "../../github-gateway-approvals";
import { settleOpenSuffixResumeIfNeeded } from "../../open-suffix-resume";
import {
  programmaticApproval,
  programmaticApprovalRequests,
  programmaticContinuationNote,
  readCodemodeToolCallCreated,
} from "../../programmatic-approvals";
import type { RunAgentTurnResult } from "../../types";
import { interactionInterventionRequestsForPause } from "../interaction-pause";
import {
  attachPendingUpdatesBeforePreparingModelInput,
  prepareHistoryWithStartupPhase,
  prepareRunAttemptInput,
} from "./model-input";
import { observeOpenedInteractionRequests } from "./open-waits";
import type { TurnStream } from "./turn-stream";

/** Settles what an earlier attempt left open (approved calls, answered questions, pending approvals) and prepares the model input. A result ends this attempt. */
export async function resumeStoredWork(run: TurnStream): Promise<RunAgentTurnResult | undefined> {
  const {
    input,
    db,
    control,
    attempt,
    eventing,
    claimedResult,
    trigger,
    humanInputResume,
    attachPendingUpdatesAfterOpenSuffix,
    agent,
  } = run.deps;
  // Recover committed waits/results before any model dispatch, including crash replacement.
  // A new attempt uses its own signed caller; origin provenance never changes.
  // Join-on-use: lazy MCP preparation is awaited only when stored work must resume.
  const codemodeOperations = await CodemodeAttemptDispatcher.resumeApproved(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: run.activeTurnId,
      attemptId: input.attemptId,
      executionGeneration: attempt.executionGeneration,
    },
    `sandbox:${input.attemptId}`,
    trigger.type === "user.approvalDecision"
      ? (trigger.payload as { approvalId: string }).approvalId
      : undefined,
    async () => {
      eventing.preparedTools?.startDeferredPreparation?.();
      await eventing.toolPreparationReady;
      return eventing.codemodeDispatcher;
    },
  );
  const gatewayRequests = await listTurnGitHubGatewayApprovals(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
  });
  run.codemodeContinuationNote =
    [
      programmaticContinuationNote(codemodeOperations),
      githubGatewayContinuationNote(gatewayRequests),
    ]
      .filter((note): note is string => Boolean(note))
      .join("\n\n") || undefined;
  const triggerApprovalId =
    trigger.type === "user.approvalDecision"
      ? (trigger.payload as { approvalId?: unknown }).approvalId
      : undefined;
  run.programmaticApprovalAcknowledged =
    trigger.type === "user.approvalDecision" &&
    (codemodeOperations.some((operation) => operation.operationId === triggerApprovalId) ||
      isGitHubGatewayApprovalId(triggerApprovalId));
  const pendingProgrammaticApprovals = [
    ...codemodeOperations
      .filter((operation) => operation.state === "waiting_for_approval")
      .map(programmaticApproval),
    ...gatewayRequests.filter((request) => request.status === "pending").map(githubGatewayApproval),
  ];
  const requestedProgrammaticApprovals = [
    ...(await programmaticApprovalRequests(codemodeOperations, (operation) =>
      readCodemodeToolCallCreated(db, operation),
    )),
    ...gatewayRequests.filter((request) => request.status === "pending").map(githubGatewayApproval),
  ];
  const openSuffixResume = await settleOpenSuffixResumeIfNeeded({
    additionalApprovals: pendingProgrammaticApprovals,
    additionalApprovalRequests: requestedProgrammaticApprovals,
    db,
    agent,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
    executionGeneration: attempt.executionGeneration,
    attemptId: input.attemptId,
    trigger,
    humanInputResume,
    modelToolOutputTruncationTokens: eventing.modelRunSettings.modelToolOutputTruncationTokens,
    settle: eventing.settle!,
    publish: eventing.publish,
    interactionRequests: {
      build: async (calls) =>
        await interactionInterventionRequestsForPause({
          sessionId: input.sessionId,
          turnId: run.activeTurnId,
          calls,
          readTarget: eventing.interactionRequestTargetReader,
        }),
      recorded: (calls) => observeOpenedInteractionRequests(run, calls),
    },
  });
  if (openSuffixResume.action === "cancelled") {
    return claimedResult({ status: "cancelled" });
  }
  if (openSuffixResume.action === "requires_action") {
    control.activityStatus = "requires_action";
    return claimedResult({ status: "requires_action" });
  }
  if (
    !(await attachPendingUpdatesBeforePreparingModelInput({
      shouldAttach:
        trigger.type === "user.approvalDecision" || trigger.type === "user.humanInputResponse",
      attachPendingUpdates: attachPendingUpdatesAfterOpenSuffix,
      prepareModelInput: () =>
        prepareHistoryWithStartupPhase({
          publish: eventing.publish!,
          prepare: () => prepareRunAttemptInput(run),
        }),
    }))
  ) {
    return claimedResult({ status: "cancelled" });
  }
  return undefined;
}
