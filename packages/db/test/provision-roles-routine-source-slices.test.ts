import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// starts_with, left, substr and substring read only a slice of a compressed
// value. PostgreSQL 18.2, 17.8, 16.12, 15.16 and 14.21 raise "invalid byte
// sequence" when that slice ends inside a multibyte character, so role
// provisioning must read routine bodies whole (strpos, position, LIKE).
describe("provision-roles routine bodies", () => {
  test("never slices pg_proc.prosrc", () => {
    const source = readFileSync(new URL("../src/provision-roles.ts", import.meta.url), "utf8");
    const sliced = source.match(
      /\b(?:starts_with|left|substr|substring)\s*\(\s*[a-z_]*\.?prosrc\b/gi,
    );
    expect(sliced).toBeNull();
  });
});
