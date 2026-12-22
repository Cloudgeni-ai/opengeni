import { describe, expect, mock, test } from "bun:test";
import { ActivityFailure, ApplicationFailure } from "@temporalio/workflow";
import { ApplicationFailure as ActivityApplicationFailure } from "@temporalio/activity";
import {
  getSettings,
  resolveTurnExecutionPolicyV1,
  TurnExecutionPolicyDefinitionMismatchError,
  TurnExecutionPolicyModelUnavailableError,
} from "@opengeni/config";
import { ACCOUNT_DENIED_MESSAGE } from "@opengeni/db/account-denial";
import { loadDirectModelProviderConnection } from "@opengeni/db";
import { TurnAdmissionRefusedError } from "../src/activities/agent-turn";
import {
  codedUnstartedTurnFailure,
  unstartedTurnFailureDetail,
} from "../src/activities/agent-turn/unstarted-turn-failure";
import { createSessionStateActivities } from "../src/activities/session-state";
import { workflowFailureMessage, workflowTurnFailure } from "../src/workflows/activities";

// A wait timeout or other internal update on a chat whose model left the
// catalog is refused at claim, before `turn.started`, so the workflow records
// its `turn.failed`. That record keeps the refusal's code and origin.

const REMOVED_CONNECTION_MODEL = "workspace-openai-0b6f3b52-5d0e-4d4c-9d8f-5f4b1d7c2a11/gpt-5";

function asRunAgentTurnFailure(cause: Error): ActivityFailure {
  return new ActivityFailure(
    "Activity task failed",
    "runAgentTurn",
    "activity-1",
    "MAXIMUM_ATTEMPTS_REACHED",
    "worker-1",
    cause,
  );
}

/** What the turn worker throws for `error`, as the workflow receives it. */
function throughTemporal(error: Error): ActivityFailure {
  const detail = unstartedTurnFailureDetail(error);
  if (!detail) throw new Error("expected a coded failure");
  const coded = codedUnstartedTurnFailure(error, detail);
  return asRunAgentTurnFailure(
    ApplicationFailure.create({
      message: coded.message,
      type: coded.type,
      nonRetryable: coded.nonRetryable,
      details: JSON.parse(JSON.stringify(coded.details)) as unknown[],
    }),
  );
}

function removedModelRefusal(modelId: string): Error {
  const settings = getSettings({ OPENGENI_ENV: "test" });
  try {
    resolveTurnExecutionPolicyV1(settings, {
      modelId,
      requestedModelId: modelId,
      modelSource: "explicit",
      reasoningEffort: "medium",
      reasoningSource: "explicit",
    });
  } catch (error) {
    return error as Error;
  }
  throw new Error(`${modelId} unexpectedly resolved`);
}

describe("a typed refusal before turn.started keeps its code and origin", () => {
  test("a model whose connection was removed fails as model_unavailable, owned by the customer", () => {
    const refusal = removedModelRefusal(REMOVED_CONNECTION_MODEL);
    expect(refusal).toBeInstanceOf(TurnExecutionPolicyModelUnavailableError);
    expect(workflowTurnFailure(throughTemporal(refusal))).toEqual({
      error: "Turn execution policy model is not present in the configured catalog",
      failureCode: "model_unavailable",
      failureOrigin: "customer_provider",
    });
  });

  test("a deleted direct workspace connection fails as model_unavailable, owned by the customer", async () => {
    const modelId = "workspace-compatible-0b6f3b52-5d0e-4d4c-9d8f-5f4b1d7c2a11/my-model";
    const refusal = await loadDirectModelProviderConnection(
      null as never,
      getSettings({ OPENGENI_ENV: "test" }),
      "workspace-1",
      modelId,
      [],
    ).then(
      () => new Error("expected a refusal"),
      (error: Error) => error,
    );
    expect(workflowTurnFailure(throughTemporal(refusal))).toEqual({
      error: "This model connection is no longer available",
      failureCode: "model_unavailable",
      failureOrigin: "customer_provider",
    });
  });

  test("a catalog model we removed fails as model_unavailable, owned by the platform", () => {
    const refusal = removedModelRefusal("gpt-0-removed-for-test");
    expect(workflowTurnFailure(throughTemporal(refusal))).toEqual({
      error: "Turn execution policy model is not present in the configured catalog",
      failureCode: "model_unavailable",
      failureOrigin: "platform",
    });
  });

  test("admission refusals carry their own code, owned by the customer's plan", () => {
    for (const [error, code] of [
      [
        new TurnAdmissionRefusedError(ACCOUNT_DENIED_MESSAGE, { code: "account_denied" }),
        "account_denied",
      ],
      [
        new TurnAdmissionRefusedError("monthly agent run limit reached (5)", {
          code: "monthly_agent_run_limit",
        }),
        "monthly_agent_run_limit",
      ],
    ] as const) {
      expect(workflowTurnFailure(throughTemporal(error))).toEqual({
        error: error.message,
        failureCode: code,
        failureOrigin: "customer_plan",
      });
    }
  });

  test("a provider definition change stays uncoded, as released clients expect", () => {
    const mismatch = new TurnExecutionPolicyDefinitionMismatchError();
    expect(unstartedTurnFailureDetail(mismatch)).toBeNull();
    // The early setup path's exhausted-recovery failure carries no detail.
    const exhausted = asRunAgentTurnFailure(
      ApplicationFailure.create({
        message: mismatch.message,
        type: "TurnExecutionPolicyDefinitionMismatchError",
        nonRetryable: true,
      }),
    );
    expect(workflowTurnFailure(exhausted)).toEqual({
      error: "Turn execution policy does not match the current provider definition",
    });
  });

  test("the failure reads exactly as before to a workflow that ignores the detail", () => {
    const refusal = removedModelRefusal(REMOVED_CONNECTION_MODEL);
    const coded = codedUnstartedTurnFailure(refusal, unstartedTurnFailureDetail(refusal)!);
    expect(coded).toBeInstanceOf(ActivityApplicationFailure);
    // Temporal's own conversion of the raw error: class name, message, retryable.
    expect(coded.type).toBe("TurnExecutionPolicyModelUnavailableError");
    expect(coded.message).toBe(refusal.message);
    expect(coded.nonRetryable).toBe(false);
    expect(workflowFailureMessage(throughTemporal(refusal))).toBe(refusal.message);
  });

  test("an older turn worker's uncoded failure and malformed details stay uncoded", () => {
    const legacy = asRunAgentTurnFailure(
      ApplicationFailure.create({
        message: "Turn execution policy model is retired from new selection",
        type: "TurnExecutionPolicyModelUnavailableError",
      }),
    );
    expect(workflowTurnFailure(legacy)).toEqual({
      error: "Turn execution policy model is retired from new selection",
    });
    for (const details of [
      [{ code: "Has Spaces", failureOrigin: "platform" }],
      [{ code: "x".repeat(65), failureOrigin: "platform" }],
      ["model_unavailable"],
      [null],
    ]) {
      expect(
        workflowTurnFailure(
          asRunAgentTurnFailure(
            ApplicationFailure.create({
              message: "monthly token limit reached (1)",
              type: "TurnAdmissionRefusedError",
              details,
            }),
          ),
        ),
      ).toEqual({ error: "monthly token limit reached (1)" });
    }
    // An unknown origin drops only the origin.
    expect(
      workflowTurnFailure(
        asRunAgentTurnFailure(
          ApplicationFailure.create({
            message: "monthly token limit reached (1)",
            type: "TurnAdmissionRefusedError",
            details: [{ code: "monthly_token_limit", failureOrigin: "someone_else" }],
          }),
        ),
      ),
    ).toEqual({ error: "monthly token limit reached (1)", failureCode: "monthly_token_limit" });
  });

  test("details on any other failure type are never read", () => {
    expect(
      workflowTurnFailure(
        asRunAgentTurnFailure(
          ApplicationFailure.create({
            message: "private detail",
            type: "OtherError",
            details: [{ code: "db_failure", failureOrigin: "platform" }],
          }),
        ),
      ),
    ).toEqual({ error: "Activity task failed" });
    expect(unstartedTurnFailureDetail(new Error("plain"))).toBeNull();
  });
});

describe("failSessionAttempt records the code and origin on turn.failed", () => {
  function activitiesRecording(settle: ReturnType<typeof mock>) {
    return createSessionStateActivities(
      async () =>
        ({ db: {}, bus: {}, settings: {}, observability: {}, wakeSessionWorkflow: null }) as any,
      {
        settleRecordedModelUsage: mock(async () => undefined) as any,
        requireSession: mock(async () => ({ status: "running" }) as any),
        getSessionTurnForAttempt: mock(
          async () =>
            ({
              id: "turn-1",
              triggerEventId: "trigger-1",
              executionGeneration: 1,
              metadata: {},
            }) as any,
        ),
        getSessionEvent: mock(async () => ({ payload: { kind: "wait_timeout" } }) as any) as any,
        applySessionTurnSettlement: settle as any,
        publishDurableSessionEvents: mock(async () => undefined),
        deliverFailedChildTurnToParent: mock(async () => undefined) as any,
      },
    );
  }
  const input = {
    accountId: "account-1",
    workspaceId: "workspace-1",
    sessionId: "session-1",
    attemptId: "attempt-1",
  };

  test("a coded refusal", async () => {
    const settle = mock(async () => ({ action: "settled", events: [] }) as any);
    expect(
      await activitiesRecording(settle).failSessionAttempt({
        ...input,
        ...workflowTurnFailure(throughTemporal(removedModelRefusal(REMOVED_CONNECTION_MODEL))),
      }),
    ).toEqual({ action: "failed" });
    const settlement = settle.mock.calls[0]?.[2] as {
      events: { type: string; payload: unknown }[];
    };
    expect(settlement.events[0]).toEqual({
      type: "turn.failed",
      payload: {
        triggerEventId: "trigger-1",
        trigger: { kind: "wait_timeout" },
        error: "Turn execution policy model is not present in the configured catalog",
        code: "model_unavailable",
        failureOrigin: "customer_provider",
      },
    });
  });

  test("an input from an older workflow, or a malformed one, records no code", async () => {
    for (const extra of [
      {},
      { failureCode: "Not A Code", failureOrigin: "platform" as const },
      { failureOrigin: "platform" as const },
    ]) {
      const settle = mock(async () => ({ action: "settled", events: [] }) as any);
      await activitiesRecording(settle).failSessionAttempt({
        ...input,
        error: "Activity task failed",
        ...extra,
      });
      const settlement = settle.mock.calls[0]?.[2] as {
        events: { type: string; payload: Record<string, unknown> }[];
      };
      expect(settlement.events[0]?.payload).toEqual({
        triggerEventId: "trigger-1",
        trigger: { kind: "wait_timeout" },
        error: "Activity task failed",
      });
    }
  });
});
