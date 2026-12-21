import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase } from "@opengeni/testing/shared-pg";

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
  }, 180_000);
});
