import { describe, expect, test } from "bun:test";
import type { JobStepContext, JobStepFailure, JobStepOutcome } from "@opengeni/orchestrator/jobs";
import { JOB_WORKFLOW_DEFINITIONS } from "../src/orchestrator/jobs/definitions";

// A step that fails for good must not take the rest of its workflow with it:
// independent maintenance steps still run, and a publish move ends its
// operation. The run itself still ends failed, with the first error.

/** Runs a workflow's steps to the end, as the job runtime does on final failures. */
async function runWorkflow(options: {
  workflowType: string;
  firstStep: string;
  input?: unknown;
  activity: (name: string, input: unknown) => unknown;
}) {
  const calls: Array<{ name: string; input: unknown }> = [];
  const warnings: string[] = [];
  let step = options.firstStep;
  let state: unknown = null;
  let policy: Extract<JobStepOutcome, { kind: "next" }>["policy"] | undefined;
  for (let count = 0; count < 50; count++) {
    const definition = JOB_WORKFLOW_DEFINITIONS[options.workflowType]![step]!;
    const context: JobStepContext = {
      data: { workflowType: options.workflowType, workflowId: "run-1", step } as never,
      input: options.input ?? null,
      state,
      attempt: 1,
      activity: (name: string) => async (input?: unknown) => {
        calls.push({ name, input });
        return options.activity(name, input);
      },
      jobs: {} as JobStepContext["jobs"],
      log: { info: () => {}, warn: (message) => warnings.push(message) },
      nowMs: () => 0,
    };
    let outcome: JobStepOutcome;
    try {
      outcome = await definition.run(context);
    } catch (error) {
      const failure = {
        error,
        message: (error as Error).message,
        exhaustedBy: "attempts",
      } as unknown as JobStepFailure;
      if (!definition.onFailure)
        return { calls, warnings, status: "failed", error: failure.message };
      outcome = await definition.onFailure(context, failure);
    }
    if (outcome.kind === "done") {
      return { calls, warnings, status: outcome.status, error: outcome.error, policy };
    }
    step = outcome.step;
    policy = outcome.policy;
    state = outcome.state ?? null;
  }
  throw new Error("The workflow did not end");
}

const names = (run: { calls: Array<{ name: string }> }) => run.calls.map((call) => call.name);

describe("workflows with a step that fails for good", () => {
  test("every file upload sweep runs although earlier ones fail", async () => {
    const healthy = await runWorkflow({
      workflowType: "fileUploadReaperWorkflow",
      firstStep: "sweep",
      activity: () => undefined,
    });
    expect(healthy.status).toBe("completed");
    expect(healthy.warnings).toEqual([]);
    expect(healthy.calls.length).toBeGreaterThan(2);

    const broken = await runWorkflow({
      workflowType: "fileUploadReaperWorkflow",
      firstStep: "sweep",
      activity: (name) => {
        if (name === names(healthy)[0]) throw new Error("storage unreachable");
        if (name === names(healthy).at(-1)) throw new Error("a later failure");
      },
    });
    expect(names(broken)).toEqual(names(healthy));
    expect(broken).toMatchObject({ status: "failed", error: "storage unreachable" });
    expect(broken.warnings).toHaveLength(2);
  });

  test("idle chats are archived although session storage maintenance fails", async () => {
    const run = await runWorkflow({
      workflowType: "sessionStorageMaintenanceWorkflow",
      firstStep: "maintain",
      activity: (name) => {
        if (name === "maintainSessionStorage") throw new Error("storage unreachable");
      },
    });
    expect(names(run)).toEqual([
      "maintainSessionStorage",
      "archiveIdleSessions",
      "storeCodeCallAnswers",
      "storeTechnicalEvents",
      "storeOldModelHistory",
      "storeOldToolCalls",
      "storeOldCommandOutput",
    ]);
    expect(run).toMatchObject({ status: "failed", error: "storage unreachable" });
    expect(run.warnings).toHaveLength(1);
  });

  test.each(["beginOrgAgentPublishMove", "moveOrgAgentChatsBatch"])(
    "a publish move ends its operation as failed when %s fails",
    async (failing) => {
      const run = await runWorkflow({
        workflowType: "orgAgentPublishMoveWorkflow",
        firstStep: "begin",
        input: { operationId: "operation-1" },
        activity: (name) => {
          if (name === failing) throw new Error("database unreachable");
          if (name === "beginOrgAgentPublishMove") {
            return { proceed: true, moveRunningChats: true, startedAt: new Date(0).toISOString() };
          }
        },
      });
      expect(run.calls.at(-1)).toEqual({
        name: "finishOrgAgentPublishMove",
        input: { operationId: "operation-1", status: "failed", remainingDeferred: 0 },
      });
      expect(run).toMatchObject({ status: "failed", error: "database unreachable" });
      // The last step is tried until it lands, however long the database is away.
      expect(run.policy).toMatchObject({ maximumAttempts: 0 });
      expect(run.warnings).toHaveLength(1);
    },
  );
});
