import { describe, expect, test } from "bun:test";
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import { workspaceRoutedWorkflowStart, type OrchestratorRoutedStarter } from "../src/testing";

// Review finding 6 (four-way review): after a workspace moved, a start of a
// workflow id still running on the old engine (a recording deletion the
// recovery sweep starts again) must not get a second run on the new one.

function engine(runs: Record<string, string>) {
  const started: string[] = [];
  const starter: OrchestratorRoutedStarter = {
    start: async (_type, options) => {
      started.push(options.workflowId);
      runs[options.workflowId] = "RUNNING";
      return {};
    },
    getHandle: (workflowId) => ({
      describe: async () => {
        const name = runs[workflowId];
        if (!name) throw new WorkflowNotFoundError("not found", workflowId, undefined);
        return { status: { name } };
      },
    }),
  };
  return { starter, started };
}

describe("workspace-routed starts", () => {
  test("a start never runs an id beside an open run of it on the other engine", async () => {
    const temporal = engine({ "recording-deletion:r1": "RUNNING", "title:done": "COMPLETED" });
    const postgres = engine({ "video:v1": "RUNNING" });
    const onPostgres = "11111111-1111-4111-8111-111111111111";
    const start = workspaceRoutedWorkflowStart({
      primaryFor: (workspaceId) => (workspaceId === onPostgres ? "postgres" : "temporal"),
      temporal: temporal.starter,
      postgres: postgres.starter,
    });
    const args = (workspaceId: string | null) => [{ workspaceId }];
    // Still running on Temporal after the move: refused, as Temporal refuses it.
    await expect(
      start("recordingDeletionWorkflow", {
        workflowId: "recording-deletion:r1",
        args: args(onPostgres),
      }),
    ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
    // Closed or unknown on Temporal: starts on Postgres.
    await start("sessionTitleWorkflow", { workflowId: "title:done", args: args(onPostgres) });
    await start("sessionTitleWorkflow", { workflowId: "title:new", args: args(onPostgres) });
    expect(postgres.started).toEqual(["title:done", "title:new"]);
    // The reverse: an id still open on Postgres is not started on Temporal.
    await expect(
      start("videoGenerationWorkflow", { workflowId: "video:v1", args: args(null) }),
    ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
    await start("videoGenerationWorkflow", { workflowId: "video:v2", args: args(null) });
    expect(temporal.started).toEqual(["video:v2"]);
  });

  test("a start's id reuse policy holds across engines after a move", async () => {
    const onPostgres = "22222222-2222-4222-8222-222222222222";
    // Runs that ended on Temporal before the workspace moved to Postgres.
    const temporal = engine({
      "rig-refresh:v1:day": "FAILED",
      "renewal:done": "COMPLETED",
      "renewal:failed": "FAILED",
    });
    const postgres = engine({});
    const start = workspaceRoutedWorkflowStart({
      primaryFor: (workspaceId) => (workspaceId === onPostgres ? "postgres" : "temporal"),
      temporal: temporal.starter,
      postgres: postgres.starter,
    });
    const args = [{ workspaceId: onPostgres }];
    // Once a day: the day's automatic rebuild already ran on Temporal.
    await expect(
      start("rigVerificationWorkflow", {
        workflowId: "rig-refresh:v1:day",
        workflowIdReusePolicy: "REJECT_DUPLICATE",
        args,
      }),
    ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
    // Failed-only reuse: a completed run refuses, a failed one allows a retry.
    await expect(
      start("backgroundCommandCredentialsWorkflow", {
        workflowId: "renewal:done",
        workflowIdReusePolicy: "WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE_FAILED_ONLY",
        args,
      }),
    ).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
    await start("backgroundCommandCredentialsWorkflow", {
      workflowId: "renewal:failed",
      workflowIdReusePolicy: "ALLOW_DUPLICATE_FAILED_ONLY",
      args,
    });
    // The default reuses any closed run.
    await start("rigVerificationWorkflow", { workflowId: "rig-refresh:v1:day", args });
    expect(postgres.started).toEqual(["renewal:failed", "rig-refresh:v1:day"]);
  });
});
