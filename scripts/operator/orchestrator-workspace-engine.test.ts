import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, type DbClient } from "@opengeni/db";
import { sql } from "drizzle-orm";
import {
  deregisterOrchestratorProcess,
  listOrchestratorWorkspaceEngines,
  orchestratorEngineActivation,
  signalOrchestratorSession,
} from "@opengeni/orchestrator";
import { createOrchestratorPgBoss, OrchestratorJobs } from "@opengeni/orchestrator/jobs";
import { requestOrchestratorWorkspaceEngine } from "@opengeni/orchestrator/operator";
import {
  recordOrchestratorCutoverMarker,
  recordOrchestratorPostgresPrimarySeen,
  registerOrchestratorProcess,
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
      "primary: temporal · cutover marker: absent",
      "No workspace is listed: every workspace runs on the deployment's primary engine.",
      "processes (seen in the last 90 s): none registered",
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
    // No process of this release is registered yet: the move could take
    // effect as soon as the first one starts, so it is refused.
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "postgres"], print),
    ).rejects.toThrow(
      `Refusing to move workspace ${workspaceId} to Postgres: no API or worker process of this release is registered. Roll out this release with OPENGENI_ORCHESTRATOR_DRAIN=auto first (docs/postgres-orchestrator.md §3.1).`,
    );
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
    ).rejects.toThrow(
      "1 live process runs with OPENGENI_ORCHESTRATOR_DRAIN=false and would never start the Postgres engine",
    );
    // With no marker and nothing listed no engine should run: no line per process.
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["status"], print);
    expect(lines).toEqual([
      "primary: temporal · cutover marker: absent",
      "No workspace is listed: every workspace runs on the deployment's primary engine.",
      "processes (seen in the last 90 s): control 1 (engine running 0, drain=false 1); release test",
    ]);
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
    // An API whose engine runs but has not read the list since the move says so.
    const api = { ...process("auto"), role: "api" as const };
    await registerOrchestratorProcess(db, api, { engineRunning: true, listReadAtMs: null });
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["status", workspaceId], print);
    expect(lines).toEqual([
      "primary: temporal · cutover marker: absent",
      expect.stringContaining(`${workspaceId} engine=postgres state=moving effective=waiting`),
      "  waiting for 2 of 2 live processes to run the Postgres engine and read the move:",
      `    api ${api.processId} release=test drain=auto engine=running list never read`,
      // Right after the move it is expected: no blame until one check has passed.
      `    control ${dormant.processId} release=test drain=auto engine=not running (starts the engine at its next check, within 60 s of the move)`,
      "  left on Temporal: 0 sessions handing over, 0 schedules",
      // Listed once: the summary skips a process already shown above.
      "processes (seen in the last 90 s): api 1 (engine running 1), control 1 (engine running 0); release test",
    ]);
    // Two check intervals: its check fires within one, its first list read
    // marks the engine running. Still expected just before that, blamed after.
    const moveRequestedAgo = async (seconds: number) => {
      await shared!.admin.unsafe(
        `update ${shared!.schema}.orchestrator_workspace_engines
          set requested_at = now() - make_interval(secs => $2) where workspace_id = $1`,
        [workspaceId, seconds],
      );
      lines.length = 0;
      await runWorkspaceEngineCommand(operator!.db, ["status", workspaceId], print);
    };
    await moveRequestedAgo(55);
    expect(lines).toContain(
      `    control ${dormant.processId} release=test drain=auto engine=not running (starts the engine at its next check, within 60 s of the move)`,
    );
    await moveRequestedAgo(61);
    expect(lines).toContain(
      `    control ${dormant.processId} release=test drain=auto engine=not running (engine not started: check its "Postgres orchestrator could not start" warnings)`,
    );
    // Both read the move: it waits only for the next routing refresh.
    const { rows } = await listOrchestratorWorkspaceEngines(db);
    for (const each of [api, dormant]) {
      await registerOrchestratorProcess(db, each, {
        engineRunning: true,
        listReadAtMs: Date.now(),
        movesSeen: rows.map((row) => row.moveKey),
      });
    }
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["status", workspaceId], print);
    expect(lines[2]).toBe(
      "  every live process has read the move; the next routing refresh (within 5 s) makes it effective 10 s later",
    );
    await deregisterOrchestratorProcess(db, dormant);
    await deregisterOrchestratorProcess(db, api);
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "temporal"], print);
    expect(lines).toEqual([
      expect.stringContaining(`Workspace ${workspaceId} moves back to Temporal`),
      expect.stringContaining("engine=temporal state=moving"),
      "  left on Postgres: 1 session, 0 turns, 0 schedules, 0 jobs (settles once all are 0: a running turn or job finishes first, a busy session hands over when idle)",
      "processes (seen in the last 90 s): none registered",
    ]);
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["status", workspaceId.toUpperCase()], print);
    expect(lines).toHaveLength(4);
    // Moving it to Postgres again before a move back switched is refused in
    // one line (every process that read the move switches at that time). This
    // move back cancelled a move not in effect yet, so it switched at once:
    // make it one from an effective move, switching 10 s after its request.
    await shared!.admin.unsafe(
      `update ${shared!.schema}.orchestrator_workspace_engines
        set effective_at = requested_at + interval '10 seconds' where workspace_id = $1`,
      [workspaceId],
    );
    const [back] = (await listOrchestratorWorkspaceEngines(db)).rows;
    const switchAt = new Date(back!.effectiveAtMs).toISOString();
    const live = process("auto");
    await orchestratorEngineActivation(db, { process: live });
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "postgres"], print),
    ).rejects.toThrow(
      `Workspace ${workspaceId} switches to Temporal at ${switchAt}; retry after that.`,
    );
    expect((await listOrchestratorWorkspaceEngines(db)).rows).toEqual([back!]);
    await deregisterOrchestratorProcess(db, live);
    // Under a deployment-wide Postgres primary the list is ignored: refuse.
    await recordOrchestratorCutoverMarker(db);
    await recordOrchestratorPostgresPrimarySeen(db);
    const primaryProcess = process("auto");
    await registerOrchestratorProcess(db, primaryProcess, {
      engineRunning: true,
      listReadAtMs: "now",
    });
    lines.length = 0;
    // A registered Postgres-primary process: plainly primary.
    await runWorkspaceEngineCommand(operator!.db, ["status"], print);
    expect(lines[0]).toBe("primary: postgres · cutover marker: present");
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "temporal"], print),
    ).rejects.toThrow(
      "This deployment runs Postgres as its primary engine, so it ignores per-workspace moves.",
    );
    // Rolled back (the process deregistered), still inside the 2-minute
    // window, though seen moments ago: said as seen, with when Temporal is
    // primary again, and the move refusal says when to retry.
    await deregisterOrchestratorProcess(db, primaryProcess);
    const [{ seen }] = await shared!.admin.unsafe(
      `select (extract(epoch from postgres_primary_seen_at) * 1000)::float8 as seen
        from ${shared!.schema}.orchestrator_cutover_marker`,
    );
    const seenAt = new Date(Number(seen)).toISOString();
    const until = new Date(Number(seen) + 120_000).toISOString();
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["status"], print);
    expect(lines[0]).toBe(
      `primary: postgres (a Postgres-primary process was seen ${seenAt}; temporal from ${until} if none runs) · cutover marker: present`,
    );
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["move", workspaceId, "temporal"], print),
    ).rejects.toThrow(
      `Refusing the move: a process with OPENGENI_ORCHESTRATOR=postgres was seen ${seenAt}, and per-workspace moves are ignored until none has run for 2 minutes. Once OPENGENI_ORCHESTRATOR=temporal runs everywhere, retry after ${until}.`,
    );
    await shared!.admin.unsafe(
      `update ${shared!.schema}.orchestrator_cutover_marker set postgres_primary_seen_at = null`,
    );
    // After a rollback the marker stays until `marker clear`.
    lines.length = 0;
    await runWorkspaceEngineCommand(operator!.db, ["status"], print);
    expect(lines[0]).toBe("primary: temporal · cutover marker: present");
    // A malformed id is named in one line, not the whole usage.
    await expect(runWorkspaceEngineCommand(operator!.db, ["status", "not-a-uuid"])).rejects.toThrow(
      new UsageError("`not-a-uuid` is not a workspace id"),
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
      const result = Bun.spawnSync([process.execPath, script, ...argv], {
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
    const usage = run(["move"]);
    expect(usage.code).toBe(2);
    expect(usage.stderr.trim()).toStartWith("usage:");
    expect(usage.stderr).not.toContain("    at ");
    const malformed = run(["move", "nope", "postgres"]);
    expect(malformed.code).toBe(2);
    expect(malformed.stderr).toBe("`nope` is not a workspace id\n");
    const missing = run(["status"], "og_ws_script_missing");
    expect(missing.code).toBe(1);
    expect(missing.stderr.trim()).toBe(
      "orchestrator_workspace_engines is missing: run this release's migrations (1898 and 1899) first.",
    );
  }, 60_000);

  test("a job being handed to Temporal is counted once on a move to Postgres", async () => {
    if (!client) return;
    const db = client.db;
    const { workspaceId } = await workspace();
    const workflowId = `transient-object-deletion-${crypto.randomUUID()}`;
    const boss = createOrchestratorPgBoss({ db, dbSchema: shared!.schema, role: "api" });
    await boss.start();
    try {
      const jobs = new OrchestratorJobs(boss, db, {
        dbSchema: shared!.schema,
        workflows: {
          transientObjectDeletionWorkflow: {
            lane: "control",
            firstStep: "delete",
            policy: {
              startToCloseSeconds: 120,
              maximumAttempts: 50,
              initialIntervalSeconds: 30,
              maximumIntervalSeconds: 3600,
            },
          },
        },
      });
      await jobs.startWorkflow({
        workflowType: "transientObjectDeletionWorkflow",
        workflowId,
        input: { workspaceId, objectKeys: ["recording.webm"] },
        startAfter: new Date(Date.now() + 6 * 3_600_000),
      });
      // Parked as handed to Temporal (its start not confirmed yet), then the
      // workspace moves to Postgres again.
      await shared!.admin.unsafe(
        `update ${jobs.schema}.job set start_after = 'infinity',
          output = jsonb_build_object('handedToTemporal', 0) where singleton_key = $1`,
        [workflowId],
      );
      await requestOrchestratorWorkspaceEngine(operator!.db, { workspaceId, engine: "postgres" });
      const lines: string[] = [];
      await runWorkspaceEngineCommand(operator!.db, ["status", workspaceId], (line) =>
        lines.push(line),
      );
      expect(lines.find((line) => line.startsWith("  left on Temporal"))).toBe(
        "  left on Temporal: 0 sessions handing over, 0 schedules, 1 job being handed over (a failed start is retried each sweep and logged)",
      );
    } finally {
      await boss.stop({ graceful: false, close: false } as never).catch(() => undefined);
      // Neither may hold the marker clear below.
      await shared!.admin.unsafe(
        `delete from ${shared!.schema}_jobs.job where singleton_key = $1`,
        [workflowId],
      );
      await shared!.admin.unsafe(
        `delete from ${shared!.schema}.orchestrator_workspace_engines where workspace_id = $1`,
        [workspaceId],
      );
    }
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
    // Says when that process was seen and when to retry.
    const [{ seen }] = await admin(
      `select (extract(epoch from postgres_primary_seen_at) * 1000)::float8 as seen
        from $schema.orchestrator_cutover_marker`,
    );
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["marker", "clear"], print),
    ).rejects.toThrow(
      `Refusing to clear the cutover marker: a process with OPENGENI_ORCHESTRATOR=postgres was seen ${new Date(Number(seen)).toISOString()}. Once OPENGENI_ORCHESTRATOR=temporal runs everywhere, retry after ${new Date(Number(seen) + 120_000).toISOString()}`,
    );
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
    // While workspaces are listed on Postgres, waiting cannot help: say so.
    const { workspaceId: listedId } = await workspace();
    await requestOrchestratorWorkspaceEngine(operator!.db, {
      workspaceId: listedId,
      engine: "postgres",
    });
    await expect(
      runWorkspaceEngineCommand(operator!.db, ["marker", "clear"], print),
    ).rejects.toThrow(
      "Workspaces listed on Postgres count too: move them back to Temporal first (§3.1).",
    );
    await admin(`delete from $schema.orchestrator_workspace_engines`);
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
