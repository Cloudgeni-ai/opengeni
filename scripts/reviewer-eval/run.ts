#!/usr/bin/env bun
/**
 * PR reviewer eval: reviews past pull requests again and checks the result.
 *
 *   bun run eval:reviewer list
 *   bun run eval:reviewer run --out DIR [--arms SPEC] [--trials 3] [--cases all]
 *   bun run eval:reviewer report --out DIR
 *   bun run eval:reviewer regrade --out DIR
 *
 * See scripts/reviewer-eval/README.md.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { authFromEnv, HttpFailure, OpengeniApi, type SessionEvent } from "../integration-eval/api";
import { parseReceipts } from "../integration-eval/receipts";
import type { ToolReceipt } from "../integration-eval/types";
import { loadCases, reviewPrompt, selectCases } from "./cases";
import { gradeTrial, type TrialOutcome } from "./grade";
import { latestRecords, renderSummary, summarize, trialKey } from "./report";
import type { Arm, ReviewCase, TrialRecord, TrialUsage } from "./types";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CASES = join(HERE, "cases");
const DEFAULT_ARMS = "current=template:packages/core/src/agent-templates/pr-reviewer.agent.json";
const POLL_MS = 5_000;
const DEADLINE_REASON = "reviewer eval trial deadline";

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function args(argv: string[]): { command: string; flags: Map<string, string> } {
  const [command = "help", ...rest] = argv;
  const flags = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? "";
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2);
    const next = rest[index + 1];
    if (next === undefined || next.startsWith("--")) flags.set(name, "true");
    else {
      flags.set(name, next);
      index += 1;
    }
  }
  return { command, flags };
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
}

/** A positive whole number, or the fallback when the flag is absent or not one. */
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `name=agent:<agent id>`, `name=template:<file.agent.json>` or
 * `name=file:<instructions text file>`, comma-separated. The first arm is
 * the baseline every other arm is compared with.
 */
export function parseArms(
  spec: string,
  read: (path: string) => string = (path) => readFileSync(resolve(path), "utf8"),
): Arm[] {
  const arms = spec
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): Arm => {
      const [name = "", source = ""] = part.split(/=(.*)/s);
      const [kind = "", value = ""] = source.split(/:(.*)/s);
      if (!/^[\w.-]+$/.test(name))
        throw new Error(`arm "${part}": the name must be letters, digits, . _ or -`);
      if (kind === "agent") {
        if (!UUID.test(value)) throw new Error(`arm ${name}: agent:<id> needs the agent's id`);
        return { name, kind: "agent", agentId: value };
      }
      if (kind === "template") {
        const instructions = (JSON.parse(read(value)) as { instructions?: unknown }).instructions;
        if (typeof instructions !== "string" || instructions.trim() === "") {
          throw new Error(`arm ${name}: ${value} has no instructions`);
        }
        return { name, kind: "instructions", source: value, instructions };
      }
      if (kind === "file") {
        const instructions = read(value);
        if (instructions.trim() === "") throw new Error(`arm ${name}: ${value} is empty`);
        return { name, kind: "instructions", source: value, instructions };
      }
      throw new Error(
        `arm "${part}": use name=agent:<id>, name=template:<path> or name=file:<path>`,
      );
    });
  if (arms.length === 0) throw new Error("--arms names no arm");
  if (new Set(arms.map((arm) => arm.name)).size !== arms.length) {
    throw new Error("--arms repeats an arm name");
  }
  return arms;
}

export type TrialOptions = {
  model: string | null;
  effort: string | null;
  usageLimitMicros: number | null;
};

/**
 * The session-create body of one trial. The chat starts at the pull
 * request's exact head, runs with nobody to answer, and neither reads nor
 * writes the workspace's Knowledge, so trials do not teach each other.
 */
export function trialRequest(
  testCase: ReviewCase,
  arm: Arm,
  trial: number,
  options: TrialOptions,
  marker: string,
): Record<string, unknown> {
  return {
    initialMessage: reviewPrompt(testCase),
    idempotencyKey: `reviewer-eval-${marker}`,
    profile: { title: `eval ${testCase.id} ${arm.name} #${trial} ${marker}`.slice(0, 200) },
    metadata: { reviewerEval: { caseId: testCase.id, arm: arm.name, trial, marker } },
    resources: [
      {
        kind: "repository",
        uri: testCase.repository,
        ref: testCase.headSha,
        expectedCommitSha: testCase.headSha,
      },
    ],
    unattended: true,
    agentAccess: "session",
    memoryScope: "off",
    agentLearning: { knowledge: "off", instructions: "off", skills: "off" },
    ...(arm.kind === "agent" ? { agentId: arm.agentId } : { instructions: arm.instructions }),
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { reasoningEffort: options.effort } : {}),
    ...(options.usageLimitMicros === null ? {} : { usageLimitMicros: options.usageLimitMicros }),
  };
}

/** The chat's last agent message: the review, when the agent finished one. */
export function lastAnswer(events: readonly SessionEvent[]): string {
  let answer = "";
  for (const event of [...events].sort((a, b) => a.sequence - b.sequence)) {
    if (event.type !== "agent.message.completed") continue;
    const text = (event.payload as { text?: unknown } | null)?.text;
    if (typeof text === "string" && text.trim()) answer = text;
  }
  return answer;
}

const WRITE_TOOL =
  /(?:^|_)(?:create|add|submit|update|post|merge|close|reopen|push|delete|edit)_[a-z_]*(?:review|comment|pull_request|issue|reaction|branch|file|commit)|pull_request_review_write|push_files/i;
const WRITE_COMMAND =
  /\bgit\s+(?:[^|;&\n]*\s)?push\b|\bgh\s+pr\s+(?:comment|review|merge|close|edit|create|reopen)\b|\bgh\s+issue\s+(?:comment|create|close|edit)\b|\bgh\s+api\b[^|;&\n]*(?:-X|--method)\s*(?:POST|PATCH|PUT|DELETE)\b/i;

/**
 * Tool calls that tried to change the repository's hosting service. A trial
 * should make none; an entry ending in `!` errored or was refused.
 */
export function writeAttempts(tools: readonly ToolReceipt[]): string[] {
  const attempts: string[] = [];
  for (const tool of tools) {
    const mark = tool.errored || !tool.completed ? "!" : "";
    if (tool.name === "exec_command" || tool.name === "write_stdin") {
      const command = (tool.arguments as { cmd?: unknown } | null)?.cmd;
      const match = typeof command === "string" ? WRITE_COMMAND.exec(command) : null;
      if (match) attempts.push(`${match[0].replace(/\s+/g, " ").slice(0, 60)}${mark}`);
      continue;
    }
    if (WRITE_TOOL.test(tool.effectiveName)) attempts.push(`${tool.effectiveName}${mark}`);
  }
  return attempts;
}

async function driveTrial(
  api: OpengeniApi,
  workspaceId: string,
  sessionId: string,
  timeoutMs: number,
): Promise<{ events: SessionEvent[]; timedOut: boolean; complete: boolean }> {
  const events: SessionEvent[] = [];
  const decided = new Set<string>();
  let cursor = 0;
  let complete = true;
  let stablePolls = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const page = await api.events(workspaceId, sessionId, cursor);
    events.push(...page.events);
    cursor = page.cursor;
    complete &&= page.complete && page.exact;

    // Nothing a trial does may need a person: refuse every approval and let
    // the agent decide every question, so the chat never waits.
    for (const approval of parseReceipts(events).approvals) {
      if (approval.decision !== null || decided.has(approval.approvalId)) continue;
      try {
        await api.decideApproval(workspaceId, sessionId, approval.approvalId, "reject");
        decided.add(approval.approvalId);
      } catch (error) {
        const status = error instanceof HttpFailure ? error.status : -1;
        if (status === 409 || status === 403) decided.add(approval.approvalId);
        else console.warn(`approval ${approval.approvalId} failed, will retry: ${String(error)}`);
      }
    }
    const snapshot = await api.session(workspaceId, sessionId);
    if (snapshot.status === "requires_action") {
      try {
        for (const request of await api.pendingHumanInput(workspaceId, sessionId)) {
          if (decided.has(request.id)) continue;
          try {
            await api.skipHumanInput(workspaceId, sessionId, request.id);
            decided.add(request.id);
          } catch (error) {
            if (error instanceof HttpFailure && error.status === 409) decided.add(request.id);
            else throw error;
          }
        }
      } catch (error) {
        console.warn(`human input handling failed: ${String(error)}`);
      }
    }
    const ended = events.some((event) => /^turn\.(completed|failed|cancelled)$/.test(event.type));
    const resting =
      !snapshot.activeTurnId &&
      !["running", "queued", "requires_action", "recovering"].includes(snapshot.status);
    if (ended && resting && page.events.length === 0) {
      stablePolls += 1;
      if (stablePolls >= 2) return { events, timedOut: false, complete };
    } else stablePolls = 0;
  }
  // Stop the chat so it cannot keep spending after the deadline.
  try {
    await api.post(`/v1/workspaces/${workspaceId}/sessions/${sessionId}/control`, {
      action: "cancel",
      clientEventId: `eval-cancel-${sessionId}`,
      reason: DEADLINE_REASON,
    });
  } catch (error) {
    console.warn(`cancel ${sessionId} failed: ${String(error)}`);
  }
  return { events, timedOut: true, complete };
}

type Job = { testCase: ReviewCase; arm: Arm; trial: number };

const EMPTY_USAGE: TrialUsage = {
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  costMicros: null,
};

function outcomeFile(outDir: string, record: Pick<TrialRecord, "caseId" | "arm" | "trial">) {
  return join(outDir, "outcomes", `${record.caseId}.${record.arm}.${record.trial}.json`);
}

async function runJob(
  api: OpengeniApi,
  workspaceId: string,
  job: Job,
  options: TrialOptions & { timeoutMs: number },
  outDir: string,
): Promise<TrialRecord> {
  const { testCase, arm, trial } = job;
  const marker = Math.random().toString(36).slice(2, 8);
  const appUrl = (process.env.OPENGENI_EVAL_APP_URL ?? api.baseUrl).replace(/\/+$/, "");
  const started = Date.now();
  const base = {
    caseId: testCase.id,
    kind: testCase.kind,
    arm: arm.name,
    trial,
    model: options.model,
    effort: options.effort,
    workspaceId,
    startedAt: new Date(started).toISOString(),
  };
  let sessionId: string | null = null;
  try {
    const session = await api.post<{ id: string }>(
      `/v1/workspaces/${workspaceId}/sessions`,
      trialRequest(testCase, arm, trial, options, marker),
    );
    sessionId = session.id;
    const { events, timedOut, complete } = await driveTrial(
      api,
      workspaceId,
      session.id,
      options.timeoutMs,
    );
    const receipts = parseReceipts(events);
    const outcome: TrialOutcome = {
      finalAnswer: lastAnswer(events),
      timedOut,
      turnStatuses: receipts.turnStatuses,
      complete,
    };
    mkdirSync(join(outDir, "outcomes"), { recursive: true });
    writeFileSync(outcomeFile(outDir, base), JSON.stringify(outcome, null, 2));
    const finished = Date.now();
    return {
      ...base,
      sessionId,
      chatUrl: `${appUrl}/workspaces/${workspaceId}/sessions/${session.id}`,
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      grade: gradeTrial(testCase, outcome),
      usage: receipts.usage,
      writeAttempts: writeAttempts(receipts.tools),
      error: null,
    };
  } catch (error) {
    const finished = Date.now();
    return {
      ...base,
      sessionId,
      chatUrl: sessionId ? `${appUrl}/workspaces/${workspaceId}/sessions/${sessionId}` : null,
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      grade: {
        status: "harness_error",
        verdict: null,
        findings: 0,
        caught: null,
        bugs: [],
        mentioned: null,
        falseAlarms: null,
        otherFindings: null,
        reasons: ["the trial failed before grading"],
      },
      usage: EMPTY_USAGE,
      writeAttempts: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function readRecords(file: string): TrialRecord[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as TrialRecord);
}

/** Trials in an order that runs every arm of a case side by side, trial by trial. */
export function planJobs(
  cases: readonly ReviewCase[],
  arms: readonly Arm[],
  trials: number,
): Job[] {
  const jobs: Job[] = [];
  for (let trial = 1; trial <= trials; trial += 1) {
    for (const testCase of cases) for (const arm of arms) jobs.push({ testCase, arm, trial });
  }
  return jobs;
}

function writeReport(outDir: string, casesDir: string) {
  const records = readRecords(join(outDir, "results.jsonl"));
  const armOrder = existsSync(join(outDir, "arms.json"))
    ? (JSON.parse(readFileSync(join(outDir, "arms.json"), "utf8")) as { name: string }[]).map(
        (arm) => arm.name,
      )
    : [];
  const summary = summarize(records, armOrder);
  writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  writeFileSync(join(outDir, "summary.md"), renderSummary(summary, records, loadCases(casesDir)));
  console.log(readFileSync(join(outDir, "summary.md"), "utf8").split("\n## Cases")[0]);
  console.log(`wrote summary.md and summary.json in ${outDir}`);
}

async function runAll(flags: Map<string, string>) {
  const casesDir = flags.get("cases-dir") ?? DEFAULT_CASES;
  const cases = selectCases(loadCases(casesDir), flags.get("cases"));
  const arms = parseArms(flags.get("arms") ?? DEFAULT_ARMS);
  const trials = countFlag(flags.get("trials"), 3);
  const outDir =
    flags.get("out") ??
    join("reviewer-eval-results", new Date().toISOString().replace(/[:.]/g, "-"));
  const resultsFile = join(outDir, "results.jsonl");
  const options = {
    model: flags.get("model") ?? null,
    effort: flags.get("effort") ?? null,
    usageLimitMicros: usdMicros(flags.get("max-usd"), "max-usd"),
    timeoutMs: countFlag(process.env.OPENGENI_EVAL_TRIAL_TIMEOUT_MS, 45 * 60_000),
  };
  const budgetMicros = usdMicros(flags.get("budget-usd"), "budget-usd");

  const jobs = planJobs(cases, arms, trials);
  // Harness errors are retried on resume; their newer record replaces the old one.
  const recorded = latestRecords(readRecords(resultsFile));
  const done = new Set(
    recorded.filter((record) => record.grade.status !== "harness_error").map(trialKey),
  );
  const pending = jobs.filter(
    (job) => !done.has(trialKey({ caseId: job.testCase.id, arm: job.arm.name, trial: job.trial })),
  );
  console.log(
    `${pending.length} trials to do (${jobs.length - pending.length} already recorded) -> ${resultsFile}`,
  );
  if (flags.get("dry-run") === "true") {
    for (const job of pending) console.log(`${job.testCase.id} ${job.arm.name} #${job.trial}`);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "arms.json"),
    JSON.stringify(
      arms.map((arm) =>
        arm.kind === "agent"
          ? arm
          : { name: arm.name, kind: arm.kind, source: arm.source, instructions: arm.instructions },
      ),
      null,
      2,
    ),
  );
  const api = await new OpengeniApi(env("OPENGENI_EVAL_API_URL"), authFromEnv()).init();
  const workspaceId = env("OPENGENI_EVAL_REVIEW_WORKSPACE_ID");
  let spentMicros = recorded.reduce((sum, record) => sum + (record.usage.costMicros ?? 0), 0);
  let stoppedForBudget = false;
  const total = pending.length;
  let finished = 0;
  await Promise.all(
    Array.from({ length: countFlag(flags.get("concurrency"), 2) }, async () => {
      while (pending.length > 0) {
        if (budgetMicros !== null && spentMicros >= budgetMicros) {
          stoppedForBudget = true;
          return;
        }
        const job = pending.shift();
        if (!job) return;
        const record = await runJob(api, workspaceId, job, options, outDir);
        appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
        spentMicros += record.usage.costMicros ?? 0;
        finished += 1;
        const grade = record.grade;
        const result =
          grade.status !== "valid"
            ? grade.status.toUpperCase()
            : record.kind === "clean"
              ? `${grade.falseAlarms ?? 0} finding(s)`
              : grade.caught
                ? "CAUGHT"
                : "MISSED";
        console.log(
          `[${finished}/${total}] ${result} ${record.caseId} ${record.arm} #${record.trial} ${record.chatUrl ?? record.error ?? ""}`,
        );
      }
    }),
  );
  if (stoppedForBudget) {
    console.log(
      `stopped at the --budget-usd ceiling with ${pending.length} trial(s) left; run the same command with a higher ceiling to continue`,
    );
  }
  writeReport(outDir, casesDir);
}

/** Grades the stored answers again with the current grader and case files; starts no chat. */
function regradeAll(flags: Map<string, string>) {
  const outDir = flags.get("out") ?? env("OPENGENI_EVAL_OUT");
  const casesDir = flags.get("cases-dir") ?? DEFAULT_CASES;
  const cases = new Map(loadCases(casesDir).map((item) => [item.id, item]));
  const resultsFile = join(outDir, "results.jsonl");
  let regraded = 0;
  for (const record of latestRecords(readRecords(resultsFile))) {
    const testCase = cases.get(record.caseId);
    const file = outcomeFile(outDir, record);
    if (!testCase || !existsSync(file)) continue;
    const outcome = JSON.parse(readFileSync(file, "utf8")) as TrialOutcome;
    appendFileSync(
      resultsFile,
      `${JSON.stringify({ ...record, kind: testCase.kind, grade: gradeTrial(testCase, outcome) })}\n`,
    );
    regraded += 1;
  }
  console.log(`regraded ${regraded} trial(s)`);
  writeReport(outDir, casesDir);
}

async function main() {
  const { command, flags } = args(process.argv.slice(2));
  const casesDir = flags.get("cases-dir") ?? DEFAULT_CASES;
  if (command === "list") {
    for (const testCase of selectCases(loadCases(casesDir), flags.get("cases"))) {
      console.log(
        `${testCase.id}\t${testCase.kind}\t${testCase.pullRequest ? `#${testCase.pullRequest}` : ""}\t${testCase.title}`,
      );
    }
    return;
  }
  if (command === "run") return runAll(flags);
  if (command === "regrade") return regradeAll(flags);
  if (command === "report")
    return writeReport(flags.get("out") ?? env("OPENGENI_EVAL_OUT"), casesDir);
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  });
}
