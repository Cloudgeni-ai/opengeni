import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  deterministicUnitTestShards,
  longestFirst,
  unitTestFinishedRecord,
} from "./run-unit-shard";
import { latestBatchRuns, unitShardLogTimes } from "./unit-shard-profile";
import { UNIT_SHARD_PROFILE, discoverTestFiles, unitShardWeights } from "./workspace";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "unit-profile-"));
  const write = (path: string, value: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), value);
  };
  // By source size the slow files fill one shard and the two quick ones the other.
  const files = {
    "packages/a/test/slow-one.test.ts": ["x".repeat(400), 300_000],
    "packages/a/test/slow-two.test.ts": ["x".repeat(100), 300_000],
    "packages/a/test/quick-one.test.ts": ["x".repeat(300), 1_000],
    "packages/a/test/quick-two.test.ts": ["x".repeat(200), 1_000],
  } as const;
  for (const [path, [source]] of Object.entries(files)) write(path, source);
  write(".bun-version", Bun.version);
  write("bun.lock", "lock");
  const profile = {
    schemaVersion: 1,
    tier: "unit",
    units: "milliseconds",
    environment: {
      platform: process.platform,
      architecture: process.arch,
      bunVersion: Bun.version,
      bunVersionFileSha256: hash(Bun.version),
      dependencyLockSha256: hash("lock"),
    },
    entries: Object.fromEntries(
      Object.entries(files).map(([path, [source, weight]]) => [
        path,
        { sha256: hash(source), planningWeight: weight },
      ]),
    ),
  };
  return {
    root,
    files: Object.keys(files).sort(),
    write,
    save: (value: unknown = profile) => write(UNIT_SHARD_PROFILE, JSON.stringify(value)),
    profile,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("unit shards are packed by measured time, so the slowest files land apart", () => {
  const f = fixture();
  try {
    expect(discoverTestFiles(f.root).unit).toEqual(f.files);
    expect(unitShardWeights(f.root).mode).toBe("source-bytes");
    const bySize = deterministicUnitTestShards(f.root, f.files, 2);
    expect(bySize[0]).toEqual([
      "packages/a/test/slow-one.test.ts",
      "packages/a/test/slow-two.test.ts",
    ]);

    f.save();
    const planning = unitShardWeights(f.root);
    expect(planning.mode).toBe("profile");
    expect(planning.weights?.get("packages/a/test/slow-two.test.ts")).toBe(300_000);
    const byTime = deterministicUnitTestShards(f.root, f.files, 2);
    for (const shard of byTime) {
      expect(shard.filter((path) => path.includes("slow")).length).toBe(1);
    }
    expect(byTime.flat().sort()).toEqual(f.files);
  } finally {
    f.close();
  }
});

test("the parallel phase starts its longest file first, so a slow file never runs alone at the end", () => {
  const task = (path: string) => ({ files: [path], isolated: false });
  const tasks = ["a", "b", "c"].map(task);
  const weights = new Map([
    ["a", 5],
    ["b", 5],
    ["c", 300],
  ]);
  expect(longestFirst(tasks, weights)).toEqual(["c", "a", "b"].map(task));
  expect(longestFirst(tasks, null)).toEqual(tasks);
});

test("role-changing files share one slot beside the parallel phase, so they fill it but no more", () => {
  const f = fixture();
  try {
    const sources: Record<string, [string, number]> = {
      "packages/a/test/plain.test.ts": ["// plain", 100_000],
      "packages/a/test/clock.test.ts": [
        "const at = Date.now(); expect(Date.now() - at).toBeLessThan(5);",
        90_000,
      ],
    };
    for (const n of [1, 2, 3, 4]) {
      sources[`packages/a/test/role-${n}.test.ts`] = [
        `const shared = await acquireSharedTestDatabase("a"); await admin.unsafe("ALTER ROLE r${n} LOGIN");`,
        40_000,
      ];
    }
    rmSync(join(f.root, "packages/a/test"), { recursive: true });
    for (const [path, [source]] of Object.entries(sources)) f.write(path, source);
    f.save({
      ...f.profile,
      entries: Object.fromEntries(
        Object.entries(sources).map(([path, [source, planningWeight]]) => [
          path,
          { sha256: hash(source), planningWeight },
        ]),
      ),
    });
    const names = deterministicUnitTestShards(f.root, Object.keys(sources).sort(), 2).map((shard) =>
      shard.map((path) => path.replace(/.*\/|\.test\.ts/g, "")),
    );
    // Beside the 100 s file, three of them take 120 s; a fourth would make it
    // 160 s, more than the other shard's 130 s with it.
    expect(names).toEqual([
      ["plain", "role-1", "role-2", "role-3"],
      ["clock", "role-4"],
    ]);
  } finally {
    f.close();
  }
});

test("a lock change keeps the measured times, and a unit profile needs no browser runner", () => {
  const f = fixture();
  try {
    f.save();
    f.write("bun.lock", "changed");
    const drifted = unitShardWeights(f.root);
    expect(drifted.mode).toBe("profile");
    expect(drifted.reason).toContain("dependency lock");
    const { dependencyLockSha256: _, ...withoutLock } = f.profile.environment;
    f.save({ ...f.profile, environment: withoutLock });
    expect(unitShardWeights(f.root).mode).toBe("source-bytes");
    f.save({ ...f.profile, tier: "e2e" });
    expect(unitShardWeights(f.root).mode).toBe("source-bytes");
  } finally {
    f.close();
  }
});

test("a file's time is its own Ran line, matched to the line that started it", () => {
  const log = [
    "2026-12-14T01:19:10.100Z [unit-shard] batch: processPool=4 files=packages/db/test/slow.test.ts",
    "2026-12-14T01:19:18.000Z [unit-shard] batch: processPool=4 files=packages/db/test/quick.test.ts",
    "2026-12-14T01:19:23.000Z [unit-shard] batch: processPool=4 files=packages/db/test/killed.test.ts",
    "2026-12-14T01:19:20.500Z Ran 3 tests across 1 file. [2.50s]",
    "2026-12-14T01:26:04.170Z Ran 2 tests across 1 file. [414.07s]",
  ].join("\n");
  const times = unitShardLogTimes(log);
  expect(times.get("packages/db/test/quick.test.ts")).toBe(2500);
  expect(times.get("packages/db/test/slow.test.ts")).toBeCloseTo(414_070, 0);
  expect(times.has("packages/db/test/killed.test.ts")).toBe(false);
});

test("files that start within the startup delay of each other get no guessed time", () => {
  // The first file's Ran line, minus its time, lands on the second file's
  // start, or past it after a slow startup; the second never finishes.
  for (const [second, ran] of [
    ["00.004", "30.008"],
    ["00.004", "30.314"],
    ["01.500", "31.600"],
  ]) {
    const log = [
      "2026-12-14T01:00:00.000Z [unit-shard] batch: processPool=4 files=packages/a/test/first.test.ts",
      `2026-12-14T01:00:${second}Z [unit-shard] batch: processPool=4 files=packages/a/test/second.test.ts`,
      `2026-12-14T01:00:${ran}Z Ran 1 test across 1 file. [30.00s]`,
    ].join("\n");
    expect(unitShardLogTimes(log).size).toBe(0);
  }
});

test("a file the runner reports as failed is not timed", () => {
  const log = [
    "2026-12-14T01:00:00.000Z [unit-shard] batch: processPool=4 files=packages/a/test/flaky.test.ts",
    "2026-12-14T01:00:08.380Z Ran 4 tests across 1 file. [8.38s]",
    "2026-12-14T01:00:08.400Z [unit-shard] failed: exitCode=1 files=packages/a/test/flaky.test.ts",
  ].join("\n");
  expect(unitShardLogTimes(log).size).toBe(0);
});

test("the runner's finished records give each file its exact time", () => {
  const log = [
    "2026-12-14T01:00:00.000Z [unit-shard] batch: processPool=4 files=packages/a/test/first.test.ts",
    "2026-12-14T01:00:00.004Z [unit-shard] batch: processPool=4 files=packages/a/test/second.test.ts",
    "2026-12-14T01:00:00.008Z [unit-shard] batch: processPool=4 files=packages/a/test/failed.test.ts",
    `2026-12-14T01:00:30.010Z Ran 1 test across 1 file. [30.00s]`,
    `2026-12-14T01:00:30.011Z ${unitTestFinishedRecord(["packages/a/test/first.test.ts"], 0, 30_011.4)}`,
    `2026-12-14T01:00:31.000Z ${unitTestFinishedRecord(["packages/a/test/failed.test.ts"], 1, 30_992)}`,
  ].join("\n");
  const times = unitShardLogTimes(log);
  expect([...times]).toEqual([["packages/a/test/first.test.ts", 30_011]]);
});

test("a refresh reads the newest batches that passed on their first attempt", () => {
  const runs = [
    { id: 6, head_branch: "main", run_attempt: 1 },
    { id: 5, head_branch: "batch/e", run_attempt: 2 },
    { id: 4, head_branch: "batch/d", run_attempt: 1 },
    { id: 3, head_branch: null, run_attempt: 1 },
    { id: 2, head_branch: "batch/b", run_attempt: 1 },
    { id: 1, head_branch: "batch/a", run_attempt: 1 },
  ];
  expect(latestBatchRuns(runs, 2)).toEqual([
    { runId: 4, attempt: 1 },
    { runId: 2, attempt: 1 },
  ]);
  expect(() => latestBatchRuns(runs, 4)).toThrow("found only 3");
});
