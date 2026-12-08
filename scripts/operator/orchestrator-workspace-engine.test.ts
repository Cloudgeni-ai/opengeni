import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "@opengeni/db";
import {
  deregisterOrchestratorProcess,
  orchestratorEngineActivation,
  signalOrchestratorSession,
} from "@opengeni/orchestrator";
import { runWorkspaceEngineCommand } from "./orchestrator-workspace-engine";

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
/** The operator's maintenance connection (the script's OPENGENI_MAINTENANCE_DATABASE_URL). */
let operator: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "orchestrator-workspace-script",
    "og_ws_script",
  );
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
  operator = createDb(shared.adminUrl, { max: 2, searchPath: shared.schema });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await operator?.close();
  await shared?.release();
}, 120_000);

describe("orchestrator-workspace-engine", () => {
  test("moves a workspace and reports its state and remaining work", async () => {
    if (!client) return;
    const db = client.db;
    const workspaceId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    await signalOrchestratorSession(db, {
      sessionId,
      accountId: crypto.randomUUID(),
      workspaceId,
      workflowId: `session-${sessionId}`,
      taskQueue: "opengeni-runs-ts",
      kind: "queueChanged",
      start: true,
    });
    const lines: string[] = [];
    const print = (line: string) => void lines.push(line);
    await runWorkspaceEngineCommand(operator!.db, ["status"], print);
    expect(lines).toEqual([
      "No workspace is listed: every workspace runs on the deployment's primary engine.",
    ]);
    lines.length = 0;
    // A live process with DRAIN=false would never acknowledge a move to Postgres.
    const process = (drain: string) => ({
      processId: crypto.randomUUID(),
      role: "control" as const,
      release: "test",
      drain,
    });
    const neverStarts = process("false");
    await orchestratorEngineActivation(db, { process: neverStarts });
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "postgres"], print),
    ).rejects.toThrow("OPENGENI_ORCHESTRATOR_DRAIN=false");
    await deregisterOrchestratorProcess(db, neverStarts);
    // A dormant process (engine not running yet) is listed as the one the move waits for.
    const dormant = process("auto");
    await orchestratorEngineActivation(db, { process: dormant });
    await runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "postgres"], print);
    expect(lines[0]).toStartWith(`Workspace ${workspaceId} moves to Postgres`);
    expect(lines[1]).toContain(`${workspaceId} engine=postgres state=moving effective=waiting`);
    expect(lines[2]).toContain("waiting for 1 of 1 live processes");
    expect(lines[3]).toContain(`control ${dormant.processId}`);
    expect(lines[3]).toContain("engine=not running");
    expect(lines[4]).toContain("on Postgres: 1 sessions");
    await deregisterOrchestratorProcess(db, dormant);
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "temporal"], print);
    expect(lines[0]).toStartWith(`Workspace ${workspaceId} moves back to Temporal`);
    expect(lines[1]).toContain("engine=temporal state=moving");
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["status", workspaceId], print);
    expect(lines).toHaveLength(2);
    await expect(runWorkspaceEngineCommand(operator!.db, ["move", "not-a-uuid", "postgres"])).rejects.toThrow(
      "usage",
    );
    await expect(runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "mysql"])).rejects.toThrow(
      "usage",
    );
    await expect(runWorkspaceEngineCommand(operator!.db, ["drop"])).rejects.toThrow("usage");
  });
});
