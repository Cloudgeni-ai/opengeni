import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { migrationDeploymentMode, SUPERSEDED_MIGRATIONS } from "../src/migrate";

const drizzle = join(import.meta.dir, "../drizzle");

describe("superseded migrations", () => {
  test("each replacement ships, sorts after the file it replaces and is rolling", async () => {
    const shipped = new Set((await readdir(drizzle)).filter((file) => file.endsWith(".sql")));
    const entries = Object.entries(SUPERSEDED_MIGRATIONS);
    expect(entries.length).toBeGreaterThan(0);
    for (const [superseded, replacement] of entries) {
      expect(shipped.has(superseded)).toBe(true);
      expect(shipped.has(replacement)).toBe(true);
      expect(replacement > superseded).toBe(true);
      // A replacement is never itself superseded: one hop only.
      expect(SUPERSEDED_MIGRATIONS[replacement]).toBeUndefined();
      const body = await readFile(join(drizzle, replacement), "utf8");
      expect(migrationDeploymentMode(body)).toBe("rolling");
    }
  });

  test("2088's replacement never toggles row level security or touches rows itself", async () => {
    const body = await readFile(join(drizzle, "2092_app_data_audience_schema.sql"), "utf8");
    // Trigger function bodies (2088's, unchanged) write rows when they fire, later.
    const statements = body
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .replace(/CREATE OR REPLACE FUNCTION[\s\S]*?\$(\w*)\$[\s\S]*?\$\1\$/g, "");
    expect(statements).toMatch(/CREATE OR REPLACE TRIGGER/);
    expect(statements).not.toMatch(/NO FORCE ROW LEVEL SECURITY/i);
    expect(statements).not.toMatch(/^\s*(UPDATE|DELETE FROM|INSERT INTO)\b/im);
  });
});
