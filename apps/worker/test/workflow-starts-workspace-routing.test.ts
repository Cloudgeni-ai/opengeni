import { describe, expect, test } from "bun:test";
import { WorkflowNotFoundError } from "@temporalio/client";
import {
  createOrchestratorStartsInFlight,
  OrchestratorWorkspaceStartsNotReadyError,
  trackedOrchestratorStarter,
  workspaceRoutedWorkflowStart,
  type OrchestratorRoutedStarter,
} from "@opengeni/orchestrator";
import type { BackgroundCommandCredentialsState } from "../src/background-command-credentials-contract";
import {
  createWorkerWorkflowStarts,
  WORKSPACE_SCOPED_WORKER_STARTS,
  workspaceRoutedWorkerStarts,
} from "../src/workflow-starts";

// With a Temporal primary, the worker's non-session starts go to the engine
// their workspace runs on (docs/postgres-orchestrator.md §3.1), as the worker
// entry wires them. A background-command credential renewal names its
// workspace in its target.

function engine() {
  const started: Array<{ type: string; workflowId: string }> = [];
  const starter: OrchestratorRoutedStarter = {
    start: async (type, options) => {
      started.push({ type, workflowId: options.workflowId });
      return {};
    },
    getHandle: (workflowId) => ({
      describe: async () => {
        throw new WorkflowNotFoundError("not found", workflowId, undefined);
      },
    }),
  };
  return { starter, started };
}

const renewal = (workspaceId: string) =>
  ({
    target: {
      accountId: crypto.randomUUID(),
      workspaceId,
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
      sandboxGroupId: crypto.randomUUID(),
      leaseEpoch: 1,
      providerInstanceId: "box-1",
      providerBackend: "compute",
    },
    renewAt: new Date().toISOString(),
    usableUntil: null,
    clouds: ["gcp"],
  }) as unknown as BackgroundCommandCredentialsState;

describe("worker starts routed by workspace", () => {
  test("a workspace moved to Postgres renews background-command credentials and refreshes rig images there", async () => {
    const temporal = engine();
    const postgres = engine();
    const moved = crypto.randomUUID();
    const stayed = crypto.randomUUID();
    const settings = { temporalTaskQueue: "opengeni" };
    let engineRunning = true;
    // The worker entry's wiring: Temporal's starts, routed by workspace while
    // the Postgres engine runs.
    const starts = workspaceRoutedWorkerStarts(
      createWorkerWorkflowStarts(settings, temporal.starter as never),
      () =>
        engineRunning
          ? createWorkerWorkflowStarts(settings, {
              start: workspaceRoutedWorkflowStart({
                primaryFor: (workspaceId) => (workspaceId === moved ? "postgres" : "temporal"),
                temporal: temporal.starter,
                postgres: postgres.starter,
              }),
            } as never)
          : undefined,
    );

    expect(await starts.startBackgroundCommandCredentialRenewal!(renewal(moved))).toBe("started");
    expect(await starts.startBackgroundCommandCredentialRenewal!(renewal(stayed))).toBe("started");
    await starts.startRigProviderImageRefresh!({
      workspaceId: moved,
      versionId: crypto.randomUUID(),
      contentHash: "hash",
    });
    await starts.startDocumentIndexRound!({
      workspaceId: moved,
      workflowId: "document-index-1:round-1",
      delayMs: 10_000,
      input: { accountId: moved, workspaceId: moved, documentId: "1" },
    });

    expect(postgres.started.map((start) => start.type)).toEqual([
      "backgroundCommandCredentialsWorkflow",
      "rigVerificationWorkflow",
      "documentIndexWorkflow",
    ]);
    expect(temporal.started.map((start) => start.type)).toEqual([
      "backgroundCommandCredentialsWorkflow",
    ]);

    // Without the Postgres engine running, everything starts on Temporal.
    engineRunning = false;
    await starts.startBackgroundCommandCredentialRenewal!(renewal(moved));
    expect(temporal.started).toHaveLength(2);
    expect(postgres.started).toHaveLength(3);
  });

  test("every start but the box-wide sandbox reaper is routed by workspace", () => {
    const all = Object.keys(
      createWorkerWorkflowStarts({ temporalTaskQueue: "opengeni" }, engine().starter as never),
    );
    expect([...WORKSPACE_SCOPED_WORKER_STARTS].sort()).toEqual(
      all.filter((name) => name !== "startSandboxReaperWorkflow").sort(),
    );
  });

  // Review (PR #8574 round 8): a worker starting its engine in place routed a
  // listed workspace's starts to Temporal until its job lanes opened.
  test("while the job starts open in place, a listed workspace's start is refused, never sent to Temporal", async () => {
    const temporal = engine();
    const listed = crypto.randomUUID();
    const other = crypto.randomUUID();
    const starts = workspaceRoutedWorkerStarts(
      createWorkerWorkflowStarts({ temporalTaskQueue: "opengeni" }, temporal.starter as never),
      () => undefined,
      (workspaceId) => workspaceId === listed,
    );
    const refusals = [
      starts.startSessionTitleWorkflow!({
        accountId: crypto.randomUUID(),
        workspaceId: listed,
        operationId: crypto.randomUUID(),
      }),
      starts.startRigProviderImageRefresh!({
        workspaceId: listed,
        versionId: crypto.randomUUID(),
        contentHash: "hash",
      }),
    ];
    for (const refusal of refusals) {
      expect(await refusal.catch((error: unknown) => error)).toBeInstanceOf(
        OrchestratorWorkspaceStartsNotReadyError,
      );
    }
    expect(temporal.started).toEqual([]);
    // Other workspaces start on Temporal as before.
    expect(
      await starts.startSessionTitleWorkflow!({
        accountId: crypto.randomUUID(),
        workspaceId: other,
        operationId: crypto.randomUUID(),
      }),
    ).toBe("started");
    expect(temporal.started.map((start) => start.type)).toEqual(["sessionTitleWorkflow"]);
  });

  // P3 follow-up of PR #8574: a renewal refused while the workspace's starts
  // were not routed here was retried for at most 4 minutes, then its files
  // were withdrawn under a still-running background command. Its id belongs
  // to one turn attempt, so nothing else can start it on the other engine:
  // it starts at once, on Temporal while the starts are not routed here.
  test("a held workspace's credential renewal starts at once, never refused", async () => {
    const temporal = engine();
    const postgres = engine();
    const held = crypto.randomUUID();
    let routed: ReturnType<typeof createWorkerWorkflowStarts> | undefined;
    const starts = workspaceRoutedWorkerStarts(
      createWorkerWorkflowStarts({ temporalTaskQueue: "opengeni" }, temporal.starter as never),
      () => routed,
      (workspaceId) => workspaceId === held,
      // The worker entry's checked Temporal starts; no run on Postgres here.
      createWorkerWorkflowStarts(
        { temporalTaskQueue: "opengeni" },
        trackedOrchestratorStarter(
          temporal.starter as never,
          createOrchestratorStartsInFlight(),
          undefined,
          async () => null,
          true,
        ),
      ),
    );
    const state = renewal(held);
    expect(await starts.startBackgroundCommandCredentialRenewal!(state)).toBe("started");
    expect(temporal.started).toEqual([
      {
        type: "backgroundCommandCredentialsWorkflow",
        workflowId: `background-command-credentials:${state.target.sessionId}:${state.target.attemptId}`,
      },
    ]);
    // Once routed here, it goes by its workspace as before.
    routed = createWorkerWorkflowStarts(
      { temporalTaskQueue: "opengeni" },
      postgres.starter as never,
    );
    expect(await starts.startBackgroundCommandCredentialRenewal!(renewal(held))).toBe("started");
    expect(postgres.started.map((start) => start.type)).toEqual([
      "backgroundCommandCredentialsWorkflow",
    ]);
    expect(temporal.started).toHaveLength(1);
  });

  // A renewal is never held, so a retry of its attempt's finalization in a
  // process that does not route the workspace's starts yet must not start it
  // on Temporal beside its run on Postgres, nor a routed retry on Postgres
  // beside its run on Temporal, during a move either way.
  test("a credential renewal in flight on one engine is not started again on the other during a move", async () => {
    const settings = { temporalTaskQueue: "opengeni" };
    const workspaceId = crypto.randomUUID();
    // Runs by workflow id on each engine, as its describe reports them.
    const runs = { temporal: new Map<string, string>(), postgres: new Map<string, string>() };
    const engineWithRuns = (on: Map<string, string>) => {
      const started: string[] = [];
      const starter: OrchestratorRoutedStarter = {
        start: async (_type, options) => {
          started.push(options.workflowId);
          on.set(options.workflowId, "RUNNING");
          return {};
        },
        getHandle: (workflowId) => ({
          describe: async () => {
            const name = on.get(workflowId);
            if (!name) throw new WorkflowNotFoundError("not found", workflowId, undefined);
            return { status: { name } };
          },
        }),
      };
      return { starter, started };
    };
    const temporal = engineWithRuns(runs.temporal);
    const postgres = engineWithRuns(runs.postgres);
    // The worker entry's wiring: a held workspace's renewal goes to Temporal
    // through the starts that look every id up in the Postgres engine's
    // retained history first (orchestratorTemporalFallbackStarter, everyPolicy).
    const plain = createWorkerWorkflowStarts(settings, temporal.starter as never);
    const checked = createWorkerWorkflowStarts(
      settings,
      trackedOrchestratorStarter(
        temporal.starter as never,
        createOrchestratorStartsInFlight(),
        undefined,
        async (workflowId) => runs.postgres.get(workflowId) ?? null,
        true,
      ),
    );
    const routedTo = (primary: "temporal" | "postgres") =>
      createWorkerWorkflowStarts(settings, {
        start: workspaceRoutedWorkflowStart({
          primaryFor: () => primary,
          temporal: temporal.starter,
          postgres: postgres.starter,
        }),
      } as never);
    let routed: ReturnType<typeof createWorkerWorkflowStarts> | undefined;
    const starts = workspaceRoutedWorkerStarts(
      plain,
      () => routed,
      () => true,
      checked,
    );

    // To Postgres: a process not routing yet starts it on Temporal; the
    // retry after the switch, routed to Postgres, finds that run.
    const toPostgres = renewal(workspaceId);
    expect(await starts.startBackgroundCommandCredentialRenewal!(toPostgres)).toBe("started");
    routed = routedTo("postgres");
    expect(await starts.startBackgroundCommandCredentialRenewal!(toPostgres)).toBe(
      "already_running",
    );
    // Completed there, it is not run again either.
    const toPostgresId = temporal.started[0]!;
    runs.temporal.set(toPostgresId, "COMPLETED");
    expect(await starts.startBackgroundCommandCredentialRenewal!(toPostgres)).toBe(
      "already_running",
    );
    expect(postgres.started).toEqual([]);

    // Back to Temporal: started routed on Postgres, then retried in a process
    // that does not route (the move back unsettled, or a new process).
    const back = renewal(workspaceId);
    expect(await starts.startBackgroundCommandCredentialRenewal!(back)).toBe("started");
    expect(postgres.started).toHaveLength(1);
    routed = undefined;
    expect(await starts.startBackgroundCommandCredentialRenewal!(back)).toBe("already_running");
    runs.postgres.set(postgres.started[0]!, "COMPLETED");
    expect(await starts.startBackgroundCommandCredentialRenewal!(back)).toBe("already_running");
    expect(temporal.started).toEqual([toPostgresId]);

    // A run that failed is started again, as on one engine.
    runs.postgres.set(postgres.started[0]!, "FAILED");
    expect(await starts.startBackgroundCommandCredentialRenewal!(back)).toBe("started");
    expect(temporal.started).toEqual([toPostgresId, postgres.started[0]!]);
  });
});
