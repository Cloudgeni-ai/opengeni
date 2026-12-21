import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase, acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { latestRun } from "./bench-run-output";

const directories: string[] = [];
afterAll(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

describe("search tiers on the default disposable database", () => {
  test("each tier is measured in a database holding that tier alone", async () => {
    // Skipped without the shared test cluster, as the CLI would need it.
    const probe = await acquireBlankTestDatabase("bench_tiers_probe");
    if (!probe) return;
    await probe.release();
    const out = mkdtempSync(join(tmpdir(), "bench-tiers-test-"));
    directories.push(out);
    const run = Bun.spawn(
      [
        "bun",
        "scripts/operator/bench-knowledge-scale-tiers.ts",
        "search",
        "--tiers",
        "2000,4000",
        "--topics",
        "16",
        "--dimensions",
        "16",
        "--modes",
        "keyword",
        "--readers",
        "large",
        "--samples",
        "1",
        "--warmups",
        "0",
        "--min-samples",
        "1",
        "--concurrency",
        "1",
        "--concurrency-rounds",
        "1",
        "--out",
        out,
      ],
      { cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
    expect(exitCode, stderr.slice(-2_000)).toBe(0);
    const saved = (await latestRun(out))!;
    const { lines } = JSON.parse(readFileSync(join(saved, "results.json"), "utf8")) as {
      lines: { kind: string; tier: number; chunks: number; databaseVectors?: number }[];
    };
    const loads = lines.filter((line) => line.kind === "load");
    expect(loads.map((line) => line.tier)).toEqual([2_000, 4_000]);
    // The second tier's database holds none of the first tier's vectors.
    for (const load of loads) expect(load.databaseVectors).toBe(load.chunks);

    // A run refused before it measures anything leaves those results alone.
    const before = {
      results: readFileSync(join(saved, "results.json"), "utf8"),
      summary: readFileSync(join(saved, "summary.md"), "utf8"),
    };
    const refused = Bun.spawn(
      [
        "bun",
        "scripts/operator/bench-knowledge-scale-tiers.ts",
        "search",
        "--tiers",
        "2000",
        "--database-url",
        "postgres://refused@127.0.0.1:1/refused",
        "--out",
        out,
      ],
      { cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    const [refusedCode, refusedErr] = await Promise.all([
      refused.exited,
      new Response(refused.stderr).text(),
    ]);
    expect(refusedCode).not.toBe(0);
    expect(refusedErr).toContain("--database-url needs --app-database-url");
    expect(await latestRun(out)).toBe(saved);
    expect(readFileSync(join(saved, "results.json"), "utf8")).toBe(before.results);
    expect(readFileSync(join(saved, "summary.md"), "utf8")).toBe(before.summary);
    expect(readdirSync(out).sort()).toEqual(["latest", "runs"]);
    expect(readdirSync(join(out, "runs"))).toHaveLength(1);
  }, 180_000);
});

describe("indexing runs", () => {
  test("each run indexes its own jobs in a database of its own", async () => {
    const probe = await acquireBlankTestDatabase("bench_tiers_probe");
    if (!probe) return;
    await probe.release();
    const out = mkdtempSync(join(tmpdir(), "bench-tiers-test-"));
    directories.push(out);
    const [exitCode, stderr] = await cli([
      "indexing",
      "--jobs",
      "2",
      "--entry",
      "notes",
      "--latency-ms",
      "0",
      "--passes",
      "1,2",
      "--out",
      out,
    ]);
    // A run sharing a database with the one before fails: it finds that run's jobs.
    expect(exitCode, stderr.slice(-2_000)).toBe(0);
    const { lines } = JSON.parse(
      readFileSync(join((await latestRun(out))!, "results.json"), "utf8"),
    ) as {
      lines: { kind: string; passes: number; readyJobs: number; chunks: number }[];
    };
    expect(
      lines
        .filter((line) => line.kind === "indexing")
        .map(({ passes, readyJobs, chunks }) => ({ passes, readyJobs, chunks })),
    ).toEqual([
      { passes: 1, readyJobs: 2, chunks: 2 },
      { passes: 2, readyJobs: 2, chunks: 2 },
    ]);
  }, 180_000);

  test("a named database is refused before anything connects", async () => {
    const [exitCode, stderr] = await cli([
      "indexing",
      "--database-url",
      "postgres://refused@127.0.0.1:1/refused",
      "--app-database-url",
      "postgres://refused@127.0.0.1:1/refused",
      "--confirm-write",
      "refused",
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("runs only on a disposable database");
  }, 60_000);
});

describe("search tiers on a named database", () => {
  test("each tier deletes the organization it created, and no other of that name", async () => {
    const database = await acquireSharedTestDatabase("bench_tiers_named");
    if (!database) return;
    try {
      // An organization the run did not create, with the benchmark's name.
      const sameName = crypto.randomUUID();
      const sameNameWorkspace = crypto.randomUUID();
      await database.admin`INSERT INTO managed_accounts(id,name) VALUES(${sameName},'Knowledge scale benchmark')`;
      await database.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${sameNameWorkspace},${sameName},'w')`;
      const [exitCode, stderr] = await cli([
        "search",
        "--tiers",
        "2000,4000",
        "--topics",
        "16",
        "--dimensions",
        "16",
        "--embedding-model",
        "bench-named-test",
        "--modes",
        "keyword",
        "--readers",
        "large",
        "--samples",
        "1",
        "--warmups",
        "0",
        "--min-samples",
        "1",
        "--concurrency",
        "1",
        "--concurrency-rounds",
        "1",
        "--database-url",
        database.adminUrl,
        "--app-database-url",
        database.appUrl,
        "--confirm-write",
        new URL(database.adminUrl).pathname.slice(1),
      ]);
      expect(exitCode, stderr.slice(-2_000)).toBe(0);
      expect(stderr.match(/removing the benchmark organization/g)?.length).toBe(2);
      const [left] = await database.admin<
        { accounts: string[]; workspaces: string[]; entries: number }[]
      >`
        SELECT (SELECT coalesce(array_agg(id::text), '{}') FROM managed_accounts
            WHERE name='Knowledge scale benchmark') AS accounts,
          (SELECT coalesce(array_agg(id::text), '{}') FROM workspaces
            WHERE account_id IN (SELECT id FROM managed_accounts WHERE name='Knowledge scale benchmark')) AS workspaces,
          (SELECT count(*)::int FROM knowledge_entries) AS entries`;
      expect(left).toEqual({ accounts: [sameName], workspaces: [sameNameWorkspace], entries: 0 });
    } finally {
      await database.release();
    }
  }, 180_000);
});

async function cli(args: string[]): Promise<[number, string]> {
  const run = Bun.spawn(["bun", "scripts/operator/bench-knowledge-scale-tiers.ts", ...args], {
    cwd: join(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([run.exited, new Response(run.stderr).text()]);
  return [exitCode, stderr];
}
