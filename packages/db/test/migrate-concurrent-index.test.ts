import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isPostReleaseEligible, parseConcurrentIndexMigration } from "../src/migrate";

const header = "-- deployment-mode: rolling\n-- opengeni:concurrent-index lock-timeout=5s\n";

describe("concurrent-index migration parsing", () => {
  test("rejects a bare statement without IF NOT EXISTS", () => {
    const statement =
      'CREATE INDEX CONCURRENTLY "sessions_workspace_created_id_idx"\n' +
      '  ON "sessions" ("workspace_id", "created_at" DESC, "id" DESC);';
    expect(() => parseConcurrentIndexMigration("0105_new_index.sql", header + statement)).toThrow(
      "requires IF NOT EXISTS",
    );
  });

  test("accepts an idempotent statement", () => {
    const statement =
      'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "new_index" ON "records" ("id");';
    expect(parseConcurrentIndexMigration("0105_new_index.sql", header + statement)).toEqual({
      indexName: "new_index",
      tableSchema: null,
      lockTimeout: "5s",
      maintenanceWorkMem: null,
      statement,
    });
  });

  test("reads an optional maintenance-work-mem for the build", () => {
    const statement = "CREATE INDEX CONCURRENTLY IF NOT EXISTS new_index ON records (id);";
    const parse = (directive: string) =>
      parseConcurrentIndexMigration(
        "0105_new_index.sql",
        `-- deployment-mode: rolling\n${directive}\n${statement}`,
      );
    expect(
      parse("-- opengeni:concurrent-index lock-timeout=5s maintenance-work-mem=2GB")
        ?.maintenanceWorkMem,
    ).toBe("2GB");
    expect(
      parse("-- opengeni:concurrent-index lock-timeout=5s maintenance-work-mem=512MB")
        ?.maintenanceWorkMem,
    ).toBe("512MB");
    for (const directive of [
      "-- opengeni:concurrent-index lock-timeout=5s maintenance-work-mem=2",
      "-- opengeni:concurrent-index lock-timeout=5s maintenance-work-mem=2gb",
      "-- opengeni:concurrent-index maintenance-work-mem=2GB lock-timeout=5s",
    ]) {
      expect(() => parse(directive)).toThrow("Unsupported Opengeni migration directive");
    }
  });

  test("accepts migration 2114, the Knowledge HNSW index, exactly", () => {
    const file = "2114_knowledge_entry_vectors_ann.sql";
    const source = readFileSync(join(import.meta.dir, "../drizzle", file), "utf8");
    expect(parseConcurrentIndexMigration(file, source)).toEqual({
      indexName: "knowledge_entry_vectors_ann",
      tableSchema: null,
      lockTimeout: "5s",
      maintenanceWorkMem: null,
      statement: source.split("\n").slice(3).join("\n").trim(),
    });
    expect(isPostReleaseEligible(file, source)).toBe(true);
  });

  test("records the table's schema, where the index lives", () => {
    const parse = (on: string) =>
      parseConcurrentIndexMigration(
        "0105_new_index.sql",
        `${header}CREATE INDEX CONCURRENTLY IF NOT EXISTS new_index ON ${on} (id);`,
      )?.tableSchema;
    expect(parse("opengeni_private.inbox_items")).toBe("opengeni_private");
    expect(parse("ONLY Opengeni_Private . inbox_items")).toBe("opengeni_private");
    expect(parse('"Odd ""Schema""".records')).toBe('Odd "Schema"');
    expect(parse("records")).toBeNull();
    expect(parse('"records"')).toBeNull();
  });

  test("rejects multiple statements and unsupported directives", () => {
    expect(() =>
      parseConcurrentIndexMigration(
        "0105_new_index.sql",
        `${header}CREATE INDEX CONCURRENTLY IF NOT EXISTS "one" ON "records" ("id");\nSELECT 1;`,
      ),
    ).toThrow("requires exactly one");
    expect(() =>
      parseConcurrentIndexMigration(
        "0105_new_index.sql",
        "-- deployment-mode: rolling\n-- opengeni:no-transaction\nSELECT 1;",
      ),
    ).toThrow("Unsupported Opengeni migration directive");
  });
});
