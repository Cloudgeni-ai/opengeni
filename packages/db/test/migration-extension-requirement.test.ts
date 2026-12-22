import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseBatchedBackfillMigration, parseConcurrentIndexMigration } from "../src/migrate";
import { compareExtensionVersions, migrationExtensionRequirement } from "../src/migration-phases";
import { analyzeMigrationDeploymentMode } from "../../../scripts/migration-deployment-mode";

const rolling = "-- deployment-mode: rolling\n";
const requirement = "-- opengeni:requires-extension vector>=0.8.0\n";
const index = "CREATE INDEX CONCURRENTLY IF NOT EXISTS t_a_idx ON t (a);\n";

describe("requires-extension", () => {
  test("is read from line 2 of an ordinary file and below an execution directive", () => {
    expect(migrationExtensionRequirement("a.sql", `${rolling}${requirement}SELECT 1;\n`)).toEqual({
      extension: "vector",
      minimumVersion: "0.8.0",
    });
    const concurrent = `${rolling}-- opengeni:concurrent-index lock-timeout=5s\n${requirement}${index}`;
    expect(migrationExtensionRequirement("b.sql", concurrent)?.extension).toBe("vector");
    expect(parseConcurrentIndexMigration("b.sql", concurrent)?.statement).toBe(index.trim());
    const backfill =
      `${rolling}-- opengeni:batched-backfill batch-size=10 lock-timeout=1s statement-timeout=10s\n` +
      `${requirement}WITH c AS (SELECT id FROM t LIMIT 10) UPDATE t SET a = 1 FROM c RETURNING t.id;\n`;
    expect(parseBatchedBackfillMigration("c.sql", backfill)?.batchSize).toBe(10);
  });

  test("on line 2 leaves an ordinary file ordinary", () => {
    expect(
      parseConcurrentIndexMigration("a.sql", `${rolling}${requirement}SELECT 1;\n`),
    ).toBeNull();
  });

  test("is absent from files without it and ignored after the leading comments", () => {
    expect(migrationExtensionRequirement("a.sql", `${rolling}SELECT 1;\n`)).toBeNull();
    expect(
      migrationExtensionRequirement("a.sql", `${rolling}SELECT 1;\n${requirement}SELECT 2;\n`),
    ).toBeNull();
  });

  test("rejects malformed, repeated and non-rolling requirements", () => {
    for (const line of [
      "-- opengeni:requires-extension vector",
      "-- opengeni:requires-extension vector>0.8.0",
      "-- opengeni:requires-extension vector>=",
      "-- opengeni:requires-extension Vector>=0.8.0",
    ]) {
      expect(() =>
        migrationExtensionRequirement("a.sql", `${rolling}${line}\nSELECT 1;\n`),
      ).toThrow("malformed requirement");
    }
    expect(() =>
      migrationExtensionRequirement("a.sql", `${rolling}${requirement}${requirement}SELECT 1;\n`),
    ).toThrow("only one");
    expect(() =>
      migrationExtensionRequirement(
        "a.sql",
        `-- deployment-mode: maintenance\n${requirement}SELECT 1;\n`,
      ),
    ).toThrow("deployment-mode: rolling");
  });

  test("compares dotted versions numerically", () => {
    expect(compareExtensionVersions("0.8.0", "0.8.0")).toBe(0);
    expect(compareExtensionVersions("0.8.2", "0.8.0")).toBe(1);
    expect(compareExtensionVersions("0.10.0", "0.8.0")).toBe(1);
    expect(compareExtensionVersions("0.7.4", "0.8.0")).toBe(-1);
    expect(compareExtensionVersions("0.8", "0.8.0")).toBe(0);
    expect(compareExtensionVersions("1.0-dev", "0.8.0")).toBe(1);
  });

  test("passes the deployment-mode guard where it belongs and fails it elsewhere", () => {
    const kinds = (sql: string) =>
      analyzeMigrationDeploymentMode("9999_probe.sql", sql).map((finding) => finding.kind);
    expect(kinds(`${rolling}${requirement}SELECT 1;\n`)).toEqual([]);
    expect(
      kinds(`${rolling}-- opengeni:concurrent-index lock-timeout=5s\n${requirement}${index}`),
    ).toEqual([]);
    expect(kinds(`${rolling}-- a comment\n${requirement}SELECT 1;\n`)).toEqual([]);
    expect(kinds(`${rolling}-- opengeni:requires-extension vector\nSELECT 1;\n`)).toEqual([
      "invalid-extension-requirement",
    ]);
    expect(
      kinds(
        `-- deployment-mode: maintenance\n${requirement}-- maintenance-justification: a probe file with a long enough reason to pass the justification check\nSELECT 1;\n`,
      ),
    ).toContain("invalid-extension-requirement");
  });

  test("migration 2113 waits for pgvector 0.8.0", () => {
    const file = "2113_knowledge_ann_projection.sql";
    const source = readFileSync(join(import.meta.dir, "../drizzle", file), "utf8");
    expect(migrationExtensionRequirement(file, source)).toEqual({
      extension: "vector",
      minimumVersion: "0.8.0",
    });
    expect(parseConcurrentIndexMigration(file, source)).toBeNull();
  });
});
