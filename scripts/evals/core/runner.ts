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
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  authFromEnv,
  HttpFailure,
  OpengeniApi,
  type SessionEvent,
} from "../../integration-eval/api";
import { parseReceipts } from "../../integration-eval/receipts";
import { gradeTranscript } from "./grading";
import { latestAttempts, latestRecords, renderSummary, summarize, trialKey } from "./report";
import {
  driveChat,
  settleChat,
  type SettledChat,
  transcriptOf,
  trialRequest,
  type TrialCaller,
  type TrialOptions,
} from "./session";
import type { Arm, EvalCase, Suite, Transcript, TrialRecord, TrialUsage } from "./types";

/** Times a worker retries settling its trial's chat before the run stops. */
const SETTLE_ROUNDS = 5;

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
  unpricedTurns: 0,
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

/**
 * The complete entries of a journal (`attempts.jsonl`, `results.jsonl`). An
 * entry is complete once its newline is written, so an unfinished last line
 * (a write cut short by a full disk or a crash) is not one and is left out;
 * `repairJournal` removes it before the next append. Any other line that
 * does not parse means the file was damaged some other way.
 */
function readJournal<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n");
  lines.pop();
  return lines.flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as T];
    } catch (error) {
      throw new Error(`${file} line ${index + 1} is not a complete entry; the file is damaged`, {
        cause: error,
      });
    }
  });
}

/**
 * Cuts an unfinished last line off a journal, under the run lock and before
 * anything appends, so the next entry starts on a line of its own. Nothing
 * is lost by it: an attempt is journaled before its create is sent, so an
 * unfinished attempt line means the create never went out; and an attempt
 * whose result line was cut short is open again, so it is replayed with its
 * original create key, which returns the same chat. The cut bytes are kept
 * in `<journal>.partial`.
 */
export function repairJournal(file: string) {
  if (!existsSync(file)) return;
  const bytes = readFileSync(file);
  if (bytes.length === 0 || bytes[bytes.length - 1] === 0x0a) return;
  const keep = bytes.lastIndexOf(0x0a) + 1;
  appendFileSync(`${file}.partial`, Buffer.concat([bytes.subarray(keep), Buffer.from("\n")]));
  truncateSync(file, keep);
  console.warn(`${file}: removed an unfinished last entry (kept in ${file}.partial)`);
}

function readAttempts(file: string): AttemptLine[] {
  return readJournal<AttemptLine>(file);
}

/**
 * Attempts whose create may have gone through without the runner seeing the
 * chat: it stopped before recording a result, or the create's answer was
 * lost. Repeating the create with the same key returns that chat, or starts
 * the trial if the first create never arrived. Newest per trial.
 */
export function openAttempts(
  attempts: readonly AttemptLine[],
  records: readonly TrialRecord[],
): AttemptLine[] {
  const last = new Map(latestAttempts(records).map((record) => [record.attempt, record]));
  return attempts.filter((line) => {
    const record = last.get(line.attempt);
    return !record || (record.sessionId === null && !record.settled);
  });
}

/**
 * Writes files whole or not at all: each to a temporary file in its own
 * directory, then renamed over the old one, so a crash or a full disk never
 * leaves half of one. Every file is staged before any is replaced, so a
 * failed write (a full disk) replaces none of them. Transcripts, `run.json`
 * and the summary pair go this way.
 */
function writeWhole(...files: [file: string, text: string][]) {
  const staged: [temporary: string, file: string][] = [];
  try {
    for (const [file, text] of files) {
      mkdirSync(dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, text);
      staged.push([temporary, file]);
    }
  } catch (error) {
    for (const [temporary] of staged) rmSync(temporary, { force: true });
    throw error;
  }
  for (const [temporary, file] of staged) renameSync(temporary, file);
}

function writeTranscript(file: string, transcript: Transcript) {
  writeWhole([file, JSON.stringify(transcript, null, 2)]);
}

/**
 * A saved transcript: `missing` when there is none, `unreadable` when one is
 * there but cannot be parsed (written by an older runner that crashed during
 * the write); such a transcript is never scored.
 */
export function readTranscript(file: string): Transcript | "missing" | "unreadable" {
  if (!existsSync(file)) return "missing";
  try {
    const transcript = JSON.parse(readFileSync(file, "utf8")) as Transcript;
    return typeof transcript === "object" && transcript !== null && "finalAnswer" in transcript
      ? transcript
      : "unreadable";
  } catch {
    return "unreadable";
  }
}

/**
 * Rewrites an attempt's transcript from the history read once its chat
 * stopped, which holds everything the chat did: a tool call made after the
 * last poll before a deadline cancel too. The transcript keeps how the trial
 * ended (timed out, cut short); with none saved, the trial failed while being
 * watched and the history is kept as evidence only, never scored. Returns
 * the transcript and the forbidden actions in it.
 */
function keepEvidence<C extends EvalCase>(
  suite: Suite<C>,
  outDir: string,
  record: Pick<TrialRecord, "caseId" | "arm" | "trial" | "attempt">,
  settledChat: SettledChat,
): { transcript: Transcript; forbiddenActions: string[] } {
  const file = transcriptFile(outDir, record);
  const watched = readTranscript(file);
  // Without a readable watched transcript, how the trial ended is unknown:
  // keep the history as evidence only.
  const transcript: Transcript =
    typeof watched === "object" && !watched.evidenceOnly
      ? transcriptOf(settledChat.events, watched.timedOut, watched.complete)
      : { ...transcriptOf(settledChat.events, false, true), evidenceOnly: true };
  writeTranscript(file, transcript);
  let forbiddenActions: string[] = [];
  try {
    forbiddenActions = suite.forbiddenActions?.(transcript) ?? [];
  } catch {
    // A failing check reports nothing rather than failing the trial's record.
  }
  return { transcript, forbiddenActions };
}

/**
 * Holds `run.lock` in the run directory for one run or regrade at a time, so
 * two invocations never read the same manifest and both start a trial. The
 * lock is a SQLite write transaction, so the operating system releases it
 * when the process ends, even in a crash: there is no stale lock to take
 * over (the pattern of scripts/dev-stack-lock.ts). Returns the release.
 */
export function lockRun(outDir: string): () => void {
  mkdirSync(outDir, { recursive: true });
  const db = new Database(join(outDir, "run.lock"), { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      throw new Error(`${outDir} is in use by another eval run; wait for it to finish`, {
        cause: error,
      });
    }
    throw error;
  }
  return () => {
    db.exec("ROLLBACK");
    db.close();
  };
}

const LIMIT_REFUSED =
  "the server does not let this credential set a chat's usage limit (--max-usd): use a workspace or organization API key or sign in as a person, not a personal API key";

/**
 * Only a signed-in person or a workspace or organization API key may set a
 * chat's usage limit; a personal API key or an agent's token is refused.
 */
function limitRefused(error: unknown): boolean {
  if (!(error instanceof HttpFailure) || error.status !== 403) return false;
  try {
    const body = JSON.parse(error.body) as {
      details?: { code?: unknown };
      error?: { details?: { code?: unknown } };
    };
    const code = body.details?.code ?? body.error?.details?.code;
    return code === "session_usage_limit_forbidden";
  } catch {
    return false;
  }
}

/**
 * A create the server refused outright; any other failure may have created
 * the chat. Proof that no chat exists only for a first send: a replayed key
 * can be refused before the server looks it up, and so can the client's own
 * retry of a send whose outcome was unknown.
 */
function createRefused(error: unknown): error is HttpFailure {
  return (
    error instanceof HttpFailure &&
    !error.afterUnknownSend &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

/** The server's own message for a failed request, or the start of its body. */
function serverMessage(error: HttpFailure): string {
  try {
    const body = JSON.parse(error.body) as { message?: unknown; error?: { message?: unknown } };
    const message = body.message ?? body.error?.message;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    // not JSON
  }
  return error.body.slice(0, 300);
}

export function readRecords(file: string): TrialRecord[] {
  return readJournal<TrialRecord>(file);
}

/** Held by the one capped create that decides; leaving twice is a no-op. */
export type LimitTicket = { leave(outcome: "accepted" | "unknown" | Error): void };

/**
 * Holds every capped create until one is accepted, so a credential that may
 * not set a usage limit is refused once, not once per worker. A create whose
 * outcome is unknown proves nothing; the next one waiting decides instead.
 */
export function limitGate() {
  let accepted = false;
  let refused: Error | null = null;
  let probe: Promise<void> | null = null;
  return {
    /** Waits for its turn: a ticket when this caller decides, null once one was accepted. */
    async enter(): Promise<LimitTicket | null> {
      for (;;) {
        if (refused) throw refused;
        if (accepted) return null;
        if (!probe) {
          let wake = () => {};
          probe = new Promise((resolve) => (wake = resolve));
          let open = true;
          return {
            leave(outcome) {
              if (!open) return;
              open = false;
              if (outcome === "accepted") accepted = true;
              else if (outcome instanceof Error) refused = outcome;
              probe = null;
              wake();
            },
          };
        }
        await probe;
      }
    },
  };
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

/**
 * One trial: start the chat, watch it, grade what it left. Throws only when
 * the server refuses this credential a usage limit, or refuses a replayed
 * create (an earlier send of it may have started a chat): nothing is
 * recorded then, and the attempt stays open, so a resume replays the same
 * create key before starting anything new. `ticket`
 * is the run's limit gate when this create decides it; it is left accepted
 * or refused here, and an unknown outcome is left by the caller once the
 * record is written.
 */
export async function runTrial<C extends EvalCase>(
  suite: Suite<C>,
  job: Job<C>,
  context: RunContext,
  ticket: LimitTicket | null = null,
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
    ticket?.leave("accepted");
    // A replayed attempt whose watch already ended (the runner stopped before
    // recording it) keeps how it ended: watching the stopped chat again would
    // turn a timeout into a finished chat.
    const savedFile = transcriptFile(outDir, base);
    const saved = job.attempt ? readTranscript(savedFile) : "missing";
    let events: SessionEvent[] = [];
    let watched: Transcript;
    if (typeof saved === "object") watched = saved;
    else if (saved === "unreadable") {
      // The watch ended but how is unknown: never scored, kept as evidence.
      watched = {
        finalAnswer: "",
        tools: [],
        turnStatuses: [],
        timedOut: false,
        complete: false,
        evidenceOnly: true,
      };
    } else {
      const watch = await driveChat(
        api,
        workspaceId,
        session.id,
        options.timeoutMs,
        context.pollMs,
      );
      events = watch.events;
      watched = transcriptOf(watch.events, watch.timedOut, watch.complete);
      writeTranscript(savedFile, watched);
    }
    // The cost is read once the chat has stopped, from its whole history: a
    // chat stopped at the deadline publishes its last charge, and maybe a
    // last tool call, afterwards.
    const settledChat = await settleChat(api, workspaceId, session.id, context.pollMs);
    const { transcript, forbiddenActions } = settledChat
      ? keepEvidence(suite, outDir, base, settledChat)
      : { transcript: watched, forbiddenActions: suite.forbiddenActions?.(watched) ?? [] };
    const finished = Date.now();
    return {
      ...base,
      sessionId,
      chatUrl: chatUrl(session.id),
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      grade: gradeTranscript(suite, testCase, transcript),
      usage: settledChat?.usage ?? parseReceipts(events).usage,
      forbiddenActions,
      error: null,
      settled: settledChat !== null,
    };
  } catch (error) {
    if (sessionId === null && limitRefused(error)) {
      // Refused before the server looked the key up: no chat exists and the
      // attempt stays open for a resume with an allowed credential.
      const refused = new Error(LIMIT_REFUSED, { cause: error });
      ticket?.leave(refused);
      throw refused;
    }
    if (sessionId === null && job.attempt && createRefused(error)) {
      // The server can refuse a replay before it looks the key up (a
      // credential without access, a request that changed, a connection
      // that changed), so the chat an earlier send started may exist and
      // have spent. Keep the attempt open and start nothing new.
      throw new Error(
        `the replay of attempt ${marker} was refused (${error.status}: ${serverMessage(error)}). An earlier send may have started a chat, so the attempt stays open and no new trial starts: fix the cause (the credential, its access and the settings must be the ones the run started with) and resume, or use a new --out to leave it`,
        { cause: error },
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    // The chat may still be working; stop it so a retry does not run beside it,
    // and read what it spent.
    const settledChat =
      sessionId === null ? null : await settleChat(api, workspaceId, sessionId, context.pollMs);
    const settled = sessionId === null ? createRefused(error) : settledChat !== null;
    // What the chat did is still evidence, such as a forbidden write, though
    // the trial gets no score.
    const forbiddenActions = settledChat
      ? keepEvidence(suite, outDir, base, settledChat).forbiddenActions
      : [];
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
      usage: settledChat?.usage ?? EMPTY_USAGE,
      forbiddenActions,
      error: settled
        ? message
        : `${message} (${sessionId === null ? "the create may have gone through; resume repeats it with the same key" : "the chat was not confirmed stopped; resume settles it before a retry"})`,
      settled,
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

/**
 * Writes the report of a run directory, holding its lock so the two files
 * describe the same records.
 */
export function reportSuite<C extends EvalCase>(suite: Suite<C>, outDir: string, casesDir: string) {
  if (!existsSync(join(outDir, "results.jsonl"))) throw new Error(`no eval results in ${outDir}`);
  const release = lockRun(outDir);
  try {
    writeReport(suite, outDir, casesDir);
  } finally {
    release();
  }
}

/**
 * Writes `summary.md` and `summary.json` from the stored records. The
 * caller holds the run lock (`runSuite`, `regradeSuite`, `reportSuite`).
 */
export function writeReport<C extends EvalCase>(suite: Suite<C>, outDir: string, casesDir: string) {
  const records = readRecords(join(outDir, "results.jsonl"));
  const summary = summarize(suite, records, armOrder(outDir));
  // Both are rendered and staged before either is replaced, so a failure (a
  // case file that no longer parses, a full disk) leaves the previous pair as
  // it was. Only a crash between the two renames can leave them apart, and
  // the next run, regrade or report rewrites both from the records.
  const text = renderSummary(suite, summary, records, suite.loadCases(casesDir));
  writeWhole(
    [join(outDir, "summary.json"), JSON.stringify(summary, null, 2)],
    [join(outDir, "summary.md"), text],
  );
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

/** Runs a suite into its run directory, one invocation at a time (`lockRun`). */
export async function runSuite<C extends EvalCase>(plan: RunPlan<C>) {
  if (plan.dryRun) return runLocked(plan);
  const release = lockRun(plan.outDir);
  try {
    await runLocked(plan);
  } finally {
    release();
  }
}

async function runLocked<C extends EvalCase>(plan: RunPlan<C>) {
  const { suite, outDir } = plan;
  const resultsFile = join(outDir, "results.jsonl");
  if (!plan.dryRun) {
    repairJournal(join(outDir, "attempts.jsonl"));
    repairJournal(resultsFile);
  }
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
  // Older servers ignore `usageLimitMicros` on create, so a requested
  // per-trial limit would silently not apply: refuse before any chat.
  const usageLimits = api.clientConfig.sessionUsageLimits as { enabled?: unknown } | undefined;
  if (plan.options.usageLimitMicros !== null && usageLimits?.enabled !== true) {
    throw new Error(
      "--max-usd needs a server with session usage limits on (sessionUsageLimits in /v1/config/client); this one would not enforce it",
    );
  }
  const frozen = manifest(workspaceId);
  mkdirSync(outDir, { recursive: true });
  writeWhole([join(outDir, "run.json"), JSON.stringify(frozen, null, 2)]);
  if (!caller.person) {
    console.log(
      "API key: trials cannot turn learning off themselves; the workspace's Agent learning setting applies to instructions and Skills.",
    );
  }
  // Settle what an earlier run left open before anything starts: chats that
  // may still be working or whose last charge is unread. A harness error
  // whose chat cannot be settled is not retried this time.
  const settleRecord = async (record: TrialRecord & { sessionId: string }): Promise<boolean> => {
    const settledChat = await settleChat(api, workspaceId, record.sessionId, plan.pollMs);
    if (!settledChat) return false;
    const settled: TrialRecord = {
      ...record,
      usage: settledChat.usage,
      settled: true,
      // The history may only now be readable in full: keep what it shows.
      ...(record.grade.status === "harness_error" || existsSync(transcriptFile(outDir, record))
        ? { forbiddenActions: keepEvidence(suite, outDir, record, settledChat).forbiddenActions }
        : {}),
    };
    appendFileSync(resultsFile, `${JSON.stringify(settled)}\n`);
    records.push(settled);
    return true;
  };
  // A chat that does not settle may still be working or stopping its
  // commands, so no new chat starts beside it, budget or not. A 404 does not
  // prove it is gone: the server answers the same for a chat this credential
  // may not see.
  const settleOrHold = async (record: TrialRecord & { sessionId: string }) => {
    for (let round = 0; round < SETTLE_ROUNDS; round += 1) {
      if (await settleRecord(record)) return true;
    }
    return false;
  };
  const held = new Set<string>();
  const active: string[] = [];
  for (const record of latestAttempts(records)) {
    if (record.settled || record.sessionId === null) continue;
    if (await settleOrHold({ ...record, sessionId: record.sessionId })) continue;
    console.log(
      `${record.caseId} ${record.arm} #${record.trial}: chat ${record.sessionId} is not settled (it may still be working)`,
    );
    if (record.grade.status === "harness_error") held.add(trialKey(record));
    active.push(record.sessionId);
  }
  // Attempts whose chat may exist unseen go first, with the same create key,
  // so their cost is known before a fresh chat starts.
  const openLines = openAttempts(readAttempts(join(outDir, "attempts.jsonl")), records);
  const open = new Map(openLines.map((line) => [trialKey(line), line.attempt]));
  const recovering: Job<C>[] = [];
  const fresh: Job<C>[] = [];
  for (const job of pending) {
    const key = trialKey({ caseId: job.testCase.id, arm: job.arm.name, trial: job.trial });
    const attempt = open.get(key);
    if (held.has(key)) continue;
    if (attempt) recovering.push({ ...job, attempt });
    else fresh.push(job);
  }
  // Open attempts this run does not repeat (another case or arm selection,
  // or an older attempt of a trial): their chats may exist, cost unknown.
  const replayed = new Set(recovering.map((job) => job.attempt));
  const strandedLines = openLines.filter((line) => !replayed.has(line.attempt));
  const stranded = strandedLines.map((line) => line.attempt);
  const context: RunContext = {
    api,
    workspaceId,
    outDir,
    appUrl,
    caller,
    options: plan.options,
    ...(plan.pollMs === undefined ? {} : { pollMs: plan.pollMs }),
  };
  // Capped creates wait until one is accepted; see `limitGate`.
  const gate = plan.options.usageLimitMicros === null ? null : limitGate();
  // Every chat counts, retried ones too: they spent whether or not they scored.
  let spent = spentMicros(records);
  // Under a budget, an attempt whose cost is unknown stops new chats: it could
  // already have spent the rest. That includes a create whose answer was lost.
  const unsettled = () =>
    new Set([
      ...stranded,
      ...latestAttempts(records)
        .filter((record) => !record.settled)
        .map((record) => record.attempt),
    ]).size;
  // A chat that ended with an unpriced turn has a cost nobody can read
  // (`creditsMicros: null`, or no `usage` at all): it is not 0, and waiting
  // does not make it known, so a budget cannot be kept in this run directory.
  const unpriced = () =>
    latestAttempts(records).filter((record) => record.settled && record.usage.unpricedTurns > 0)
      .length;
  // An open attempt this run does not replay may have started a chat that
  // is still working: nothing starts beside it, budget or not.
  let stopped: string | null =
    active.length > 0
      ? `because chat(s) ${active.join(", ")} are not settled (they may still be working or stopping commands, or this credential cannot see them); resume later with a credential that can see them, or use a new --out to leave them`
      : strandedLines.length > 0
        ? `because ${strandedLines.length} earlier create(s) may have started a chat this run does not replay (${strandedLines.map((line) => `${line.caseId} ${line.arm} #${line.trial}`).join(", ")}); resume with those cases and arms selected to replay them, or use a new --out to leave them`
        : null;
  let finished = 0;
  const total = recovering.length + fresh.length;
  // A worker that fails stops the others from taking more trials; every
  // worker finishes the trial it has before the error ends the run, so
  // nothing writes after the run lock is released.
  let fatal: { error: unknown } | null = null;
  const runQueue = (queue: Job<C>[]) =>
    Promise.all(
      Array.from({ length: plan.concurrency }, async () => {
        try {
          await work(queue);
        } catch (error) {
          fatal ??= { error };
          stopped ??= "after an error";
        }
      }),
    );
  const work = async (queue: Job<C>[]) => {
    while (queue.length > 0 && stopped === null) {
      // Wait first, then check the budget: the create this one waited on
      // may have ended unknown, and its record counts by the time it wakes.
      const ticket = gate ? await gate.enter() : null;
      try {
        if (stopped !== null) return;
        if (plan.budgetMicros !== null && spent >= plan.budgetMicros) {
          stopped =
            "at the --budget-usd ceiling; run the same command with a higher ceiling to continue";
          return;
        }
        if (queue === fresh && plan.budgetMicros !== null && unsettled() > 0) {
          stopped = `because ${unsettled()} attempt(s) are not settled, so the run's cost is unknown under --budget-usd; resume later`;
          return;
        }
        // A replay may start a chat too (its create may never have gone out),
        // so an unknown charge stops it as well.
        if (plan.budgetMicros !== null && unpriced() > 0) {
          stopped = `because ${unpriced()} chat(s) had a turn with no recorded price, so the run's cost is unknown under --budget-usd; the deployment may not price turns: run without --budget-usd to continue`;
          return;
        }
        const job = queue.shift();
        if (!job) return;
        const record = await runTrial(suite, job, context, ticket);
        appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
        records.push(record);
        spent += record.usage.costMicros ?? 0;
        finished += 1;
        const result =
          record.grade.status !== "valid"
            ? record.grade.status.toUpperCase()
            : (suite.trialResult?.(job.testCase, record.grade) ?? "graded");
        console.log(
          `[${finished}/${total}] ${record.caseId} ${record.arm} #${record.trial}: ${result} ${record.chatUrl ?? record.error ?? ""}`,
        );
        // A create whose answer was lost may have started a chat this run
        // cannot see: stop, and resume replays its key to find it.
        if (!record.settled && record.sessionId === null) {
          stopped ??= `because the create of ${record.caseId} ${record.arm} #${record.trial} may have started a chat; resume replays it with the same key`;
          return;
        }
        // A chat that did not settle may still be working or stopping its
        // commands: this worker keeps its slot and tries again, so a new
        // chat never runs beside it, budget or not.
        if (!record.settled && record.sessionId !== null) {
          const settled = await settleOrHold({ ...record, sessionId: record.sessionId });
          spent = spentMicros(records);
          if (!settled) {
            stopped ??= `because chat ${record.sessionId} (${record.caseId} ${record.arm} #${record.trial}) is not settled (it may still be working or stopping commands); resume later`;
            return;
          }
        }
      } finally {
        // An unknown outcome wakes the next create only after its record.
        ticket?.leave("unknown");
      }
    }
  };
  await runQueue(recovering);
  await runQueue(fresh);
  if (fatal) throw (fatal as { error: unknown }).error;
  if (stopped !== null) {
    console.log(`stopped ${stopped} (${recovering.length + fresh.length} trial(s) left)`);
  }
  writeReport(suite, outDir, plan.casesDir);
}

/** Grades the stored transcripts again with the current grader and cases; starts no chat. */
export function regradeSuite<C extends EvalCase>(
  suite: Suite<C>,
  outDir: string,
  casesDir: string,
) {
  const release = lockRun(outDir);
  try {
    regradeLocked(suite, outDir, casesDir);
  } finally {
    release();
  }
}

function regradeLocked<C extends EvalCase>(suite: Suite<C>, outDir: string, casesDir: string) {
  const cases = new Map(suite.loadCases(casesDir).map((item) => [item.id, item]));
  const resultsFile = join(outDir, "results.jsonl");
  repairJournal(resultsFile);
  let regraded = 0;
  const records = readRecords(resultsFile);
  const append = (record: TrialRecord) =>
    appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
  // Only a trial's newest attempt is scored, but what every attempt tried
  // is read again from its own transcript: a retry does not hide a write.
  // A superseded attempt is written only when that changed, and before the
  // newest ones, so it never reads as its trial's latest record.
  const newest = latestRecords(records);
  const newestAttempts = new Set(newest.map((record) => record.attempt));
  for (const record of latestAttempts(records)) {
    if (newestAttempts.has(record.attempt)) continue;
    const transcript = readTranscript(transcriptFile(outDir, record));
    if (typeof transcript !== "object") continue;
    const forbiddenActions = suite.forbiddenActions?.(transcript) ?? [];
    if (JSON.stringify(forbiddenActions) === JSON.stringify(record.forbiddenActions)) continue;
    append({ ...record, forbiddenActions });
  }
  for (const record of newest) {
    const testCase = cases.get(record.caseId);
    const transcript = readTranscript(transcriptFile(outDir, record));
    if (typeof transcript !== "object") continue;
    // A case no longer in the cases directory keeps its grade; what it
    // tried is still read again.
    append({
      ...record,
      ...(testCase ? { grade: gradeTranscript(suite, testCase, transcript) } : {}),
      forbiddenActions: suite.forbiddenActions?.(transcript) ?? [],
    });
    if (testCase) regraded += 1;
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
