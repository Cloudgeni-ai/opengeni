import { describe, expect, test } from "bun:test";
import { CancelledFailure, Context } from "@temporalio/activity";
import { isWorkerShutdownCancellation } from "../src/activities/agent-turn/errors/diagnostics";
import {
  createOrchestratorActivityExecution,
  isPostgresOrchestratorRunId,
  runInOrchestratorActivityContext,
} from "@opengeni/orchestrator/testing";

const identity = {
  activityId: "dispatch-1",
  activityType: "runAgentTurn",
  taskQueue: "opengeni-runs-ts-turns",
  workflowId: "session-abc",
  workflowRunId: "pg:7:loop",
  workflowType: "sessionWorkflow",
  heartbeatTimeoutMs: 30_000,
};

describe("orchestrator activity context", () => {
  test("activities see a Temporal-shaped Context with the Postgres identity", async () => {
    const beats: unknown[] = [];
    const execution = createOrchestratorActivityExecution(identity, {
      heartbeat: (details) => beats.push(details),
    });
    const seen = await runInOrchestratorActivityContext(execution, async () => {
      await Promise.resolve();
      const context = Context.current();
      context.heartbeat({ phase: "running" });
      return {
        activityId: context.info.activityId,
        activityType: context.info.activityType,
        workflowId: context.info.workflowExecution?.workflowId,
        runId: context.info.workflowExecution?.runId,
        attempt: context.info.attempt,
        aborted: context.cancellationSignal.aborted,
      };
    });
    expect(seen).toEqual({
      activityId: "dispatch-1",
      activityType: "runAgentTurn",
      workflowId: "session-abc",
      runId: "pg:7:loop",
      attempt: 1,
      aborted: false,
    });
    expect(beats).toEqual([{ phase: "running" }]);
    expect(isPostgresOrchestratorRunId(seen.runId)).toBe(true);
    expect(isPostgresOrchestratorRunId("0190-temporal-run")).toBe(false);
  });

  test("cancellation uses the SDK CancelledFailure reasons activities already classify", async () => {
    const execution = createOrchestratorActivityExecution(identity, { heartbeat: () => {} });
    const outcome = runInOrchestratorActivityContext(execution, async () => {
      const context = Context.current();
      await context.cancelled;
    });
    execution.cancel("WORKER_SHUTDOWN");
    execution.cancel("CANCELLED");
    const error = await outcome.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CancelledFailure);
    expect(isWorkerShutdownCancellation(error)).toBe(true);
    expect(execution.cancelReason()).toBe("WORKER_SHUTDOWN");
    expect(execution.context.cancellationSignal.aborted).toBe(true);
  });

  test("Context.current() outside a run still fails like it does outside a Temporal worker", () => {
    expect(() => Context.current()).toThrow();
  });
});
