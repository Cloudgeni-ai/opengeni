import { describe, expect, test } from "bun:test";

import {
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  goalContinuationFailedRationale,
  goalStoppedWithFailedChat,
  projectGoalStoppedBySessionFailure,
  turnFailureRecoveryHint,
  turnFailureResetsAt,
} from "../src/index";
import { utf8ByteLength } from "../src/values";

describe("turnFailureRecoveryHint", () => {
  test("a failure that stopped the session needs a person", () => {
    expect(turnFailureRecoveryHint({ recoveryHint: "wait" }, { sessionFailed: true })).toBe("user");
  });

  test("an explicit hint wins, then a reset time, then the user_message marker", () => {
    const hint = (payload: unknown) => turnFailureRecoveryHint(payload, { sessionFailed: false });
    expect(hint({ recoveryHint: "wait", recovery: "user_message" })).toBe("wait");
    expect(hint({ recoveryHint: "automatic", resetsAt: "2026-12-04T15:00:00Z" })).toBe("automatic");
    expect(hint({ resetsAt: "2026-12-04T15:00:00Z", recovery: "user_message" })).toBe("reset");
    expect(hint({ recovery: "user_message" })).toBe("user");
    expect(hint({ recoveryHint: "bogus", recovery: "user_message" })).toBe("user");
    expect(hint({ code: "provider_overloaded" })).toBe("automatic");
    expect(hint(null)).toBe("automatic");
    expect(hint({ resetsAt: "not a time" })).toBe("automatic");
  });

  test("reads a reset time only from an ISO string", () => {
    expect(turnFailureResetsAt({ resetsAt: "2026-12-04T15:00:00Z" })?.toISOString()).toBe(
      "2026-12-04T15:00:00.000Z",
    );
    expect(turnFailureResetsAt({ resetsAt: 1 })).toBeNull();
    expect(turnFailureResetsAt(undefined)).toBeNull();
  });
});

describe("goalContinuationFailedRationale", () => {
  test("uses the failure's own copy, or a fixed sentence", () => {
    expect(
      goalContinuationFailedRationale({ error: " Reconnect it. " }, { sessionFailed: false }),
    ).toBe("Reconnect it. The goal is paused until you send a message or resume it.");
    expect(goalContinuationFailedRationale({}, { sessionFailed: false })).toContain(
      "Send a message or resume the goal",
    );
    expect(goalContinuationFailedRationale({ error: "x" }, { sessionFailed: true })).toContain(
      "stopped the chat",
    );
  });

  test("drops a trailing diagnostic envelope and ends with a full sentence", () => {
    expect(
      goalContinuationFailedRationale(
        {
          error:
            'compaction summarization failed: Compaction provider request failed; active history was preserved ({"errorName":"Error","httpStatus":403})',
        },
        { sessionFailed: false },
      ),
    ).toBe(
      "Compaction summarization failed: Compaction provider request failed; active history was preserved. The goal is paused until you send a message or resume it.",
    );
  });

  test("bounds long copy to the rationale limit on a code point boundary", () => {
    const rationale = goalContinuationFailedRationale(
      { error: "é🙂".repeat(5_000) },
      { sessionFailed: false },
    );
    expect(utf8ByteLength(rationale)).toBeLessThanOrEqual(SESSION_GOAL_RATIONALE_MAX_BYTES);
    expect(utf8ByteLength(rationale)).toBeGreaterThan(SESSION_GOAL_RATIONALE_MAX_BYTES - 8);
    expect(rationale.endsWith("… The goal is paused until you send a message or resume it.")).toBe(
      true,
    );
    expect(rationale).not.toContain("\uFFFD");
  });
});

describe("projectGoalStoppedBySessionFailure", () => {
  const goal = { status: "active", pausedReason: null, rationale: null };

  test("an active goal in a failed chat reads as paused", () => {
    expect(projectGoalStoppedBySessionFailure(goal, "failed")).toMatchObject({
      status: "paused",
      pausedReason: "continuation_failed",
    });
  });

  test("anything else reads as stored", () => {
    expect(projectGoalStoppedBySessionFailure(goal, "idle")).toBe(goal);
    const paused = { ...goal, status: "paused" };
    expect(projectGoalStoppedBySessionFailure(paused, "failed")).toBe(paused);
  });
});

describe("goalStoppedWithFailedChat", () => {
  test("only a failed chat's active goal or failed-continuation pause continues by message", () => {
    expect(goalStoppedWithFailedChat({ status: "active" }, "failed")).toBe(true);
    expect(
      goalStoppedWithFailedChat(
        { status: "paused", pausedReason: "continuation_failed" },
        "failed",
      ),
    ).toBe(true);
    expect(
      goalStoppedWithFailedChat({ status: "paused", pausedReason: "continuation_failed" }, "idle"),
    ).toBe(false);
    expect(goalStoppedWithFailedChat({ status: "paused", pausedReason: "user" }, "failed")).toBe(
      false,
    );
    expect(goalStoppedWithFailedChat({ status: "completed" }, "failed")).toBe(false);
    expect(goalStoppedWithFailedChat({ status: "active" }, undefined)).toBe(false);
  });
});
