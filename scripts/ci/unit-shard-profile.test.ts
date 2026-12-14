import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { deterministicUnitTestShards } from "./run-unit-shard";
import { unitShardLogTimes } from "./unit-shard-profile";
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
    "2026-12-14T01:19:17.100Z [unit-shard] batch: processPool=4 files=packages/db/test/slow.test.ts",
    "2026-12-14T01:19:18.000Z [unit-shard] batch: processPool=4 files=packages/db/test/quick.test.ts",
    "2026-12-14T01:19:19.000Z [unit-shard] batch: processPool=4 files=packages/db/test/killed.test.ts",
    "2026-12-14T01:19:20.500Z Ran 3 tests across 1 file. [2.50s]",
    "2026-12-14T01:26:11.170Z Ran 2 tests across 1 file. [414.07s]",
  ].join("\n");
  const times = unitShardLogTimes(log);
  expect(times.get("packages/db/test/quick.test.ts")).toBe(2500);
  expect(times.get("packages/db/test/slow.test.ts")).toBeCloseTo(414_070, 0);
  expect(times.has("packages/db/test/killed.test.ts")).toBe(false);
});
