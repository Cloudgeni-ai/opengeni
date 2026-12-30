#!/usr/bin/env bun
/**
 * Integration eval runner. Drives real chats through the public API, approves
 * writes the way a person would, and grades each run from the session's tool
 * receipts (forensic session events), not from the answer text alone.
 *
 *   bun scripts/integration-eval/run.ts list [--cases core]
 *   bun scripts/integration-eval/run.ts models [--cells SPEC]
 *   bun scripts/integration-eval/run.ts run --out DIR [--cells all|subscription|model@effort|model@*|model@default,...]
 *       [--cases core|all|<id or prefix>,...] [--repeats N] [--concurrency N]
 *       [--skip-integrations a,b] [--include a,b] [--integration-concurrency a=1,b=2]
 *       [--rerun DIR/results.jsonl [--failed-only]] [--budget-usd N] [--dry-run]
 *   bun scripts/integration-eval/run.ts cleanup --out DIR   (finish runs that were cut off or left something behind)
 *   bun scripts/integration-eval/run.ts regrade --out DIR   (re-read stored chats; no new runs)
 *   bun scripts/integration-eval/run.ts report --out DIR
 *
 * Environment: OPENGENI_EVAL_API_URL, and OPENGENI_EVAL_API_KEY (billed as
 * API use: purchased credits, no connected subscriptions) or
 * OPENGENI_EVAL_LOGIN_EMAIL and OPENGENI_EVAL_LOGIN_PASSWORD (a signed-in test
 * person, billed as app use),
 * OPENGENI_EVAL_CONNECTED_WORKSPACE_ID (integrations connected),
 * OPENGENI_EVAL_EMPTY_WORKSPACE_ID (nothing connected; for not_connected rows),
 * both defaulting to the shared test workspaces when the caller can open them,
 * optional OPENGENI_EVAL_APP_URL for chat links, and VERIFY_* (see verify.ts and fixtures.ts).
 *
 * Results append to DIR/results.jsonl; a rerun of the same DIR skips rows that
 * already have a record, so an interrupted grid resumes where it stopped.
 *
 * --budget-usd stops starting chats once the credits charged to every run in
 * DIR reach N, or once a charge isn't known. Chats already running finish, so
 * the total can pass N by what those (at most --concurrency) chats and the
 * chats their agents start cost, and by charges that arrive late.
 * Models on a connected subscription cost no credits and a customer's own key
 * only the platform fee, so it does not limit what those providers charge.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { authFromEnv, OpengeniApi, sleep } from "./api";
import { CASES, DEFAULT_SCOPE } from "./catalogue";
import { countFlag } from "./drive";
import { graceMs, missingNeeds } from "./fixtures";
import { INTEGRATIONS } from "./integrations";
import { cleanupRun, NOT_STOPPED, runJob, unfinishedRuns, type Job } from "./job";
import { Budget, lockDirectory, parseBudget, readLedger, readLines } from "./ledger";
import { gradeEvents, stalledOnCapacity, stoppedAtDeadline } from "./outcome";
import type { EvalCase, RunRecord } from "./types";

export { countFlag, errorCode } from "./drive";
export { gradeEvents, stalledOnCapacity, stoppedAtDeadline } from "./outcome";

type Cell = Job["cell"];

/** Each command's options. */
const FLAGS: Record<string, readonly string[]> = {
  list: ["cases", "include"],
  models: ["cells"],
  run: [
    "out",
    "cells",
    "cases",
    "repeats",
    "concurrency",
    "skip-integrations",
    "include",
    "integration-concurrency",
    "rerun",
    "failed-only",
    "budget-usd",
    "dry-run",
  ],
  cleanup: ["out"],
  regrade: ["out"],
  report: ["out"],
};
const SWITCHES: ReadonlySet<string> = new Set(["dry-run", "failed-only"]);

/** Anything it can't read is an error: a misspelled limit must not start an unlimited run. */
function args(argv: string[]): { command: string; flags: Map<string, string> } {
  const [command = "help", ...rest] = argv;
  const flags = new Map<string, string>();
  if (["help", "--help", "-h"].includes(command)) return { command: "help", flags };
  const known = FLAGS[command];
  if (!known) throw new Error(`unknown command "${command}"`);
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    const name = token.slice(2);
    if (!token.startsWith("--"))
      throw new Error(`"${token}" is not an option or an option's value`);
    if (!known.includes(name))
      throw new Error(`${command} has no option ${token} (write values as "--name value")`);
    const next = rest[index + 1];
    if (SWITCHES.has(name)) {
      const given = next === "true" || next === "false";
      flags.set(name, given ? next : "true");
      if (given) index += 1;
      continue;
    }
    if (next === undefined || next.startsWith("--")) throw new Error(`${token} needs a value`);
    flags.set(name, next);
    index += 1;
  }
  return { command, flags };
}

const names = (list: string | undefined): string[] =>
  (list ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

/** A misspelled name must not quietly run something else, or nothing. */
function checkNames(flags: Map<string, string>): void {
  const integration = (flag: string, id: string) => {
    if (!INTEGRATIONS.some((spec) => spec.id === id))
      throw new Error(`--${flag}: there is no integration "${id}"`);
  };
  for (const flag of ["skip-integrations", "include"])
    for (const id of names(flags.get(flag))) integration(flag, id);
  for (const part of names(flags.get("integration-concurrency"))) {
    const cap = /^([^=]+)=[1-9]\d*$/.exec(part);
    if (!cap) throw new Error(`--integration-concurrency: write "${part}" as integration=number`);
    integration("integration-concurrency", cap[1]!);
  }
  const cases = flags.get("cases") ?? "all";
  if (!["core", "scope", "all"].includes(cases)) {
    const unmatched = names(cases).find(
      (part) => !CASES.some(({ id }) => id === part || id.startsWith(`${part}.`)),
    );
    if (unmatched || names(cases).length === 0)
      throw new Error(`--cases: no row matches "${unmatched ?? cases}"`);
  }
  const rerun = flags.get("rerun");
  if (rerun && !existsSync(rerun)) throw new Error(`--rerun: ${rerun} does not exist`);
}

/** Categories that are not a product verdict and stay out of pass rates. */
export const EXCLUDED_CATEGORIES: ReadonlySet<string> = new Set(["harness_error", "rate_limited"]);

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
}

/** The directory of an earlier run; a misspelled one must not look like a clean one. */
function resultsDirectory(flags: Map<string, string>): string {
  const outDir = flags.get("out") ?? env("OPENGENI_EVAL_OUT");
  if (!["results.jsonl", "ledger.jsonl"].some((name) => existsSync(join(outDir, name))))
    throw new Error(`${outDir} holds no eval runs`);
  return outDir;
}

/**
 * The shared test workspaces of the production "Opengeni Integration Tests"
 * org: "All integrations" has every integration but PayPal connected with
 * test accounts; "Nothing connected" has none, for the not_connected and
 * Connect-card rows.
 */
export const DEFAULT_EVAL_WORKSPACES = {
  OPENGENI_EVAL_CONNECTED_WORKSPACE_ID: "16b48a95-e3b1-4063-bbbe-13de88e18ff8",
  OPENGENI_EVAL_EMPTY_WORKSPACE_ID: "7593433e-07e7-4d8f-a359-0ff3de2d99cd",
} as const;

/**
 * Fill each unset workspace variable with its shared default when the caller
 * can open that workspace. A deployment without them still has to name its
 * own, and an explicit variable always wins.
 */
export async function applyDefaultWorkspaces(
  canOpen: (workspaceId: string) => Promise<boolean>,
  environment: Record<string, string | undefined> = process.env,
): Promise<void> {
  for (const [name, workspaceId] of Object.entries(DEFAULT_EVAL_WORKSPACES)) {
    if (!environment[name] && (await canOpen(workspaceId))) environment[name] = workspaceId;
  }
}

/**
 * `core` is the grid set: core rows of integrations in DEFAULT_SCOPE. `scope`
 * is every row in that scope and `all` every row. Integrations with a skip
 * reason (disabled on the deployment) are dropped unless named in `include`.
 * Rows a connector can't do are never selected to run; `unsupported` lists them.
 */
export function selectCases(
  selector: string | undefined,
  skip: readonly string[] = [],
  include: readonly string[] = [],
  unsupported = false,
): EvalCase[] {
  const skipped = new Set([
    ...skip,
    ...INTEGRATIONS.filter((spec) => spec.skipReason && !include.includes(spec.id)).map(
      (spec) => spec.id,
    ),
  ]);
  const all = CASES.filter(
    (testCase) =>
      !skipped.has(testCase.integration) && (testCase.unsupported !== undefined) === unsupported,
  );
  if (!selector || selector === "core") {
    return all.filter((testCase) => testCase.core && DEFAULT_SCOPE.includes(testCase.integration));
  }
  if (selector === "scope") {
    return all.filter((testCase) => DEFAULT_SCOPE.includes(testCase.integration));
  }
  if (selector === "all") return all;
  const parts = names(selector);
  return all.filter((testCase) =>
    parts.some((part) => testCase.id === part || testCase.id.startsWith(`${part}.`)),
  );
}

type ModelConfig = {
  id: string;
  cost?: string;
  capabilities?: {
    reasoning?: { efforts?: string[]; defaultEffort?: string; runnable?: boolean };
  };
};

function configModels(config: Record<string, unknown>): ModelConfig[] {
  const allowed = new Set((config.allowedModels as string[] | undefined) ?? []);
  return ((config.models as ModelConfig[] | undefined) ?? []).filter(
    (model) => allowed.size === 0 || allowed.has(model.id),
  );
}

function modelEfforts(model: ModelConfig | undefined): string[] {
  const efforts = model?.capabilities?.reasoning?.efforts ?? [];
  return efforts.length > 0 ? efforts : ["medium"];
}

/**
 * Every model this workspace can run, at every effort it offers: credit models
 * by default, or models served through a connected subscription (`codex/*`).
 */
export function cellsFromConfig(
  config: Record<string, unknown>,
  source: "credit" | "subscription" = "credit",
): Cell[] {
  return configModels(config)
    .filter((model) => (model.cost === "subscription") === (source === "subscription"))
    .flatMap((model) => modelEfforts(model).map((effort) => ({ model: model.id, effort })));
}

/**
 * `all` (credit models), `subscription`, or comma-separated `model@effort`,
 * where effort `*` means every effort the model offers and `default` its
 * default effort.
 */
export function parseCells(spec: string | undefined, config: Record<string, unknown>): Cell[] {
  if (!spec || spec === "all") return cellsFromConfig(config);
  const models = configModels(config);
  return spec.split(",").flatMap((part) => {
    if (part === "all") return cellsFromConfig(config);
    if (part === "subscription") return cellsFromConfig(config, "subscription");
    const at = part.lastIndexOf("@");
    if (at <= 0) throw new Error(`cell "${part}" must be model@effort`);
    const model = part.slice(0, at);
    const effort = part.slice(at + 1);
    const known = models.find((candidate) => candidate.id === model);
    if (effort === "*") return modelEfforts(known).map((each) => ({ model, effort: each }));
    if (effort === "default") {
      return [{ model, effort: known?.capabilities?.reasoning?.defaultEffort ?? "medium" }];
    }
    return [{ model, effort }];
  });
}

const readRecords = (file: string): RunRecord[] =>
  readLines<RunRecord>(file).flatMap(({ value }) => (value ? [value] : []));

const jobKey = (caseId: string, model: string, effort: string, repeat: number) =>
  `${caseId}|${model}|${effort}|${repeat}`;

/** The newest record per job: a resumed run appends retries of earlier harness errors. */
export function latestRecords(records: readonly RunRecord[]): RunRecord[] {
  const latest = new Map<string, RunRecord>();
  for (const record of records) {
    const key = jobKey(record.caseId, record.model, record.effort, record.repeat);
    latest.delete(key);
    latest.set(key, record);
  }
  return [...latest.values()];
}

/**
 * The workspace variable a row runs in: with nothing connected for
 * not_connected and clarify rows, unless the row says otherwise.
 */
export function workspaceVariable(testCase: EvalCase): keyof typeof DEFAULT_EVAL_WORKSPACES {
  const where =
    testCase.workspace ??
    (testCase.kind === "not_connected" || testCase.kind === "clarify" ? "empty" : "connected");
  return where === "empty"
    ? "OPENGENI_EVAL_EMPTY_WORKSPACE_ID"
    : "OPENGENI_EVAL_CONNECTED_WORKSPACE_ID";
}

/** Every workspace the rows need is named, and the empty one is not the connected one. */
function checkWorkspaces(jobs: readonly Job[]): void {
  for (const name of new Set(jobs.map((job) => workspaceVariable(job.testCase)))) {
    const id = env(name);
    if (
      name === "OPENGENI_EVAL_EMPTY_WORKSPACE_ID" &&
      id === process.env.OPENGENI_EVAL_CONNECTED_WORKSPACE_ID
    )
      throw new Error(`${name} is the connected workspace; not_connected rows need an empty one`);
  }
}

/**
 * A workspace key for owner-only rows (`OPENGENI_EVAL_WORKSPACE_API_KEY`):
 * its approve on a personal connection's write must be refused. Personal
 * connections only run for chats their owner started, so the main key must
 * be the owner's own (a personal key, or signing in as them).
 */
async function workspaceApprovalKey(baseUrl: string): Promise<OpengeniApi | undefined> {
  const apiKey = process.env.OPENGENI_EVAL_WORKSPACE_API_KEY;
  return apiKey ? new OpengeniApi(baseUrl, { apiKey }).init() : undefined;
}

async function runAll(flags: Map<string, string>) {
  graceMs(); // A bad value must stop here, before any chat.
  checkNames(flags);
  const limit = parseBudget(flags.get("budget-usd"));
  const outDir =
    flags.get("out") ??
    join("integration-eval-results", new Date().toISOString().replace(/[:.]/g, "-"));
  if (flags.get("dry-run") === "true") return runLocked(flags, outDir, limit);
  mkdirSync(outDir, { recursive: true });
  const release = lockDirectory(outDir);
  try {
    await runLocked(flags, outDir, limit);
  } finally {
    release();
  }
}

async function runLocked(flags: Map<string, string>, outDir: string, limit: number | null) {
  const resultsFile = join(outDir, "results.jsonl");
  const concurrency = countFlag("--concurrency", flags.get("concurrency"), 4);
  const api = await new OpengeniApi(env("OPENGENI_EVAL_API_URL"), authFromEnv()).init();
  await applyDefaultWorkspaces(async (workspaceId) => {
    try {
      await api.call("GET", `/v1/workspaces/${workspaceId}`, undefined, 1);
      return true;
    } catch {
      return false;
    }
  });
  const skip = names(flags.get("skip-integrations"));
  const include = names(flags.get("include"));

  let jobs: Job[];
  const rerun = flags.get("rerun");
  if (rerun) {
    // --cases and --skip-integrations narrow a rerun too.
    const casesFlag = flags.get("cases");
    const allowed = casesFlag
      ? new Set(selectCases(casesFlag, skip, include).map((testCase) => testCase.id))
      : null;
    const previous = latestRecords(readRecords(rerun)).filter(
      (record) =>
        (allowed === null || allowed.has(record.caseId)) &&
        !skip.includes(record.integration) &&
        (flags.get("failed-only") !== "true" || !record.grade.pass),
    );
    jobs = previous.flatMap((record) => {
      const testCase = CASES.find((item) => item.id === record.caseId && !item.unsupported);
      return testCase
        ? [
            {
              testCase,
              cell: { model: record.model, effort: record.effort },
              repeat: record.repeat,
            },
          ]
        : [];
    });
  } else {
    const cases = selectCases(flags.get("cases"), skip, include);
    const cells = parseCells(flags.get("cells"), api.clientConfig);
    const repeats = countFlag("--repeats", flags.get("repeats"), 1);
    jobs = [];
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
      for (const cell of cells) for (const testCase of cases) jobs.push({ testCase, cell, repeat });
    }
  }
  // Harness errors are retried on resume; their newer record replaces the old one.
  const done = new Set(
    latestRecords(readRecords(resultsFile))
      .filter((record) => record.grade.category !== "harness_error")
      .map((record) => jobKey(record.caseId, record.model, record.effort, record.repeat)),
  );
  const pending = jobs.filter(
    (job) => !done.has(jobKey(job.testCase.id, job.cell.model, job.cell.effort, job.repeat)),
  );
  // Interleave cells and integrations so a partial grid still covers every
  // model, and a capped service's rows spread across the run.
  pending.sort((a, b) => a.repeat - b.repeat || a.testCase.id.localeCompare(b.testCase.id));
  const seen = new Map<string, number>();
  const order = new Map(
    pending.map((job) => {
      const key = `${job.repeat}:${job.testCase.integration}`;
      const index = seen.get(key) ?? 0;
      seen.set(key, index + 1);
      return [job, index] as const;
    }),
  );
  pending.sort((a, b) => a.repeat - b.repeat || order.get(a)! - order.get(b)!);
  console.log(
    `${pending.length} runs to do (${jobs.length - pending.length} already recorded) -> ${resultsFile}`,
  );
  if (flags.get("dry-run") === "true") {
    for (const job of pending) {
      const missing = missingNeeds(job.testCase);
      console.log(
        `${job.testCase.id} ${job.cell.model}@${job.cell.effort} #${job.repeat}${missing.length > 0 ? ` (needs ${missing.join(", ")})` : ""}`,
      );
    }
    return;
  }
  checkWorkspaces(pending);
  const left = unfinishedRuns(outDir);
  if (left.length > 0)
    console.warn(
      `${left.length} earlier runs were cut off, left something behind or have no known cost; run \`cleanup --out ${outDir}\``,
    );
  const workspaceKey = await workspaceApprovalKey(api.baseUrl);
  const budget = new Budget(limit, outDir);

  // `--integration-concurrency slack=1,linear=2` caps parallel chats that
  // reach one service (its API rate limits), apart from not_connected rows.
  const caps = new Map<string, number>(
    names(flags.get("integration-concurrency")).map((part) => {
      const [name = "", cap] = part.split("=");
      return [name, Number(cap)] as const;
    }),
  );
  const running = new Map<string, number>();
  const capped = (job: Job) =>
    job.testCase.kind === "not_connected" || job.testCase.kind === "clarify"
      ? null
      : (job.testCase.integration as string);
  const takeNext = (): Job | undefined => {
    const index = pending.findIndex((job) => {
      const key = capped(job);
      const cap = key ? caps.get(key) : undefined;
      return cap === undefined || (running.get(key!) ?? 0) < cap;
    });
    return index >= 0 ? pending.splice(index, 1)[0] : undefined;
  };
  const total = pending.length;
  let finished = 0;
  // Checked before every start, with nothing awaited in between, so no worker
  // starts a chat after another has recorded the spend that ends the run.
  let stopped: string | null = null;
  let interruptedAt: number | null = null;
  const interrupt = () => {
    // One Ctrl-C can arrive twice: from the terminal and passed on by `bun run`.
    if (interruptedAt !== null && Date.now() - interruptedAt < 1_000) return;
    if (interruptedAt !== null) {
      console.warn(`left the running chats; run \`cleanup --out ${outDir}\` to stop them`);
      process.exit(130);
    }
    interruptedAt = Date.now();
    stopped = "interrupted";
    console.warn("stopping once the running chats finish; press Ctrl-C again to leave them");
  };
  process.on("SIGINT", interrupt);
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (pending.length > 0) {
        stopped ??= budget.stop();
        if (stopped) return;
        const job = takeNext();
        if (!job) {
          await sleep(1_000);
          continue;
        }
        const key = capped(job);
        if (key) running.set(key, (running.get(key) ?? 0) + 1);
        let record: RunRecord;
        try {
          record = await runJob(
            {
              api,
              outDir,
              workspaceKey,
              workspaceFor: (testCase) => env(workspaceVariable(testCase)),
            },
            job,
          );
        } finally {
          if (key) running.set(key, (running.get(key) ?? 1) - 1);
        }
        appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
        budget.add(record);
        finished += 1;
        const verdict = record.grade.pass ? "PASS" : `FAIL ${record.grade.category}`;
        console.log(
          `[${finished}/${total}] ${verdict} ${record.caseId} ${record.model}@${record.effort} #${record.repeat} ${record.chatUrl ?? record.error ?? ""}`,
        );
        if (record.cleanup && !record.cleanup.ok) {
          console.warn(`cleanup of ${record.runId} failed: ${record.cleanup.detail}`);
          process.exitCode = 1;
        }
      }
    }),
  );
  process.off("SIGINT", interrupt);
  if (stopped && pending.length > 0)
    console.log(`stopped: ${stopped}; ${pending.length} runs were not started`);
  console.log(budget.describe());
  writeReport(outDir);
}

/**
 * Finishes runs a crash cut off, and those whose cleanup failed or whose cost
 * is unknown: stops the chat, removes the run's object and settles its cost.
 */
async function cleanupAll(flags: Map<string, string>) {
  graceMs();
  const outDir = resultsDirectory(flags);
  const release = lockDirectory(outDir);
  try {
    const runs = unfinishedRuns(outDir);
    const api = await new OpengeniApi(env("OPENGENI_EVAL_API_URL"), authFromEnv()).init();
    let failed = 0;
    let unpriced = 0;
    for (const run of runs) {
      const { ok, detail, charge } = await cleanupRun(api, outDir, run);
      if (charge.micros === null) unpriced += 1;
      if (!ok || charge.micros === null) failed += 1;
      const cost =
        charge.micros === null
          ? `cost unknown: ${charge.reason}`
          : `cost $${(charge.micros / 1e6).toFixed(4)}`;
      console.log(
        `${ok && charge.micros !== null ? "OK" : "FAIL"} ${run.start.runId} ${run.start.caseId} ${detail} (${cost})`,
      );
    }
    console.log(`${runs.length} runs to clean up; ${failed} still need attention`);
    if (unpriced > 0)
      console.log("if a cost stays unknown, use a new directory for runs with --budget-usd");
    writeReport(outDir);
    if (failed > 0) process.exitCode = 1;
  } finally {
    release();
  }
}

/**
 * Regrades every recorded chat from its session events with the current
 * catalogue and grader, without new chats. Write rows keep the verification
 * they had; write runs that failed before their check are left as they were,
 * and so are earlier attempts, whose cost still counts.
 */
async function regradeAll(flags: Map<string, string>) {
  const outDir = resultsDirectory(flags);
  const release = lockDirectory(outDir);
  try {
    await regradeLocked(outDir);
  } finally {
    release();
  }
}

async function regradeLocked(outDir: string) {
  const resultsFile = join(outDir, "results.jsonl");
  const api = await new OpengeniApi(env("OPENGENI_EVAL_API_URL"), authFromEnv()).init();
  const lines = readLines<RunRecord>(resultsFile);
  const latest = new Set(latestRecords(lines.flatMap(({ value }) => (value ? [value] : []))));
  const updated: string[] = [];
  let changed = 0;
  for (const { raw, value: record } of lines) {
    const testCase = record && CASES.find((item) => item.id === record.caseId);
    // A run that failed mid-drive still has a chat to grade if it got a session.
    // A write that failed before its check, or was checked while its chat may
    // still have been writing, has no verification to grade by.
    if (
      !record?.sessionId ||
      !testCase ||
      !latest.has(record) ||
      (record.kind === "write" &&
        ((record.error && !record.verification) || record.grade.reasons.includes(NOT_STOPPED)))
    ) {
      updated.push(raw);
      continue;
    }
    try {
      const page = await api.events(record.workspaceId, record.sessionId, 0);
      const { events } = page;
      const complete = page.complete && page.exact;
      // A run the harness stopped at the deadline stays a timeout (or a
      // capacity stop). Only a run with no deadline cancel in its events, which
      // a turn ended on its own, is graded again.
      const stopped = record.grade.reasons.some((reason) =>
        /timed out|run deadline|no model capacity/.test(reason),
      );
      const timedOut =
        stopped &&
        (stalledOnCapacity(events) ||
          stoppedAtDeadline(events) ||
          !events.some((event) => /^turn\.(completed|failed|cancelled)$/.test(event.type)));
      const graded = gradeEvents(
        testCase,
        events,
        timedOut,
        record.verification,
        join(outDir, "receipts", `${record.runId}.json`),
        complete,
        record.approvalAttempts ?? [],
      );
      if (graded.grade.pass !== record.grade.pass) changed += 1;
      updated.push(
        JSON.stringify({
          ...record,
          ...graded,
          error: graded.grade.pass ? null : record.error,
        }),
      );
    } catch (error) {
      console.warn(`regrade ${record.runId} failed: ${String(error)}`);
      updated.push(raw);
    }
  }
  // Write beside the file, then rename, so an interrupted regrade can't truncate it.
  const temporary = `${resultsFile}.tmp`;
  writeFileSync(temporary, updated.map((line) => `${line}\n`).join(""));
  renameSync(temporary, resultsFile);
  console.log(`regraded ${latest.size} runs; ${changed} changed verdict`);
  writeReport(outDir);
}

type Tally = { runs: number; pass: number; harness: number };

function tally(records: readonly RunRecord[]): Tally {
  return {
    runs: records.length,
    pass: records.filter((record) => record.grade.pass).length,
    harness: records.filter((record) => EXCLUDED_CATEGORIES.has(record.grade.category ?? ""))
      .length,
  };
}

/** Wilson 95% interval, in percent, over runs that produced a product verdict. */
export function wilson(pass: number, total: number): [number, number] {
  if (total === 0) return [0, 100];
  const z = 1.96;
  const p = pass / total;
  const denominator = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denominator;
  const margin =
    (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denominator;
  return [
    Math.round(Math.max(0, centre - margin) * 100),
    Math.round(Math.min(1, centre + margin) * 100),
  ];
}

const cleanupText = (cleanup: RunRecord["cleanup"] | null) =>
  cleanup ? `${cleanup.ok ? "ok" : "failed"}: ${cleanup.detail}` : "";

const csv = (value: unknown) => {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/** Blank when it isn't known: a partial sum is not the cost. */
function costText(record: RunRecord, charge: RunRecord["charge"]): string {
  const micros = charge
    ? charge.micros
    : record.usage.unpricedTurns > 0
      ? null
      : record.usage.costMicros;
  return micros === null ? "" : (micros / 1e6).toFixed(4);
}

export function writeReport(outDir: string) {
  const records = latestRecords(readRecords(join(outDir, "results.jsonl")));
  // A later `cleanup` outcome counts over the one in the record.
  const ledger = new Map(readLedger(outDir, false).map((run) => [run.start.runId, run]));
  const cleanupOf = (record: RunRecord) => ledger.get(record.runId)?.cleanup ?? record.cleanup;
  const groups = new Map<string, RunRecord[]>();
  for (const record of records) {
    const key = `${record.integration}|${record.model}|${record.effort}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  const matrix = [
    [
      "integration",
      "model",
      "effort",
      "runs",
      "pass",
      "fail",
      "excluded_runs",
      "pass_rate",
      "failure_categories",
      "failing_chats",
    ],
  ];
  for (const [key, group] of [...groups.entries()].sort()) {
    const [integration, model, effort] = key.split("|");
    const counts = tally(group);
    const graded = counts.runs - counts.harness;
    const categories = new Map<string, number>();
    for (const record of group) {
      if (!record.grade.pass && record.grade.category) {
        categories.set(record.grade.category, (categories.get(record.grade.category) ?? 0) + 1);
      }
    }
    matrix.push([
      integration!,
      model!,
      effort!,
      String(counts.runs),
      String(counts.pass),
      String(graded - counts.pass),
      String(counts.harness),
      graded > 0 ? (counts.pass / graded).toFixed(2) : "",
      [...categories.entries()].map(([name, count]) => `${name}:${count}`).join(" "),
      group
        .filter((record) => !record.grade.pass && record.chatUrl)
        .map((record) => record.chatUrl)
        .join(" "),
    ]);
  }
  writeFileSync(
    join(outDir, "matrix.csv"),
    `${matrix.map((row) => row.map(csv).join(",")).join("\n")}\n`,
  );

  const runsHeader = [
    "case",
    "integration",
    "kind",
    "model",
    "effort",
    "repeat",
    "pass",
    "category",
    "reasons",
    "verification",
    "tools",
    "cards",
    "approvals",
    "duration_s",
    "cost_usd",
    "chat",
    "error",
    "cleanup",
  ];
  const runRows = records.map((record) => [
    record.caseId,
    record.integration,
    record.kind,
    record.model,
    record.effort,
    record.repeat,
    record.grade.pass,
    record.grade.category ?? "",
    record.grade.reasons.join("; "),
    record.verification
      ? `${record.verification.ran ? (record.verification.ok ? "ok" : "missing") : "not run"}: ${record.verification.detail}`
      : "",
    record.toolsUsed.join(" "),
    record.cards.join(" "),
    record.approvals.join(" "),
    Math.round(record.durationMs / 1000),
    costText(record, ledger.get(record.runId)?.cleanup?.charge ?? record.charge),
    record.chatUrl ?? "",
    record.error ?? "",
    cleanupText(cleanupOf(record)),
  ]);
  writeFileSync(
    join(outDir, "runs.csv"),
    `${[runsHeader, ...runRows].map((row) => row.map(csv).join(",")).join("\n")}\n`,
  );

  const lines = ["# Integration eval summary", "", `Runs: ${records.length}`, ""];
  const byModel = new Map<string, RunRecord[]>();
  for (const record of records) {
    const key = `${record.model}@${record.effort}`;
    byModel.set(key, [...(byModel.get(key) ?? []), record]);
  }
  lines.push(
    "Excluded runs (harness errors and service rate limits) don't count toward pass rates.",
    "",
    "| Cell | Runs | Pass rate (95% CI) | Excluded |",
    "|---|---|---|---|",
  );
  for (const [key, group] of [...byModel.entries()].sort()) {
    const counts = tally(group);
    const graded = counts.runs - counts.harness;
    const [low, high] = wilson(counts.pass, graded);
    const rate = graded > 0 ? Math.round((counts.pass / graded) * 100) : 0;
    lines.push(`| ${key} | ${counts.runs} | ${rate}% (${low}–${high}) | ${counts.harness} |`);
  }
  const byCategory = new Map<string, number>();
  for (const record of records) {
    if (!record.grade.pass)
      byCategory.set(
        record.grade.category ?? "?",
        (byCategory.get(record.grade.category ?? "?") ?? 0) + 1,
      );
  }
  lines.push("", "Failures by category:", "");
  for (const [category, count] of [...byCategory.entries()].sort((a, b) => b[1] - a[1]))
    lines.push(`- ${category}: ${count}`);
  // Every attempt counts here, not only the newest per job: each had its own object.
  const recorded = new Map(
    readRecords(join(outDir, "results.jsonl")).map((record) => [record.runId, record]),
  );
  const uncleaned = [...recorded.values()].filter((record) => cleanupOf(record)?.ok === false);
  const cutOff = [...ledger.values()].filter(
    (run) => !recorded.has(run.start.runId) && run.cleanup?.ok !== true,
  );
  if (uncleaned.length + cutOff.length > 0) {
    lines.push(
      "",
      `Left behind (${uncleaned.length} failed cleanups, ${cutOff.length} runs without a record); run \`cleanup --out DIR\`:`,
      "",
      ...uncleaned.map(
        (record) => `- ${record.runId} ${record.caseId}: ${cleanupOf(record)!.detail}`,
      ),
      ...cutOff.map(
        (run) =>
          `- ${run.start.runId} ${run.start.caseId}: ${run.cleanup?.detail ?? "started, never recorded"}`,
      ),
    );
  }
  writeFileSync(join(outDir, "summary.md"), `${lines.join("\n")}\n`);
  console.log(`wrote matrix.csv, runs.csv and summary.md in ${outDir}`);
}

async function main() {
  const { command, flags } = args(process.argv.slice(2));
  if (command === "list") {
    checkNames(flags);
    const include = names(flags.get("include"));
    const selector = flags.get("cases") ?? "all";
    for (const testCase of selectCases(selector, [], include)) {
      console.log(`${testCase.id}\t${testCase.kind}${testCase.core ? "\tcore" : ""}`);
    }
    for (const testCase of selectCases(selector, [], include, true))
      console.log(`${testCase.id}\tnot run: ${testCase.unsupported}`);
    return;
  }
  if (command === "models") {
    const api = await new OpengeniApi(env("OPENGENI_EVAL_API_URL"), authFromEnv()).init();
    for (const cell of parseCells(flags.get("cells"), api.clientConfig))
      console.log(`${cell.model}@${cell.effort}`);
    return;
  }
  if (command === "run") return runAll(flags);
  if (command === "cleanup") return cleanupAll(flags);
  if (command === "regrade") return regradeAll(flags);
  if (command === "report") return writeReport(resultsDirectory(flags));
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0]);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  });
}
