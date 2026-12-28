import type {
  ComputerAction,
  ComputerActionReceipt,
  ComputerObservation,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { type InteractionTransport, OpenGeniApiError } from "@opengeni/sdk";
import { createHash } from "node:crypto";
import type { z } from "zod";
import type { InteractionToolContext } from "./context";
import type { ComputerActionBatchReceipt, ResolvedComputerActInput } from "./schemas/computers";

export function supportsActionBatches(
  tools: InteractionToolContext,
  computerSessionId: string,
): Promise<boolean> {
  let known = tools.actionBatchSupport.get(computerSessionId);
  if (!known) {
    known = Promise.resolve()
      .then(() =>
        tools.input.transport.getComputerSession(tools.input.workspaceId, computerSessionId),
      )
      .then(
        (session) => {
          if (!session.capabilities)
            throw new Error(
              "this computer session has not reported what it supports yet, so the batch was not sent; retry the call",
            );
          return session.capabilities.actionBatches === true;
        },
        (error: unknown) => {
          throw new Error(
            `whether this computer runs a batch as one operation could not be read, so the batch was not sent; retry the call: ${errorMessage(error)}`.slice(
              0,
              8_192,
            ),
          );
        },
      )
      .then((supported) => {
        if (!supported) tools.actionBatchSupport.delete(computerSessionId);
        return supported;
      })
      .catch((error: unknown) => {
        tools.actionBatchSupport.delete(computerSessionId);
        throw error;
      });
    tools.actionBatchSupport.set(computerSessionId, known);
  }
  return known;
}

/** A stable operation ID for a step a tool call takes on its own behalf, so a
 * retried call repeats the same step instead of starting another. */
export function derivedOperationId(purpose: string, operationId: string, subject: string): string {
  const bytes = createHash("sha256")
    .update(`opengeni:${purpose}:v1\n${operationId}\n${subject}`, "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Run a computer_act batch. A computer that supports it runs the batch as one
 * operation (see actInComputerNativeBatch). Otherwise each action is its own
 * durable operation, fenced by the observation the action before it
 * returned, so it acts on the state that action left, and the batch stops at
 * the first action that does not complete. A retried call derives the same
 * operation IDs; an action that already ran under its ID returns its
 * recorded receipt, whatever fence it ran with. One action at a time, a
 * step's recorded receipt is read before a fresh fence, so a retry reuses
 * what already ran even when the window is gone.
 */
export async function actInComputerBatch(
  transport: InteractionTransport,
  workspaceId: string,
  value: ResolvedComputerActInput,
  actions: ComputerAction[],
  operationId: string,
  /** Whether the computer runs the whole batch as one operation. */
  runsNatively: () => Promise<boolean> = async () => false,
): Promise<z.output<typeof ComputerActionBatchReceipt>> {
  type Observation = z.output<typeof ComputerObservation>;
  type Receipt = z.output<typeof ComputerActionReceipt>;
  const observe = async (): Promise<Observation> =>
    await transport.observeComputerTarget(workspaceId, value.computerSessionId, value.targetId);
  // A recorded receipt, "absent" when nothing ran under the ID, or "unknown"
  // when the lookup itself failed.
  const recorded = async (stepOperationId: string): Promise<Receipt | "absent" | "unknown"> => {
    try {
      return await transport.getComputerActionReceipt(
        workspaceId,
        value.computerSessionId,
        stepOperationId,
      );
    } catch (error) {
      return error instanceof OpenGeniApiError && error.status === 404 ? "absent" : "unknown";
    }
  };
  const reasonOf = (error: unknown) => errorMessage(error);
  // The two ways derive different operation IDs. The computer fixes its
  // answer for the session's life, so every try of one batch picks the same
  // way and cannot send its actions under both ways' IDs. Run as one
  // operation, a retry sends the same ID and the computer's journal answers
  // it, so nothing is read first.
  if (await runsNatively())
    return await actInComputerNativeBatch(transport, workspaceId, value, actions, {
      operationId: derivedOperationId("computer-batch", operationId, "all"),
      observe,
      recorded,
    });
  const firstStepPrior = await recorded(derivedOperationId("computer-batch", operationId, "0"));
  let generation = value.expectedTargetGeneration;
  let observationId = value.expectedObservationId;
  let observation: Observation | null = null;
  let observedAfterLastAction = true;
  const steps: z.output<typeof ComputerActionBatchReceipt>["steps"] = [];
  const roleStandIns: NonNullable<z.output<typeof ComputerActionBatchReceipt>["roleStandIns"]> = [];
  let unconfirmedInput = false;
  let valueCommit: "not_committed" | "unproven" | undefined;
  for (const [index, action] of actions.entries()) {
    const stepOperationId = derivedOperationId("computer-batch", operationId, String(index));
    let receipt: Receipt | null = null;
    if (index === 0 && typeof firstStepPrior === "object") {
      receipt = firstStepPrior;
    } else if (generation === undefined || observationId == null) {
      // Read the recorded receipt first: a fresh read replaces the latest
      // observation, which would make a recovered receipt's fence stale.
      const prior = index === 0 ? firstStepPrior : await recorded(stepOperationId);
      if (typeof prior === "object") {
        receipt = prior;
      } else {
        let current: Observation;
        try {
          current = await observe();
        } catch (error) {
          // The first action failing is the call failing. Later, the actions
          // before this one did run and must still be reported.
          if (index === 0) throw error;
          steps.push(
            prior === "absent"
              ? {
                  operationId: stepOperationId,
                  state: "failed",
                  error: {
                    code: "resource_unavailable",
                    message:
                      `the window could not be read before this action, so it was not sent: ${reasonOf(error)}`.slice(
                        0,
                        8_192,
                      ),
                    retryable: true,
                  },
                }
              : {
                  operationId: stepOperationId,
                  state: "outcome_unknown",
                  error: {
                    code: "outcome_unknown",
                    message:
                      `this call did not send this action because the window could not be read, and whether an earlier try of this batch sent it could not be read either: ${reasonOf(error)}`.slice(
                        0,
                        8_192,
                      ),
                    retryable: false,
                  },
                },
          );
          observedAfterLastAction = false;
          break;
        }
        generation ??= current.target.targetGeneration;
        observationId ??= current.observationId;
        observation = current;
      }
    }
    if (!receipt) {
      try {
        // Without a recorded receipt, the fences were read above.
        receipt = await transport.actInComputer(workspaceId, value.computerSessionId, {
          operationId: stepOperationId,
          targetId: value.targetId,
          expectedTargetGeneration: generation!,
          expectedObservationId: observationId!,
          expectedFrameId: null,
          action,
        });
      } catch (error) {
        // A retried batch reaches an action that already ran with the fence
        // of its first run, or the reply to this request was lost: the
        // recorded receipt says what happened.
        const prior = await recorded(stepOperationId);
        if (typeof prior !== "object") {
          if (index === 0) throw error;
          steps.push({
            operationId: stepOperationId,
            state: "outcome_unknown",
            error: {
              code: "outcome_unknown",
              message: `the request for this action failed: ${reasonOf(error)}`.slice(0, 8_192),
              retryable: false,
            },
          });
          observedAfterLastAction = false;
          break;
        }
        receipt = prior;
      }
    }
    steps.push({ operationId: receipt.operationId, state: receipt.state, error: receipt.error });
    for (const standIn of receipt.roleStandIns ?? [])
      roleStandIns.push({ ...standIn, actionIndex: index });
    if (receipt.unconfirmedInput) unconfirmedInput = true;
    if (receipt.valueCommit && valueCommit !== "not_committed") valueCommit = receipt.valueCommit;
    if (receipt.observation) observation = receipt.observation;
    if (receipt.state !== "completed") {
      observedAfterLastAction = receipt.observation !== null;
      break;
    }
    // The action opened a window: the actions after it were meant for this
    // target, or for a window not yet seen, so the batch stops at the window.
    if (receipt.observation && receipt.observation.target.id !== value.targetId) break;
    generation = receipt.observation?.target.targetGeneration;
    observationId = receipt.observation?.observationId ?? null;
  }
  if (!observedAfterLastAction) {
    // Show the state the stopped action left, not the state before it.
    try {
      observation = await observe();
      observedAfterLastAction = true;
    } catch {
      // Keep the earlier state; the text says it predates the stopped action.
    }
  }
  return {
    type: "batch",
    targetId: value.targetId,
    actionCount: actions.length,
    steps,
    observation,
    observationPrecedesStop: !observedAfterLastAction && observation !== null,
    ...(roleStandIns.length ? { roleStandIns } : {}),
    ...(unconfirmedInput ? { unconfirmedInput: true as const } : {}),
    ...(valueCommit ? { valueCommit } : {}),
  };
}

/**
 * Run a computer_act batch as one operation on a computer that supports it:
 * the computer checks every action against the one observation the batch
 * names, runs them in order and observes the target once. A batch it stopped
 * part way says in its error details how many actions completed, so each
 * action is still reported as it would be one at a time.
 */
async function actInComputerNativeBatch(
  transport: InteractionTransport,
  workspaceId: string,
  value: ResolvedComputerActInput,
  actions: ComputerAction[],
  batch: {
    operationId: string;
    observe: () => Promise<z.output<typeof ComputerObservation>>;
    /** The batch's recorded receipt, read only when this call cannot tell
     * from its own requests whether an earlier try ran it. */
    recorded: (
      operationId: string,
    ) => Promise<z.output<typeof ComputerActionReceipt> | "absent" | "unknown">;
  },
): Promise<z.output<typeof ComputerActionBatchReceipt>> {
  const entries = actions.map((action) => {
    if (action.type !== "semantic" && action.type !== "keyboard")
      throw new Error(`a batch runs semantic and keyboard actions, not ${action.type}`);
    return action;
  });
  let receipt: z.output<typeof ComputerActionReceipt> | null = null;
  let generation = value.expectedTargetGeneration;
  let observationId = value.expectedObservationId ?? null;
  if (generation === undefined || observationId === null) {
    try {
      if (observationId !== null) {
        // The batch names its observation: the target list gives the
        // generation without reading the window again, which would retire
        // the refs the caller holds.
        generation = (
          await transport.listComputerTargets(workspaceId, value.computerSessionId)
        ).targets.find((target) => target.id === value.targetId)?.targetGeneration;
      }
      if (generation === undefined || observationId === null) {
        const current = await batch.observe();
        generation ??= current.target.targetGeneration;
        observationId ??= current.observationId;
      }
    } catch (error) {
      // An earlier try may have run the batch, closing the window: its
      // recorded receipt says what ran.
      const prior = await batch.recorded(batch.operationId);
      if (typeof prior !== "object") throw error;
      receipt = prior;
    }
  }
  if (!receipt) {
    try {
      receipt = await transport.actInComputer(workspaceId, value.computerSessionId, {
        operationId: batch.operationId,
        targetId: value.targetId,
        expectedTargetGeneration: generation!,
        expectedObservationId: observationId,
        expectedFrameId: null,
        action: { type: "batch", actions: entries },
      });
    } catch (error) {
      // A retried call, or a lost reply: the recorded receipt says what ran.
      const prior = await batch.recorded(batch.operationId);
      if (typeof prior !== "object") throw error;
      receipt = prior;
    }
  }
  const { operationId, state, error } = receipt;
  const steps: z.output<typeof ComputerActionBatchReceipt>["steps"] = [];
  if (state === "completed") {
    for (let index = 0; index < actions.length; index++)
      steps.push({ operationId, state, error: null });
  } else {
    const { batchActionsCompleted, batchStoppedActionState, ...details } = error?.details ?? {};
    const completed =
      typeof batchActionsCompleted === "number" && Number.isInteger(batchActionsCompleted)
        ? Math.min(Math.max(batchActionsCompleted, 0), actions.length - 1)
        : 0;
    for (let index = 0; index < completed; index++)
      steps.push({ operationId, state: "completed", error: null });
    steps.push({
      operationId,
      state: batchStoppedActionState === "failed" ? "failed" : state,
      error: error && {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(Object.keys(details).length ? { details } : {}),
      },
    });
  }
  let observation = receipt.observation;
  if (observation === null && state !== "completed") {
    // Show the state the stopped batch left.
    try {
      observation = await batch.observe();
    } catch {
      // The receipt shows no state; the caller observes when it needs one.
    }
  }
  return {
    type: "batch",
    targetId: value.targetId,
    actionCount: actions.length,
    steps,
    observation,
    observationPrecedesStop: false,
    ...(receipt.roleStandIns?.length ? { roleStandIns: receipt.roleStandIns } : {}),
    ...(receipt.unconfirmedInput ? { unconfirmedInput: true as const } : {}),
    ...(receipt.valueCommit ? { valueCommit: receipt.valueCommit } : {}),
  };
}
