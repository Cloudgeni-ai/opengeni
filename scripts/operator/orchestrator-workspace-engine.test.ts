import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "@opengeni/db";
import { sql } from "drizzle-orm";
import {
  deregisterOrchestratorProcess,
  orchestratorEngineActivation,
  signalOrchestratorSession,
} from "@opengeni/orchestrator";
import {
  recordOrchestratorCutoverMarker,
  recordOrchestratorPostgresPrimarySeen,
} from "@opengeni/orchestrator/testing";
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
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", "not-a-uuid", "postgres"]),
    ).rejects.toThrow("usage");
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "mysql"]),
    ).rejects.toThrow("usage");
    await expect(runWorkspaceEngineCommand(operator!.db, ["drop"])).rejects.toThrow("usage");
  });

  test("marker clear refuses while Postgres is primary or owns work, then clears", async () => {
    if (!client) return;
    const db = client.db;
    const admin = (statement: string) =>
      shared!.admin.unsafe(statement.replaceAll("$schema", shared!.schema));
    await admin(
      `delete from $schema.orchestrator_sessions; delete from $schema.orchestrator_cutover_marker`,
    );
    const lines: string[] = [];
    const print = (line: string) => void lines.push(line);
    await runWorkspaceEngineCommand(operator!.db, ["marker", "clear"], print);
    expect(lines).toEqual(["There is no cutover marker: nothing to clear."]);
    await recordOrchestratorCutoverMarker(db);
    await recordOrchestratorPostgresPrimarySeen(db);
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["marker", "clear"], print),
    ).rejects.toThrow("a process ran with OPENGENI_ORCHESTRATOR=postgres in the last 2 minutes");
    await admin(`update $schema.orchestrator_cutover_marker set postgres_primary_seen_at = null`);
    const sessionId = crypto.randomUUID();
    await signalOrchestratorSession(db, {
      sessionId,
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      workflowId: `session-${sessionId}`,
      taskQueue: "opengeni-runs-ts",
      kind: "queueChanged",
      start: true,
    });
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["marker", "clear"], print),
    ).rejects.toThrow("Postgres still owns 1 sessions");
    // The runtime role cannot delete the marker.
    await expect(
      (async () => await db.execute(sql`delete from orchestrator_cutover_marker`))(),
    ).rejects.toThrow();
    await admin(`delete from $schema.orchestrator_sessions`);
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["marker", "clear"], print);
    expect(lines[0]).toStartWith("Cutover marker cleared.");
    expect((await orchestratorEngineActivation(db)).marker).toBe(false);
    await expect(runWorkspaceEngineCommand(operator!.db, ["marker", "drop"])).rejects.toThrow(
      "usage",
    );
  });
});
