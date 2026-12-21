/**
 * Runs a suite's trials, stores each one, and writes the report.
 *
 * A run directory holds `run.json` (the run manifest: what every trial ran
 * with), `attempts.jsonl` (each chat's create key, written before the chat
 * is created), `results.jsonl` (one record per attempt, appended),
 * `transcripts/` (what each chat left behind, for regrading) and
 * `summary.md` / `summary.json`. A run resumes where it stopped: recorded trials are
 * skipped and harness errors are retried, but only with the settings it
 * started with.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authFromEnv, OpengeniApi } from "../../integration-eval/api";
import { parseReceipts } from "../../integration-eval/receipts";
import { gradeTranscript } from "./grading";
import { latestRecords, renderSummary, summarize, trialKey } from "./report";
import {
  cancelChat,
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

export type Job<C extends EvalCase = EvalCase> = {
  testCase: C;
  arm: Arm;
  trial: number;
  /** An earlier attempt whose chat may exist but has no record; reused on resume. */
  attempt?: string;
};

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
  record: Pick<TrialRecord, "caseId" | "arm" | "trial" | "attempt">,
): string {
  return join(
    outDir,
    "transcripts",
    `${record.caseId}.${record.arm}.${record.trial}.${record.attempt}.json`,
  );
}

type AttemptLine = { caseId: string; arm: string; trial: number; attempt: string };

function readAttempts(file: string): AttemptLine[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as AttemptLine);
}

/**
 * Attempts that were started but never recorded: the runner stopped between
 * creating the chat and writing its result. Newest per trial.
 */
export function unrecordedAttempts(
  attempts: readonly AttemptLine[],
  records: readonly TrialRecord[],
): Map<string, string> {
  const recorded = new Set(records.map((record) => record.attempt));
  const open = new Map<string, string>();
  for (const line of attempts) {
    if (!recorded.has(line.attempt)) open.set(trialKey(line), line.attempt);
  }
  return open;
}

/** What a chat has cost so far, read from its events; null when they cannot be read. */
async function chatUsage(
  api: OpengeniApi,
  workspaceId: string,
  sessionId: string,
): Promise<TrialUsage | null> {
  try {
    return parseReceipts((await api.events(workspaceId, sessionId)).events).usage;
  } catch {
    return null;
  }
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
  /** How often a trial reads its chat; tests shorten it. */
  pollMs?: number;
};

/** One trial: start the chat, watch it, grade what it left. Never throws. */
export async function runTrial<C extends EvalCase>(
  suite: Suite<C>,
  job: Job<C>,
  context: RunContext,
): Promise<TrialRecord> {
  const { testCase, arm, trial } = job;
  const { api, workspaceId, outDir, appUrl, caller, options } = context;
  const marker = job.attempt ?? Math.random().toString(36).slice(2, 8);
  const started = Date.now();
  const base = {
    suite: suite.id,
    caseId: testCase.id,
    arm: arm.name,
    trial,
    model: options.model,
    effort: options.effort,
    workspaceId,
    attempt: marker,
    startedAt: new Date(started).toISOString(),
  };
  if (!job.attempt) {
    mkdirSync(outDir, { recursive: true });
    appendFileSync(
      join(outDir, "attempts.jsonl"),
      `${JSON.stringify({ caseId: testCase.id, arm: arm.name, trial, attempt: marker })}\n`,
    );
  }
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
    const { events, timedOut, complete, stopped } = await driveChat(
      api,
      workspaceId,
      session.id,
      options.timeoutMs,
      context.pollMs,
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
      chatMayBeRunning: !stopped,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The chat may still be working; stop it so a retry does not run beside it.
    const stopped =
      sessionId === null || (await cancelChat(api, workspaceId, sessionId, "eval harness error"));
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
      // What the chat spent until it stopped; resume reads it again.
      usage: (sessionId && (await chatUsage(api, workspaceId, sessionId))) || EMPTY_USAGE,
      forbiddenActions: [],
      error:
        sessionId === null
          ? message
          : `${message} (${stopped ? "chat cancelled" : "the chat may still be running; resume cancels it before a retry"})`,
      chatMayBeRunning: !stopped,
    };
  }
}

/**
 * What every trial of a run ran with. A resume must match it: an arm or case
 * the run already has must be unchanged, and so must the suite, workspace,
 * model, effort and limits. New arms, new cases and more trials are fine.
 */
export type RunManifest = {
  suite: string;
  /** Null only while planning, before the run connects. */
  workspaceId: string | null;
  model: string | null;
  effort: string | null;
  usageLimitMicros: number | null;
  timeoutMs: number;
  trials: number;
  /** In report order; the first is the baseline. */
  arms: Arm[];
  /** Case id to a hash of the chat it starts (`suite.setup`). */
  cases: Record<string, string>;
};

export function caseFingerprint<C extends EvalCase>(suite: Suite<C>, testCase: C): string {
  return createHash("sha256")
    .update(JSON.stringify(suite.setup(testCase)))
    .digest("hex");
}

export function readManifest(outDir: string): RunManifest | null {
  const file = join(outDir, "run.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as RunManifest) : null;
}

/**
 * The manifest after adding `next` to the run `previous` started. Throws when
 * a trial already recorded would have run with other settings.
 */
export function mergeManifest(previous: RunManifest | null, next: RunManifest): RunManifest {
  if (!previous) return next;
  const differences: string[] = [];
  const same = (label: string, before: unknown, after: unknown) => {
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
      differences.push(`${label}: ${JSON.stringify(before)} then ${JSON.stringify(after)}`);
    }
  };
  same("suite", previous.suite, next.suite);
  if (previous.workspaceId !== null && next.workspaceId !== null) {
    same("workspace", previous.workspaceId, next.workspaceId);
  }
  same("model", previous.model, next.model);
  same("effort", previous.effort, next.effort);
  same("usage limit", previous.usageLimitMicros, next.usageLimitMicros);
  same("trial timeout", previous.timeoutMs, next.timeoutMs);
  if (!Array.isArray(previous.arms) || typeof previous.cases !== "object") {
    differences.push("run.json was written by an older runner");
  } else {
    for (const arm of next.arms) {
      const before = previous.arms.find((item) => item.name === arm.name);
      if (before && JSON.stringify(before) !== JSON.stringify(arm)) {
        differences.push(`arm ${arm.name} changed (${"source" in arm ? arm.source : arm.kind})`);
      }
    }
    for (const [id, fingerprint] of Object.entries(next.cases)) {
      const before = previous.cases[id];
      if (before !== undefined && before !== fingerprint) differences.push(`case ${id} changed`);
    }
  }
  if (differences.length > 0) {
    throw new Error(
      `this run directory was started with other settings, so its results would mix them:\n  ${differences.join("\n  ")}\nuse a new --out, or run with the settings it started with`,
    );
  }
  const newArms = next.arms.filter((arm) => !previous.arms.some((item) => item.name === arm.name));
  return {
    ...previous,
    workspaceId: previous.workspaceId ?? next.workspaceId,
    trials: Math.max(previous.trials, next.trials),
    arms: [...previous.arms, ...newArms],
    cases: { ...previous.cases, ...next.cases },
  };
}

/**
 * Cost of every chat the run started, retries included. A regrade repeats a
 * chat's record, so each chat counts once.
 */
export function spentMicros(records: readonly TrialRecord[]): number {
  const bySession = new Map<string, number>();
  let unattributed = 0;
  for (const record of records) {
    const cost = record.usage.costMicros ?? 0;
    if (record.sessionId === null) unattributed += cost;
    else bySession.set(record.sessionId, cost);
  }
  return unattributed + [...bySession.values()].reduce((sum, cost) => sum + cost, 0);
}

function armOrder(outDir: string): string[] {
  return readManifest(outDir)?.arms.map((arm) => arm.name) ?? [];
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
  /** How often a trial reads its chat; tests shorten it. */
  pollMs?: number;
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
  const records = readRecords(resultsFile);
  const previous = readManifest(outDir);
  if (records.length > 0 && !previous) {
    throw new Error(`${outDir} has results but no run.json; use a new --out`);
  }
  const manifest = (workspaceId: string | null): RunManifest =>
    mergeManifest(previous, {
      suite: suite.id,
      workspaceId,
      model: plan.options.model,
      effort: plan.options.effort,
      usageLimitMicros: plan.options.usageLimitMicros,
      timeoutMs: plan.options.timeoutMs,
      trials: plan.trials,
      arms: plan.arms,
      cases: Object.fromEntries(
        plan.cases.map((testCase) => [testCase.id, caseFingerprint(suite, testCase)]),
      ),
    });
  manifest(null);
  const jobs = planJobs(plan.cases, plan.arms, plan.trials);
  // Harness errors are retried on resume; their newer record replaces the old one.
  const recorded = latestRecords(records);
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

  const { api, workspaceId, appUrl, caller } = await plan.connect();
  const frozen = manifest(workspaceId);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "run.json"), JSON.stringify(frozen, null, 2));
  if (!caller.person) {
    console.log(
      "API key: trials cannot turn learning off themselves; the workspace's Agent learning setting applies to instructions and Skills.",
    );
  }
  // Chats an earlier run may have left running: a harness error's chat, or one
  // whose cancel was not confirmed. Stop each and settle what it spent before
  // anything starts. A harness error whose chat cannot be stopped is not
  // retried this time.
  const held = new Set<string>();
  const newestPerChat = new Map<string, TrialRecord>();
  for (const record of records) {
    if (record.sessionId !== null) newestPerChat.set(record.sessionId, record);
  }
  for (const record of newestPerChat.values()) {
    if (record.sessionId === null) continue;
    const lost = record.grade.status === "harness_error";
    if (!lost && !record.chatMayBeRunning) continue;
    const stopped = await cancelChat(api, workspaceId, record.sessionId, "eval harness error");
    const usage = (await chatUsage(api, workspaceId, record.sessionId)) ?? record.usage;
    if (
      stopped === record.chatMayBeRunning ||
      JSON.stringify(usage) !== JSON.stringify(record.usage)
    ) {
      const settled: TrialRecord = { ...record, usage, chatMayBeRunning: !stopped };
      appendFileSync(resultsFile, `${JSON.stringify(settled)}\n`);
      records.push(settled);
    }
    if (!stopped) {
      console.log(
        `${record.caseId} ${record.arm} #${record.trial}: chat ${record.sessionId} may still be running${lost ? "; not retrying it this time" : ""}`,
      );
      if (lost) held.add(trialKey(record));
    }
  }
  // A trial whose chat was created but never recorded replays the same create,
  // which returns that chat instead of starting a second one.
  const reopened = unrecordedAttempts(readAttempts(join(outDir, "attempts.jsonl")), records);
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const job = pending[index]!;
    const key = trialKey({ caseId: job.testCase.id, arm: job.arm.name, trial: job.trial });
    if (held.has(key)) pending.splice(index, 1);
    else {
      const attempt = reopened.get(key);
      if (attempt) pending[index] = { ...job, attempt };
    }
  }
  const context: RunContext = {
    api,
    workspaceId,
    outDir,
    appUrl,
    caller,
    options: plan.options,
    ...(plan.pollMs === undefined ? {} : { pollMs: plan.pollMs }),
  };
  // Every chat counts, retried ones too: they spent whether or not they scored.
  let spent = spentMicros(records);
  let stoppedForBudget = false;
  const total = pending.length;
  let finished = 0;
  await Promise.all(
    Array.from({ length: plan.concurrency }, async () => {
      while (pending.length > 0) {
        if (plan.budgetMicros !== null && spent >= plan.budgetMicros) {
          stoppedForBudget = true;
          return;
        }
        const job = pending.shift();
        if (!job) return;
        const record = await runTrial(suite, job, context);
        appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
        spent += record.usage.costMicros ?? 0;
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
