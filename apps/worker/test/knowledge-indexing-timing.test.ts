import { expect, test } from "bun:test";
import {
  DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
  MAX_KNOWLEDGE_INDEX_PASS_BUDGET_MS,
} from "@opengeni/config";
import {
  KNOWLEDGE_INDEX_ACTIVITY_TIMEOUT_MS,
  KNOWLEDGE_INDEX_HARD_STOP_MS,
  KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS,
  WORKFLOW_ACTIVITY_OPTIONS,
} from "@opengeni/core/workflow-activity-options";
import { ACTIVITY_LIVENESS_HEARTBEAT_INTERVAL_MS } from "../src/activities/activity-liveness";

// The contract is stated in packages/core/src/workflow-activity-options.ts.
// Config cannot import it (core depends on config), so its bound is pinned here.
test("Knowledge indexing's budget, hard stop and activity timeout keep their order", () => {
  const options = WORKFLOW_ACTIVITY_OPTIONS.indexKnowledge;
  expect(options.startToCloseTimeout).toBe(KNOWLEDGE_INDEX_ACTIVITY_TIMEOUT_MS);
  // One attempt: a pass that timed out is never run again as the same run.
  expect(options.retry).toEqual({ maximumAttempts: 1 });
  expect(KNOWLEDGE_INDEX_ACTIVITY_TIMEOUT_MS).toBe(300_000);
  // The stopped pass has half a minute to give its jobs back and return.
  expect(KNOWLEDGE_INDEX_ACTIVITY_TIMEOUT_MS - KNOWLEDGE_INDEX_HARD_STOP_MS).toBe(30_000);
  // A round in flight at the largest budget has half a minute to finish.
  expect(KNOWLEDGE_INDEX_HARD_STOP_MS - KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS).toBe(30_000);
  // The largest budget config accepts is the contract's limit.
  expect(MAX_KNOWLEDGE_INDEX_PASS_BUDGET_MS).toBe(KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS);
  expect(DEFAULT_KNOWLEDGE_INDEX_PASS_BUDGET_MS).toBeLessThanOrEqual(
    KNOWLEDGE_INDEX_PASS_BUDGET_LIMIT_MS,
  );
  // A request's wait for the chunk cap (at most a minute) fits before the hard stop.
  expect(KNOWLEDGE_INDEX_HARD_STOP_MS).toBeGreaterThan(60_000);
  // Several liveness beats fit in the heartbeat timeout.
  expect(options.heartbeatTimeout).toBeGreaterThanOrEqual(
    3 * ACTIVITY_LIVENESS_HEARTBEAT_INTERVAL_MS,
  );
});
