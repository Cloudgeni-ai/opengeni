import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, type DbClient } from "@opengeni/db";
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
import { runWorkspaceEngineCommand, UsageError } from "./orchestrator-workspace-engine";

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

async function workspace(): Promise<{ accountId: string; workspaceId: string }> {
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Workspace engine script",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Workspace engine script",
    subjectId: crypto.randomUUID(),
  });
  return access.workspaceGrants[0]!;
}

describe("orchestrator-workspace-engine", () => {
  test("moves a workspace and reports its state and remaining work", async () => {
    if (!client) return;
    const db = client.db;
    const { workspaceId, accountId } = await workspace();
    const sessionId = crypto.randomUUID();
    await signalOrchestratorSession(db, {
      sessionId,
      accountId,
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
    // An unknown id (a typo, another environment) is refused, nothing listed.
    const unknown = crypto.randomUUID();
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", unknown, "postgres"], print),
    ).rejects.toThrow(
      `Workspace ${unknown} not found in this database. Check the id and the database URL.`,
    );
    // Moving an unlisted workspace to Temporal changes nothing.
    await runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "temporal"], print);
    expect(lines).toEqual([`Workspace ${workspaceId} is not listed: it already runs on Temporal.`]);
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
    ).rejects.toThrow("1 live process runs with OPENGENI_ORCHESTRATOR_DRAIN=false");
    await deregisterOrchestratorProcess(db, neverStarts);
    // A dormant process (engine not running yet) is listed as the one the move waits for.
    // Ids are matched in lowercase.
    const dormant = process("auto");
    await orchestratorEngineActivation(db, { process: dormant });
    await runWorkspaceEngineCommand(
      operator!.db,
      ["move", workspaceId.toUpperCase(), "postgres"],
      print,
    );
    expect(lines).toEqual([
      expect.stringContaining(`Workspace ${workspaceId} moves to Postgres`),
      expect.stringContaining(`${workspaceId} engine=postgres state=moving effective=waiting`),
      "  waiting for 1 of 1 live process to run the Postgres engine and read the move:",
      expect.stringMatching(new RegExp(`^    control ${dormant.processId} .*engine=not running`)),
      "  left on Temporal: 0 sessions handing over, 0 schedules",
    ]);
    await deregisterOrchestratorProcess(db, dormant);
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "temporal"], print);
    expect(lines).toEqual([
      expect.stringContaining(`Workspace ${workspaceId} moves back to Temporal`),
      expect.stringContaining("engine=temporal state=moving"),
      "  left on Postgres: 1 session, 0 turns, 0 schedules, 0 jobs (settles once all are 0: a running turn or job finishes first, a busy session hands over when idle)",
    ]);
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["status", workspaceId.toUpperCase()], print);
    expect(lines).toHaveLength(2);
    // Under a deployment-wide Postgres primary the list is ignored: refuse.
    await recordOrchestratorCutoverMarker(db);
    await recordOrchestratorPostgresPrimarySeen(db);
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "temporal"], print),
    ).rejects.toThrow("This deployment runs Postgres as its primary engine");
    await shared!.admin.unsafe(
      `update ${shared!.schema}.orchestrator_cutover_marker set postgres_primary_seen_at = null`,
    );
    for (const argv of [
      [],
      ["move", "not-a-uuid", "postgres"],
      ["move", workspaceId, "mysql"],
      ["move", workspaceId, "postgres", "extra"],
      ["status", workspaceId, "extra"],
      ["drop"],
    ]) {
      await expect(runWorkspaceEngineCommand(operator!.db, argv)).rejects.toBeInstanceOf(
        UsageError,
      );
    }
  });

  test("the command line: help exits 0, usage errors exit 2 and a missing table names the migration, without stack traces", async () => {
    if (!client) return;
    const script = `${import.meta.dir}/orchestrator-workspace-engine.ts`;
    const run = (argv: string[], schema = shared!.schema) => {
      const result = Bun.spawnSync(["bun", script, ...argv], {
        env: {
          ...process.env,
          OPENGENI_MAINTENANCE_DATABASE_URL: shared!.adminUrl,
          OPENGENI_DB_SCHEMA: schema,
        },
      });
      return {
        code: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };
    const help = run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toStartWith("usage:");
    const usage = run(["move", "nope"]);
    expect(usage.code).toBe(2);
    expect(usage.stderr.trim()).toStartWith("usage:");
    expect(usage.stderr).not.toContain("    at ");
    const missing = run(["status"], "og_ws_script_missing");
    expect(missing.code).toBe(1);
    expect(missing.stderr.trim()).toBe(
      "orchestrator_workspace_engines is missing: run this release's migrations (1898 and 1899) first.",
    );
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
    ).rejects.toThrow("Postgres still owns 1 session.");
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
