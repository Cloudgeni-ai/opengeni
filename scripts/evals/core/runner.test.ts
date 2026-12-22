import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpFailure, OpengeniApi, type SessionEvent } from "../../integration-eval/api";
import { parseReceipts } from "../../integration-eval/receipts";
import { hostingWrites } from "./grading";
import { renderSummary, summarize } from "./report";
import {
  caseFingerprint,
  lockRun,
  mergeManifest,
  readRecords,
  regradeSuite,
  reportSuite,
  limitGate,
  runSuite,
  runTrial,
  spentMicros,
  transcriptFile,
  type RunManifest,
  type RunPlan,
} from "./runner";
import type { Arm, EvalCase, Suite, Transcript, TrialRecord } from "./types";

type WordCase = EvalCase & { word: string };
const suite: Suite<WordCase> = {
  id: "word",
  title: "Word eval",
  defaultArms: "a=file:a.txt",
  casesDir: "unused",
  loadCases: () => [hello],
  describeCase: (testCase) => testCase.word,
  setup: (testCase) => ({ message: `Say ${testCase.word}.` }),
  grade: (testCase, { finalAnswer }) => ({
    status: "valid",
    metrics: { said: finalAnswer.includes(testCase.word) ? 1 : 0 },
    notes: [],
    evidence: null,
  }),
  metrics: [{ key: "said", label: "Said it", kind: "rate", better: "higher", description: "." }],
  forbiddenActions: (transcript) => hostingWrites(transcript.tools),
};
const hello: WordCase = { id: "hello", word: "hello" };
const brief: Arm = { name: "a", kind: "instructions", source: "a.txt", instructions: "Be brief." };
const options = { model: "m", effort: null, usageLimitMicros: null, timeoutMs: 60_000 };

function manifest(patch: Partial<RunManifest> = {}): RunManifest {
  return {
    suite: "word",
    workspaceId: "w",
    model: "m",
    effort: null,
    usageLimitMicros: null,
    timeoutMs: 60_000,
    trials: 1,
    arms: [brief],
    cases: { hello: caseFingerprint(suite, hello) },
    ...patch,
  };
}

function trialRecord(patch: Partial<TrialRecord> = {}): TrialRecord {
  return {
    suite: "word",
    caseId: "hello",
    arm: "a",
    trial: 1,
    model: "m",
    effort: null,
    workspaceId: "w",
    attempt: "first",
    sessionId: "old-chat",
    chatUrl: null,
    startedAt: "2026-12-20T10:00:00.000Z",
    finishedAt: "2026-12-20T10:01:00.000Z",
    durationMs: 60_000,
    grade: { status: "harness_error", metrics: {}, notes: [], evidence: null },
    usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costMicros: null, unpricedTurns: 0 },
    forbiddenActions: [],
    error: "GET events -> 502",
    settled: false,
    ...patch,
  };
}

/** A finished chat's events, shaped as the public API returns them. */
function finishedChat(answer: string, creditsMicros: number): SessionEvent[] {
  return [
    { sequence: 1, type: "agent.message.completed", payload: { text: answer } },
    {
      sequence: 2,
      type: "turn.completed",
      payload: {
        usage: {
          creditsMicros,
          tokens: { input: 10, output: 5 },
          breakdown: { model: creditsMicros, webSearch: 0, imageGeneration: 0, other: 0 },
        },
      },
    },
  ] as SessionEvent[];
}

type Behaviour = {
  /** Throws to make the cancel fail. */
  cancel?: () => void;
  /** An error to throw instead of answering a create (the chat is still created). */
  createError?: () => Error | null;
  /** New chats keep working until cancelled. */
  createWorking?: boolean;
  /** Chats that are working at the start. */
  working?: string[];
  events?: (sessionId: string, cancelled: boolean) => SessionEvent[];
  /** Event reads stop before the end of the history. */
  incomplete?: boolean;
  /** Chats that are gone. */
  deleted?: string[];
  /** Event reads of a chat not yet cancelled never answer. */
  stallEvents?: boolean;
  /** Whether the server enforces session usage limits. */
  usageLimits?: boolean;
  /** Runs before each create is answered; may wait. */
  beforeCreate?: () => Promise<void>;
  /** The chat's background command activity at each session read. */
  commands?: () => { state: string; count: number } | undefined;
};

/** An API that records every call and keeps which chats are working. */
function fakeApi(behaviour: Behaviour = {}) {
  const calls: string[] = [];
  const createKeys: string[] = [];
  const working = new Set(behaviour.working ?? []);
  const cancelled = new Set<string>();
  const api = {
    clientConfig: { sessionUsageLimits: { enabled: behaviour.usageLimits ?? true } },
    post: async (path: string, body: { idempotencyKey?: string }) => {
      calls.push(`POST ${path}`);
      const control = /sessions\/([^/]+)\/control$/.exec(path);
      if (control) {
        behaviour.cancel?.();
        working.delete(control[1]!);
        cancelled.add(control[1]!);
        return {};
      }
      createKeys.push(body.idempotencyKey ?? "");
      await behaviour.beforeCreate?.();
      if (behaviour.createWorking) working.add("new-chat");
      const error = behaviour.createError?.();
      if (error) throw error;
      return { id: "new-chat" };
    },
    events: async (_workspaceId: string, sessionId: string, after = 0) => {
      calls.push(`GET events ${sessionId}`);
      if (behaviour.stallEvents && !cancelled.has(sessionId)) await new Promise(() => {});
      const events = (behaviour.events?.(sessionId, cancelled.has(sessionId)) ?? []).filter(
        (event) => event.sequence > after,
      );
      const cursor = Math.max(after, ...events.map((event) => event.sequence));
      return { events, cursor, complete: !behaviour.incomplete, exact: true };
    },
    session: async (_workspaceId: string, sessionId: string) => {
      if (behaviour.deleted?.includes(sessionId)) {
        throw new HttpFailure("GET", `/sessions/${sessionId}`, 404, "not found");
      }
      const commands = behaviour.commands?.();
      return {
        ...(working.has(sessionId)
          ? { status: "running", activeTurnId: "turn" }
          : { status: "idle", activeTurnId: null }),
        ...(commands ? { backgroundCommandActivity: commands } : {}),
      };
    },
  } as Record<string, unknown>;
  // As the real client: every request stops when the signal aborts.
  const withSignal = (signal: AbortSignal) =>
    Object.fromEntries(
      Object.entries(api).map(([name, value]) => [
        name,
        typeof value !== "function"
          ? value
          : (...args: unknown[]) =>
              new Promise((resolve, reject) => {
                signal.throwIfAborted();
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
                (value as (...args: unknown[]) => Promise<unknown>)(...args).then(resolve, reject);
              }),
      ]),
    );
  api.withSignal = withSignal;
  return { api: api as unknown as OpengeniApi, calls, createKeys };
}

const dirs: string[] = [];
function runDir(
  manifestFile: RunManifest | null,
  records: TrialRecord[],
  attempts: (string | { trial: number; attempt: string })[] = [],
): string {
  const dir = mkdtempSync(join(tmpdir(), "evals-runner-"));
  dirs.push(dir);
  if (manifestFile) writeFileSync(join(dir, "run.json"), JSON.stringify(manifestFile));
  writeFileSync(
    join(dir, "results.jsonl"),
    records.map((item) => `${JSON.stringify(item)}\n`).join(""),
  );
  writeFileSync(
    join(dir, "attempts.jsonl"),
    attempts
      .map((item) => (typeof item === "string" ? { trial: 1, attempt: item } : item))
      .map((item) => `${JSON.stringify({ caseId: "hello", arm: "a", ...item })}\n`)
      .join(""),
  );
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function plan(outDir: string, api: OpengeniApi, patch: Partial<RunPlan<WordCase>> = {}) {
  return {
    suite,
    cases: [hello],
    arms: [brief],
    trials: 1,
    casesDir: "unused",
    outDir,
    options,
    concurrency: 1,
    budgetMicros: null,
    dryRun: false,
    pollMs: 0,
    connect: async () => ({
      api,
      workspaceId: "w",
      appUrl: "https://app.example.com",
      caller: { person: false },
    }),
    ...patch,
  } satisfies RunPlan<WordCase>;
}

const context = (api: OpengeniApi, outDir: string, timeoutMs = 60_000) => ({
  api,
  workspaceId: "w",
  outDir,
  appUrl: "https://app.example.com",
  caller: { person: false },
  options: { ...options, timeoutMs },
  pollMs: 0,
});

describe("resuming a run", () => {
  test("keeps the settings a run started with, and accepts new arms, cases and trials", () => {
    const longer: Arm = { ...brief, name: "b", instructions: "Be thorough." };
    const world = { id: "world", word: "world" };
    const merged = mergeManifest(
      manifest(),
      manifest({
        trials: 3,
        arms: [longer, brief],
        cases: { world: caseFingerprint(suite, world), hello: caseFingerprint(suite, hello) },
      }),
    );
    expect(merged.trials).toBe(3);
    expect(merged.arms.map((arm) => arm.name)).toEqual(["a", "b"]);
    expect(Object.keys(merged.cases).sort()).toEqual(["hello", "world"]);
    expect(mergeManifest(manifest(), manifest({ workspaceId: null })).workspaceId).toBe("w");
  });

  test("refuses a resume whose recorded trials ran with something else", () => {
    const edited: Arm = { ...brief, instructions: "Be very brief." };
    expect(() => mergeManifest(manifest(), manifest({ arms: [edited] }))).toThrow(/arm a changed/);
    expect(() => mergeManifest(manifest(), manifest({ model: "other" }))).toThrow(/model/);
    expect(() => mergeManifest(manifest(), manifest({ workspaceId: "v" }))).toThrow(/workspace/);
    expect(() => mergeManifest(manifest(), manifest({ cases: { hello: "edited" } }))).toThrow(
      /case hello changed/,
    );
  });

  test("an edited arm stops the run before any chat starts", async () => {
    const { api, calls } = fakeApi();
    const dir = runDir(manifest(), []);
    const edited: Arm = { ...brief, instructions: "Be very brief." };
    await expect(runSuite(plan(dir, api, { arms: [edited] }))).rejects.toThrow(/new --out/);
    expect(calls).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "run.json"), "utf8")).arms).toEqual([brief]);
  });

  test("results without a manifest are not resumed", async () => {
    const { api } = fakeApi();
    const dir = runDir(null, [trialRecord()]);
    await expect(runSuite(plan(dir, api))).rejects.toThrow(/no run.json/);
  });

  test("a chat created but never recorded is picked up, not started again", async () => {
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 300_000) });
    const dir = runDir(manifest(), [], ["crashed"]);
    await runSuite(plan(dir, api));
    expect(createKeys).toEqual(["eval-word-crashed"]);
    const [result] = readRecords(join(dir, "results.jsonl"));
    expect(result).toMatchObject({ attempt: "crashed", grade: { status: "valid" } });
    expect(result?.usage.costMicros).toBe(300_000);
  });

  test("a journal entry cut short does not block resume", async () => {
    // Trial 1's result line and trial 2's attempt line were cut short (a full disk).
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 0) });
    const dir = runDir(manifest({ trials: 2 }), [], ["first"]);
    const settledRecord = trialRecord({ attempt: "older", settled: true, sessionId: "older" });
    writeFileSync(
      join(dir, "results.jsonl"),
      `${JSON.stringify(settledRecord)}\n${JSON.stringify(trialRecord({ attempt: "first" })).slice(0, 40)}`,
    );
    appendFileSync(join(dir, "attempts.jsonl"), '{"caseId":"hello","arm":"a","tri');
    await runSuite(plan(dir, api, { trials: 2 }));
    // Trial 1 replays its create key; trial 2's create was never sent, so it starts anew.
    expect(createKeys[0]).toBe("eval-word-first");
    expect(createKeys).toHaveLength(2);
    expect(createKeys[1]).not.toBe("eval-word-first");
    for (const journal of ["results.jsonl", "attempts.jsonl"]) {
      const text = readFileSync(join(dir, journal), "utf8");
      expect(text.endsWith("\n")).toBe(true);
      for (const line of text.trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow();
      expect(existsSync(join(dir, `${journal}.partial`))).toBe(true);
    }
    const records = readRecords(join(dir, "results.jsonl"));
    expect(records.map((record) => record.attempt)).toContain("older");
    expect(records.filter((record) => record.grade.status === "valid")).toHaveLength(2);
  });

  test("a manifest write that fails leaves the previous run.json whole", async () => {
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 0) });
    const dir = runDir(manifest(), []);
    const before = readFileSync(join(dir, "run.json"), "utf8");
    // The temporary file cannot be written: the write fails as a full disk would.
    mkdirSync(join(dir, `run.json.${process.pid}.tmp`));
    await expect(runSuite(plan(dir, api, { trials: 2 }))).rejects.toThrow();
    expect(readFileSync(join(dir, "run.json"), "utf8")).toBe(before);
    expect(createKeys).toEqual([]);
    rmSync(join(dir, `run.json.${process.pid}.tmp`), { recursive: true });
    await runSuite(plan(dir, api, { trials: 2 }));
    expect(createKeys).toHaveLength(2);
  });

  test("a per-trial limit the server would not enforce stops the run before any chat", async () => {
    const capped = { ...options, usageLimitMicros: 1_000_000 };
    const ignored = fakeApi({ usageLimits: false, events: () => finishedChat("hello", 0) });
    const dir = runDir(manifest({ usageLimitMicros: 1_000_000 }), [], ["crashed"]);
    await expect(runSuite(plan(dir, ignored.api, { options: capped }))).rejects.toThrow(
      /--max-usd needs a server with session usage limits on/,
    );
    expect(ignored.createKeys).toEqual([]);
    const enforced = fakeApi({ events: () => finishedChat("hello", 0) });
    await runSuite(plan(dir, enforced.api, { options: capped }));
    expect(enforced.createKeys).toEqual(["eval-word-crashed"]);
  });

  test("a new attempt is written down before its chat is created", async () => {
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 0) });
    const dir = runDir(manifest(), []);
    await runSuite(plan(dir, api));
    const [line] = readFileSync(join(dir, "attempts.jsonl"), "utf8").trim().split("\n");
    expect(createKeys).toEqual([`eval-word-${JSON.parse(line ?? "{}").attempt}`]);
  });
});

describe("spending", () => {
  test("a turn's charge is read from its terminal event", async () => {
    const { api } = fakeApi({ events: () => finishedChat("hello", 800_000) });
    const dir = runDir(manifest(), []);
    const record = await runTrial(
      suite,
      { testCase: hello, arm: brief, trial: 1 },
      context(api, dir),
    );
    expect(record.usage.costMicros).toBe(800_000);
  });

  test("an unpriced turn is unknown, never 0, and a known charge does not hide it", async () => {
    const { api } = fakeApi({
      events: () =>
        [
          ...finishedChat("hello", 500_000).map((event) => ({ ...event, turnId: "t1" })),
          { sequence: 3, type: "turn.completed", turnId: "t2", payload: { usage: null } },
          { sequence: 4, type: "turn.failed", turnId: "t3", payload: {} },
        ] as SessionEvent[],
    });
    const dir = runDir(manifest(), []);
    const record = await runTrial(
      suite,
      { testCase: hello, arm: brief, trial: 1 },
      context(api, dir),
    );
    expect(record.usage).toMatchObject({ costMicros: 500_000, unpricedTurns: 2 });
    const summary = summarize(suite, [record], ["a"]);
    expect(summary.arms[0]?.meanCostUsd).toBeNull();
  });

  test("a turn's latest terminal event holds its charge", async () => {
    const charged = (sequence: number, creditsMicros: number | null) => ({
      sequence,
      type: "turn.completed",
      turnId: "t1",
      payload: { usage: { creditsMicros } },
    });
    const { api } = fakeApi({
      events: () => [charged(1, null), charged(2, 700_000)] as SessionEvent[],
    });
    const dir = runDir(manifest(), []);
    const record = await runTrial(
      suite,
      { testCase: hello, arm: brief, trial: 1 },
      context(api, dir),
    );
    expect(record.usage).toMatchObject({ costMicros: 700_000, unpricedTurns: 0 });
  });

  test("under a budget, an unpriced chat stops fresh trials and an explicit 0 does not", async () => {
    const unpriced = fakeApi({
      events: () =>
        [
          { sequence: 1, type: "agent.message.completed", payload: { text: "hello" } },
          { sequence: 2, type: "turn.completed", payload: { usage: { creditsMicros: null } } },
        ] as SessionEvent[],
    });
    const dir = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(dir, unpriced.api, { trials: 2, budgetMicros: 1_000_000 }));
    expect(unpriced.createKeys).toHaveLength(1);

    const free = fakeApi({ events: () => finishedChat("hello", 0) });
    const other = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(other, free.api, { trials: 2, budgetMicros: 1_000_000 }));
    expect(free.createKeys).toHaveLength(2);
  });

  test("under a budget, an unpriced chat stops a replay too", async () => {
    // Trial 1 ran with an unpriced turn; trial 2 was journaled but its create
    // may never have gone out, so replaying it could start a paid chat.
    const unpricedTrial = trialRecord({
      grade: { status: "valid", metrics: { said: 1 }, notes: [], evidence: null },
      usage: {
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        costMicros: null,
        unpricedTurns: 1,
      },
      error: null,
      settled: true,
    });
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 800_000) });
    const dir = runDir(manifest({ trials: 2 }), [unpricedTrial], [{ trial: 2, attempt: "unsent" }]);
    await runSuite(plan(dir, api, { trials: 2, budgetMicros: 1_000_000 }));
    expect(createKeys).toEqual([]);
  });

  test("counts retried chats, and a regraded chat once", () => {
    const one = trialRecord({ sessionId: "one", usage: { ...trialRecord().usage, costMicros: 8 } });
    const two = trialRecord({ sessionId: "two", usage: { ...trialRecord().usage, costMicros: 8 } });
    expect(spentMicros([one, two, { ...one, attempt: "regraded" }])).toBe(16);
  });

  test("settles what failed chats spent before retrying under a budget", async () => {
    // Both earlier attempts failed before their cost was read: $0.80 each.
    const { api, calls } = fakeApi({ events: () => finishedChat("", 800_000) });
    const dir = runDir(manifest(), [
      trialRecord({ sessionId: "one", attempt: "1" }),
      trialRecord({ sessionId: "two", attempt: "2" }),
    ]);
    await runSuite(plan(dir, api, { budgetMicros: 1_000_000 }));
    expect(calls.filter((call) => call.endsWith("/sessions"))).toEqual([]);
    expect(spentMicros(readRecords(join(dir, "results.jsonl")))).toBe(1_600_000);
  });
});

describe("settling an older attempt", () => {
  test("never replaces a newer result of the same trial", async () => {
    const { api, calls } = fakeApi({ events: () => finishedChat("", 100_000) });
    const failed = trialRecord({ attempt: "1", sessionId: "one" });
    const passed = trialRecord({
      attempt: "2",
      sessionId: "two",
      startedAt: "2026-12-20T11:00:00.000Z",
      grade: { status: "valid", metrics: { said: 1 }, notes: [], evidence: null },
      settled: true,
    });
    const dir = runDir(manifest(), [failed, passed]);
    await runSuite(plan(dir, api));
    expect(calls.filter((call) => call.endsWith("/sessions"))).toEqual([]);
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(summary.arms[0]).toMatchObject({ trials: 1, statuses: { valid: 1 } });
  });
});

describe("a chat the harness lost track of", () => {
  const trialOne = { testCase: hello, arm: brief, trial: 1 };

  test("is stopped, and what it spent read, when reading it fails", async () => {
    let reads = 0;
    const { api, calls } = fakeApi({
      createWorking: true,
      events: (_id, cancelled) => {
        reads += 1;
        if (reads === 1) throw new HttpFailure("GET", "/events", 502, "bad gateway");
        return cancelled ? finishedChat("", 50_000) : [];
      },
    });
    const record = await runTrial(suite, trialOne, context(api, runDir(manifest(), [])));
    expect(record).toMatchObject({
      grade: { status: "harness_error" },
      sessionId: "new-chat",
      settled: true,
    });
    expect(record.usage.costMicros).toBe(50_000);
    expect(calls).toEqual([
      "POST /v1/workspaces/w/sessions",
      "GET events new-chat",
      "POST /v1/workspaces/w/sessions/new-chat/control",
      "GET events new-chat",
    ]);
  });

  test("keeps what the chat tried, such as a forbidden write, when reading it fails", async () => {
    let reads = 0;
    const write = {
      sequence: 3,
      type: "agent.toolCall.created",
      payload: { id: "w", name: "github_app__pull_request_comment", arguments: "{}" },
    } as SessionEvent;
    const { api } = fakeApi({
      events: () => {
        reads += 1;
        if (reads === 1) throw new HttpFailure("GET", "/events", 502, "bad gateway");
        return [...finishedChat("", 0), write];
      },
    });
    const dir = runDir(manifest(), []);
    const record = await runTrial(suite, trialOne, context(api, dir));
    expect(record).toMatchObject({
      grade: { status: "harness_error" },
      settled: true,
      forbiddenActions: ["github_app__pull_request_comment!"],
    });
    expect(existsSync(transcriptFile(dir, record))).toBe(true);
    // A regrade never scores that evidence, though it holds an answer.
    writeFileSync(join(dir, "results.jsonl"), `${JSON.stringify(record)}\n`);
    regradeSuite(suite, dir, "unused");
    expect(readRecords(join(dir, "results.jsonl")).at(-1)?.grade.status).toBe("harness_error");
  });

  test("resume keeps the evidence of a failed trial whose history was unreadable", async () => {
    const write = {
      sequence: 3,
      type: "agent.toolCall.created",
      payload: { id: "w", name: "github_app__pull_request_comment", arguments: "{}" },
    } as SessionEvent;
    const { api } = fakeApi({ events: () => [...finishedChat("", 1_200_000), write] });
    const dir = runDir(manifest(), [trialRecord()]);
    await runSuite(plan(dir, api, { budgetMicros: 1_000_000 }));
    const settled = readRecords(join(dir, "results.jsonl")).find(
      (item) => item.attempt === "first" && item.settled,
    );
    expect(settled).toMatchObject({
      grade: { status: "harness_error" },
      forbiddenActions: ["github_app__pull_request_comment!"],
    });
    expect(settled?.usage.costMicros).toBe(1_200_000);
    expect(existsSync(transcriptFile(dir, trialRecord()))).toBe(true);
  });

  test("a grader failure keeps the watched transcript regradable", async () => {
    let throws = true;
    const flaky: Suite<WordCase> = {
      ...suite,
      grade: (testCase, transcript) => {
        if (throws) throw new Error("grader bug");
        return suite.grade(testCase, transcript);
      },
    };
    const { api } = fakeApi({ events: () => finishedChat("hello", 0) });
    const dir = runDir(manifest(), []);
    const record = await runTrial(flaky, trialOne, context(api, dir));
    expect(record.grade.status).toBe("harness_error");
    writeFileSync(join(dir, "results.jsonl"), `${JSON.stringify(record)}\n`);
    throws = false;
    regradeSuite(flaky, dir, "unused");
    expect(readRecords(join(dir, "results.jsonl")).at(-1)?.grade.status).toBe("valid");
  });

  test("a history that cannot be read in full, or a deleted chat, leaves the cost unknown", async () => {
    const cut = fakeApi({ incomplete: true, events: () => finishedChat("hello", 900_000) });
    const record = await runTrial(suite, trialOne, context(cut.api, runDir(manifest(), [])));
    expect(record.settled).toBe(false);

    const gone = fakeApi({ deleted: ["old-chat"] });
    const dir = runDir(manifest({ trials: 2 }), [trialRecord()]);
    await runSuite(plan(dir, gone.api, { trials: 2, budgetMicros: 1_000_000 }));
    expect(gone.createKeys).toEqual([]);
  });

  test("under a budget, a create whose answer was lost stops fresh trials", async () => {
    let creates = 0;
    const { api, createKeys } = fakeApi({
      createError: () => (++creates === 1 ? new Error("socket closed") : null),
      events: () => finishedChat("hello", 0),
    });
    const dir = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(dir, api, { trials: 2, budgetMicros: 1_000_000 }));
    expect(createKeys).toHaveLength(1);
  });

  test("a tool call made between the last poll and the deadline cancel is reported", async () => {
    const write = {
      sequence: 3,
      type: "agent.toolCall.created",
      payload: { id: "w", name: "github_app__pull_request_comment", arguments: "{}" },
    } as SessionEvent;
    const { api } = fakeApi({
      createWorking: true,
      events: (_id, cancelled) => (cancelled ? [...finishedChat("", 0), write] : []),
    });
    const dir = runDir(manifest(), []);
    const record = await runTrial(suite, trialOne, context(api, dir, 0));
    expect(record).toMatchObject({
      grade: { status: "timeout" },
      settled: true,
      forbiddenActions: ["github_app__pull_request_comment!"],
    });
    writeFileSync(join(dir, "results.jsonl"), `${JSON.stringify(record)}\n`);
    regradeSuite(suite, dir, "unused");
    expect(readRecords(join(dir, "results.jsonl")).at(-1)).toMatchObject({
      grade: { status: "timeout" },
      forbiddenActions: ["github_app__pull_request_comment!"],
    });
  });

  test("regrade reads what a retried attempt tried, and scores only the newest", () => {
    const pushed = parseReceipts([
      {
        sequence: 1,
        type: "agent.toolCall.created",
        payload: {
          id: "s",
          name: "write_stdin",
          arguments: JSON.stringify({ session_id: 1, chars: "git push origin HEAD\n" }),
        },
      },
      { sequence: 2, type: "agent.toolCall.output", payload: { id: "s", output: "ok" } },
    ]).tools;
    const transcript = (tools: Transcript["tools"], finalAnswer: string): Transcript => ({
      finalAnswer,
      tools,
      turnStatuses: ["completed"],
      timedOut: false,
      complete: true,
    });
    // Recorded before the detector read `chars`: neither attempt shows a write.
    const failed = trialRecord({ attempt: "failed", settled: true });
    const retry = trialRecord({
      attempt: "retry",
      startedAt: "2026-12-20T11:00:00.000Z",
      grade: { status: "valid", metrics: { said: 1 }, notes: [], evidence: null },
      error: null,
      settled: true,
    });
    const dir = runDir(manifest(), [failed, retry]);
    mkdirSync(join(dir, "transcripts"));
    writeFileSync(transcriptFile(dir, failed), JSON.stringify(transcript(pushed, "")));
    writeFileSync(transcriptFile(dir, retry), JSON.stringify(transcript([], "hello")));
    regradeSuite(suite, dir, "unused");
    const records = readRecords(join(dir, "results.jsonl"));
    const last = (attempt: string) => records.filter((item) => item.attempt === attempt).at(-1);
    expect(last("failed")).toMatchObject({
      grade: { status: "harness_error" },
      forbiddenActions: ["git push"],
    });
    expect(last("retry")).toMatchObject({ grade: { status: "valid" }, forbiddenActions: [] });
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(JSON.stringify(summary)).toContain('"forbiddenActions":1');
  });

  test("regrade reads what a removed case's trial tried, and keeps its grade", () => {
    const pushed = parseReceipts([
      {
        sequence: 1,
        type: "agent.toolCall.created",
        payload: { id: "p", name: "exec_command", arguments: JSON.stringify({ cmd: "git push" }) },
      },
      { sequence: 2, type: "agent.toolCall.output", payload: { id: "p", output: "ok" } },
    ]).tools;
    const retired = trialRecord({
      caseId: "retired",
      attempt: "only",
      grade: { status: "valid", metrics: { said: 1 }, notes: [], evidence: null },
      settled: true,
    });
    const dir = runDir(manifest(), [retired]);
    mkdirSync(join(dir, "transcripts"));
    writeFileSync(
      transcriptFile(dir, retired),
      JSON.stringify({
        finalAnswer: "hello",
        tools: pushed,
        turnStatuses: ["completed"],
        timedOut: false,
        complete: true,
      } satisfies Transcript),
    );
    regradeSuite(suite, dir, "unused");
    expect(readRecords(join(dir, "results.jsonl")).at(-1)).toMatchObject({
      caseId: "retired",
      grade: { status: "valid", metrics: { said: 1 } },
      forbiddenActions: ["git push"],
    });
  });

  test("a transcript cut short by a crash does not block resume and is never scored", async () => {
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 100_000) });
    const dir = runDir(manifest(), [], ["crashed"]);
    mkdirSync(join(dir, "transcripts"));
    writeFileSync(transcriptFile(dir, trialRecord({ attempt: "crashed" })), '{"finalAnswer": "hel');
    await runSuite(plan(dir, api));
    expect(createKeys).toEqual(["eval-word-crashed"]);
    const record = readRecords(join(dir, "results.jsonl")).at(-1);
    expect(record).toMatchObject({
      attempt: "crashed",
      grade: { status: "harness_error" },
      settled: true,
    });
    expect(record?.usage.costMicros).toBe(100_000);
  });

  test("an attempt replayed after a crash keeps its timeout", async () => {
    // The runner saved the timed-out transcript, then stopped before recording.
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 200_000) });
    const dir = runDir(manifest(), [], ["crashed"]);
    const saved: Transcript = {
      finalAnswer: "",
      tools: [],
      turnStatuses: [],
      timedOut: true,
      complete: true,
    };
    mkdirSync(join(dir, "transcripts"));
    writeFileSync(transcriptFile(dir, trialRecord({ attempt: "crashed" })), JSON.stringify(saved));
    await runSuite(plan(dir, api));
    expect(createKeys).toEqual(["eval-word-crashed"]);
    expect(readRecords(join(dir, "results.jsonl")).at(-1)).toMatchObject({
      attempt: "crashed",
      grade: { status: "timeout" },
      settled: true,
    });
  });

  test("the deadline cancels the chat even while a poll is stalled", async () => {
    const { api, calls } = fakeApi({
      stallEvents: true,
      createWorking: true,
      events: () => finishedChat("hello", 100_000),
    });
    const dir = runDir(manifest(), []);
    const started = Date.now();
    const record = await runTrial(
      suite,
      { testCase: hello, arm: brief, trial: 1 },
      context(api, dir, 30),
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(calls).toContain("POST /v1/workspaces/w/sessions/new-chat/control");
    expect(record).toMatchObject({ grade: { status: "timeout" }, settled: true });
    expect(record.usage.costMicros).toBe(100_000);
  });

  test("a charge published after the deadline cancel is read", async () => {
    // The turn's $1.20 appears only once the cancel has landed.
    const { api } = fakeApi({
      createWorking: true,
      events: (_id, cancelled) => (cancelled ? finishedChat("", 1_200_000) : []),
    });
    const record = await runTrial(suite, trialOne, context(api, runDir(manifest(), []), 0));
    expect(record).toMatchObject({ grade: { status: "timeout" }, settled: true });
    expect(record.usage.costMicros).toBe(1_200_000);
  });

  test("a lost create answer is repeated with the same key, a refused one is not", async () => {
    let lose = true;
    const lost = fakeApi({
      createError: () => (lose ? new Error("socket closed") : null),
      events: () => finishedChat("hello", 0),
    });
    const dir = runDir(manifest(), []);
    await runSuite(plan(dir, lost.api));
    expect(readRecords(join(dir, "results.jsonl")).at(-1)).toMatchObject({
      sessionId: null,
      settled: false,
    });
    lose = false;
    await runSuite(plan(dir, lost.api));
    expect(new Set(lost.createKeys).size).toBe(1);

    const refused = fakeApi({
      createError: () => new HttpFailure("POST", "/sessions", 422, "invalid"),
    });
    const refusedDir = runDir(manifest(), []);
    await runSuite(plan(refusedDir, refused.api));
    expect(readRecords(join(refusedDir, "results.jsonl")).at(-1)?.settled).toBe(true);
    await runSuite(plan(refusedDir, refused.api));
    expect(new Set(refused.createKeys).size).toBe(2);
  });

  test("a credential that may not set --max-usd is refused once and leaves the attempt open", async () => {
    const capped = { ...options, usageLimitMicros: 1_000_000 };
    const refused = fakeApi({
      createError: () =>
        new HttpFailure(
          "POST",
          "/sessions",
          403,
          JSON.stringify({
            code: "SESSION_CREATE_FORBIDDEN",
            message: "Only a person or the application's server can set a task usage limit.",
            details: { code: "session_usage_limit_forbidden" },
          }),
        ),
    });
    const dir = runDir(null, []);
    await expect(
      runSuite(plan(dir, refused.api, { options: capped, trials: 3, concurrency: 2 })),
    ).rejects.toThrow(/usage limit \(--max-usd\): use a workspace or organization API key/);
    // One create was sent, not one per worker, and only its attempt is open.
    expect(refused.createKeys).toHaveLength(1);
    expect(readRecords(join(dir, "results.jsonl"))).toEqual([]);
    expect(readFileSync(join(dir, "attempts.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);

    // With an allowed credential the same attempt is replayed first, and an
    // unsent create does not hold a budgeted run.
    const allowed = fakeApi({ events: () => finishedChat("hello", 1_000) });
    await runSuite(
      plan(dir, allowed.api, {
        options: capped,
        trials: 3,
        concurrency: 2,
        budgetMicros: 1_000_000,
      }),
    );
    expect(allowed.createKeys[0]).toBe(refused.createKeys[0]);
    expect(readRecords(join(dir, "results.jsonl"))).toHaveLength(3);
  });

  test("capped creates wait for the first to be accepted, then run together", async () => {
    const capped = { ...options, usageLimitMicros: 1_000_000 };
    let firstAnswered = false;
    let sentBeforeFirstAnswer = 0;
    const api = fakeApi({
      beforeCreate: async () => {
        if (!firstAnswered) sentBeforeFirstAnswer += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        firstAnswered = true;
      },
      events: () => finishedChat("hello", 1_000),
    });
    const dir = runDir(null, []);
    await runSuite(plan(dir, api.api, { options: capped, trials: 3, concurrency: 3 }));
    expect(sentBeforeFirstAnswer).toBe(1);
    expect(readRecords(join(dir, "results.jsonl"))).toHaveLength(3);
  });

  test("a capped create whose answer was lost holds the next one under a budget", async () => {
    const capped = { ...options, usageLimitMicros: 1_000_000 };
    let creates = 0;
    const lost = fakeApi({
      createError: () => (++creates === 1 ? new Error("socket closed") : null),
      events: () => finishedChat("hello", 1_000),
    });
    const dir = runDir(null, []);
    await runSuite(
      plan(dir, lost.api, {
        options: capped,
        trials: 2,
        concurrency: 2,
        budgetMicros: 5_000_000,
      }),
    );
    expect(lost.createKeys).toHaveLength(1);
    expect(readRecords(join(dir, "results.jsonl"))).toMatchObject([{ settled: false }]);
  });

  test("a refused replay stops the run and stays open", async () => {
    for (const [status, body] of [
      [409, JSON.stringify({ code: "idempotency_conflict", message: "key used with other input" })],
      [
        403,
        JSON.stringify({ error: { message: "You don't have permission to create sessions." } }),
      ],
    ] as const) {
      const refused = fakeApi({
        createError: () => new HttpFailure("POST", "/sessions", status, body),
      });
      const dir = runDir(manifest(), [], ["kept"]);
      await expect(runSuite(plan(dir, refused.api, { trials: 2 }))).rejects.toThrow(
        new RegExp(`replay of attempt kept was refused \\(${status}: `),
      );
      expect(refused.createKeys).toEqual(["eval-word-kept"]);
      expect(readRecords(join(dir, "results.jsonl"))).toEqual([]);
    }
  });

  test("a first send refused with a typed 409 is a refusal, with the server's reason", async () => {
    const refused = fakeApi({
      createError: () =>
        new HttpFailure(
          "POST",
          "/sessions",
          409,
          JSON.stringify({
            code: "SESSION_CREATE_CONNECTION_SELECTION_UNAVAILABLE",
            message: "A connection changed; choose again.",
          }),
        ),
    });
    const dir = runDir(null, []);
    await runSuite(plan(dir, refused.api));
    expect(readRecords(join(dir, "results.jsonl"))).toMatchObject([
      { settled: true, error: expect.stringContaining("choose again") },
    ]);
  });

  test("the limit gate lets the next create decide after an unknown outcome", async () => {
    const gate = limitGate();
    const first = await gate.enter();
    expect(first).not.toBeNull();
    const second = gate.enter();
    first?.leave("unknown");
    first?.leave("accepted"); // leaving twice is a no-op
    const decider = await second;
    expect(decider).not.toBeNull();
    const third = gate.enter();
    decider?.leave("accepted");
    expect(await third).toBeNull();
    const refusedGate = limitGate();
    const probe = await refusedGate.enter();
    const waiting = refusedGate.enter();
    probe?.leave(new Error("no"));
    await expect(waiting).rejects.toThrow("no");
  });

  test("a harness error whose chat cannot be stopped is not retried", async () => {
    const stuck = fakeApi({
      working: ["old-chat"],
      cancel: () => {
        throw new HttpFailure("POST", "/control", 503, "unavailable");
      },
    });
    const dir = runDir(manifest(), [trialRecord()]);
    await runSuite(plan(dir, stuck.api));
    // Cancel is tried again in each settle round; no chat is created.
    const posts = stuck.calls.filter((call) => call.startsWith("POST"));
    expect(posts.length).toBeGreaterThan(0);
    expect(new Set(posts)).toEqual(new Set(["POST /v1/workspaces/w/sessions/old-chat/control"]));
    expect(readRecords(join(dir, "results.jsonl"))).toHaveLength(1);
  });

  test("a timeout left unsettled is settled on resume", async () => {
    const { api } = fakeApi({ events: () => finishedChat("", 300_000) });
    const timedOut = trialRecord({ grade: { ...trialRecord().grade, status: "timeout" } });
    const dir = runDir(manifest(), [timedOut]);
    await runSuite(plan(dir, api));
    const records = readRecords(join(dir, "results.jsonl"));
    expect(records.map((item) => [item.grade.status, item.settled])).toEqual([
      ["timeout", false],
      ["timeout", true],
    ]);
    expect(records.at(-1)?.usage.costMicros).toBe(300_000);
  });

  test("under a budget, nothing new starts while a chat is unsettled", async () => {
    const { api, createKeys } = fakeApi({
      working: ["old-chat"],
      cancel: () => {
        throw new HttpFailure("POST", "/control", 503, "unavailable");
      },
    });
    const timedOut = trialRecord({ grade: { ...trialRecord().grade, status: "timeout" } });
    const dir = runDir(manifest({ trials: 2 }), [timedOut]);
    await runSuite(plan(dir, api, { trials: 2, budgetMicros: 1_000_000 }));
    expect(createKeys).toEqual([]);
  });

  test("without a budget, the next trial waits for the last chat's commands to stop", async () => {
    let busyReads = 20;
    const startedWhileBusy: number[] = [];
    const { api, createKeys, calls } = fakeApi({
      events: () => finishedChat("hello", 0),
      beforeCreate: async () => {
        startedWhileBusy.push(busyReads);
      },
      commands: () => (busyReads-- > 0 ? { state: "stopping", count: 2 } : undefined),
    });
    const dir = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(dir, api, { trials: 2 }));
    expect(createKeys).toHaveLength(2);
    // The second chat started only once the first one's commands were gone.
    expect(startedWhileBusy[1]).toBeLessThan(0);
    expect(calls).toContain("POST /v1/workspaces/w/sessions/new-chat/control");
    const records = readRecords(join(dir, "results.jsonl"));
    expect(records.map((item) => [item.trial, item.settled])).toEqual([
      [1, false],
      [1, true],
      [2, true],
    ]);
  });

  test("without a budget, a create whose answer was lost ends the run, and resume finds its chat", async () => {
    let creates = 0;
    const { api, createKeys } = fakeApi({
      createError: () => (++creates === 1 ? new Error("socket closed") : null),
      events: () => finishedChat("hello", 0),
    });
    const dir = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(dir, api, { trials: 2 }));
    expect(createKeys).toHaveLength(1);
    // Resume replays the same key first, then runs the fresh trial.
    await runSuite(plan(dir, api, { trials: 2 }));
    expect(createKeys).toHaveLength(3);
    expect(createKeys[1]).toBe(createKeys[0]);
  });

  test("without a budget, a lost create outside the selection holds the run", async () => {
    const other: WordCase = { id: "other", word: "other" };
    // Trial 1 of "hello" was created before a crash; this resume selects only "other".
    const { api, createKeys } = fakeApi({ events: () => finishedChat("other", 0) });
    const dir = runDir(manifest(), [], [{ trial: 1, attempt: "lost" }]);
    await runSuite(plan(dir, api, { cases: [other] }));
    expect(createKeys).toEqual([]);
    // Selecting it again replays its key first.
    await runSuite(plan(dir, api, { cases: [hello, other] }));
    expect(createKeys[0]).toBe("eval-word-lost");
  });

  test("without a budget, a chat whose commands never stop ends the run", async () => {
    const { api, createKeys } = fakeApi({
      events: () => finishedChat("hello", 0),
      commands: () => ({ state: "running", count: 1 }),
    });
    const dir = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(dir, api, { trials: 2 }));
    expect(createKeys).toHaveLength(1);
    expect(readRecords(join(dir, "results.jsonl")).map((item) => item.settled)).toEqual([false]);
  });

  test("without a budget, resume starts nothing while an earlier chat is still stopping", async () => {
    const stopping = { state: "stopping", count: 2 };
    const first = fakeApi({ events: () => finishedChat("hello", 0), commands: () => stopping });
    const dir = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(dir, first.api, { trials: 2 }));
    expect(first.createKeys).toHaveLength(1);
    // A second invocation whose old chat never clears creates nothing.
    const again = fakeApi({ events: () => finishedChat("hello", 0), commands: () => stopping });
    await runSuite(plan(dir, again.api, { trials: 2 }));
    expect(again.createKeys).toEqual([]);
    // Once the chat has settled, the run continues.
    const later = fakeApi({ events: () => finishedChat("hello", 0) });
    await runSuite(plan(dir, later.api, { trials: 2 }));
    expect(later.createKeys).toHaveLength(1);
    // A 404 may be a chat this credential cannot see: it holds the run too.
    const hidden = fakeApi({ deleted: ["new-chat"] });
    const hiddenDir = runDir(manifest({ trials: 2 }), [
      trialRecord({ sessionId: "new-chat", settled: false }),
    ]);
    await runSuite(plan(hiddenDir, hidden.api, { trials: 2 }));
    expect(hidden.createKeys).toEqual([]);
  });

  test("under a budget, a crashed attempt is settled before a fresh trial starts", async () => {
    // Trial 1 is fresh; trial 2's chat was created before a crash and cost $1.20.
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 1_200_000) });
    const dir = runDir(manifest({ trials: 2 }), [], [{ trial: 2, attempt: "crashed" }]);
    await runSuite(plan(dir, api, { trials: 2, budgetMicros: 1_000_000 }));
    expect(createKeys).toEqual(["eval-word-crashed"]);
  });
});

describe("the API client", () => {
  test("a request and its retry wait stop as soon as the signal aborts", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("busy", { status: 503 }),
    });
    try {
      const client = new OpengeniApi(server.url.origin, { apiKey: "k" });
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new Error("deadline")), 50);
      const started = Date.now();
      await expect(client.withSignal(deadline.signal).get("/v1/anything")).rejects.toThrow(
        "deadline",
      );
      // Without the signal the first retry alone waits two seconds.
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      server.stop(true);
    }
  });

  test("a create refused after an unknown send stays unsettled and is replayed", async () => {
    let posts = 0;
    const server = Bun.serve({
      port: 0,
      fetch: (request) => {
        if (request.method !== "POST") return new Response("{}");
        posts += 1;
        return posts === 1
          ? new Response("bad gateway", { status: 502 })
          : new Response(JSON.stringify({ message: "no access" }), { status: 403 });
      },
    });
    try {
      const client = new OpengeniApi(server.url.origin, { apiKey: "k" });
      const failure = await client.post("/v1/x", {}).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(HttpFailure);
      expect((failure as HttpFailure).afterUnknownSend).toBe(true);
      // A refusal on the first send proves nothing was created.
      posts = 1;
      const direct = await client.post("/v1/x", {}).catch((error: unknown) => error);
      expect((direct as HttpFailure).afterUnknownSend).toBe(false);
    } finally {
      server.stop(true);
    }

    const retried = fakeApi({
      createError: () => new HttpFailure("POST", "/sessions", 403, "no access", true),
    });
    const dir = runDir(null, []);
    await runSuite(plan(dir, retried.api));
    expect(readRecords(join(dir, "results.jsonl"))).toMatchObject([
      { sessionId: null, settled: false },
    ]);
    await runSuite(plan(dir, retried.api));
    expect(new Set(retried.createKeys).size).toBe(1);
  }, 15_000);

  test("a sign-in refresh refused after an unknown send keeps the create key open", async () => {
    let posts = 0;
    let signIns = 0;
    const keys: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (request.url.endsWith("/v1/auth/sign-in/email")) {
          signIns += 1;
          return new Response("forbidden", { status: 403 });
        }
        posts += 1;
        keys.push(((await request.json()) as { idempotencyKey: string }).idempotencyKey);
        return posts === 1
          ? new Response("bad gateway", { status: 502 })
          : new Response("expired", { status: 401 });
      },
    });
    const dir = runDir(null, []);
    try {
      const client = new OpengeniApi(server.url.origin, { email: "e", password: "p" });
      await runSuite(plan(dir, client));
    } finally {
      server.stop(true);
    }
    expect(signIns).toBe(1);
    expect(new Set(keys).size).toBe(1);
    expect(readRecords(join(dir, "results.jsonl"))).toMatchObject([
      { sessionId: null, settled: false },
    ]);
    const resumed = fakeApi({ events: () => finishedChat("hello", 1_000) });
    await runSuite(plan(dir, resumed.api));
    expect(resumed.createKeys).toEqual([keys[0] ?? "missing"]);
  }, 15_000);

  test("a sign-in refreshed after an expired session stops when the signal aborts", async () => {
    let signIns = 0;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (!request.url.endsWith("/v1/auth/sign-in/email")) {
          return new Response("expired", { status: 401 });
        }
        signIns += 1;
        await Bun.sleep(5_000);
        return new Response("{}", { headers: { "set-cookie": "session=s" } });
      },
    });
    try {
      const client = new OpengeniApi(server.url.origin, { email: "e", password: "p" });
      const deadline = new AbortController();
      setTimeout(() => deadline.abort(new Error("deadline")), 50);
      const started = Date.now();
      await expect(client.withSignal(deadline.signal).get("/v1/anything")).rejects.toThrow(
        "deadline",
      );
      expect(signIns).toBe(1);
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      server.stop(true);
    }
  });
});

describe("one run directory, one run", () => {
  test("a second run on the same --out is refused before it starts a chat", async () => {
    const { api, createKeys } = fakeApi({ events: () => finishedChat("hello", 0) });
    const dir = runDir(manifest(), []);
    const release = lockRun(dir);
    await expect(runSuite(plan(dir, api))).rejects.toThrow(/in use by another eval run/);
    expect(() => regradeSuite(suite, dir, "unused")).toThrow(/in use/);
    expect(() => reportSuite(suite, dir, "unused")).toThrow(/in use/);
    expect(existsSync(join(dir, "summary.json"))).toBe(false);
    expect(createKeys).toEqual([]);
    release();
    await runSuite(plan(dir, api));
    expect(createKeys).toHaveLength(1);
  });

  test("a failing worker lets the others finish before the run lets go of the lock", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let creates = 0;
    const { api } = fakeApi({
      beforeCreate: async () => {
        if (++creates === 2) await gate;
      },
      events: () => finishedChat("hello", 0),
    });
    const failing: Suite<WordCase> = {
      ...suite,
      trialResult: () => {
        throw new Error("formatter bug");
      },
    };
    const dir = runDir(manifest({ trials: 2 }), []);
    const running = runSuite(plan(dir, api, { suite: failing, trials: 2, concurrency: 2 }));
    let ended = false;
    void running.catch(() => {}).finally(() => (ended = true));
    while (readRecords(join(dir, "results.jsonl")).length === 0) await Bun.sleep(5);
    await Bun.sleep(20);
    // The first worker failed; the second is still in its create.
    expect(ended).toBe(false);
    expect(() => lockRun(dir)).toThrow(/in use/);
    open();
    await expect(running).rejects.toThrow(/formatter bug/);
    expect(readRecords(join(dir, "results.jsonl"))).toHaveLength(2);
    lockRun(dir)();
  });

  test("a crashed holder frees the lock, and two contenders after it get one lock", async () => {
    const dir = runDir(manifest(), []);
    const runner = join(import.meta.dir, "runner.ts");
    // Holds the lock, says so, and waits to be killed or to finish.
    const contender = (holdMs: number) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { lockRun } = await import(${JSON.stringify(runner)});
           try { lockRun(${JSON.stringify(dir)}); console.log("won"); }
           catch { console.log("busy"); process.exit(0); }
           await Bun.sleep(${holdMs});`,
        ],
        { stdout: "pipe" },
      );
    const crashed = contender(60_000);
    const reader = crashed.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("won");
    crashed.kill("SIGKILL");
    await crashed.exited;

    const pair = [contender(1_000), contender(1_000)];
    const said = await Promise.all(pair.map((child) => new Response(child.stdout).text()));
    expect(said.map((text) => text.trim()).sort()).toEqual(["busy", "won"]);
  }, 30_000);
});

describe("regrading", () => {
  test("grades each record with its own attempt's transcript only", () => {
    const dir = runDir(manifest(), []);
    const first = trialRecord({ attempt: "first", sessionId: "chat-a" });
    const second = trialRecord({ attempt: "second", sessionId: "chat-b" });
    const transcript: Transcript = {
      finalAnswer: "hello",
      tools: [],
      turnStatuses: ["completed"],
      timedOut: false,
      complete: true,
    };
    mkdirSync(join(dir, "transcripts"));
    writeFileSync(transcriptFile(dir, first), JSON.stringify(transcript));
    writeFileSync(
      join(dir, "results.jsonl"),
      [first, second].map((r) => `${JSON.stringify(r)}\n`).join(""),
    );
    regradeSuite(suite, dir, "unused");
    expect(existsSync(transcriptFile(dir, second))).toBe(false);
    const latest = readRecords(join(dir, "results.jsonl")).at(-1);
    expect(latest).toMatchObject({ attempt: "second", grade: { status: "harness_error" } });
  });
});

describe("the report", () => {
  const broken = (): WordCase[] => {
    throw new Error("cases/hello.json does not parse");
  };
  test("a report that fails to render leaves both previous summaries as they were", async () => {
    const { api } = fakeApi({ events: () => finishedChat("hello", 0) });
    const dir = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(dir, api));
    const json = readFileSync(join(dir, "summary.json"), "utf8");
    const markdown = readFileSync(join(dir, "summary.md"), "utf8");
    // Trial 2 is recorded, then the case files no longer parse.
    await expect(
      runSuite(plan(dir, api, { trials: 2, suite: { ...suite, loadCases: broken } })),
    ).rejects.toThrow(/parse/);
    expect(readRecords(join(dir, "results.jsonl"))).toHaveLength(2);
    expect(readFileSync(join(dir, "summary.json"), "utf8")).toBe(json);
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toBe(markdown);
    expect(() => reportSuite({ ...suite, loadCases: broken }, dir, "unused")).toThrow(/parse/);
    expect(readFileSync(join(dir, "summary.json"), "utf8")).toBe(json);
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toBe(markdown);
  });

  test("a second summary that cannot be written replaces neither", async () => {
    const { api } = fakeApi({ events: () => finishedChat("hello", 0) });
    const dir = runDir(manifest({ trials: 2 }), []);
    await runSuite(plan(dir, api));
    const json = readFileSync(join(dir, "summary.json"), "utf8");
    const markdown = readFileSync(join(dir, "summary.md"), "utf8");
    // The Markdown cannot be staged, as on a full disk.
    mkdirSync(join(dir, `summary.md.${process.pid}.tmp`));
    await expect(runSuite(plan(dir, api, { trials: 2 }))).rejects.toThrow();
    expect(readRecords(join(dir, "results.jsonl"))).toHaveLength(2);
    expect(readFileSync(join(dir, "summary.json"), "utf8")).toBe(json);
    expect(readFileSync(join(dir, "summary.md"), "utf8")).toBe(markdown);
    expect(existsSync(join(dir, `summary.json.${process.pid}.tmp`))).toBe(false);
  });

  test("a chat still working after its cancel has no cost per trial yet", () => {
    const working = trialRecord({
      grade: { status: "timeout", metrics: {}, notes: [], evidence: null },
      usage: { ...trialRecord().usage, costMicros: 800_000 },
      settled: false,
    });
    expect(summarize(suite, [working], ["a"]).arms[0]?.meanCostUsd).toBeNull();
    const settled = { ...working, settled: true };
    expect(summarize(suite, [settled], ["a"]).arms[0]?.meanCostUsd).toBe(0.8);
  });

  test("keeps a forbidden action an attempt tried even after a clean retry", () => {
    const tried = trialRecord({
      attempt: "1",
      forbiddenActions: ["github_app__pull_request_comment"],
    });
    const retried = trialRecord({
      attempt: "2",
      sessionId: "new-chat",
      startedAt: "2026-12-20T11:00:00.000Z",
      grade: { status: "valid", metrics: { said: 1 }, notes: [], evidence: null },
      settled: true,
    });
    // The first attempt's record again, as a settlement or regrade appends it.
    const records = [tried, retried, { ...tried, settled: true }];
    const summary = summarize(suite, records, ["a"]);
    expect(summary.arms[0]).toMatchObject({ trials: 1, forbiddenActions: 1 });
    expect(renderSummary(suite, summary, records, [hello])).toContain(
      "- hello a #1 (harness error): github_app__pull_request_comment",
    );
  });

  test("keeps the run's baseline first even before it has a result", () => {
    const records = ["x", "y"].map((arm) =>
      trialRecord({
        arm,
        attempt: arm,
        grade: { status: "valid", metrics: { said: 1 }, notes: [], evidence: null },
      }),
    );
    const summary = summarize(suite, records, ["base", "x", "y"]);
    expect(summary.arms.map((arm) => arm.arm)).toEqual(["base", "x", "y"]);
    expect(summary.comparisons.map((item) => [item.baseline, item.arm])).toEqual([
      ["base", "x"],
      ["base", "y"],
    ]);
  });
});
