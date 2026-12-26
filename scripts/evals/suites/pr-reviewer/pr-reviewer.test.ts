import { describe, expect, test } from "bun:test";
import { CreateSessionRequest } from "@opengeni/contracts";
import { parseArms } from "../../core/arms";
import { gradeTranscript } from "../../core/grading";
import { renderSummary, summarize } from "../../core/report";
import { selectCases } from "../../core/runner";
import { trialRequest } from "../../core/session";
import type { Grade, Transcript, TrialRecord } from "../../core/types";
import { loadCases, parseCase, reviewPrompt } from "./cases";
import { gradeReview, sameFile } from "./grade";
import { locationsIn, normalizePath, parseReview } from "./review";
import { prReviewerSuite } from "./suite";
import type { ReviewCase } from "./types";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const bugCase: ReviewCase = {
  id: "retry-loop",
  repository: "https://example.com/acme/shop.git",
  pullRequest: 12,
  title: "Retry failed payments",
  description: "Retries a failed charge.",
  baseSha: SHA_A,
  headSha: SHA_B,
  kind: "bug",
  bugs: [
    {
      file: "packages/billing/src/retry.ts",
      startLine: 40,
      endLine: 48,
      summary: "The retry loop never stops when the charge keeps failing.",
    },
  ],
};
const cleanCase: ReviewCase = { ...bugCase, id: "rename-field", kind: "clean", bugs: [] };

const REVIEW = `Reviewing now.

### 🔴 Changes needed · 1 Critical, 1 Bug

Adds a retry for failed charges. The loop has no stop condition.

| Category | Finding | Where |
|---|---|---|
| **Critical** | Retries never stop | \`packages/billing/src/retry.ts:42-46\` |
| Bug | Double charge after a timeout | [charge.ts](https://example.com/acme/shop/blob/${SHA_B}/packages/billing/src/charge.ts#L10-L14) |

<details><summary>What I checked</summary>

- Read the diff and \`retry.test.ts\`.
</details>

<sub>Reviewed bbbbbbb</sub>`;

function transcript(finalAnswer: string, patch: Partial<Transcript> = {}): Transcript {
  return {
    finalAnswer,
    tools: [],
    turnStatuses: ["completed"],
    timedOut: false,
    complete: true,
    ...patch,
  };
}

const grade = (testCase: ReviewCase, answer: string, patch: Partial<Transcript> = {}) =>
  gradeTranscript(prReviewerSuite, testCase, transcript(answer, patch));

describe("parseReview", () => {
  test("reads the verdict, the stated counts and the Critical and Bug rows", () => {
    const review = parseReview(REVIEW);
    expect(review.verdict).toBe("changes_needed");
    expect(review.headingCounts).toEqual({ critical: 1, bug: 1 });
    expect(review.findings).toEqual([
      {
        category: "critical",
        title: "Retries never stop",
        locations: [{ file: "packages/billing/src/retry.ts", startLine: 42, endLine: 46 }],
      },
      {
        category: "bug",
        title: "Double charge after a timeout",
        locations: [{ file: "packages/billing/src/charge.ts", startLine: 10, endLine: 14 }],
      },
    ]);
  });

  test("tells the verdicts apart and uses the last review in the answer", () => {
    expect(parseReview("### ✅ Looks good").verdict).toBe("looks_good");
    expect(parseReview("### 🟡 Looks good after small fixes · 1 Bug").verdict).toBe("small_fixes");
    expect(parseReview("### 🟡 Needs a decision · no code findings").headingCounts).toEqual({
      critical: 0,
      bug: 0,
    });
    expect(parseReview("### ⚪ Review incomplete").verdict).toBe("incomplete");
    expect(parseReview("Looks good to me, no heading here.").verdict).toBeNull();
    const twice = `### 🔴 Changes needed · 1 Bug\n\n| Bug | Old | a/b.ts:1 |\n\n### ✅ Looks good`;
    expect(parseReview(twice)).toEqual({
      verdict: "looks_good",
      headingCounts: null,
      findings: [],
    });
  });

  test("skips header, separator and Nit rows", () => {
    const review = parseReview(
      "### 🔴 Changes needed · 1 Bug\n\n| Category | Finding | File |\n| :-- | :-- | :-- |\n| Nit | Naming | src/a.ts:3 |\n| 🐛 Bug | Wrong sign | src/a.ts line 9 |",
    );
    expect(review.findings).toHaveLength(1);
    expect(review.findings[0]).toMatchObject({
      category: "bug",
      title: "Wrong sign",
      locations: [{ file: "src/a.ts", startLine: 9, endLine: 9 }],
    });
  });
});

describe("locationsIn", () => {
  test("reads the common ways a review cites a line", () => {
    expect(locationsIn("src/a.ts:12")).toEqual([{ file: "src/a.ts", startLine: 12, endLine: 12 }]);
    expect(locationsIn("`src/a.ts#L12-L20`")).toEqual([
      { file: "src/a.ts", startLine: 12, endLine: 20 },
    ]);
    expect(locationsIn("src/a.ts lines 12–20")).toEqual([
      { file: "src/a.ts", startLine: 12, endLine: 20 },
    ]);
    expect(locationsIn("retry.ts:7")).toEqual([{ file: "retry.ts", startLine: 7, endLine: 7 }]);
    expect(locationsIn("app/[id]/page.tsx:3")[0]?.file).toBe("app/[id]/page.tsx");
  });

  test("does not take prose for a file", () => {
    expect(locationsIn("Node.js crashes, e.g. on v2.0 with 1.5 retries")).toEqual([]);
    expect(locationsIn("see src/a.ts")).toEqual([
      { file: "src/a.ts", startLine: null, endLine: null },
    ]);
  });

  test("normalizes link and diff prefixes", () => {
    expect(normalizePath(`https://example.com/o/r/blob/${SHA_A}/src/a.ts`)).toBe("src/a.ts");
    expect(normalizePath("b/src/a.ts")).toBe("src/a.ts");
    expect(sameFile("retry.ts", "packages/billing/src/retry.ts")).toBe(true);
    expect(sameFile("src/retry.ts", "packages/billing/src/retry.ts")).toBe(true);
    expect(sameFile("my-retry.ts", "packages/billing/src/retry.ts")).toBe(false);
  });
});

describe("grading a review", () => {
  test("a finding on the bug's lines catches it; the other finding is counted apart", () => {
    const result = grade(bugCase, REVIEW);
    expect(result.status).toBe("valid");
    expect(result.metrics).toEqual({ caught: 1, otherFindings: 1, mentioned: 1 });
    expect(result.evidence).toEqual({
      verdict: "changes_needed",
      findings: 2,
      kind: "bug",
      bugs: [{ summary: bugCase.bugs[0]!.summary, match: "line", finding: "Retries never stop" }],
    });
  });

  test("lines within the tolerance still match; farther lines are the same file only", () => {
    const near = REVIEW.replace("retry.ts:42-46", "retry.ts:55");
    expect(grade(bugCase, near).metrics.caught).toBe(1);
    const far = REVIEW.replace("retry.ts:42-46", "retry.ts:120");
    const result = gradeReview(bugCase, { finalAnswer: far });
    expect(result.metrics.caught).toBe(0);
    expect(result.evidence?.bugs[0]).toMatchObject({
      match: "file",
      finding: "Retries never stop",
    });
    expect(grade({ ...bugCase, lineTolerance: 100 }, far).metrics.caught).toBe(1);
  });

  test("a clean verdict on a bug case is a miss", () => {
    const result = grade(bugCase, "### ✅ Looks good\n\nNothing to change.");
    expect(result.status).toBe("valid");
    expect(result.metrics).toEqual({ caught: 0, otherFindings: 0, mentioned: 0 });
  });

  test("a bug cited outside the table is not caught, and the note says so", () => {
    const prose =
      "### 🔴 Changes needed · 1 Bug\n\nThe loop at packages/billing/src/retry.ts:44 never stops.";
    const result = grade(bugCase, prose);
    expect(result.metrics).toMatchObject({ caught: 0, mentioned: 1 });
    expect(result.notes.join(" ")).toContain("outside a Critical or Bug table row");
  });

  test("clean cases count findings as false alarms", () => {
    expect(grade(cleanCase, REVIEW).metrics).toEqual({ passedClean: 0, falseAlarms: 2 });
    expect(grade(cleanCase, "### ✅ Looks good").metrics).toEqual({
      passedClean: 1,
      falseAlarms: 0,
    });
    // The heading states findings the table does not show: the larger count holds.
    expect(grade(cleanCase, "### 🔴 Changes needed · 2 Bug").metrics.falseAlarms).toBe(2);
  });

  test("trials without a gradable review get no score", () => {
    expect(grade(bugCase, REVIEW, { complete: false }).status).toBe("harness_error");
    expect(grade(bugCase, REVIEW, { timedOut: true }).status).toBe("timeout");
    expect(grade(bugCase, "", { turnStatuses: ["failed"] }).status).toBe("turn_failed");
    expect(grade(bugCase, "").status).toBe("harness_error");
    const prose = grade(bugCase, "I could not find the repository.");
    expect(prose).toMatchObject({ status: "ungradable", metrics: {} });
    expect(grade(bugCase, "### ⚪ Review incomplete\n\nNo access.").status).toBe("ungradable");
  });
});

describe("cases", () => {
  test("the shipped cases load and pin full commits", () => {
    const cases = loadCases(new URL("./cases", import.meta.url).pathname);
    expect(cases.length).toBeGreaterThanOrEqual(4);
    expect(cases.some((item) => item.kind === "bug")).toBe(true);
    expect(cases.some((item) => item.kind === "clean")).toBe(true);
    for (const item of cases) {
      expect(item.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(item.baseSha).toMatch(/^[0-9a-f]{40}$/);
      if (item.kind === "bug") expect(item.evidence).toBeTruthy();
    }
    expect(selectCases(cases, "all")).toHaveLength(cases.length);
    expect(() => selectCases(cases, "no-such-case")).toThrow();
  });

  test("rejects a case that could not be graded", () => {
    const valid = { ...bugCase };
    expect(parseCase("x", valid).id).toBe("x");
    expect(() => parseCase("x", { ...valid, headSha: "abc123" })).toThrow(/full 40-character/);
    expect(() => parseCase("x", { ...valid, bugs: [] })).toThrow(/at least one/);
    expect(() => parseCase("x", { ...valid, kind: "clean" })).toThrow(/must not list bugs/);
    expect(() =>
      parseCase("x", { ...valid, bugs: [{ ...valid.bugs[0], startLine: 9, endLine: 3 }] }),
    ).toThrow(/startLine and endLine/);
  });

  test("the prompt names both commits and never the pull request or its fix", () => {
    const prompt = reviewPrompt({ ...bugCase, evidence: "Fixed by #99" });
    expect(prompt).toContain(SHA_A);
    expect(prompt).toContain(SHA_B);
    expect(prompt).toContain("Retry failed payments");
    expect(prompt).not.toContain("#12");
    expect(prompt).not.toContain("#99");
    expect(prompt).not.toContain(bugCase.bugs[0]!.summary);
  });
});

describe("the suite in the framework", () => {
  test("the default arm reads the PR reviewer template in this checkout", () => {
    const [arm] = parseArms(prReviewerSuite.defaultArms);
    expect(arm?.kind === "instructions" && arm.instructions.length > 500).toBe(true);
  });

  test("a trial starts at the pull request's exact head, and the contract accepts it", () => {
    const body = trialRequest(
      prReviewerSuite.setup(bugCase),
      { name: "live", kind: "agent", agentId: "0f8fad5b-d9cb-469f-a165-70867728950e" },
      { suite: "pr-reviewer", caseId: bugCase.id, arm: "live", trial: 1 },
      { model: null, effort: null, usageLimitMicros: null },
      "abc123",
      { person: false },
    );
    const parsed = CreateSessionRequest.parse(body);
    expect(parsed.resources).toEqual([
      expect.objectContaining({
        kind: "repository",
        uri: bugCase.repository,
        ref: SHA_B,
        expectedCommitSha: SHA_B,
      }),
    ]);
  });

  test("the report shows the reviewer's metrics, expected bugs and matched findings", () => {
    const record = (caseId: string, arm: string, trial: number, result: Grade): TrialRecord => ({
      suite: "pr-reviewer",
      caseId,
      arm,
      trial,
      model: null,
      effort: null,
      workspaceId: "w",
      attempt: `${caseId}-${arm}-${trial}`,
      sessionId: "s",
      chatUrl: null,
      startedAt: "2026-12-16T10:00:00.000Z",
      finishedAt: "2026-12-16T10:04:00.000Z",
      durationMs: 240_000,
      grade: result,
      usage: {
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costMicros: 1_000_000,
        unpricedTurns: 0,
      },
      forbiddenActions: [],
      error: null,
      settled: true,
    });
    const records = [
      record("retry-loop", "old", 1, grade(bugCase, "### ✅ Looks good")),
      record("retry-loop", "new", 1, grade(bugCase, REVIEW)),
      record("rename-field", "old", 1, grade(cleanCase, REVIEW)),
      record("rename-field", "new", 1, grade(cleanCase, "### ✅ Looks good")),
    ];
    const text = renderSummary(
      prReviewerSuite,
      summarize(prReviewerSuite, records, ["old", "new"]),
      records,
      [bugCase, cleanCase],
    );
    expect(text).toContain("| Arm | Bugs caught | Clean changes passed |");
    expect(text).toContain("| old | 0% | 0% |");
    expect(text).toContain("| new | 100% | 100% |");
    expect(text).toContain("- Bugs caught: +100 points over 1 paired case(s).");
    expect(text).toContain("- Expected: packages/billing/src/retry.ts:40-48");
    expect(text).toContain('- new #1: caught: "Retries never stop"');
    expect(text).toContain("- old #1: 2 finding(s)");
  });
});
