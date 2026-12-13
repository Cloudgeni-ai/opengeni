import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from "@temporalio/client";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "@opengeni/db";
import {
  orchestratorStartFence,
  workspaceRoutedWorkflowStart,
  type OrchestratorRoutedStarter,
} from "../src/testing";

// Review finding (PR reviewer, PR #8574 round 5, r4906561859): two starts of
// one REJECT_DUPLICATE id across a workspace's switch both ran. The start
// routed by the old view waited on its Postgres lookup while the one routed
// by the new view found nothing on Temporal and started on Postgres; the old
// one then started on Temporal too.

const SCHEMA = "og_start_fence";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("start-fence", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 4, searchPath: SCHEMA });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

/** A stub engine whose status answers are held back (read first, delivered once released) while held. */
function engine() {
  const runs: Record<string, string> = {};
  const started: string[] = [];
  let gate: Promise<void> | null = null;
  const starter: OrchestratorRoutedStarter = {
    start: async (_type, options) => {
      if (runs[options.workflowId] === "RUNNING") {
        throw new WorkflowExecutionAlreadyStartedError("running", options.workflowId, _type);
      }
      started.push(options.workflowId);
      runs[options.workflowId] = "RUNNING";
      return {};
    },
    getHandle: (workflowId) => ({
      describe: async () => {
        const name = runs[workflowId];
        if (gate) await gate;
        if (!name) throw new WorkflowNotFoundError("not found", workflowId, undefined);
        return { status: { name } };
      },
    }),
  };
  return {
    starter,
    started,
    hold() {
      let open!: () => void;
      gate = new Promise<void>((resolve) => (open = resolve));
      return () => {
        gate = null;
        open();
      };
    },
  };
}

describe("workspace-routed starts across a switch", () => {
  test("two starts of one id on both sides of a workspace's switch start it once", async () => {
    if (!client) return;
    const workspaceId = "33333333-3333-4333-8333-333333333333";
    const temporal = engine();
    const postgres = engine();
    let switched = false;
    let fenced = 0;
    const fence = orchestratorStartFence({
      db: client.db,
      listed: (id) => id === workspaceId,
    });
    const start = workspaceRoutedWorkflowStart({
      primaryFor: (id) => (id === workspaceId && switched ? "postgres" : "temporal"),
      temporal: temporal.starter,
      postgres: postgres.starter,
      fence: {
        listed: fence.listed,
        hold: async (workflowId, run) => {
          fenced += 1;
          return await fence.hold(workflowId, run);
        },
      },
    });
    const options = {
      workflowId: "rig-refresh:v1:2027-01-04",
      workflowIdReusePolicy: "REJECT_DUPLICATE",
      args: [{ workspaceId }],
    };
    // The start routed before the switch waits on its Postgres lookup...
    const releasePostgres = postgres.hold();
    const before = start("rigVerificationWorkflow", options).then(
      () => "started" as const,
      (error: unknown) => error,
    );
    await Bun.sleep(100);
    // ...while the workspace switches and a second start comes in.
    switched = true;
    const after = start("rigVerificationWorkflow", options).then(
      () => "started" as const,
      (error: unknown) => error,
    );
    await Bun.sleep(300);
    releasePostgres();
    const outcomes = await Promise.all([before, after]);
    expect([...temporal.started, ...postgres.started]).toEqual([options.workflowId]);
    expect(outcomes.filter((outcome) => outcome === "started")).toHaveLength(1);
    expect(outcomes.find((outcome) => outcome !== "started")).toBeInstanceOf(
      WorkflowExecutionAlreadyStartedError,
    );
    expect(fenced).toBe(2);

    // A workspace that is not listed cannot switch: its starts take no lock.
    await start("sessionTitleWorkflow", {
      workflowId: "title:other",
      args: [{ workspaceId: "44444444-4444-4444-8444-444444444444" }],
    });
    expect(fenced).toBe(2);
    expect(temporal.started).toContain("title:other");
  });

  test("fenced starts hold at most the fence's connections at a time and all finish", async () => {
    if (!client) return;
    const fence = orchestratorStartFence({ db: client.db, listed: () => true, concurrency: 2 });
    let inFlight = 0;
    let most = 0;
    const done = await Promise.all(
      ["a", "b", "c", "d", "e"].map((id) =>
        fence.hold(`video:${id}`, async () => {
          inFlight += 1;
          most = Math.max(most, inFlight);
          await Bun.sleep(50);
          inFlight -= 1;
          return id;
        }),
      ),
    );
    expect(done).toEqual(["a", "b", "c", "d", "e"]);
    expect(most).toBe(2);
  });
});
