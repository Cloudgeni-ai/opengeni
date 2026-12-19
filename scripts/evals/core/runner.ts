/**
 * Runs a suite's trials, stores each one, and writes the report.
 *
 * A run directory holds `run.json` (suite and options), `arms.json`,
 * `results.jsonl` (one record per trial, appended), `transcripts/` (what each
 * chat left behind, for regrading) and `summary.md` / `summary.json`. A run
 * resumes where it stopped: recorded trials are skipped and harness errors
 * are retried.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authFromEnv, OpengeniApi } from "../../integration-eval/api";
import { parseReceipts } from "../../integration-eval/receipts";
import { gradeTranscript } from "./grading";
import { latestRecords, renderSummary, summarize, trialKey } from "./report";
import {
  driveChat,
  transcriptOf,
  trialRequest,
  type TrialCaller,
  type TrialOptions,
} from "./session";
import type { Arm, EvalCase, Suite, Transcript, TrialRecord, TrialUsage } from "./types";

/** A positive whole number, or the fallback when the value is absent or not one. */
export function countFlag(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** A positive amount in US dollars as micros, or null when the flag is absent. */
export function usdMicros(value: string | undefined, flag: string): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0)
    throw new Error(`--${flag} must be a positive number`);
  return Math.round(parsed * 1_000_000);
}

/** `all`, or comma-separated ids or id prefixes. */
export function selectCases<C extends EvalCase>(
  cases: readonly C[],
  spec: string | undefined,
): C[] {
  if (!spec || spec === "all") return [...cases];
  const wanted = spec.split(",").filter(Boolean);
  const selected = cases.filter((item) =>
    wanted.some((want) => item.id === want || item.id.startsWith(want)),
  );
  if (selected.length === 0) throw new Error(`no case matches --cases ${spec}`);
  return selected;
}

export type Job<C extends EvalCase = EvalCase> = { testCase: C; arm: Arm; trial: number };

/** Trials in an order that runs every arm of a case side by side, trial by trial. */
export function planJobs<C extends EvalCase>(
  cases: readonly C[],
  arms: readonly Arm[],
  trials: number,
): Job<C>[] {
  const jobs: Job<C>[] = [];
  for (let trial = 1; trial <= trials; trial += 1) {
    for (const testCase of cases) for (const arm of arms) jobs.push({ testCase, arm, trial });
  }
  return jobs;
}

const EMPTY_USAGE: TrialUsage = {
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  costMicros: null,
};

export function transcriptFile(
  outDir: string,
  record: Pick<TrialRecord, "caseId" | "arm" | "trial">,
): string {
  return join(outDir, "transcripts", `${record.caseId}.${record.arm}.${record.trial}.json`);
}

export function readRecords(file: string): TrialRecord[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as TrialRecord);
}

export type RunContext = {
  api: OpengeniApi;
  workspaceId: string;
  outDir: string;
  appUrl: string;
  caller: TrialCaller;
  options: TrialOptions & { timeoutMs: number };
};

/** One trial: start the chat, watch it, grade what it left. Never throws. */
export async function runTrial<C extends EvalCase>(
  suite: Suite<C>,
  job: Job<C>,
  context: RunContext,
): Promise<TrialRecord> {
  const { testCase, arm, trial } = job;
  const { api, workspaceId, outDir, appUrl, caller, options } = context;
  const marker = Math.random().toString(36).slice(2, 8);
  const started = Date.now();
  const base = {
    suite: suite.id,
    caseId: testCase.id,
    arm: arm.name,
    trial,
    model: options.model,
    effort: options.effort,
    workspaceId,
    startedAt: new Date(started).toISOString(),
  };
  const chatUrl = (sessionId: string) =>
    `${appUrl}/workspaces/${workspaceId}/sessions/${sessionId}`;
  let sessionId: string | null = null;
  try {
    const session = await api.post<{ id: string }>(
      `/v1/workspaces/${workspaceId}/sessions`,
      trialRequest(
        suite.setup(testCase),
        arm,
        { suite: suite.id, caseId: testCase.id, arm: arm.name, trial },
        options,
        marker,
        caller,
      ),
    );
    sessionId = session.id;
    const { events, timedOut, complete } = await driveChat(
      api,
      workspaceId,
      session.id,
      options.timeoutMs,
    );
    const transcript = transcriptOf(events, timedOut, complete);
    mkdirSync(join(outDir, "transcripts"), { recursive: true });
    writeFileSync(transcriptFile(outDir, base), JSON.stringify(transcript, null, 2));
    const finished = Date.now();
    return {
      ...base,
      sessionId,
      chatUrl: chatUrl(session.id),
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      grade: gradeTranscript(suite, testCase, transcript),
      usage: parseReceipts(events).usage,
      forbiddenActions: suite.forbiddenActions?.(transcript) ?? [],
      error: null,
    };
  } catch (error) {
    const finished = Date.now();
    return {
      ...base,
      sessionId,
      chatUrl: sessionId ? chatUrl(sessionId) : null,
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      grade: {
        status: "harness_error",
        metrics: {},
        notes: ["the trial failed before grading"],
        evidence: null,
      },
      usage: EMPTY_USAGE,
      forbiddenActions: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function armOrder(outDir: string): string[] {
  const file = join(outDir, "arms.json");
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as { name: string }[]).map((arm) => arm.name)
    : [];
}

/** Writes `summary.md` and `summary.json` from the stored records. */
export function writeReport<C extends EvalCase>(suite: Suite<C>, outDir: string, casesDir: string) {
  const records = readRecords(join(outDir, "results.jsonl"));
  const summary = summarize(suite, records, armOrder(outDir));
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  const text = renderSummary(suite, summary, records, suite.loadCases(casesDir));
  writeFileSync(join(outDir, "summary.md"), text);
  console.log(text.split("\n## Cases")[0]);
  console.log(`wrote summary.md and summary.json in ${outDir}`);
}

export type RunPlan<C extends EvalCase> = {
  suite: Suite<C>;
  cases: C[];
  arms: Arm[];
  trials: number;
  casesDir: string;
  outDir: string;
  options: TrialOptions & { timeoutMs: number };
  concurrency: number;
  budgetMicros: number | null;
  dryRun: boolean;
  connect: () => Promise<{
    api: OpengeniApi;
    workspaceId: string;
    appUrl: string;
    caller: TrialCaller;
  }>;
};

export async function runSuite<C extends EvalCase>(plan: RunPlan<C>) {
  const { suite, outDir } = plan;
  const resultsFile = join(outDir, "results.jsonl");
  const jobs = planJobs(plan.cases, plan.arms, plan.trials);
  // Harness errors are retried on resume; their newer record replaces the old one.
  const recorded = latestRecords(readRecords(resultsFile));
  const done = new Set(
    recorded.filter((record) => record.grade.status !== "harness_error").map(trialKey),
  );
  const pending = jobs.filter(
    (job) => !done.has(trialKey({ caseId: job.testCase.id, arm: job.arm.name, trial: job.trial })),
  );
  console.log(
    `${suite.id}: ${pending.length} trials to do (${jobs.length - pending.length} already recorded) -> ${resultsFile}`,
  );
  if (plan.dryRun) {
    for (const job of pending) console.log(`${job.testCase.id} ${job.arm.name} #${job.trial}`);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "run.json"),
    JSON.stringify({ suite: suite.id, trials: plan.trials, ...plan.options }, null, 2),
  );
  writeFileSync(join(outDir, "arms.json"), JSON.stringify(plan.arms, null, 2));
  const { api, workspaceId, appUrl, caller } = await plan.connect();
  if (!caller.person) {
    console.log(
      "API key: trials cannot turn learning off themselves; the workspace's Agent learning setting applies to instructions and Skills.",
    );
  }
  const context: RunContext = { api, workspaceId, outDir, appUrl, caller, options: plan.options };
  let spentMicros = recorded.reduce((sum, record) => sum + (record.usage.costMicros ?? 0), 0);
  let stoppedForBudget = false;
  const total = pending.length;
  let finished = 0;
  await Promise.all(
    Array.from({ length: plan.concurrency }, async () => {
      while (pending.length > 0) {
        if (plan.budgetMicros !== null && spentMicros >= plan.budgetMicros) {
          stoppedForBudget = true;
          return;
        }
        const job = pending.shift();
        if (!job) return;
        const record = await runTrial(suite, job, context);
        appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
        spentMicros += record.usage.costMicros ?? 0;
        finished += 1;
        const result =
          record.grade.status !== "valid"
            ? record.grade.status.toUpperCase()
            : (suite.trialResult?.(job.testCase, record.grade) ?? "graded");
        console.log(
          `[${finished}/${total}] ${record.caseId} ${record.arm} #${record.trial}: ${result} ${record.chatUrl ?? record.error ?? ""}`,
        );
      }
    }),
  );
  if (stoppedForBudget) {
    console.log(
      `stopped at the --budget-usd ceiling with ${pending.length} trial(s) left; run the same command with a higher ceiling to continue`,
    );
  }
  writeReport(suite, outDir, plan.casesDir);
}

/** Grades the stored transcripts again with the current grader and cases; starts no chat. */
export function regradeSuite<C extends EvalCase>(
  suite: Suite<C>,
  outDir: string,
  casesDir: string,
) {
  const cases = new Map(suite.loadCases(casesDir).map((item) => [item.id, item]));
  const resultsFile = join(outDir, "results.jsonl");
  let regraded = 0;
  for (const record of latestRecords(readRecords(resultsFile))) {
    const testCase = cases.get(record.caseId);
    const file = transcriptFile(outDir, record);
    if (!testCase || !existsSync(file)) continue;
    const transcript = JSON.parse(readFileSync(file, "utf8")) as Transcript;
    const updated: TrialRecord = {
      ...record,
      grade: gradeTranscript(suite, testCase, transcript),
      forbiddenActions: suite.forbiddenActions?.(transcript) ?? [],
    };
    appendFileSync(resultsFile, `${JSON.stringify(updated)}\n`);
    regraded += 1;
  }
  console.log(`regraded ${regraded} trial(s)`);
  writeReport(suite, outDir, casesDir);
}

/** Connects with the environment's API URL and key, and the workspace the trials run in. */
export async function connectFromEnv(workspaceFlag: string | undefined) {
  const need = (name: string) => {
    const value = process.env[name];
    if (!value) throw new Error(`set ${name}`);
    return value;
  };
  const apiUrl = need("OPENGENI_EVAL_API_URL");
  const auth = authFromEnv();
  const api = await new OpengeniApi(apiUrl, auth).init();
  const workspaceId = workspaceFlag ?? need("OPENGENI_EVAL_WORKSPACE_ID");
  const appUrl = (process.env.OPENGENI_EVAL_APP_URL ?? api.baseUrl).replace(/\/+$/, "");
  return { api, workspaceId, appUrl, caller: { person: "email" in auth } };
}
