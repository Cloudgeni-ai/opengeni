import { expect, test } from "bun:test";
import { ScheduledTaskSyncError } from "@opengeni/core";
import { scheduledTaskOrchestrationUnavailableHttpError } from "../src/http/api-error";
import {
  SCHEDULED_TASK_ORCHESTRATION_UNAVAILABLE_CODE,
  ScheduledTaskOrchestrationUnavailableError,
} from "../src/orchestrator/scheduled-task-errors";

// A Postgres-only install whose database lacks the scheduled-task grant
// migration refuses an active schedule (docs/postgres-orchestrator.md §2.4).
// The lifecycle wraps the synchronizer's error in ScheduledTaskSyncError; the
// answer is a clear, non-retryable 503 naming the missing migration.
test("a refused schedule answers 503 with the missing grant migration, through the sync wrapper", () => {
  const refused = new ScheduledTaskOrchestrationUnavailableError("task-1");
  for (const error of [refused, new ScheduledTaskSyncError(refused, true)]) {
    const answer = scheduledTaskOrchestrationUnavailableHttpError(error);
    expect(answer?.status).toBe(503);
    expect(answer).toMatchObject({
      code: "upstream_unavailable",
      retryable: false,
      outcomeUnknown: false,
      details: { code: SCHEDULED_TASK_ORCHESTRATION_UNAVAILABLE_CODE },
    });
    expect(answer?.message).toContain("grant migration");
  }
  expect(scheduledTaskOrchestrationUnavailableHttpError(new Error("other"))).toBeNull();
  expect(
    scheduledTaskOrchestrationUnavailableHttpError(
      new ScheduledTaskSyncError(new Error("Temporal down"), true),
    ),
  ).toBeNull();
});
