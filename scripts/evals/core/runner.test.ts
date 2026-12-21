import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpFailure, type OpengeniApi } from "../../integration-eval/api";
import {
  caseFingerprint,
  mergeManifest,
  readRecords,
  runSuite,
  runTrial,
  spentMicros,
  type RunManifest,
  type RunPlan,
} from "./runner";
import type { Arm, EvalCase, Suite, TrialRecord } from "./types";

type WordCase = EvalCase & { word: string };
const suite: Suite<WordCase> = {
  id: "word",
  title: "Word eval",
  defaultArms: "a=file:a.txt",
  casesDir: "unused",
  loadCases: () => [],
  describeCase: (testCase) => testCase.word,
  setup: (testCase) => ({ message: `Say ${testCase.word}.` }),
  grade: () => ({ status: "valid", metrics: { said: 1 }, notes: [], evidence: null }),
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

function harnessError(sessionId: string | null, costMicros: number, trial = 1): TrialRecord {
  return {
    suite: "word",
    caseId: "hello",
    arm: "a",
    trial,
    model: "m",
    effort: null,
    workspaceId: "w",
    sessionId,
    chatUrl: null,
    startedAt: "2026-12-20T10:00:00.000Z",
    finishedAt: "2026-12-20T10:01:00.000Z",
    durationMs: 60_000,
    grade: { status: "harness_error", metrics: {}, notes: [], evidence: null },
    usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costMicros },
    forbiddenActions: [],
    error: "GET events -> 502",
  };
}

/** An API that records every call; `cancel` and `events` decide how those answer. */
function fakeApi(behaviour: { cancel?: () => void; events?: () => never } = {}) {
  const calls: string[] = [];
  const api = {
    post: async (path: string) => {
      calls.push(`POST ${path}`);
      if (path.endsWith("/control")) {
        behaviour.cancel?.();
        return {};
      }
      return { id: "new-chat" };
    },
    events: async () => {
      calls.push("GET events");
      return behaviour.events?.() ?? { events: [], cursor: 0, complete: true, exact: true };
    },
  } as unknown as OpengeniApi;
  return { api, calls };
}

const dirs: string[] = [];
function runDir(manifestFile: RunManifest | null, records: TrialRecord[]): string {
  const dir = mkdtempSync(join(tmpdir(), "evals-runner-"));
  dirs.push(dir);
  if (manifestFile) writeFileSync(join(dir, "run.json"), JSON.stringify(manifestFile));
  writeFileSync(
    join(dir, "results.jsonl"),
    records.map((item) => `${JSON.stringify(item)}\n`).join(""),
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
    connect: async () => ({
      api,
      workspaceId: "w",
      appUrl: "https://app.example.com",
      caller: { person: false },
    }),
    ...patch,
  } satisfies RunPlan<WordCase>;
}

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
    const dir = runDir(null, [harnessError("old-chat", 0)]);
    await expect(runSuite(plan(dir, api))).rejects.toThrow(/no run.json/);
  });
});

describe("spending", () => {
  test("counts retried chats, and a regraded chat once", () => {
    const regraded = { ...harnessError("one", 800_000), grade: harnessError(null, 0).grade };
    expect(
      spentMicros([harnessError("one", 800_000), harnessError("two", 800_000), regraded]),
    ).toBe(1_600_000);
  });

  test("a run whose retries already spent the budget starts no chat", async () => {
    const { api, calls } = fakeApi();
    const dir = runDir(manifest(), [harnessError("one", 800_000), harnessError("two", 800_000)]);
    await runSuite(plan(dir, api, { budgetMicros: 1_000_000 }));
    expect(calls.filter((call) => call.endsWith("/sessions"))).toEqual([]);
  });
});

describe("a chat the harness lost track of", () => {
  test("is cancelled when reading it fails", async () => {
    const { api, calls } = fakeApi({
      events: () => {
        throw new HttpFailure("GET", "/events", 502, "bad gateway");
      },
    });
    const record = await runTrial(
      suite,
      { testCase: hello, arm: brief, trial: 1 },
      {
        api,
        workspaceId: "w",
        outDir: "unused",
        appUrl: "https://app.example.com",
        caller: { person: false },
        options,
        pollMs: 0,
      },
    );
    expect(record.grade.status).toBe("harness_error");
    expect(record.sessionId).toBe("new-chat");
    expect(record.error).toContain("chat cancelled");
    expect(calls).toEqual([
      "POST /v1/workspaces/w/sessions",
      "GET events",
      "POST /v1/workspaces/w/sessions/new-chat/control",
    ]);
  });

  test("is stopped before its retry, and the retry waits when it cannot be", async () => {
    const stuck = fakeApi({
      cancel: () => {
        throw new HttpFailure("POST", "/control", 503, "unavailable");
      },
    });
    const dir = runDir(manifest(), [harnessError("old-chat", 0)]);
    await runSuite(plan(dir, stuck.api));
    expect(stuck.calls).toEqual(["POST /v1/workspaces/w/sessions/old-chat/control"]);
    expect(readRecords(join(dir, "results.jsonl"))).toHaveLength(1);
  });
});
