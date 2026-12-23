import { describe, expect, test } from "bun:test";
import { namingRefusedUpdate } from "@opengeni/db";
import {
  ActivityFailure,
  ApplicationFailure,
  CancelledFailure,
  TimeoutFailure,
} from "@temporalio/workflow";
import {
  boundPreClaimContractSkew,
  escapedMcpTimeoutRecoveryDetail,
  isTurnActivityFenceCancellation,
  postClaimDatabaseRecoveryDetail,
  preClaimFailureDetail,
  preClaimFailureDisposition,
} from "../src/workflows/session";
import {
  ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
  ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
  PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS,
  PRE_CLAIM_FAILURE_MESSAGE,
  PRE_CLAIM_FAILURE_TYPE,
} from "../src/activities/types";
import { preClaimAdmissionFailure } from "../src/activities/agent-turn/errors/pre-claim";
import { workflowFailureMessage } from "../src/workflows/activities";

function activityFailure(cause: Error): ActivityFailure {
  return new ActivityFailure(
    "Activity task failed",
    "runAgentTurn",
    "activity-1",
    "CANCEL_REQUESTED",
    "worker-1",
    cause,
  );
}

test("definition mismatch diagnostics survive Temporal without unwrapping arbitrary causes", () => {
  for (const message of [
    "Turn execution policy does not match the current provider definition",
    "Turn execution policy does not match the current provider definition. Automatic same-turn configuration recovery exhausted after 5 retries.",
  ]) {
    expect(
      workflowFailureMessage(
        activityFailure(
          ApplicationFailure.create({
            message,
            type: "TurnExecutionPolicyDefinitionMismatchError",
            nonRetryable: true,
          }),
        ),
      ),
    ).toBe(message);
  }
  expect(
    workflowFailureMessage(
      activityFailure(
        ApplicationFailure.create({
          message: "private provider detail",
          type: "OtherError",
        }),
      ),
    ),
  ).toBe("Activity task failed");
  expect(workflowFailureMessage(new Error("ordinary failure"))).toBe("ordinary failure");
});

test("a turn refused because its model is no longer available says so", () => {
  for (const message of [
    "Turn execution policy model is retired from new selection",
    "Turn execution policy model is not present in the configured catalog",
  ]) {
    expect(
      workflowFailureMessage(
        activityFailure(
          ApplicationFailure.create({
            message,
            type: "TurnExecutionPolicyModelUnavailableError",
            nonRetryable: true,
          }),
        ),
      ),
    ).toBe(message);
  }
});

describe("turn activity fence-cancellation arbitration", () => {
  test("accepts both direct and Temporal ActivityFailure-wrapped cancellation", () => {
    const cancelled = new CancelledFailure("TURN_ATTEMPT_FENCED");
    expect(isTurnActivityFenceCancellation(cancelled)).toBe(true);
    expect(isTurnActivityFenceCancellation(activityFailure(cancelled))).toBe(true);
  });

  test("accepts the Temporal 1.20 fence-before-cancel wire shape only for runAgentTurn", () => {
    const preRequestCancellation = ApplicationFailure.create({
      message: "TURN_ATTEMPT_FENCED",
      type: "CancelledFailure",
    });
    expect(isTurnActivityFenceCancellation(activityFailure(preRequestCancellation))).toBe(true);
    expect(
      isTurnActivityFenceCancellation(
        new ActivityFailure(
          "Activity task failed",
          "someOtherActivity",
          "activity-1",
          "IN_PROGRESS",
          "worker-1",
          preRequestCancellation,
        ),
      ),
    ).toBe(false);
    expect(
      isTurnActivityFenceCancellation(
        activityFailure(
          ApplicationFailure.create({
            message: "some other cancellation",
            type: "CancelledFailure",
          }),
        ),
      ),
    ).toBe(false);
  });

  test("rejects timeout and arbitrary cause chains as control-race protocol shapes", () => {
    const timeout = new TimeoutFailure("heartbeat expired", null, "HEARTBEAT");
    expect(isTurnActivityFenceCancellation(activityFailure(timeout))).toBe(false);
    expect(isTurnActivityFenceCancellation(new Error("cancelled by message only"))).toBe(false);
    expect(
      isTurnActivityFenceCancellation(
        activityFailure(new Error("wrapper", { cause: new CancelledFailure("hidden") })),
      ),
    ).toBe(false);
  });
});

describe("pre-claim admission failure wire classification", () => {
  test("accepts only a complete sanitized recoverable block", () => {
    const detail = {
      disposition: "blocked",
      code: "db_failure",
      sqlState: "42501",
      reason: "database_claim_rejected",
      retryPolicy: "explicit_recheck",
    };
    const wrap = (value: unknown) =>
      activityFailure(
        ApplicationFailure.create({
          message: PRE_CLAIM_FAILURE_MESSAGE,
          type: PRE_CLAIM_FAILURE_TYPE,
          nonRetryable: true,
          details: [value],
        }),
      );
    expect(preClaimFailureDetail(wrap(detail))).toEqual(detail);
    const named = { ...detail, turnIds: ["turn-1", "turn-2"] };
    expect(preClaimFailureDetail(wrap(named))).toEqual(named);
    expect(preClaimFailureDetail(wrap({ ...detail, turnIds: [1] }))).toEqual(detail);
    for (const value of [
      { ...detail, sqlState: "SECRET" },
      { ...detail, retryPolicy: "automatic" },
      { ...detail, reason: "guessed_membership" },
      { ...detail, code: "db_deadlock" },
    ]) {
      expect(preClaimFailureDetail(wrap(value))).toBeUndefined();
    }
  });
  test("accepts only the exact upgraded-worker contract", () => {
    for (const disposition of ["retryable", "permanent"] as const) {
      const failure = ApplicationFailure.create({
        message: PRE_CLAIM_FAILURE_MESSAGE,
        type: PRE_CLAIM_FAILURE_TYPE,
        nonRetryable: true,
        details: [
          {
            disposition,
            code: disposition === "retryable" ? "db_deadlock" : "claim_invariant",
          },
        ],
      });
      expect(preClaimFailureDisposition(activityFailure(failure))).toBe(disposition);
      expect(preClaimFailureDetail(activityFailure(failure))).toEqual({
        disposition,
        code: disposition === "retryable" ? "db_deadlock" : "claim_invariant",
      });
    }
  });

  test("keeps legacy, malformed, and unrelated activity results unknown", () => {
    expect(preClaimFailureDisposition(new Error("legacy worker"))).toBeUndefined();
    expect(
      preClaimFailureDisposition(
        activityFailure(
          ApplicationFailure.create({
            message: PRE_CLAIM_FAILURE_MESSAGE,
            type: PRE_CLAIM_FAILURE_TYPE,
            details: [{ disposition: "invalid" }],
          }),
        ),
      ),
    ).toBeUndefined();
    expect(
      preClaimFailureDisposition(
        activityFailure(
          ApplicationFailure.create({
            message: PRE_CLAIM_FAILURE_MESSAGE,
            type: PRE_CLAIM_FAILURE_TYPE,
            details: [{ disposition: "permanent", code: "invented" }],
          }),
        ),
      ),
    ).toBeUndefined();
  });

  test("names the refused update only as the claim recorded it", () => {
    const update = { id: crypto.randomUUID(), kind: "child_terminal_result" };
    const sent = (error: unknown) =>
      preClaimFailureDetail(activityFailure(preClaimAdmissionFailure(error)));
    expect(sent(namingRefusedUpdate(update, new TypeError("bad data")))).toEqual({
      disposition: "permanent",
      code: "claim_invariant",
      errorClass: "TypeError",
      refusedUpdate: update,
    });
    // Through a wrapper, and the innermost name wins.
    const inner = namingRefusedUpdate(update, new Error("bad data"));
    expect(
      sent(
        namingRefusedUpdate(
          { id: crypto.randomUUID(), kind: "agent_message" },
          new Error("claim failed", { cause: inner }),
        ),
      )?.refusedUpdate,
    ).toEqual(update);
    expect(sent(new Error("claim failed", { cause: inner }))?.refusedUpdate).toEqual(update);
    expect(sent(new Error("bad data"))).not.toHaveProperty("refusedUpdate");
  });

  test("a database failure never names an update, whatever it was reading", () => {
    const update = { id: crypto.randomUUID(), kind: "child_terminal_result" };
    for (const code of ["40P01", "40001", "55P03", "57P01", "CONNECTION_CLOSED"]) {
      const detail = preClaimFailureDetail(
        activityFailure(
          preClaimAdmissionFailure(
            namingRefusedUpdate(
              update,
              Object.assign(new Error("database"), { name: "PostgresError", code }),
            ),
          ),
        ),
      );
      expect(detail).not.toHaveProperty("refusedUpdate");
    }
  });

  test("a malformed name is no name", () => {
    const id = crypto.randomUUID();
    for (const refusedUpdate of [
      null,
      "text",
      { id },
      { id: "1", kind: "agent_message" },
      { id, kind: "Agent message" },
      { id, kind: 1 },
    ]) {
      expect(
        preClaimFailureDetail(
          activityFailure(
            ApplicationFailure.create({
              message: PRE_CLAIM_FAILURE_MESSAGE,
              type: PRE_CLAIM_FAILURE_TYPE,
              details: [{ disposition: "permanent", code: "claim_invariant", refusedUpdate }],
            }),
          ),
        ),
      ).toEqual({ disposition: "permanent", code: "claim_invariant" });
    }
  });

  test("carries a contract-skew retry and the safe error class", () => {
    const wrap = (value: unknown) =>
      activityFailure(
        ApplicationFailure.create({
          message: PRE_CLAIM_FAILURE_MESSAGE,
          type: PRE_CLAIM_FAILURE_TYPE,
          nonRetryable: true,
          details: [value],
        }),
      );
    expect(
      preClaimFailureDetail(
        wrap({ disposition: "retryable", code: "contract_skew", errorClass: "ZodError" }),
      ),
    ).toEqual({ disposition: "retryable", code: "contract_skew", errorClass: "ZodError" });
    expect(
      preClaimFailureDetail(
        wrap({ disposition: "permanent", code: "claim_invariant", errorClass: "TypeError" }),
      ),
    ).toEqual({ disposition: "permanent", code: "claim_invariant", errorClass: "TypeError" });
    // Only the activity's retryable form is accepted on the wire.
    expect(
      preClaimFailureDetail(wrap({ disposition: "permanent", code: "contract_skew" })),
    ).toBeUndefined();
    // Anything that is not a class identifier is dropped, never forwarded.
    expect(
      preClaimFailureDetail(
        wrap({ disposition: "permanent", code: "claim_invariant", errorClass: "SECRET text" }),
      ),
    ).toEqual({ disposition: "permanent", code: "claim_invariant" });
    expect(
      preClaimFailureDetail(
        wrap({ disposition: "retryable", code: "db_deadlock", errorClass: "ZodError" }),
      ),
    ).toEqual({ disposition: "retryable", code: "db_deadlock" });
  });

  test("contract skew stays retryable for the rollout window, then turns permanent", () => {
    const skew = {
      disposition: "retryable" as const,
      code: "contract_skew" as const,
      errorClass: "ZodError",
    };
    const since = 1_000_000;
    expect(boundPreClaimContractSkew(skew, since, since)).toEqual(skew);
    expect(
      boundPreClaimContractSkew(skew, since, since + PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS - 1),
    ).toEqual(skew);
    expect(
      boundPreClaimContractSkew(skew, since, since + PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS),
    ).toEqual({ ...skew, disposition: "permanent" });
    // Other classifications pass through untouched.
    const invariant = { disposition: "permanent" as const, code: "claim_invariant" as const };
    expect(boundPreClaimContractSkew(invariant, since, since + 10 ** 9)).toBe(invariant);
    expect(boundPreClaimContractSkew(undefined, since, since + 10 ** 9)).toBeUndefined();
  });
});

describe("post-claim database recovery wire classification", () => {
  const detail = {
    turnId: "turn-1",
    triggerEventId: "trigger-1",
    executionGeneration: 2,
    code: "db_failure" as const,
  };

  test("accepts only the exact claimed-turn recovery contract", () => {
    const failure = ApplicationFailure.create({
      message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
      type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
      nonRetryable: true,
      details: [detail],
    });
    expect(postClaimDatabaseRecoveryDetail(activityFailure(failure))).toEqual(detail);
  });

  test("accepts a complete provider recovery authority pair", () => {
    const providerDetail = {
      ...detail,
      providerFailureCode: "mcp_transport_unavailable",
      providerRecoveryCount: 2,
    };
    const failure = ApplicationFailure.create({
      message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
      type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
      nonRetryable: true,
      details: [providerDetail],
    });
    expect(postClaimDatabaseRecoveryDetail(activityFailure(failure))).toEqual(providerDetail);
  });

  test("the confirmed-overload checkpoint wire preserves only a valid bounded delay", () => {
    const parse = (value: unknown) =>
      postClaimDatabaseRecoveryDetail(
        activityFailure(
          ApplicationFailure.create({
            message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
            type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
            details: [value],
          }),
        ),
      );
    const wire = {
      ...detail,
      providerFailureCode: "provider_overloaded",
      providerRecoveryCount: 6,
      providerRecoveryContinueDelayMs: 85_000,
    };
    expect(parse(wire)).toEqual(wire);
    for (const delta of [
      { providerRecoveryContinueDelayMs: undefined },
      { providerRecoveryContinueDelayMs: -1 },
      { providerRecoveryContinueDelayMs: 900_000 },
      { providerFailureCode: "provider_unavailable" },
    ])
      expect(parse({ ...wire, ...delta })).toBeNull();
  });

  test("accepts the setup no-replay checkpoint without new provider retry authority", () => {
    const setupDetail = { ...detail, sandboxSetupOutcomeUnknown: true };
    const failure = ApplicationFailure.create({
      message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
      type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
      details: [setupDetail],
    });
    expect(postClaimDatabaseRecoveryDetail(activityFailure(failure))).toEqual(setupDetail);
    for (const invalid of [
      { ...setupDetail, sandboxSetupOutcomeUnknown: false },
      { ...setupDetail, providerFailureCode: "provider_unavailable", providerRecoveryCount: 1 },
    ]) {
      expect(
        postClaimDatabaseRecoveryDetail(
          activityFailure(
            ApplicationFailure.create({
              message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
              type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
              details: [invalid],
            }),
          ),
        ),
      ).toBeNull();
    }
  });

  test("accepts proven-not-started exhaustion without unknown-dispatch or new-retry authority", () => {
    const setupDetail = { ...detail, sandboxSetupRecoveryExhausted: true };
    const failure = (value: unknown) =>
      activityFailure(
        ApplicationFailure.create({
          message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
          type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
          details: [value],
        }),
      );
    expect(postClaimDatabaseRecoveryDetail(failure(setupDetail))).toEqual(setupDetail);
    for (const invalid of [
      { ...setupDetail, sandboxSetupRecoveryExhausted: false },
      { ...setupDetail, sandboxSetupOutcomeUnknown: true },
      { ...setupDetail, providerRecoveryCount: 6, providerFailureCode: "provider_unavailable" },
      { ...setupDetail, providerFailureCode: "provider_unavailable" },
    ]) {
      expect(postClaimDatabaseRecoveryDetail(failure(invalid))).toBeNull();
    }
  });

  test("rejects malformed identity, permanent codes, and unrelated activities", () => {
    const failure = (candidate: Record<string, unknown>) =>
      activityFailure(
        ApplicationFailure.create({
          message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
          type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
          details: [candidate],
        }),
      );
    expect(
      postClaimDatabaseRecoveryDetail(failure({ ...detail, executionGeneration: 0 })),
    ).toBeNull();
    expect(
      postClaimDatabaseRecoveryDetail(failure({ ...detail, code: "claim_invariant" })),
    ).toBeNull();
    expect(
      postClaimDatabaseRecoveryDetail(failure({ ...detail, providerRecoveryCount: 2 })),
    ).toBeNull();
    expect(
      postClaimDatabaseRecoveryDetail(
        failure({
          ...detail,
          providerFailureCode: "unsafe provider code",
          providerRecoveryCount: 2,
        }),
      ),
    ).toBeNull();
    expect(
      postClaimDatabaseRecoveryDetail(
        new ActivityFailure(
          "Activity task failed",
          "someOtherActivity",
          "activity-1",
          "IN_PROGRESS",
          "worker-1",
          failure(detail).cause,
        ),
      ),
    ).toBeNull();
  });
});

describe("escaped MCP timeout activity-failure recovery", () => {
  const detail = {
    turnId: "turn-2",
    triggerEventId: "trigger-1",
    executionGeneration: 2,
    providerRecoveryCount: 1,
    continueDelayMs: 2_000,
  };
  const escaped = () =>
    activityFailure(
      ApplicationFailure.create({
        message: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
        type: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
        nonRetryable: true,
        details: [detail],
      }),
    );

  test("accepts only the explicit generation-2 runAgentTurn wire contract", () => {
    expect(escapedMcpTimeoutRecoveryDetail(escaped())).toEqual(detail);
    expect(
      escapedMcpTimeoutRecoveryDetail(
        new ActivityFailure(
          "Activity task failed",
          "someOtherActivity",
          "activity-1",
          "IN_PROGRESS",
          "worker-1",
          (escaped().cause as ApplicationFailure) ?? undefined,
        ),
      ),
    ).toBeNull();
    expect(
      escapedMcpTimeoutRecoveryDetail(
        activityFailure(
          ApplicationFailure.create({
            message: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
            type: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
            details: [{ ...detail, executionGeneration: 1 }],
          }),
        ),
      ),
    ).toBeNull();
    expect(
      escapedMcpTimeoutRecoveryDetail(
        activityFailure(
          ApplicationFailure.create({
            message: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
            type: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
            details: [{ ...detail, providerRecoveryCount: 0 }],
          }),
        ),
      ),
    ).toBeNull();
  });

  test("does not infer recovery from ambiguous -32001 or altered marker fields", () => {
    expect(
      escapedMcpTimeoutRecoveryDetail(
        activityFailure(
          ApplicationFailure.create({
            message: "MCP transport operation failed (McpError -32001)",
            type: "Error",
          }),
        ),
      ),
    ).toBeNull();
    expect(
      escapedMcpTimeoutRecoveryDetail(
        activityFailure(
          ApplicationFailure.create({
            message: "different message",
            type: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
            details: [detail],
          }),
        ),
      ),
    ).toBeNull();
  });
});
