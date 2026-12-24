import {
  OPEN_SUFFIX_RUN_STATE_BLOB,
  approvalIdentifier,
  resolveWorkspaceAgentHumanInputEnabled,
  resolveWorkspaceDecisionCardsEnabled,
  withPublicApprovalFields,
  type RequestHumanInputToolInput,
} from "@opengeni/contracts";
import {
  approvalReviewTitles,
  attachOpenSuffixToPendingToolCalls,
  getSessionHumanInputRequest,
  getWorkspace,
  listTurnCodemodeApprovals,
  listTurnGitHubGatewayApprovals,
} from "@opengeni/db";
import { interactionInterventionMetricObserver } from "@opengeni/observability";
import {
  assertOpenSuffixResumable,
  extractOpenSuffixFromRunState,
  interruptionKindForCallItem,
  mcpInputRequestOf,
  modelResponseClientToolCallCount,
  modelResponseHasProgressUpdate,
  modelResponseHasVisibleText,
  type SerializedHumanInputInterruption,
  withMcpToolDisplayMetadata,
} from "@opengeni/runtime";
import { githubGatewayApproval } from "../../github-gateway-approvals";
import { interruptionCallIdsFromPause } from "../../open-suffix-resume";
import {
  programmaticApproval,
  programmaticApprovalRequests,
  readCodemodeToolCallCreated,
} from "../../programmatic-approvals";
import type { RunAgentTurnResult } from "../../types";
import { assertWorkspaceHumanInputAllowed, stableHumanInputRequestId } from "../admission";
import { withAppActionApprovalTitle } from "../app-action-confirmation";
import {
  approvalCallId,
  withApprovalDisplayTitle,
  withApprovalReviewTitle,
} from "../approval-display-title";
import {
  goalCompleteReplyDecision,
  inputWaitReplyRefusal,
  latestDurableTurnMessageText,
} from "../input-wait-reply";
import {
  type InteractionPauseCall,
  interactionInterventionRequestsForPause,
  recordedInteractionRequestCalls,
} from "../interaction-pause";
import { flushHeldSessionUsageReceipts } from "../session-usage-custody";
import { subscriptionCoreTurnOf } from "../turn-context";
import { handOverWaitToSteer } from "../waiting-steer";
import type { StreamAttempt } from "./model-stream";
import { finishParallelSessionTitle } from "./session-title";
import type { TurnStream } from "./turn-stream";

/**
 * Agent-requested human handoffs open in the worker, never through the API
 * intervention route, so they are counted at their durable boundary: the
 * pause or re-freeze that recorded them. A refused request opened nothing.
 */
export async function observeOpenedInteractionRequests(
  run: TurnStream,
  calls: readonly InteractionPauseCall[],
) {
  const { input, db, observability } = run.deps;

  if (!calls.some((call) => call.input.operation === "request")) return;
  const observeIntervention = interactionInterventionMetricObserver(observability);
  for (const call of await recordedInteractionRequestCalls(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
    calls,
  })) {
    if (call.input.operation !== "request") continue;
    observeIntervention({ kind: call.input.kind, outcome: "opened" });
  }
}

/** Refuses a wait or goal completion that would leave a person's message unanswered. */
export function guardWaitReplies(modelStream: StreamAttempt): void {
  const { input, db, eventing, turn } = modelStream.run.deps;
  const stream = eventing.stream!;
  eventing.inputWaitReplyGuard = async (request) => {
    if (request.kind === "goal_complete") {
      const decision = goalCompleteReplyDecision({
        refusalsSoFar: modelStream.run.goalCompleteReplyRefusals,
        toolCallCount: modelResponseClientToolCallCount(
          (stream.state as { _lastTurnResponse?: unknown })._lastTurnResponse,
        ),
      });
      if (typeof decision === "string") modelStream.run.goalCompleteReplyRefusals += 1;
      return decision;
    }
    const refusal = await inputWaitReplyRefusal({
      turn,
      refusalsSoFar: modelStream.run.inputWaitReplyRefusals,
      reply: request.reply,
      hasProgressUpdate: () =>
        modelResponseHasProgressUpdate(
          (stream.state as { _lastTurnResponse?: unknown })._lastTurnResponse,
        ),
      hasVisibleReply: async () =>
        Boolean(modelStream.run.latestAssistantMessageText?.trim()) ||
        modelResponseHasVisibleText(
          (stream.state as { _lastTurnResponse?: unknown })._lastTurnResponse,
        ) ||
        Boolean(
          (
            await latestDurableTurnMessageText(db, {
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
            })
          )?.trim(),
        ),
    });
    if (refusal) modelStream.run.inputWaitReplyRefusals += 1;
    return refusal;
  };
}

/**
 * Where a question stands among the person's decision cards. Kept only while the
 * workspace has cards on: a chat that began with them still offers the field.
 */
export function questionPriority(
  asked: Pick<RequestHumanInputToolInput, "priority">,
  settings: Record<string, unknown>,
): { priority?: NonNullable<RequestHumanInputToolInput["priority"]> } {
  return asked.priority && resolveWorkspaceDecisionCardsEnabled(settings)
    ? { priority: asked.priority }
    : {};
}

/** One question as the pause stores it; a re-freeze keeps when it expires. */
export function pausedQuestion(
  { toolCallId, input }: SerializedHumanInputInterruption,
  chat: {
    id: string;
    existing: { expiresAt: string | null } | null;
    settings: Record<string, unknown>;
  },
) {
  const expiresAt = chat.existing?.expiresAt
    ? new Date(chat.existing.expiresAt)
    : input.expiresInSeconds
      ? new Date(Date.now() + input.expiresInSeconds * 1000)
      : null;
  return {
    id: chat.id,
    toolCallId,
    questions: input.questions,
    allowSkip: input.allowSkip,
    expiresAt,
    ...questionPriority(input, chat.settings),
    isNew: chat.existing === null,
  };
}

/** Ends the turn waiting for a person when tool calls need a decision or an answer. */
export async function settlePendingApprovals(
  modelStream: StreamAttempt,
): Promise<RunAgentTurnResult | undefined> {
  const {
    input,
    db,
    bus,
    runtime,
    runtimeCancellationSignal,
    control,
    attempt,
    eventing,
    providerTurn,
    historySink,
    claimedResult,
    finalizeTurnOpStreamOps,
  } = modelStream.run.deps;
  const codemodeWaiting = (
    await listTurnCodemodeApprovals(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
    })
  ).filter((operation) => operation.state === "waiting_for_approval");
  // `gh` and Git requests the personal GitHub gateway held for a decision.
  const githubGatewayPending = (
    await listTurnGitHubGatewayApprovals(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
    })
  )
    .filter((request) => request.status === "pending")
    .map(githubGatewayApproval);
  const programmaticPending = [
    ...codemodeWaiting.map(programmaticApproval),
    ...githubGatewayPending,
  ];
  if (eventing.stream!.interruptions.length > 0 || programmaticPending.length > 0) {
    await eventing.preparedTools?.inputWaitYield?.sealForSettlement(runtimeCancellationSignal);
    await historySink.reconcileConversationTruth({ requireDurable: true });
    const sdkApprovals = runtime.serializeApprovals(eventing.stream!.interruptions);
    const approvals = [...sdkApprovals, ...programmaticPending];
    // What the person is asked: Code Mode calls carry their stored call,
    // while the run state keeps their compact entries above.
    const requestedApprovals = [
      ...sdkApprovals,
      ...(await programmaticApprovalRequests(codemodeWaiting, (operation) =>
        readCodemodeToolCallCreated(db, operation),
      )),
      ...githubGatewayPending,
    ];
    const humanInputInterruptions =
      runtime.serializeHumanInputRequests?.(eventing.stream!.interruptions) ?? [];
    const interactionInterventionInterruptions =
      runtime.serializeInteractionInterventionRequests?.(eventing.stream!.interruptions) ?? [];
    const latestWorkspace = await getWorkspace(db, input.workspaceId);
    if (!latestWorkspace) throw new Error(`Workspace not found: ${input.workspaceId}`);
    assertWorkspaceHumanInputAllowed(
      resolveWorkspaceAgentHumanInputEnabled(latestWorkspace.settings),
      "interruption",
      humanInputInterruptions.length > 0,
    );
    const humanInputRequests = await Promise.all(
      humanInputInterruptions.map(async (interruption) => {
        const id = stableHumanInputRequestId(
          input.sessionId,
          modelStream.run.activeTurnId,
          interruption.toolCallId,
        );
        const existing = await getSessionHumanInputRequest(
          db,
          input.workspaceId,
          input.sessionId,
          id,
        );
        if (existing && existing.status !== "pending") {
          throw new Error(`Settled human-input request ${id} reappeared as an interruption`);
        }
        return pausedQuestion(interruption, { id, existing, settings: latestWorkspace.settings });
      }),
    );
    const requestEvents = humanInputRequests
      .filter((request) => request.isNew)
      .map((request) => ({
        type: "session.humanInput.requested" as const,
        payload: {
          request: {
            id: request.id,
            questions: request.questions,
            allowSkip: request.allowSkip,
            expiresAt: request.expiresAt?.toISOString() ?? null,
          },
        },
      }));
    const interactionInterventionRequests = await interactionInterventionRequestsForPause({
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
      calls: interactionInterventionInterruptions,
      readTarget: eventing.interactionRequestTargetReader,
    });
    const pendingApprovals = [
      ...approvals,
      ...interactionInterventionInterruptions.map((interruption) => interruption.approval),
    ];
    const suffixMembers = extractOpenSuffixFromRunState(eventing.stream!.state);
    const interruptionCallIds = interruptionCallIdsFromPause({
      humanInputRequests,
      interactionInterventionRequests,
      pendingApprovals: [
        ...sdkApprovals,
        ...interactionInterventionInterruptions.map((interruption) => interruption.approval),
      ],
    });
    assertOpenSuffixResumable(suffixMembers, interruptionCallIds);
    const suffixByCallId = new Map(suffixMembers.map((member) => [member.callId, member]));
    // A call its MCP server paused with a question keeps that question
    // (with the server's state) so a later attempt can retry it answered.
    const mcpInputRequests = new Map<string, Record<string, unknown>>();
    for (const interruption of eventing.stream!.interruptions) {
      const request = mcpInputRequestOf(interruption);
      const callId = approvalIdentifier(interruption);
      if (request && callId) mcpInputRequests.set(callId, request);
    }
    const attached =
      interruptionCallIds.length === 0
        ? { accepted: true }
        : await attachOpenSuffixToPendingToolCalls(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: modelStream.run.activeTurnId,
            executionGeneration: attempt.executionGeneration,
            attemptId: input.attemptId,
            members: interruptionCallIds.map((callId) => {
              const member = suffixByCallId.get(callId)!;
              return {
                callId,
                interruptionKind: interruptionKindForCallItem(
                  member.callItem as Record<string, unknown>,
                ),
                reasoningItems: member.reasoningItems as Array<Record<string, unknown>>,
                ...(mcpInputRequests.has(callId)
                  ? { mcpInputRequest: mcpInputRequests.get(callId)! }
                  : {}),
              };
            }),
          });
    if (!attached.accepted) {
      return claimedResult({ status: "cancelled", exitReason: "open_calls_attach_refused" });
    }
    // History plus the exact approval suffix now own the complete response.
    await subscriptionCoreTurnOf(providerTurn)?.requests?.checkpoint();
    await finishParallelSessionTitle(modelStream.run);
    // What each approval's card asks, so the inbox and the phone push say
    // it too. Presentation only; without it they keep the tool's label.
    const reviewTitles = await (async () =>
      await approvalReviewTitles(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: modelStream.run.activeTurnId,
        approvalIds: requestedApprovals.flatMap((approval) => {
          const id = approvalCallId(approval);
          return id ? [id] : [];
        }),
      }))().catch(() => new Map<string, string>());
    // Held task-usage receipts are durable before the attempt waits on a
    // person (the resume may run in another worker process).
    await flushHeldSessionUsageReceipts(db, input.sessionId);
    if (
      !(await eventing.settle!({
        events: [
          ...requestEvents,
          ...(requestedApprovals.length > 0
            ? [
                {
                  type: "session.requiresAction" as const,
                  payload: {
                    approvals: requestedApprovals.map((approval) =>
                      withPublicApprovalFields(
                        withApprovalDisplayTitle(
                          withAppActionApprovalTitle(
                            withApprovalReviewTitle(
                              withMcpToolDisplayMetadata(
                                eventing.preparedTools?.mcpServers ?? [],
                                approval,
                              ),
                              reviewTitles,
                            ),
                            {
                              workspaceId: input.workspaceId,
                              sessionId: input.sessionId,
                              settings: eventing.modelRunSettings,
                              cards: eventing.appActionApprovalCards,
                            },
                          ),
                        ),
                      ),
                    ),
                  },
                },
              ]
            : []),
          {
            type: "session.status.changed",
            payload: { status: "requires_action" },
          },
        ],
        turnStatus: "requires_action",
        sessionStatus: "requires_action",
        activeTurnId: modelStream.run.activeTurnId,
        runState: {
          serializedRunState: OPEN_SUFFIX_RUN_STATE_BLOB,
          pendingApprovals,
          humanInputRequests: humanInputRequests.map(({ isNew: _isNew, ...request }) => request),
          interactionInterventionRequests,
        },
      }))
    ) {
      return claimedResult({
        status: "cancelled",
        exitReason: "requires_action_settlement_refused",
      });
    }
    // A Steer that was waiting for this turn's next model step would
    // otherwise wait behind the approval or question: it replaces the
    // wait now, as it would if it had arrived after the wait began. If the
    // attempt ends here, the workflow's recovery step repeats it.
    const steered = await handOverWaitToSteer(db, bus, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: modelStream.run.activeTurnId,
    });
    // The interruption and its preceding tool results are now durable.
    await finalizeTurnOpStreamOps();
    // A metric only: failing to read it must not fail the settled turn.
    await observeOpenedInteractionRequests(
      modelStream.run,
      interactionInterventionInterruptions,
    ).catch(() => undefined);
    if (steered) {
      control.turnMetricOutcome = "cancelled";
      control.activityStatus = "idle";
      return claimedResult({ status: "idle" });
    }
    control.activityStatus = "requires_action";
    return claimedResult({ status: "requires_action" });
  }
  return undefined;
}
