import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase, acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";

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
    const { lines } = JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as {
      lines: { kind: string; tier: number; chunks: number; databaseVectors?: number }[];
    };
    const loads = lines.filter((line) => line.kind === "load");
    expect(loads.map((line) => line.tier)).toEqual([2_000, 4_000]);
    // The second tier's database holds none of the first tier's vectors.
    for (const load of loads) expect(load.databaseVectors).toBe(load.chunks);

    // A run refused before it measures anything leaves those results alone.
    const saved = {
      results: readFileSync(join(out, "results.json"), "utf8"),
      summary: readFileSync(join(out, "summary.md"), "utf8"),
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
    expect(readFileSync(join(out, "results.json"), "utf8")).toBe(saved.results);
    expect(readFileSync(join(out, "summary.md"), "utf8")).toBe(saved.summary);
    expect(readdirSync(out).sort()).toEqual(["results.json", "summary.md"]);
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
    const { lines } = JSON.parse(readFileSync(join(out, "results.json"), "utf8")) as {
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
  test("each tier's organization is deleted after it", async () => {
    const database = await acquireSharedTestDatabase("bench_tiers_named");
    if (!database) return;
    try {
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
      const [left] = await database.admin<{ accounts: number; entries: number }[]>`
        SELECT (SELECT count(*)::int FROM managed_accounts WHERE name='Knowledge scale benchmark') AS accounts,
          (SELECT count(*)::int FROM knowledge_entries) AS entries`;
      expect(left).toEqual({ accounts: 0, entries: 0 });
    } finally {
      await database.release();
    }
  }, 180_000);
});

describe("cleanup", () => {
  test("removes a benchmark organization from a named database, and only that", async () => {
    const database = await acquireSharedTestDatabase("bench_tiers_cleanup");
    if (!database) return;
    try {
      const benchmark = crypto.randomUUID();
      const customer = crypto.randomUUID();
      for (const [id, name] of [
        [benchmark, "Knowledge scale benchmark"],
        [customer, "A customer"],
      ] as const) {
        await database.admin`INSERT INTO managed_accounts(id,name) VALUES(${id},${name})`;
        await database.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${crypto.randomUUID()},${id},'w')`;
      }
      const target = [
        "--database-url",
        database.adminUrl,
        "--app-database-url",
        database.appUrl,
        "--confirm-write",
        new URL(database.adminUrl).pathname.slice(1),
      ];
      const count = async (id: string) => {
        const [row] = await database.admin<{ count: number }[]>`
          SELECT count(*)::int AS count FROM managed_accounts WHERE id=${id}`;
        return row?.count;
      };
      const [removed, removedErr] = await cli(["cleanup", "--organization", benchmark, ...target]);
      expect(removed, removedErr.slice(-2_000)).toBe(0);
      expect(await count(benchmark)).toBe(0);
      const [refused, refusedErr] = await cli(["cleanup", "--organization", customer, ...target]);
      expect(refused).not.toBe(0);
      expect(refusedErr).toContain("is not a benchmark organization");
      expect(await count(customer)).toBe(1);
      const [disposable, disposableErr] = await cli(["cleanup", "--organization", customer]);
      expect(disposable).not.toBe(0);
      expect(disposableErr).toContain("cleanup needs --database-url");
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
