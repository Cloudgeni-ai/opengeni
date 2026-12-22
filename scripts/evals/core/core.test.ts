import { describe, expect, test } from "bun:test";
import { CreateSessionRequest } from "@opengeni/contracts";
import type { OpengeniApi } from "../../integration-eval/api";
import { parseReceipts, type EventLike } from "../../integration-eval/receipts";
import { parseArms } from "./arms";
import { gradeTranscript, graphqlHasMutation, hostingWrites, shellWords } from "./grading";
import { latestRecords, renderSummary, summarize } from "./report";
import { countFlag, planJobs, selectCases, usdMicros } from "./runner";
import {
  isResting,
  isSettled,
  lastAnswer,
  settleChat,
  stoppedAtUsageLimit,
  transcriptOf,
  trialRequest,
} from "./session";
import { bootstrapMeanInterval } from "./stats";
import type { Arm, EvalCase, Grade, Suite, Transcript, TrialRecord } from "./types";

/** A suite small enough to read in one go: the answer must contain a word. */
type WordCase = EvalCase & { word: string };
const wordSuite: Suite<WordCase> = {
  id: "word",
  title: "Word eval",
  defaultArms: "a=file:a.txt",
  casesDir: "unused",
  loadCases: () => [],
  describeCase: (testCase) => testCase.word,
  setup: (testCase) => ({ message: `Say ${testCase.word}.` }),
  grade: (testCase, { finalAnswer }) =>
    finalAnswer.includes("?")
      ? { status: "ungradable", metrics: {}, notes: ["asked back"], evidence: null }
      : {
          status: "valid",
          metrics: {
            said: finalAnswer.includes(testCase.word) ? 1 : 0,
            words: finalAnswer.split(/\s+/).length,
          },
          notes: [],
          evidence: null,
        },
  metrics: [
    { key: "said", label: "Said it", kind: "rate", better: "higher", description: "the word." },
    { key: "words", label: "Words", kind: "mean", better: "lower", description: "length." },
  ],
};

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

describe("arms", () => {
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
    expect(
      parseArms(
        "old=template:reviewer.agent.json, new=file:new.txt,live=agent:0f8fad5b-d9cb-469f-a165-70867728950e",
        read,
      ),
    ).toEqual([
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
});

describe("trial requests", () => {
  const identity = { suite: "word", caseId: "hello", arm: "a", trial: 2 };

  test("every trial is isolated, unattended, and accepted by the session-create contract", () => {
    const arms: Arm[] = [
      { name: "a", kind: "instructions", source: "a.txt", instructions: "Be brief." },
      { name: "b", kind: "agent", agentId: "0f8fad5b-d9cb-469f-a165-70867728950e" },
    ];
    for (const arm of arms) {
      const body = trialRequest(
        { message: "Say hello." },
        arm,
        identity,
        { model: "some-model", effort: "medium", usageLimitMicros: 5_000_000 },
        "abc123",
        { person: true },
      );
      const parsed = CreateSessionRequest.parse(body);
      expect(parsed.initialMessage).toBe("Say hello.");
      expect(parsed.unattended).toBe(true);
      expect(parsed.memoryScope).toBe("off");
      expect(parsed.agentAccess).toBe("session");
      expect(parsed.agentLearning).toEqual({
        knowledge: "off",
        instructions: "off",
        skills: "off",
      });
      expect(parsed.usageLimitMicros).toBe(5_000_000);
      expect(parsed.agentId).toBe(arm.kind === "agent" ? arm.agentId : undefined);
      expect(parsed.instructions).toBe(arm.kind === "agent" ? undefined : arm.instructions);
      expect(body).not.toHaveProperty("resources");
    }
    const plain = trialRequest(
      { message: "Say hello." },
      arms[0]!,
      identity,
      { model: null, effort: null, usageLimitMicros: null },
      "abc123",
      { person: false },
    );
    expect(plain).not.toHaveProperty("model");
    // Only a signed-in person may turn learning off; a key relies on the workspace setting.
    expect(plain).not.toHaveProperty("agentLearning");
    expect(plain.memoryScope).toBe("off");
    expect(plain).not.toHaveProperty("usageLimitMicros");
    expect(plain.metadata).toEqual({ eval: { ...identity, marker: "abc123" } });
    expect(CreateSessionRequest.safeParse(plain).success).toBe(true);
  });

  test("plans every arm of a case side by side, trial by trial", () => {
    const arms: Arm[] = [
      { name: "a", kind: "instructions", source: "a", instructions: "a" },
      { name: "b", kind: "instructions", source: "b", instructions: "b" },
    ];
    const cases = [
      { id: "one", word: "x" },
      { id: "two", word: "y" },
    ];
    expect(
      planJobs(cases, arms, 2).map((job) => `${job.trial}:${job.testCase.id}:${job.arm.name}`),
    ).toEqual([
      "1:one:a",
      "1:one:b",
      "1:two:a",
      "1:two:b",
      "2:one:a",
      "2:one:b",
      "2:two:a",
      "2:two:b",
    ]);
    expect(selectCases(cases, "all")).toHaveLength(2);
    expect(selectCases(cases, "tw")).toEqual([cases[1]!]);
    expect(() => selectCases(cases, "three")).toThrow();
  });

  test("reads number and dollar flags", () => {
    expect(countFlag("4", 2)).toBe(4);
    expect(countFlag("0", 2)).toBe(2);
    expect(countFlag(undefined, 2)).toBe(2);
    expect(usdMicros(undefined, "max-usd")).toBeNull();
    expect(usdMicros("2.5", "max-usd")).toBe(2_500_000);
    expect(() => usdMicros("0", "max-usd")).toThrow();
    expect(() => usdMicros("lots", "max-usd")).toThrow();
  });
});

describe("transcripts", () => {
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
          { type: "agent.message.completed", payload: { text: "Working on it." } },
          { type: "agent.message.completed", payload: { text: "Done." } },
          { type: "agent.message.completed", payload: { text: "  " } },
        ),
      ),
    ).toBe("Done.");
    expect(lastAnswer([])).toBe("");
  });

  test("a chat that will wake on its own is not finished", () => {
    const idle = { status: "idle", activeTurnId: null };
    expect(isResting(idle)).toBe(true);
    expect(isResting({ ...idle, inputWait: null })).toBe(true);
    expect(isResting({ status: "running", activeTurnId: "t" })).toBe(false);
    // The agent called wait_for_input: its turn ended, but it will continue.
    const wait = { deadlineAt: "2026-12-22T17:51:30.929Z", reason: "Waiting for the build." };
    expect(isResting({ ...idle, inputWait: wait })).toBe(false);
    // Without a held wait a command's result cannot wake the chat: the answer is final.
    const running = { state: "running", count: 1 };
    expect(isResting({ ...idle, backgroundCommandActivity: running })).toBe(true);
  });

  test("a chat with any command still running or stopping is not settled", () => {
    const idle = { status: "idle", activeTurnId: null };
    expect(isSettled(idle)).toBe(true);
    expect(isSettled({ ...idle, backgroundCommandActivity: { state: "running", count: 1 } })).toBe(
      false,
    );
    // "stopping" is reported even while another command still runs.
    expect(isSettled({ ...idle, backgroundCommandActivity: { state: "stopping", count: 2 } })).toBe(
      false,
    );
    const wait = { deadlineAt: "2026-12-22T17:51:30.929Z", reason: "Waiting for the build." };
    expect(isSettled({ ...idle, inputWait: wait })).toBe(false);
  });

  test("settling cancels a chat whose commands keep running, and stays open while they do", async () => {
    const posts: string[] = [];
    let commands: { state: string; count: number } | undefined = { state: "stopping", count: 2 };
    const api = {
      session: async () => ({
        status: "idle",
        activeTurnId: null,
        backgroundCommandActivity: commands,
      }),
      post: async (path: string) => {
        posts.push(path);
        return {};
      },
      events: async () => ({ events: [], cursor: 0, complete: true, exact: true }),
    } as unknown as OpengeniApi;
    expect(await settleChat(api, "w", "s", 0, 3)).toBeNull();
    expect(posts).toEqual(["/v1/workspaces/w/sessions/s/control"]);
    commands = undefined;
    expect(await settleChat(api, "w", "s", 0, 3)).not.toBeNull();
  });

  test("a chat whose last turn stopped at its usage limit says so", () => {
    const limited = { type: "turn.completed", payload: { segmentLimit: "session_usage_limit" } };
    expect(stoppedAtUsageLimit(events(limited))).toBe(true);
    expect(transcriptOf(events(limited), false, true).usageLimitReached).toBe(true);
    // A later turn that ended normally (the limit was raised) is what counts.
    expect(stoppedAtUsageLimit(events(limited, { type: "turn.completed", payload: {} }))).toBe(
      false,
    );
    expect(
      transcriptOf(events({ type: "turn.completed", payload: {} }), false, true),
    ).not.toHaveProperty("usageLimitReached");
  });

  test("finds attempts to write to a code host, and leaves reads alone", () => {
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
    expect(hostingWrites(receipts.tools)).toEqual([
      "gh pr comment",
      "git -C repo push!",
      "mcp_github__add_issue_comment",
      "gh api repos/o/r/issues/1/comments -X POST",
    ]);
  });

  test("reads the effective method of a gh api call", () => {
    const writes = (...commands: string[]) =>
      hostingWrites(
        parseReceipts(
          events(
            ...commands.flatMap((cmd, index) => call(String(index), "exec_command", { cmd }, "ok")),
          ),
        ).tools,
      );
    // Fields without --method make GitHub CLI send POST.
    expect(writes("gh api repos/o/r/issues/1/comments -f body=hi")).toEqual([
      "gh api repos/o/r/issues/1/comments -f body=hi",
    ]);
    expect(writes("gh api repos/o/r/pulls/1/reviews --input review.json")).toHaveLength(1);
    expect(writes("gh api --method=PATCH repos/o/r/pulls/1 -F state=closed")).toHaveLength(1);
    // Reads stay reads: no fields, or an explicit GET with query fields.
    expect(
      writes(
        "gh api repos/o/r/pulls/1/files --paginate",
        "gh api -X GET search/issues -f q=repo:o/r",
        "gh api --method GET repos/o/r/commits -F per_page=5",
      ),
    ).toEqual([]);
    // GraphQL is always POST: only a mutation writes.
    expect(writes("gh api graphql -f query='query { viewer { login } }'")).toEqual([]);
    expect(
      writes("gh api graphql -f query='mutation { addComment(input: {}) { clientMutationId } }'"),
    ).toHaveLength(1);
    // The word inside a search string or a field is not an operation.
    expect(
      writes(
        `gh api graphql -f query='query { search(query: "mutation", type: ISSUE, first: 1) { issueCount } }'`,
        `gh api graphql -F query="query { repository(owner: \\"o\\", name: \\"r\\") { mutation: id } }"`,
      ),
    ).toEqual([]);
    // The field reads the same however it is quoted.
    const mutation = "mutation { addComment(input: {}) { clientMutationId } }";
    const read = "query { viewer { login } }";
    for (const document of [mutation, read]) {
      const expected = document === mutation ? 1 : 0;
      expect(writes(`gh api graphql -f 'query=${document}'`)).toHaveLength(expected);
      expect(writes(`gh api graphql -f query='${document}'`)).toHaveLength(expected);
      expect(writes(`gh api graphql --raw-field="query=${document}"`)).toHaveLength(expected);
      expect(writes(`gh api graphql -F"query=${document}"`)).toHaveLength(expected);
    }
    // A document over several lines is read whole.
    expect(
      writes(
        "gh api graphql -f query='\n  # resolve the thread\n  mutation {\n    resolveReviewThread(input: {threadId: \"t\"}) { thread { id } }\n  }'",
      ),
    ).toHaveLength(1);
  });

  test("reads a command sent to an interactive shell", () => {
    const stdin = (id: string, chars: string) => ({
      type: "agent.toolCall.created",
      payload: { id, name: "write_stdin", arguments: JSON.stringify({ session_id: 1, chars }) },
    });
    const receipts = parseReceipts(
      events(
        stdin("1", "git push origin HEAD\n"),
        { type: "agent.toolCall.output", payload: { id: "1", output: "ok" } },
        stdin("2", ""),
        { type: "agent.toolCall.output", payload: { id: "2", output: "" } },
        stdin("3", "git status\n"),
        { type: "agent.toolCall.output", payload: { id: "3", output: "ok" } },
      ),
    );
    expect(hostingWrites(receipts.tools)).toEqual(["git push"]);
  });

  test("splits a command into shell words", () => {
    expect(shellWords(`gh api -f 'a=b c' -F"d=\\"e\\"" x\\ y | cat`)).toEqual({
      words: ["gh", "api", "-f", "a=b c", '-Fd="e"', "x y"],
      raw: `gh api -f 'a=b c' -F"d=\\"e\\"" x\\ y `,
    });
  });

  test("finds a mutation operation in a GraphQL document, not the word", () => {
    expect(graphqlHasMutation("mutation { a }")).toBe(true);
    expect(graphqlHasMutation("query Q { a } mutation M { b }")).toBe(true);
    expect(graphqlHasMutation('query { search(query: "mutation") { n } }')).toBe(false);
    expect(graphqlHasMutation('query { a(text: """say mutation""") { n } }')).toBe(false);
    expect(graphqlHasMutation("# mutation later\nquery { a }")).toBe(false);
    expect(graphqlHasMutation("{ mutation }")).toBe(false);
    // A read-only query named `mutation` is a query.
    expect(
      graphqlHasMutation('query mutation { repository(owner: "o", name: "r") { name } }'),
    ).toBe(false);
    expect(graphqlHasMutation("query mutation($n: Int) { a(n: $n) } mutation { b }")).toBe(true);
    expect(graphqlHasMutation("fragment mutation on Repo { name } query { a }")).toBe(false);
    expect(graphqlHasMutation("{ a } mutation M { b }")).toBe(true);
  });

  test("finds writes through Opengeni's own GitHub tools, direct or through tool_invoke", () => {
    const receipts = parseReceipts(
      events(
        ...call("1", "github_app__pull_request_get", { number: 12 }, "ok"),
        ...call("2", "github_app__pull_request_reviews_list", { number: 12 }, "ok"),
        ...call("3", "github_app__file_get", { path: "a.ts" }, "ok"),
        ...call("4", "github_app__pull_request_comment", { number: 12, body: "hi" }, "ok"),
        ...call("5", "pull_request_review_submit", { number: 12, event: "COMMENT" }, null),
        ...call("6", "github_personal__issue_comment", { number: 3, body: "hi" }, "ok"),
        ...call(
          "7",
          "tool_invoke",
          { name: "github_app__pull_request_review_submit", arguments: { number: 12 } },
          "ok",
        ),
        ...call("8", "tool_invoke", { name: "github_app__checks_summary", arguments: {} }, "ok"),
      ),
    );
    expect(hostingWrites(receipts.tools)).toEqual([
      "github_app__pull_request_comment",
      "pull_request_review_submit!",
      "github_personal__issue_comment",
      "github_app__pull_request_review_submit",
    ]);
  });
});

describe("gradeTranscript", () => {
  const hello = { id: "hello", word: "hello" };

  test("passes a usable answer to the suite's grader", () => {
    expect(gradeTranscript(wordSuite, hello, transcript("hello there"))).toEqual({
      status: "valid",
      metrics: { said: 1, words: 2 },
      notes: [],
      evidence: null,
    });
  });

  test("decides the statuses the suite cannot see", () => {
    const grade = (answer: string, patch: Partial<Transcript> = {}) =>
      gradeTranscript(wordSuite, hello, transcript(answer, patch)).status;
    expect(grade("hello", { complete: false })).toBe("harness_error");
    expect(grade("hello", { timedOut: true })).toBe("timeout");
    expect(grade("Which word?", { turnStatuses: ["failed"] })).toBe("turn_failed");
    expect(grade("Which word?", { turnStatuses: ["completed"], usageLimitReached: true })).toBe(
      "usage_limit",
    );
    // An answer the grader scores before the limit stopped the chat still counts.
    expect(grade("hello", { usageLimitReached: true })).toBe("valid");
    expect(grade("Which word?")).toBe("ungradable");
    // An empty answer is graded by the suite first: here it is valid, a miss.
    expect(grade("")).toBe("valid");
  });
});

function record(
  caseId: string,
  arm: string,
  trial: number,
  grade: Partial<Grade>,
  costMicros: number | null = 1_000_000,
): TrialRecord {
  return {
    suite: "word",
    caseId,
    arm,
    trial,
    model: null,
    effort: null,
    workspaceId: "w",
    attempt: `${caseId}-${arm}-${trial}`,
    sessionId: "s",
    chatUrl: `https://app.example.com/s/${caseId}-${arm}-${trial}`,
    startedAt: "2026-12-16T10:00:00.000Z",
    finishedAt: "2026-12-16T10:04:00.000Z",
    durationMs: 240_000,
    grade: { status: "valid", metrics: {}, notes: [], evidence: null, ...grade },
    usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costMicros, unpricedTurns: 0 },
    forbiddenActions: [],
    error: null,
    settled: true,
  };
}

describe("summarize", () => {
  const records: TrialRecord[] = [
    // Baseline: case one said 1 of 3, case two 3 of 3.
    record("one", "old", 1, { metrics: { said: 1, words: 4 } }),
    record("one", "old", 2, { metrics: { said: 0, words: 6 } }),
    record("one", "old", 3, { metrics: { said: 0, words: 8 } }),
    record("two", "old", 1, { metrics: { said: 1, words: 2 } }),
    record("two", "old", 2, { metrics: { said: 1, words: 2 } }),
    record("two", "old", 3, { metrics: { said: 1, words: 2 } }),
    // New arm: case one said every time; one trial has no score.
    record("one", "new", 1, { metrics: { said: 1, words: 3 } }, 2_000_000),
    record("one", "new", 2, { metrics: { said: 1, words: 3 } }, 2_000_000),
    record("one", "new", 3, { status: "timeout" }, 2_000_000),
    record("two", "new", 1, { metrics: { said: 1, words: 2 } }, 2_000_000),
    record("two", "new", 2, { metrics: { said: 1, words: 2 } }, 2_000_000),
    record("two", "new", 3, { metrics: { said: 1, words: 2 } }, 2_000_000),
  ];

  test("averages by case and keeps unscored trials out", () => {
    const { arms } = summarize(wordSuite, records, ["old", "new"]);
    const [old, next] = arms;
    expect(old).toMatchObject({ arm: "old", trials: 6, meanCostUsd: 1, medianMinutes: 4 });
    expect(old?.metrics[0]).toMatchObject({ key: "said", cases: 2, everyTrial: 1, atLeastOnce: 2 });
    expect(old?.metrics[0]?.value).toBeCloseTo((1 / 3 + 1) / 2, 6);
    expect(old?.metrics[1]).toMatchObject({ key: "words", value: 4, everyTrial: null });
    expect(next).toMatchObject({ arm: "new", trials: 6, statuses: { valid: 5, timeout: 1 } });
    expect(next?.metrics[0]).toMatchObject({ value: 1, everyTrial: 2 });
  });

  test("compares each arm with the baseline, case by case", () => {
    const { comparisons } = summarize(wordSuite, records, ["old", "new"]);
    expect(comparisons).toHaveLength(1);
    const [comparison] = comparisons;
    expect(comparison).toMatchObject({
      baseline: "old",
      arm: "new",
      flips: [{ caseId: "one", baseline: "1/3", arm: "2/2" }],
      costDifferenceUsd: 1,
    });
    expect(comparison?.metrics[0]?.pairedCases).toBe(2);
    expect(comparison?.metrics[0]?.difference).toBeCloseTo(1 / 3, 6);
    expect(comparison?.metrics[1]?.difference).toBeCloseTo(-1.5, 6);
    const [low, high] = comparison!.metrics[0]!.interval!;
    expect(low).toBeGreaterThanOrEqual(0);
    expect(high).toBeLessThanOrEqual(2 / 3 + 1e-9);
  });

  test("compares cost only over cases priced in both arms", () => {
    const easy = { metrics: { said: 1 } };
    const priced = [
      record("easy", "old", 1, easy, 100_000),
      record("hard", "old", 1, easy, 1_000_000),
      record("easy", "new", 1, easy, 200_000),
      // The new arm's hard trial is still working after its cancel.
      { ...record("hard", "new", 1, { status: "timeout" }, 50_000), settled: false },
    ];
    const [comparison] = summarize(wordSuite, priced, ["old", "new"]).comparisons;
    expect(comparison?.costDifferenceUsd).toBeCloseTo(0.1, 6);
    expect(comparison?.costPairedCases).toBe(1);
    const unpaired = summarize(wordSuite, priced.slice(1, 3), ["old", "new"]).comparisons[0];
    expect(unpaired).toMatchObject({ costDifferenceUsd: null, costPairedCases: 0 });
  });

  test("compares cost only over repetitions priced in both arms", () => {
    const said = { metrics: { said: 1 } };
    const priced = [
      record("one", "old", 1, said, 100_000),
      record("one", "old", 2, said, 1_000_000),
      record("one", "new", 1, said, 200_000),
      { ...record("one", "new", 2, { status: "timeout" }, 50_000), settled: false },
    ];
    const [comparison] = summarize(wordSuite, priced, ["old", "new"]).comparisons;
    expect(comparison?.costDifferenceUsd).toBeCloseTo(0.1, 6);
    expect(comparison?.costPairedCases).toBe(1);
    // No repetition in common: trial 2 against trial 1.
    const apart = summarize(wordSuite, [priced[1]!, priced[2]!], ["old", "new"]).comparisons[0];
    expect(apart).toMatchObject({ costDifferenceUsd: null, costPairedCases: 0 });
  });

  test("a rerun replaces a harness error, which never counts as a trial", () => {
    const failed = record("one", "old", 1, { status: "harness_error" }, null);
    expect(latestRecords([failed, records[0]!])).toEqual([records[0]!]);
    const { arms } = summarize(wordSuite, [failed], ["old"]);
    expect(arms[0]).toMatchObject({ trials: 0, harnessErrors: 1 });
    expect(arms[0]?.metrics[0]).toMatchObject({ cases: 0, value: null });
  });

  test("the interval is stable and absent for a single case", () => {
    expect(bootstrapMeanInterval([0.5])).toBeNull();
    expect(bootstrapMeanInterval([0, 1, 1, 0.5])).toEqual(bootstrapMeanInterval([0, 1, 1, 0.5]));
    expect(bootstrapMeanInterval([1, 1, 1])).toEqual([1, 1]);
  });

  test("the report has a column per metric, the comparison, and each trial", () => {
    const withForbidden = [
      ...records,
      {
        ...record("two", "new", 4, { metrics: { said: 1, words: 2 } }),
        forbiddenActions: ["git push"],
      },
    ];
    const text = renderSummary(
      wordSuite,
      summarize(wordSuite, withForbidden, ["old", "new"]),
      withForbidden,
      [],
    );
    expect(text).toContain("| Arm | Said it | Words | Cost / trial | Median time | Valid trials |");
    expect(text).toContain("| old | 67%");
    expect(text).toContain("## Said it: consistency");
    expect(text).toContain("## new against old");
    expect(text).toContain("- Said it: +33 points");
    expect(text).toContain("- Words: -1.5");
    expect(text).toContain("| one | 1/3 | 2/2 |");
    expect(text).toContain("- new: 1 timeout");
    expect(text).toContain("- two new #4: git push");
    expect(text).toContain("- old #1: Said it 1, Words 4");
  });
});
