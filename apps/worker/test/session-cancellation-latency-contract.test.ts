import { describe, expect, test } from "bun:test";
import {
  RUNNING_TURN_CHECK_INTERVAL_MS,
  TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
} from "@opengeni/core";
import { NUMERIC_PERFORMANCE_BUDGETS } from "../../../scripts/workbench-acceptance-contract";
import { turnCancellationHeartbeatThrottleOptions } from "../src";

describe("session control cancellation latency contract", () => {
  test("keeps cancellation observation well inside the unchanged four-second live gate", () => {
    const budget = NUMERIC_PERFORMANCE_BUDGETS["performance.control-cancellation"];
    expect(budget).toMatchObject({
      statistic: "worst",
      direction: "maximum",
      limit: 4_000,
    });
    expect(TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS).toBe(500);
    expect(TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS * 8).toBeLessThanOrEqual(budget!.limit);
    // A cancellation whose live announcement was lost waits for the next shared
    // check of the running turns, or for the turn's own beat at the same interval
    // while that check fails. The SDK may hold the beat for one throttle interval.
    expect(
      RUNNING_TURN_CHECK_INTERVAL_MS + TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
    ).toBeLessThan(budget!.limit);
  });

  test("the SDK throttle never holds back a fast beat", () => {
    expect(turnCancellationHeartbeatThrottleOptions()).toEqual({
      maxHeartbeatThrottleInterval: TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
      defaultHeartbeatThrottleInterval: TURN_ACTIVITY_CANCELLATION_HEARTBEAT_INTERVAL_MS,
    });
  });
});
