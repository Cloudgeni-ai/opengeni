import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import { ModelStepHandover } from "@opengeni/runtime";
import * as admission from "../src/activities/agent-turn/admission";
import { revalidateModelCallAdmission } from "../src/activities/agent-turn/stream-attempt/call-admission";
import { createCoreSubscriptionRequests } from "../src/activities/agent-turn/subscription-core-requests";

/** One turn between two model calls, whose first request has been answered. */
async function answeredTurn(checks: { history?: Error; usage?: Error; steer?: boolean } = {}) {
  const order: string[] = [];
  const answeredByReservation: string[][] = [];
  const requests = createCoreSubscriptionRequests({
    reserve: async ({ requestId, answeredOperationIds }) => {
      answeredByReservation.push([...(answeredOperationIds ?? [])]);
      return { operationId: `operation-${requestId}` };
    },
    settle: async ({ operationId, outcome }) => {
      order.push(`settled ${operationId} ${outcome}`);
    },
    displayName: "Claude",
    outcomeUnknown: () => new Error("unknown outcome"),
    isOutcomeUnknown: () => false,
    continuesAfterResponse: true,
  });
  const first = { requestId: "1", transportAttempt: 1 };
  await requests.reserve(first);
  await requests.observe({ ...first, outcome: "response_received" });

  const usage = spyOn(admission, "ensureRunAllowedBetweenModelCalls");
  if (checks.usage) usage.mockRejectedValue(checks.usage);
  else usage.mockResolvedValue(undefined);
  const steer = spyOn(db, "hasPendingSteerForTurn").mockResolvedValue(checks.steer ?? false);
  spies = [usage, steer];

  const run = {
    activeTurnId: "turn-1",
    yieldsToSteer: true,
    skipNextAdditionRead: true,
    deps: {
      input: { accountId: "account", workspaceId: "workspace", sessionId: "session" },
      settings: {},
      db: {},
      billingState: {},
      eventing: {},
      turn: { model: "model" },
      providerTurn: { claudeSubscriptionCore: { requests } },
      historySink: {
        reconcileConversationTruth: async () => {
          // The other checks are done long before the history is.
          await Bun.sleep(5);
          if (checks.history) throw checks.history;
          order.push("history durable");
        },
      },
    },
  } as unknown as Parameters<typeof revalidateModelCallAdmission>[0];
  return { run, requests, order, answeredByReservation };
}

let spies: Array<{ mockRestore: () => void }> = [];
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  spies = [];
});

describe("the answered request between two model calls", () => {
  test("is settled by the next reservation once its history is durable", async () => {
    const { run, requests, order, answeredByReservation } = await answeredTurn();
    await revalidateModelCallAdmission(run, { yieldToSteer: true });
    await requests.reserve({ requestId: "2", transportAttempt: 1 });
    expect(answeredByReservation).toEqual([[], ["operation-1"]]);
    expect(order).toEqual(["history durable"]);
  });

  test("stays reserved when its history could not be written", async () => {
    const failure = new Error("history write failed");
    const { run, requests, order, answeredByReservation } = await answeredTurn({
      history: failure,
      usage: new Error("limit reached"),
    });
    await expect(revalidateModelCallAdmission(run)).rejects.toBe(failure);
    expect(order).toEqual([]);
    // Nothing later in the turn may settle it either.
    await requests.settleAnswered();
    await requests.reserve({ requestId: "2", transportAttempt: 1 });
    expect(answeredByReservation).toEqual([[], []]);
    expect(order).toEqual([]);
  });

  test("is settled when a reached limit stops the next request", async () => {
    const limit = new Error("limit reached");
    const { run, requests, order } = await answeredTurn({ usage: limit });
    await expect(revalidateModelCallAdmission(run)).rejects.toBe(limit);
    expect(order).toEqual(["history durable", "settled operation-1 response_received"]);
    expect(requests.canRecover()).toBe(true);
  });

  test("is settled when a Steer takes over at this boundary", async () => {
    const { run, requests, order } = await answeredTurn({ steer: true });
    await expect(revalidateModelCallAdmission(run, { yieldToSteer: true })).rejects.toBeInstanceOf(
      ModelStepHandover,
    );
    expect(order).toEqual(["history durable", "settled operation-1 response_received"]);
    expect(requests.canRecover()).toBe(true);
  });
});
