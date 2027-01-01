import {
  hasPendingSteerForTurn,
  hasPendingTurnAdditionForTurn,
  withSharedReads,
} from "@opengeni/db";
import { ModelStepHandover } from "@opengeni/runtime";
import { ensureRunAllowedBetweenModelCalls } from "../admission";
import {
  settleAnsweredSubscriptionRequests,
  settleAnsweredWithNextSubscriptionRequest,
} from "../subscription-core-placed";
import type { TurnStream } from "./turn-stream";

export async function revalidateModelCallAdmission(
  run: TurnStream,
  options: { yieldToSteer?: boolean } = {},
) {
  const {
    input,
    settings,
    db,
    entitlements,
    billingState,
    providerTurn,
    historySink,
    turn,
    resolvedModel,
  } = run.deps;

  // Every model request of the stream yields, including the first one after
  // a claim or recovery: a Steer admitted while the previous attempt was
  // lost, or between claim and the first request, is read before any
  // further inference.
  const checkSteer = options.yieldToSteer === true && run.yieldsToSteer;
  const checkAdditions = checkSteer && !run.skipNextAdditionRead;
  if (checkSteer) run.skipNextAdditionRead = false;
  const runningTurn = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: run.activeTurnId,
  };
  // The checks are independent, so they run together; this sits on the
  // critical path of every model call. All of them settle before any outcome
  // is reported, and failures surface in the original order (durable
  // history, usage, then a pending Steer), so a refusal is the same one the
  // sequential checks would have produced. The subscription source is checked
  // by the request's own reservation, its last step before the wire.
  const waiting = withSharedReads(() =>
    Promise.allSettled([
      checkSteer ? hasPendingSteerForTurn(db, runningTurn) : false,
      checkAdditions ? hasPendingTurnAdditionForTurn(db, runningTurn) : false,
    ]),
  );
  const [history, usage] = await Promise.allSettled([
    historySink.reconcileConversationTruth({ requireDurable: true }),
    ensureRunAllowedBetweenModelCalls({
      modelId: resolvedModel?.configured.id ?? turn.model,
      settings,
      db,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      isExternallyBilledTurn: billingState.isExternallyBilledTurn,
      entitlements,
      chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
      countsTowardTokenCap: billingState.countsTowardTokenCap,
      initiatingHumanSubjectId: turn.initiatingHumanSubjectId,
      sessionId: input.sessionId,
      ...(billingState.isByokTurn ? { byok: true } : {}),
      ...(billingState.isOwnSubscriptionTurn ? { ownSubscription: true } : {}),
      ...(billingState.billingOrigin ? { billingOrigin: billingState.billingOrigin } : {}),
    }),
  ]);
  const [pendingSteer, pendingAddition] = await waiting;
  if (history.status === "rejected") throw history.reason;
  // An email approved while the agent works goes out now, not when it is done.
  // The agent reads the outcome with its next updates.
  if (checkSteer) await run.deps.eventing.sendApprovedEmails?.();
  // Only now: a response counts as settled once its history is durable.
  settleAnsweredWithNextSubscriptionRequest(providerTurn);
  try {
    if (usage.status === "rejected") throw usage.reason;
    run.creditPolicyRevision = usage.value;
    if (pendingSteer.status === "rejected") throw pendingSteer.reason;
    // The Steer read ran alongside the slower checks, so the watch may have
    // seen a Steer committed after it. Such a watch is not proof of a
    // withdrawn Steer: read again before re-arming it, or the request would
    // go out unpreemptible and the Steer would wait a whole further step.
    const steerPending =
      pendingSteer.value ||
      (checkSteer &&
        run.steerWatch?.signal().aborted === true &&
        (await hasPendingSteerForTurn(db, runningTurn)));
    if (steerPending) {
      // The request has not left the worker. The SDK finishes the run at
      // this boundary after delivering every event of the completed step.
      run.steerHandover = true;
      throw new ModelStepHandover("steer");
    }
    if (pendingAddition.status === "rejected") throw pendingAddition.reason;
    if (pendingAddition.value) {
      // Same boundary as a Steer, but the turn keeps going: the waiting
      // messages are appended to its history and the next request reads them.
      run.additionHandover = true;
      throw new ModelStepHandover("addition");
    }
  } catch (error) {
    // No request follows whose reservation would settle the last response.
    await settleAnsweredSubscriptionRequests(providerTurn);
    throw error;
  }
  // The watch noticed a Steer that, read again just now, no longer waits
  // (withdrawn, or the automation run that steered was paused). Listen
  // again, or every later request would be cut short at once.
  if (checkSteer && run.steerWatch?.signal().aborted) run.steerWatch.rearm();
}
