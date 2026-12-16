import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { unitFileDurationsFromLog } from "./unit-time-profile";
import { UNIT_TIME_PROFILE, unitTimeWeights } from "./workspace";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const line = (at: string, text: string) =>
  `Unit tests (shard 1/12)\tUNKNOWN STEP\t2026-12-13T09:37:${at}Z ${text}`;
const start = (at: string, files: string) =>
  line(at, `[unit-shard] batch: concurrency=4 processPool=4 innerConcurrency=1 files=${files}`);

describe("unit file times from a shard log", () => {
  test("a closing line belongs to the process that started its duration earlier, not the last header", () => {
    // Two processes share stdout: b's header comes last, but a ends first.
    const log = [
      start("40.000", "packages/a/test/a.test.ts"),
      line("40.010", "##[group]packages/a/test/a.test.ts:"),
      start("40.500", "packages/a/test/b-postgres.test.ts"),
      line("40.510", "##[group]packages/a/test/b-postgres.test.ts:"),
      line("41.200", "Ran 3 tests across 1 file. [1190.00ms]"),
      start("41.210", "packages/a/test/c.test.ts"),
      line("50.500", "Ran 9 tests across 1 file. [9.99s]"),
      line("51.300", "Ran 1 test across 1 file. [10.08s]"),
      // A process running two files has no per-file time.
      start("52.000", "packages/a/test/d.test.ts, packages/a/test/e.test.ts"),
      line("53.000", "Ran 2 tests across 2 files. [990.00ms]"),
      // A closing line nothing explains is ignored.
      line("54.000", "Ran 1 test across 1 file. [30.00s]"),
    ].join("\n");
    expect([...unitFileDurationsFromLog(log)].sort()).toEqual([
      ["packages/a/test/a.test.ts", 1190],
      ["packages/a/test/b-postgres.test.ts", 9990],
      ["packages/a/test/c.test.ts", 10080],
    ]);
  });

  test("a file listed in the profile keeps its time; others have none, so they keep their source estimate", () => {
    const root = mkdtempSync(join(tmpdir(), "unit-profile-"));
    const write = (path: string, value: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), value);
    };
    try {
      write("packages/a/test/slow.test.ts", "slow");
      write("packages/a/test/edited.test.ts", "edited later");
      write("packages/a/test/fast.test.ts", "fast");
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
        entries: {
          "packages/a/test/slow.test.ts": { sha256: hash("slow"), planningWeight: 40_000 },
          "packages/a/test/edited.test.ts": { sha256: hash("edited"), planningWeight: 12_000 },
          "packages/a/test/removed.test.ts": { sha256: hash("removed"), planningWeight: 15_000 },
        },
      };
      write(UNIT_TIME_PROFILE, JSON.stringify(profile));
      const loaded = unitTimeWeights(root);
      expect(loaded.mode).toBe("profile");
      expect([...loaded.weights!].sort()).toEqual([
        ["packages/a/test/edited.test.ts", 12_000],
        ["packages/a/test/slow.test.ts", 40_000],
      ]);
      expect(loaded.reason).toContain("estimated 1 changed file(s) from their last timing");
      write("bun.lock", "another lock");
      const drifted = unitTimeWeights(root);
      expect(drifted.weights?.get("packages/a/test/slow.test.ts")).toBe(40_000);
      expect(drifted.reason).toContain("measured before a dependency lock change");
      const { dependencyLockSha256: _, ...unfenced } = profile.environment;
      write(UNIT_TIME_PROFILE, JSON.stringify({ ...profile, environment: unfenced }));
      expect(unitTimeWeights(root)).toMatchObject({ mode: "source-bytes", weights: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the committed profile is current enough to plan with on the CI runner's platform", () => {
    const loaded = unitTimeWeights();
    if (process.platform !== "linux" || process.arch !== "x64") {
      expect(loaded.mode).toBe("source-bytes");
      return;
    }
    expect(loaded.reason).not.toContain("profile has no entry");
    expect(loaded.mode).toBe("profile");
    expect(loaded.weights!.size).toBeGreaterThan(100);
  });
});
