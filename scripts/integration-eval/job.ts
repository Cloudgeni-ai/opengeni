/**
 * One run from fixture to record: seed, chat, stop, check, remove. What the
 * run leaves behind is noted in the ledger first (ledger.ts), so `cleanup`
 * can finish the job after a crash.
 */
import { randomBytes } from "node:crypto";
import { HttpFailure, type OpengeniApi } from "./api";
import { readsByName } from "./approval-policy";
import { checkConnectCard } from "./connect-card";
import {
  driveSession,
  newDriveState,
  settleAll,
  type Chat,
  type DriveState,
  type Settled,
} from "./drive";
import {
  fixtureOf,
  missingNeeds,
  type Cleanup,
  type Fixture,
  type FixtureContext,
} from "./fixtures";
import type { Verification } from "./grade";
import {
  append,
  chargeOf,
  readLedger,
  readLines,
  totalCharge,
  type Charge,
  type LedgerRun,
} from "./ledger";
import { parseReceipts } from "./receipts";
import type { EvalCase, RunRecord } from "./types";
import { verify } from "./verify";
import { join } from "node:path";
import { gradeEvents } from "./outcome";

export type Job = { testCase: EvalCase; cell: { model: string; effort: string }; repeat: number };

export type JobContext = {
  api: OpengeniApi;
  outDir: string;
  workspaceFor: (testCase: EvalCase) => string;
  workspaceKey?: OpengeniApi | undefined;
};

/** Reason on a run whose chat may have kept going while the service was checked. */
export const NOT_STOPPED = "the chat could not be confirmed stopped";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const issued = new Set<string>();

/**
 * The run's marker (`{RUN}`): eight letters and digits, first a letter. Every
 * object of the run is found by it, so it has to be unique; eight still fits
 * the shortest field it goes in (Dynamics' ten-character item number).
 */
export function runMarker(): string {
  for (;;) {
    const marker = [...randomBytes(8)]
      .map((byte, index) => (byte % (index === 0 ? 26 : 36)) + (index === 0 ? 10 : 0))
      .map((digit) => digit.toString(36))
      .join("");
    if (issued.has(marker)) continue;
    issued.add(marker);
    return marker;
  }
}

/**
 * The service and test containers a fixture works in, so a later cleanup
 * doesn't look elsewhere and find nothing. Credentials stay out of the ledger.
 */
function targetsOf(fixture: Fixture): Record<string, string> {
  const services = fixture.needs.map((name) => name.replace(/^(VERIFY_[A-Z]+)_.*$/, "$1_API_URL"));
  return Object.fromEntries(
    [...new Set([...services, ...fixture.needs])]
      .filter((name) => !/TOKEN|KEY|DSN/.test(name))
      .map((name) => [name, process.env[name] ?? ""]),
  );
}

/** The server refused the create outright, so no chat exists. */
function definitelyRefused(error: unknown): boolean {
  return (
    error instanceof HttpFailure &&
    !error.afterUnknownSend &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

/**
 * Stops the run's chat and the chats its agent started. `charge` is what all
 * of them cost, `writeUnknown` the latest `writeUnknownSince` among them.
 */
async function stopChat(
  api: OpengeniApi,
  chat: Chat,
  state: DriveState,
  timedOut = false,
): Promise<{ settled: Settled; charge: Charge; writeUnknown: string | null }> {
  const { settled, children } = await settleAll(api, chat, state, timedOut);
  const of = (each: DriveState, how: Settled) =>
    chargeOf(each.events, parseReceipts(each.events).usage, how, each.complete);
  return {
    settled,
    charge: totalCharge([
      of(state, settled),
      ...children.map((child) => of(child.state, child.settled)),
    ]),
    writeUnknown:
      [state, ...children.map((child) => child.state)]
        .flatMap(({ events }) => writeUnknownSince(events) ?? [])
        .sort((a, b) => Date.parse(a) - Date.parse(b))
        .at(-1) ?? null,
  };
}

/** Product tools that wait for an answer and change nothing. */
const WAITS = /^(?:opengeni__)?(?:request_human_input|wait_for_input)$/;

/** When the chat last did anything, if a call that may have written never reported its result. */
function writeUnknownSince(events: DriveState["events"]): string | null {
  const { approvals, tools } = parseReceipts(events);
  const asked = new Set(approvals.map(({ approvalId }) => approvalId));
  const approved = new Set(
    approvals.filter(({ decision }) => decision === "approve").map(({ approvalId }) => approvalId),
  );
  const known = new Set(
    tools.filter((tool) => tool.completed && !tool.outcomeUnknown).map((tool) => tool.callId),
  );
  const open =
    [...approved].some((id) => !known.has(id)) ||
    tools.some(
      ({ callId, effectiveName }) =>
        !known.has(callId) &&
        !asked.has(callId) &&
        !WAITS.test(effectiveName) &&
        !readsByName(effectiveName),
    );
  return open ? (events.at(-1)?.createdAt ?? new Date().toISOString()) : null;
}

async function removeFixture(
  fixture: Fixture | null,
  ctx: FixtureContext,
  stillWriting: string | null,
): Promise<Cleanup | undefined> {
  let cleanup: Cleanup | undefined;
  if (fixture) {
    try {
      cleanup = await fixture.cleanup(ctx);
    } catch (error) {
      cleanup = { ok: false, detail: `cleanup failed: ${message(error)}` };
    }
  }
  if (!stillWriting) return cleanup;
  return { ok: false, detail: `${stillWriting}${cleanup ? `; ${cleanup.detail}` : ""}` };
}

export async function runJob(ctx: JobContext, job: Job): Promise<RunRecord> {
  const { api, outDir } = ctx;
  const { testCase, cell, repeat } = job;
  const run = runMarker();
  const workspaceId = ctx.workspaceFor(testCase);
  const started = Date.now();
  const record: RunRecord = {
    runId: run,
    caseId: testCase.id,
    integration: testCase.integration,
    kind: testCase.kind,
    model: cell.model,
    effort: cell.effort,
    repeat,
    workspaceId,
    sessionId: null,
    chatUrl: null,
    startedAt: new Date(started).toISOString(),
    finishedAt: "",
    durationMs: 0,
    grade: { pass: false, category: "harness_error", reasons: ["run failed before grading"] },
    verification: null,
    toolsUsed: [],
    cards: [],
    approvals: [],
    finalAnswerExcerpt: "",
    usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costMicros: null, unpricedTurns: 0 },
    error: null,
    charge: { micros: 0 },
  };
  const finish = (): RunRecord => {
    const finished = Date.now();
    record.finishedAt = new Date(finished).toISOString();
    record.durationMs = finished - started;
    return record;
  };

  const missing = missingNeeds(testCase);
  if (missing.length > 0) {
    record.error = `set ${missing.join(", ")}`;
    record.grade.reasons = [record.error];
    return finish();
  }
  const fixture = fixtureOf(testCase);
  append(outDir, {
    type: "start",
    runId: run,
    at: record.startedAt,
    caseId: testCase.id,
    model: cell.model,
    effort: cell.effort,
    repeat,
    apiUrl: api.baseUrl,
    workspaceId,
    ...(fixture ? { fixture: testCase.fixture!, targets: targetsOf(fixture) } : {}),
  });
  const fixtureCtx: FixtureContext = {
    run,
    env: process.env,
    vars: {},
    save: (name, value) => {
      append(outDir, { type: "var", runId: run, name, value });
      fixtureCtx.vars[name] = value;
    },
  };

  const state = newDriveState();
  let error: unknown = null;
  let timedOut = false;
  let creating = false;
  try {
    await checkConnectCard(api, workspaceId, testCase);
    await fixture?.setup(fixtureCtx);
    append(outDir, { type: "creating", runId: run });
    creating = true;
    const session = await api.createSession(workspaceId, {
      initialMessage: testCase.prompt.replaceAll("{RUN}", run),
      model: cell.model,
      reasoningEffort: cell.effort,
      title: `eval ${testCase.id} ${cell.model}@${cell.effort} #${repeat} ${run}`,
      idempotencyKey: `integration-eval-${run}`,
      metadata: {
        integrationEval: {
          caseId: testCase.id,
          model: cell.model,
          effort: cell.effort,
          repeat,
          marker: run,
        },
      },
    });
    record.sessionId = session.id;
    const appUrl = (process.env.OPENGENI_EVAL_APP_URL ?? api.baseUrl).replace(/\/+$/, "");
    record.chatUrl = `${appUrl}/workspaces/${workspaceId}/sessions/${session.id}`;
    append(outDir, { type: "session", runId: run, sessionId: session.id });
    ({ timedOut } = await driveSession(
      api,
      { workspaceId, sessionId: session.id },
      testCase,
      { run, env: process.env, vars: fixtureCtx.vars, workspaceKey: ctx.workspaceKey },
      state,
    ));
  } catch (failure) {
    error = failure;
  }

  let settled: Settled | null = null;
  if (record.sessionId) {
    const chat = { workspaceId, sessionId: record.sessionId };
    const stopped = await stopChat(api, chat, state, timedOut);
    ({ settled, charge: record.charge } = stopped);
    if (fixture && stopped.writeUnknown) fixtureCtx.save("writeUnknown", stopped.writeUnknown);
  } else if (creating && !definitelyRefused(error)) {
    record.charge = { micros: null, reason: "the chat may have been created" };
  }

  let verification: Verification | null = null;
  if (!error && testCase.kind === "write") {
    try {
      verification = fixture
        ? await fixture.verify(fixtureCtx)
        : await verify(testCase.verify, run);
    } catch (failure) {
      error = failure;
    }
  }
  const cleanup = await removeFixture(
    fixture,
    fixtureCtx,
    settled === "running"
      ? `${NOT_STOPPED}, so it may still write`
      : record.charge?.micros === null && !record.sessionId
        ? `a chat titled with ${run} may exist and still write`
        : null,
  );
  if (cleanup) {
    record.cleanup = cleanup;
    append(outDir, { type: "cleanup", runId: run, ...cleanup });
  }

  record.verification = verification;
  record.approvalAttempts = state.attempts;
  if (record.sessionId) {
    const graded = gradeEvents(
      testCase,
      state.events,
      timedOut,
      verification,
      join(outDir, "receipts", `${run}.json`),
      state.complete,
      state.attempts,
    );
    Object.assign(record, graded);
  }
  if (error) {
    record.error = message(error);
    record.grade = {
      pass: false,
      category: "harness_error",
      reasons: ["run failed before grading"],
    };
  } else if (settled !== "settled" && !timedOut) {
    record.grade = {
      pass: false,
      category: "harness_error",
      reasons: [settled === "gone" ? "the chat was deleted during the run" : NOT_STOPPED],
    };
  }
  return finish();
}

/** Runs that left, or may have left, a chat or an object behind, or whose cost isn't known. */
export function unfinishedRuns(outDir: string): LedgerRun[] {
  const records = new Map(
    readLines<RunRecord>(join(outDir, "results.jsonl")).flatMap(({ value }) =>
      value ? [[value.runId, value] as const] : [],
    ),
  );
  return readLedger(outDir).filter((run) => {
    const record = records.get(run.start.runId);
    const cleanup = run.cleanup ?? record?.cleanup;
    if (cleanup) {
      const charge = run.cleanup?.charge ?? record?.charge;
      return !cleanup.ok || !charge || charge.micros === null;
    }
    return !record || run.start.fixture !== undefined || record.charge?.micros === null;
  });
}

/** Stop an unfinished run's chat, remove its object and settle its cost. */
export async function cleanupRun(
  api: OpengeniApi,
  outDir: string,
  run: LedgerRun,
): Promise<Cleanup & { charge: Charge }> {
  const { start, sessionId } = run;
  if (start.apiUrl !== api.baseUrl) {
    // Nothing was looked at, so the ledger keeps the charge it has.
    const failure = { ok: false, detail: `the run is on ${start.apiUrl}, not ${api.baseUrl}` };
    append(outDir, { type: "cleanup", runId: start.runId, ...failure });
    return { ...failure, charge: run.cleanup?.charge ?? { micros: null, reason: "not checked" } };
  }
  const outcome = await (async (): Promise<Cleanup & { charge: Charge }> => {
    let charge: Charge = run.creating
      ? { micros: null, reason: "the chat may have been created" }
      : { micros: 0 };
    let writing: string | null = null;
    const vars = { ...run.vars };
    if (sessionId) {
      const state = newDriveState();
      const chat = { workspaceId: start.workspaceId, sessionId };
      const stopped = await stopChat(api, chat, state);
      charge = stopped.charge;
      if (stopped.writeUnknown) vars.writeUnknown = stopped.writeUnknown;
      const { settled } = stopped;
      if (settled === "running") writing = `${NOT_STOPPED}, so it may still write`;
    } else if (run.creating) {
      writing = `a chat titled with ${start.runId} may exist and still write`;
    }
    let fixture: Fixture | null = null;
    if (start.fixture) {
      try {
        fixture = fixtureOf({ fixture: start.fixture });
      } catch (error) {
        return { ok: false, detail: message(error), charge };
      }
      const missing = (fixture?.needs ?? []).filter((name) => !process.env[name]);
      if (missing.length > 0) return { ok: false, detail: `set ${missing.join(", ")}`, charge };
      const moved = Object.entries(start.targets ?? {}).find(
        ([name, value]) => (process.env[name] ?? "") !== value,
      );
      if (moved)
        return { ok: false, detail: `the run used ${moved[0]}=${moved[1]}; set it again`, charge };
    }
    const cleanup = await removeFixture(
      fixture,
      {
        run: start.runId,
        env: process.env,
        vars,
        save: (name, value) => append(outDir, { type: "var", runId: start.runId, name, value }),
      },
      writing,
    );
    return { ...(cleanup ?? { ok: true, detail: "chat stopped" }), charge };
  })();
  append(outDir, { type: "cleanup", runId: start.runId, ...outcome });
  return outcome;
}
