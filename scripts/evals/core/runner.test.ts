import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpFailure, type OpengeniApi, type SessionEvent } from "../../integration-eval/api";
import { summarize } from "./report";
import {
  caseFingerprint,
  mergeManifest,
  readRecords,
  regradeSuite,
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
    usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costMicros: null },
    forbiddenActions: [],
    error: "GET events -> 502",
    chatMayBeRunning: false,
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
  cancel?: () => void;
  events?: (sessionId: string) => SessionEvent[];
};

/** An API that records every call; `cancel` and `events` decide how those answer. */
function fakeApi(behaviour: Behaviour = {}) {
  const calls: string[] = [];
  const createKeys: string[] = [];
  const api = {
    post: async (path: string, body: { idempotencyKey?: string }) => {
      calls.push(`POST ${path}`);
      if (path.endsWith("/control")) {
        behaviour.cancel?.();
        return {};
      }
      createKeys.push(body.idempotencyKey ?? "");
      return { id: "new-chat" };
    },
    events: async (_workspaceId: string, sessionId: string, after = 0) => {
      calls.push(`GET events ${sessionId}`);
      const events = (behaviour.events?.(sessionId) ?? []).filter(
        (event) => event.sequence > after,
      );
      const cursor = Math.max(after, ...events.map((event) => event.sequence));
      return { events, cursor, complete: true, exact: true };
    },
    session: async () => ({ status: "idle", activeTurnId: null }),
  } as unknown as OpengeniApi;
  return { api, calls, createKeys };
}

const dirs: string[] = [];
function runDir(
  manifestFile: RunManifest | null,
  records: TrialRecord[],
  attempts: string[] = [],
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
      .map((attempt) => `${JSON.stringify({ caseId: "hello", arm: "a", trial: 1, attempt })}\n`)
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
    });
    const dir = runDir(manifest(), [failed, passed]);
    await runSuite(plan(dir, api));
    expect(calls.filter((call) => call.endsWith("/sessions"))).toEqual([]);
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    expect(summary.arms[0]).toMatchObject({ trials: 1, statuses: { valid: 1 } });
  });
});

describe("a chat the harness lost track of", () => {
  test("is cancelled, and its spending read, when reading it fails", async () => {
    let reads = 0;
    const { api, calls } = fakeApi({
      events: () => {
        reads += 1;
        if (reads === 1) throw new HttpFailure("GET", "/events", 502, "bad gateway");
        return finishedChat("", 50_000);
      },
    });
    const dir = runDir(manifest(), []);
    const record = await runTrial(
      suite,
      { testCase: hello, arm: brief, trial: 1 },
      context(api, dir),
    );
    expect(record).toMatchObject({
      grade: { status: "harness_error" },
      sessionId: "new-chat",
      chatMayBeRunning: false,
    });
    expect(record.error).toContain("chat cancelled");
    expect(record.usage.costMicros).toBe(50_000);
    expect(calls).toEqual([
      "POST /v1/workspaces/w/sessions",
      "GET events new-chat",
      "POST /v1/workspaces/w/sessions/new-chat/control",
      "GET events new-chat",
    ]);
  });

  test("is stopped before its retry, and the retry waits when it cannot be", async () => {
    const stuck = fakeApi({
      cancel: () => {
        throw new HttpFailure("POST", "/control", 503, "unavailable");
      },
    });
    const dir = runDir(manifest(), [trialRecord()]);
    await runSuite(plan(dir, stuck.api));
    expect(stuck.calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /v1/workspaces/w/sessions/old-chat/control",
    ]);
    expect(readRecords(join(dir, "results.jsonl")).at(-1)?.chatMayBeRunning).toBe(true);
  });

  test("a timeout whose cancel failed is cancelled again on resume", async () => {
    let cancelWorks = false;
    const { api } = fakeApi({
      cancel: () => {
        if (!cancelWorks) throw new HttpFailure("POST", "/control", 503, "unavailable");
      },
    });
    const dir = runDir(manifest(), []);
    const record = await runTrial(
      suite,
      { testCase: hello, arm: brief, trial: 1 },
      context(api, dir, 0),
    );
    expect(record).toMatchObject({ grade: { status: "timeout" }, chatMayBeRunning: true });

    cancelWorks = true;
    writeFileSync(join(dir, "run.json"), JSON.stringify(manifest()));
    writeFileSync(join(dir, "results.jsonl"), `${JSON.stringify(record)}\n`);
    await runSuite(plan(dir, api));
    const records = readRecords(join(dir, "results.jsonl"));
    expect(records.map((item) => [item.grade.status, item.chatMayBeRunning])).toEqual([
      ["timeout", true],
      ["timeout", false],
    ]);
  });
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
