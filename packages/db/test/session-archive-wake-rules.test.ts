import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS,
  SESSION_SYSTEM_UPDATE_WAKE_CLASS,
} from "@opengeni/contracts";

// Migration 1870 repeats the child-notice wake rule as SQL literals in the idle
// archive's candidate routine. Keep those literals equal to the contracts.
const migration = readFileSync(
  new URL("../drizzle/1870_archive_candidates_follow_goal_and_wake_rules.sql", import.meta.url),
  "utf8",
);

function kindList(after: string): string[] {
  const start = migration.indexOf(after);
  if (start < 0) throw new Error(`missing ${after}`);
  const open = migration.indexOf("(", start + after.length - 1);
  const close = migration.indexOf(")", open);
  return [...migration.slice(open + 1, close).matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!);
}

describe("idle archive child-notice rule", () => {
  test("names exactly the child lifecycle kinds", () => {
    expect(kindList("U.kind NOT IN (").sort()).toEqual(
      [...CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS].sort(),
    );
  });

  test("lets only immediate child notices block, as only they wake a chat", () => {
    const immediate = CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS.filter(
      (kind) => SESSION_SYSTEM_UPDATE_WAKE_CLASS[kind] === "immediate",
    );
    expect(kindList("AND U.kind IN (").sort()).toEqual([...immediate].sort());
  });
});
