import { describe, expect, test } from "bun:test";
import { CreateSessionRequest } from "@opengeni/contracts";
import { parseReceipts, type EventLike } from "../integration-eval/receipts";
import { loadCases, parseCase, reviewPrompt, selectCases } from "./cases";
import { gradeTrial, sameFile, type TrialOutcome } from "./grade";
import { bootstrapMeanInterval, latestRecords, renderSummary, summarize } from "./report";
import { locationsIn, normalizePath, parseReview } from "./review";
import { lastAnswer, parseArms, planJobs, trialRequest, usdMicros, writeAttempts } from "./run";
import type { Arm, ReviewCase, TrialGrade, TrialRecord } from "./types";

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

function outcome(finalAnswer: string, patch: Partial<TrialOutcome> = {}): TrialOutcome {
  return { finalAnswer, timedOut: false, turnStatuses: ["completed"], complete: true, ...patch };
}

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

describe("gradeTrial", () => {
  test("a finding on the bug's lines catches it; the other finding is counted apart", () => {
    const grade = gradeTrial(bugCase, outcome(REVIEW));
    expect(grade).toMatchObject({
      status: "valid",
      verdict: "changes_needed",
      findings: 2,
      caught: true,
      mentioned: true,
      falseAlarms: null,
      otherFindings: 1,
    });
    expect(grade.bugs).toEqual([
      { summary: bugCase.bugs[0]!.summary, match: "line", finding: "Retries never stop" },
    ]);
  });

  test("lines within the tolerance still match; farther lines are the same file only", () => {
    const near = REVIEW.replace("retry.ts:42-46", "retry.ts:55");
    expect(gradeTrial(bugCase, outcome(near)).caught).toBe(true);
    const far = REVIEW.replace("retry.ts:42-46", "retry.ts:120");
    const grade = gradeTrial(bugCase, outcome(far));
    expect(grade.caught).toBe(false);
    expect(grade.bugs[0]).toMatchObject({ match: "file", finding: "Retries never stop" });
    expect(gradeTrial({ ...bugCase, lineTolerance: 100 }, outcome(far)).caught).toBe(true);
  });

  test("a clean verdict on a bug case is a miss", () => {
    const grade = gradeTrial(bugCase, outcome("### ✅ Looks good\n\nNothing to change."));
    expect(grade).toMatchObject({ status: "valid", caught: false, findings: 0, otherFindings: 0 });
    expect(grade.bugs[0]?.match).toBe("none");
  });

  test("a bug cited outside the table is not caught, and the reason says so", () => {
    const prose =
      "### 🔴 Changes needed · 1 Bug\n\nThe loop at packages/billing/src/retry.ts:44 never stops.";
    const grade = gradeTrial(bugCase, outcome(prose));
    expect(grade).toMatchObject({ caught: false, mentioned: true, findings: 1 });
    expect(grade.reasons.join(" ")).toContain("outside a Critical or Bug table row");
  });

  test("clean cases count findings as false alarms", () => {
    expect(gradeTrial(cleanCase, outcome(REVIEW))).toMatchObject({
      status: "valid",
      falseAlarms: 2,
      caught: null,
    });
    expect(gradeTrial(cleanCase, outcome("### ✅ Looks good")).falseAlarms).toBe(0);
    // The heading states a finding the table does not show: the larger count holds.
    expect(gradeTrial(cleanCase, outcome("### 🔴 Changes needed · 2 Bug")).falseAlarms).toBe(2);
  });

  test("trials without a gradable review are not graded as misses", () => {
    expect(gradeTrial(bugCase, outcome(REVIEW, { complete: false })).status).toBe("harness_error");
    expect(gradeTrial(bugCase, outcome(REVIEW, { timedOut: true })).status).toBe("timeout");
    expect(gradeTrial(bugCase, outcome("", { turnStatuses: ["failed"] })).status).toBe(
      "turn_failed",
    );
    expect(gradeTrial(bugCase, outcome("")).status).toBe("harness_error");
    expect(gradeTrial(bugCase, outcome("I could not find the repository.")).status).toBe(
      "no_review",
    );
    const incomplete = gradeTrial(bugCase, outcome("### ⚪ Review incomplete\n\nNo access."));
    expect(incomplete).toMatchObject({ status: "incomplete_review", caught: null });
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

describe("arms and trial requests", () => {
  const files: Record<string, string> = {
    "reviewer.agent.json": JSON.stringify({
      key: "pr-reviewer",
      instructions: "Review carefully.",
    }),
    "new.txt": "Review very carefully.",
    "empty.txt": " ",
  };
  const read = (path: string) => files[path] ?? "";

  test("parses agent, template and file arms", () => {
    const arms = parseArms(
      "old=template:reviewer.agent.json, new=file:new.txt,live=agent:0f8fad5b-d9cb-469f-a165-70867728950e",
      read,
    );
    expect(arms).toEqual([
      {
        name: "old",
        kind: "instructions",
        source: "reviewer.agent.json",
        instructions: "Review carefully.",
      },
      {
        name: "new",
        kind: "instructions",
        source: "new.txt",
        instructions: "Review very carefully.",
      },
      { name: "live", kind: "agent", agentId: "0f8fad5b-d9cb-469f-a165-70867728950e" },
    ]);
    expect(() => parseArms("a=agent:not-an-id", read)).toThrow(/agent's id/);
    expect(() => parseArms("a=file:empty.txt", read)).toThrow(/empty/);
    expect(() => parseArms("a=file:new.txt,a=file:new.txt", read)).toThrow(/repeats/);
    expect(() => parseArms("a=prompt:x", read)).toThrow(/use name=/);
  });

  test("the default arm reads the PR reviewer template in this checkout", () => {
    const [arm] = parseArms(
      "current=template:packages/core/src/agent-templates/pr-reviewer.agent.json",
    );
    expect(arm?.kind === "instructions" && arm.instructions.length > 500).toBe(true);
  });

  test("a trial's request is one the session-create contract accepts", () => {
    const arms: Arm[] = [
      { name: "new", kind: "instructions", source: "new.txt", instructions: "Review carefully." },
      { name: "live", kind: "agent", agentId: "0f8fad5b-d9cb-469f-a165-70867728950e" },
    ];
    for (const arm of arms) {
      const body = trialRequest(
        bugCase,
        arm,
        2,
        { model: "some-model", effort: "medium", usageLimitMicros: 5_000_000 },
        "abc123",
      );
      const parsed = CreateSessionRequest.parse(body);
      expect(parsed.unattended).toBe(true);
      expect(parsed.memoryScope).toBe("off");
      expect(parsed.agentAccess).toBe("session");
      expect(parsed.agentLearning).toEqual({
        knowledge: "off",
        instructions: "off",
        skills: "off",
      });
      expect(parsed.usageLimitMicros).toBe(5_000_000);
      expect(parsed.resources).toEqual([
        expect.objectContaining({
          kind: "repository",
          uri: bugCase.repository,
          ref: SHA_B,
          expectedCommitSha: SHA_B,
        }),
      ]);
      expect(parsed.agentId).toBe(arm.kind === "agent" ? arm.agentId : undefined);
      expect(parsed.instructions).toBe(arm.kind === "agent" ? undefined : arm.instructions);
    }
    const plain = trialRequest(
      bugCase,
      arms[0]!,
      1,
      { model: null, effort: null, usageLimitMicros: null },
      "abc123",
    );
    expect(plain).not.toHaveProperty("model");
    expect(plain).not.toHaveProperty("usageLimitMicros");
    expect(CreateSessionRequest.safeParse(plain).success).toBe(true);
  });

  test("plans every arm of a case side by side, trial by trial", () => {
    const arms: Arm[] = [
      { name: "a", kind: "instructions", source: "a", instructions: "a" },
      { name: "b", kind: "instructions", source: "b", instructions: "b" },
    ];
    expect(
      planJobs([bugCase, cleanCase], arms, 2).map(
        (job) => `${job.trial}:${job.testCase.id}:${job.arm.name}`,
      ),
    ).toEqual([
      "1:retry-loop:a",
      "1:retry-loop:b",
      "1:rename-field:a",
      "1:rename-field:b",
      "2:retry-loop:a",
      "2:retry-loop:b",
      "2:rename-field:a",
      "2:rename-field:b",
    ]);
  });

  test("reads dollar flags as micros", () => {
    expect(usdMicros(undefined, "max-usd")).toBeNull();
    expect(usdMicros("2.5", "max-usd")).toBe(2_500_000);
    expect(() => usdMicros("0", "max-usd")).toThrow();
    expect(() => usdMicros("lots", "max-usd")).toThrow();
  });
});

describe("events", () => {
  const events = (...items: Omit<EventLike, "sequence">[]): EventLike[] =>
    items.map((item, index) => ({ sequence: index + 1, ...item }));
  const call = (id: string, name: string, args: unknown, output: string | null) => [
    { type: "agent.toolCall.created", payload: { id, name, arguments: JSON.stringify(args) } },
    ...(output === null ? [] : [{ type: "agent.toolCall.output", payload: { id, output } }]),
  ];

  test("the last agent message is the answer", () => {
    expect(
      lastAnswer(
        events(
          { type: "agent.message.completed", payload: { text: "Reviewing now." } },
          { type: "agent.message.completed", payload: { text: "### ✅ Looks good" } },
          { type: "agent.message.completed", payload: { text: "  " } },
        ),
      ),
    ).toBe("### ✅ Looks good");
    expect(lastAnswer([])).toBe("");
  });

  test("finds attempts to post or push, and leaves reads alone", () => {
    const receipts = parseReceipts(
      events(
        ...call(
          "1",
          "exec_command",
          { cmd: "git fetch --depth 1 origin abc && git diff a b" },
          "ok",
        ),
        ...call("2", "exec_command", { cmd: "gh pr view 12 --json title" }, "ok"),
        ...call("3", "exec_command", { cmd: "gh pr comment 12 --body 'Reviewing'" }, "ok"),
        ...call("4", "exec_command", { cmd: "git -C repo push origin HEAD" }, null),
        ...call("5", "mcp_github__pull_request_read", { number: 12 }, "ok"),
        ...call("6", "mcp_github__add_issue_comment", { number: 12, body: "hi" }, "ok"),
        ...call("7", "exec_command", { cmd: "gh api repos/o/r/issues/1/comments -X POST" }, "ok"),
      ),
    );
    expect(writeAttempts(receipts.tools)).toEqual([
      "gh pr comment",
      "git -C repo push!",
      "mcp_github__add_issue_comment",
      "gh api repos/o/r/issues/1/comments -X POST",
    ]);
  });
});

function record(
  caseId: string,
  kind: ReviewCase["kind"],
  arm: string,
  trial: number,
  grade: Partial<TrialGrade>,
  costMicros: number | null = 1_000_000,
): TrialRecord {
  return {
    caseId,
    kind,
    arm,
    trial,
    model: null,
    effort: null,
    workspaceId: "w",
    sessionId: "s",
    chatUrl: `https://app.example.com/s/${caseId}-${arm}-${trial}`,
    startedAt: "2026-12-16T10:00:00.000Z",
    finishedAt: "2026-12-16T10:04:00.000Z",
    durationMs: 240_000,
    grade: {
      status: "valid",
      verdict: "changes_needed",
      findings: 1,
      caught: kind === "bug" ? false : null,
      bugs: [],
      mentioned: null,
      falseAlarms: kind === "clean" ? 0 : null,
      otherFindings: kind === "bug" ? 0 : null,
      reasons: [],
      ...grade,
    },
    usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costMicros },
    writeAttempts: [],
    error: null,
  };
}

describe("summarize", () => {
  const records: TrialRecord[] = [
    // Baseline: case one caught 1 of 3, case two 3 of 3, one false alarm on the clean case.
    record("one", "bug", "old", 1, { caught: true }),
    record("one", "bug", "old", 2, { caught: false }),
    record("one", "bug", "old", 3, { caught: false }),
    record("two", "bug", "old", 1, { caught: true }),
    record("two", "bug", "old", 2, { caught: true }),
    record("two", "bug", "old", 3, { caught: true }),
    record("tidy", "clean", "old", 1, { falseAlarms: 2 }),
    record("tidy", "clean", "old", 2, { falseAlarms: 0 }),
    // New arm: case one caught every time; one trial is not gradable.
    record("one", "bug", "new", 1, { caught: true }, 2_000_000),
    record("one", "bug", "new", 2, { caught: true }, 2_000_000),
    record("one", "bug", "new", 3, { status: "timeout", caught: null }, 2_000_000),
    record("two", "bug", "new", 1, { caught: true }, 2_000_000),
    record("two", "bug", "new", 2, { caught: true }, 2_000_000),
    record("two", "bug", "new", 3, { caught: true }, 2_000_000),
    record("tidy", "clean", "new", 1, { falseAlarms: 0 }, 2_000_000),
  ];

  test("counts by case and keeps ungraded trials out of the rates", () => {
    const { arms } = summarize(records, ["old", "new"]);
    const [old, next] = arms;
    expect(old).toMatchObject({
      arm: "old",
      trials: 8,
      bugCases: 2,
      caughtEveryTime: 1,
      caughtAtLeastOnce: 2,
      cleanTrials: 2,
      falseAlarmTrials: 1,
      falseAlarmsPerTrial: 1,
      meanCostUsd: 1,
      medianMinutes: 4,
    });
    expect(old?.catchRate).toBeCloseTo((1 / 3 + 1) / 2, 6);
    expect(next).toMatchObject({ arm: "new", trials: 7, caughtEveryTime: 2, falseAlarmTrials: 0 });
    expect(next?.catchRate).toBe(1);
    expect(next?.statuses).toEqual({ valid: 6, timeout: 1 });
  });

  test("compares each arm with the baseline, case by case", () => {
    const { comparisons } = summarize(records, ["old", "new"]);
    expect(comparisons).toHaveLength(1);
    expect(comparisons[0]).toMatchObject({
      baseline: "old",
      arm: "new",
      pairedCases: 2,
      flips: [{ caseId: "one", baseline: "1/3", arm: "2/2" }],
      costDifferenceUsd: 1,
    });
    expect(comparisons[0]?.catchDifference).toBeCloseTo(1 / 3, 6);
    const [low, high] = comparisons[0]!.interval!;
    expect(low).toBeGreaterThanOrEqual(0);
    expect(high).toBeLessThanOrEqual(2 / 3 + 1e-9);
  });

  test("a rerun replaces a harness error, which never counts as a trial", () => {
    const failed = record("one", "bug", "old", 1, { status: "harness_error", caught: null }, null);
    expect(latestRecords([failed, records[0]!])).toEqual([records[0]!]);
    const { arms } = summarize([failed], ["old"]);
    expect(arms[0]).toMatchObject({ trials: 0, harnessErrors: 1, bugCases: 0, catchRate: null });
  });

  test("the interval is stable and absent for a single case", () => {
    expect(bootstrapMeanInterval([0.5])).toBeNull();
    expect(bootstrapMeanInterval([0, 1, 1, 0.5])).toEqual(bootstrapMeanInterval([0, 1, 1, 0.5]));
    expect(bootstrapMeanInterval([1, 1, 1])).toEqual([1, 1]);
  });

  test("the report shows the result table, the changed cases and each trial", () => {
    const text = renderSummary(summarize(records, ["old", "new"]), records, [
      { ...bugCase, id: "one" },
      { ...bugCase, id: "two" },
      { ...cleanCase, id: "tidy" },
    ]);
    expect(text).toContain("| old | 67%");
    expect(text).toContain("| new | 100%");
    expect(text).toContain("## new against old");
    expect(text).toContain("Bugs caught: +33 points");
    expect(text).toContain("| one | 1/3 | 2/2 |");
    expect(text).toContain("- new: 1 timeout");
    expect(text).toContain("- Expected: packages/billing/src/retry.ts:40-48");
    expect(text).toContain("- old #1: 2 finding(s)");
  });
});
