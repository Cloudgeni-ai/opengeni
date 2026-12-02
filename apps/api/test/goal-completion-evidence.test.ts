import { describe, expect, test } from "bun:test";
import { goalCompletionEvidence } from "../src/mcp/goal-completion-evidence";

const withCriteria = { status: "active" as const, successCriteria: "Tests pass; docs updated." };
const withoutCriteria = { status: "active" as const, successCriteria: null };

describe("goal_complete evidence", () => {
  test("a goal with success criteria needs at least one requirement check", () => {
    expect(() => goalCompletionEvidence(withCriteria, "Done.", undefined)).toThrow(
      /requirementChecks/,
    );
    expect(() =>
      goalCompletionEvidence(withCriteria, "Done.", [{ requirement: " ", check: "ran" }]),
    ).toThrow(/requirementChecks/);
    // The refusal does not echo the criteria back.
    expect(() => goalCompletionEvidence(withCriteria, "Done.", [])).not.toThrow(/docs updated/);
  });

  test("the checks are appended to the ledger evidence", () => {
    expect(
      goalCompletionEvidence(withCriteria, "Fixed the parser. ", [
        { requirement: "Tests pass", check: "bun test: 42 pass, 0 fail" },
        { requirement: "Docs updated", check: " read README after the edit " },
      ]),
    ).toBe(
      "Fixed the parser.\n\nRequirement checks:\n- Tests pass: bun test: 42 pass, 0 fail\n- Docs updated: read README after the edit",
    );
  });

  test("checks stay optional without criteria and for an already completed goal", () => {
    expect(goalCompletionEvidence(withoutCriteria, "Done.", undefined)).toBe("Done.");
    expect(
      goalCompletionEvidence({ ...withCriteria, status: "completed" }, "Done.", undefined),
    ).toBe("Done.");
  });

  test("an oversized ledger is refused with its size", () => {
    expect(() =>
      goalCompletionEvidence(withoutCriteria, "x".repeat(8000), [
        { requirement: "A", check: "y".repeat(500) },
      ]),
    ).toThrow(/over the 8192-character ledger limit/);
  });
});
