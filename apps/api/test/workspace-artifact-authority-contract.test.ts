import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const repoRoot = resolve(import.meta.dir, "../../..");
const source = (path: string) => readFileSync(resolve(repoRoot, path), "utf8");

const workspaceArtifacts = source("packages/db/src/workspace-artifacts.ts");
const sessionSchema = source("packages/db/src/schema/session-turns.ts");
const authorizationContracts = source("packages/contracts/src/sessions/authorization.ts");
const migrationBaseline = readdirSync(resolve(repoRoot, "packages/db/drizzle"))
  .filter((name) => name.startsWith("0977_baseline_"))
  .map((name) => source(`packages/db/drizzle/${name}`))
  .join("\n");
const rules = source("docs/rules/run-lifecycle.md");
const lifecycle = source("docs/run-lifecycle/turns.md");
const architecture = source("docs/architecture.md");

describe("workspace artifact causal-human authority contract", () => {
  test("keeps artifact publication behind the complete exact-attempt fence", () => {
    for (const tool of [
      "artifacts_create",
      "artifacts_publish",
      "artifacts_rollback",
      "artifacts_archive",
      "artifacts_restore",
    ]) {
      expect(workspaceArtifacts).toContain(`| "${tool}"`);
    }
    for (const required of [
      "session.first_party_mcp_tools @> jsonb_build_array",
      `session.first_party_mcp_permissions @> '["artifacts:publish"]'::jsonb`,
      "turn.active_attempt_id = ${input.sourceAttemptId}::uuid",
      "turn.execution_generation = ${input.sourceExecutionGeneration}",
      "turn.status IN ('running', 'requires_action', 'recovering', 'waiting_capacity')",
      "attempt.state IN ('claimed', 'running')",
      "session_attempt_interruptions interruption",
      "interruption.state IN ('pending', 'delivered', 'acknowledged')",
    ]) {
      expect(workspaceArtifacts).toContain(required);
    }
    // A run without a person passes the same exact fences.
    expect(workspaceArtifacts).not.toContain("turn.initiating_human_subject_id");
  });

  test("documents the immutable selector without turning it into standalone authority", () => {
    expect(migrationBaseline).toContain("session_turns_initiating_human_immutable");
    expect(migrationBaseline).toContain("turn initiating human is immutable after acceptance");
    expect(sessionSchema).toContain("It never authorizes by itself");
    expect(authorizationContracts).toContain("Durable causal-human selector");
    expect(authorizationContracts).toContain("authorizes by itself and is null");

    for (const document of [rules, lifecycle, architecture]) {
      expect(document).toContain("initiating_human_subject_id");
      expect(document).toContain("artifacts:publish");
      // Prose wrapping is formatting, not a change to the authority contract.
      expect(document.toLowerCase().replace(/\s+/gu, " ")).toContain("pure service work");
      expect(document.toLowerCase()).toContain("archive");
      expect(document.toLowerCase()).toContain("restore");
    }
    expect(`${rules}\n${lifecycle}`).not.toContain("solely for personal");
  });
});
