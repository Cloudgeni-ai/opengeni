import { afterAll, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool, type ModelRequest, type StreamEvent } from "@openai/agents";
import { asyncLocalStorage, CancelledFailure } from "@temporalio/activity";
import { ToolCallCommandNotStartedError } from "@opengeni/runtime";
import { ModalCommandStartPreDispatchUnavailableError } from "../../../packages/runtime/src/sandbox/providers/modal-command-router-wire";
import type postgres from "postgres";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { ScriptedModel, functionCall, assistantMessage } from "@opengeni/testing/scripted-model";
import {
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  recoverSessionDispatch,
} from "@opengeni/db";
import { createObservability, type Observability } from "@opengeni/observability";
import {
  recordModelTransportDispatched,
  recordModelTransportStarted,
} from "../../../packages/runtime/src/model-preparation-diagnostics";
import { createActivityTestHarness } from "../src/activities";
import * as historySinkModule from "../src/activities/agent-turn/history-sink";
import { settleRecordedModelUsage } from "../src/activities/agent-turn/model-usage/settlement";
import {
  HistoryScriptedModel,
  adminSql,
  appendCrashLog as appendCrashLogInParent,
  crashTestSettings,
  durableCallState,
  readCrashLog,
  scriptedRuntime,
} from "./fixtures/tool-call-crash-support";
import { activityContext } from "./fixtures/activity-context";

// Every model-emitted tool call is durable (pending-call receipt and created
// event) before its tool runs, and the response's usage settles alongside.
// The crash matrix kills a real worker process at each point between a
// response's end and the next model dispatch, then runs worker-death recovery
// and a new attempt on the same PostgreSQL.

setDefaultTimeout(300_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
let sql: postgres.Sql;
let scratch: string;
beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("tool-call-durable-overlap");
  if (!acquired) throw new Error("Native PostgreSQL required");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
  sql = adminSql(shared.adminUrl, shared.schema);
  scratch = mkdtempSync(join(tmpdir(), "tool-call-crash-"));
}, 600_000);
afterAll(async () => {
  await sql?.end();
  await app?.close();
  await shared?.release();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
}, 60_000);

async function fixture() {
  const subjectId = `user:tool-call-durable-overlap:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "tool-call-durable-overlap",
    accountExternalId: crypto.randomUUID(),
    accountName: "Tool call durable overlap",
    workspaceExternalSource: "tool-call-durable-overlap",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Tool call durable overlap",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId };
}
type Ctx = Awaited<ReturnType<typeof fixture>>;

/** A scripted provider that passes the same transport admission and dispatch
 * boundaries a real HTTP provider does, so dispatch timing is observed. */
class WireScriptedModel extends ScriptedModel {
  constructor(
    steps: ConstructorParameters<typeof ScriptedModel>[0],
    /** The Responses adapter also passes on the provider's own terminal event. */
    private readonly wireFormat: "chat" | "responses" = "chat",
  ) {
    super(steps);
  }

  override async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    await recordModelTransportStarted();
    recordModelTransportDispatched(performance.now());
    // Provider generation time; zero by default.
    const modelMs = Number(process.env.OPENGENI_OVERLAP_BENCH_MODEL_MS ?? "0");
    if (modelMs > 0) await Bun.sleep(modelMs);
    yield* super.getStreamedResponse(request);
    if (this.wireFormat === "responses")
      yield { type: "model", event: { type: "response.completed", response: {} } } as StreamEvent;
  }
}

async function startSession(ctx: Ctx) {
  const session = await createSession(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    createdBy: { kind: "subject", subjectId: ctx.subjectId },
    initialMessage: "Work through the steps",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  return session;
}

type Histogram = { name: string; labels?: Record<string, string> | undefined; value: number };

function recordingObservability(settings: ReturnType<typeof testSettings>) {
  const base = createObservability(settings, { component: "worker" });
  const histograms: Histogram[] = [];
  const observability: Observability = new Proxy(base, {
    get(target, key, receiver) {
      if (key === "observeHistogram") {
        return (input: Histogram) => {
          histograms.push({ name: input.name, labels: input.labels, value: input.value });
          return target.observeHistogram(input as never);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return { observability, histograms };
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

async function benchLocalTurn(wireFormat: "chat" | "responses") {
  const steps = Number(process.env.OPENGENI_OVERLAP_BENCH_STEPS ?? "12");
  const toolMs = Number(process.env.OPENGENI_OVERLAP_BENCH_TOOL_MS ?? "0");
  const ctx = await fixture();
  const session = await startSession(ctx);
  const scripted = new WireScriptedModel(
    [
      ...Array.from({ length: steps }, (_, index) => ({
        id: `step-${index}-${session.id}`,
        output: [functionCall("local_fixture", { index }, `call-${index}`)],
      })),
      { id: `answer-${session.id}`, output: [assistantMessage("All steps done.")] },
    ],
    wireFormat,
  );
  const atToolStart: Array<Awaited<ReturnType<typeof durableCallState>>> = [];
  const runtime = scriptedRuntime(scripted, async (callId) => {
    atToolStart.push(await durableCallState(sql, session.id, callId));
    if (toolMs > 0) await Bun.sleep(toolMs);
    return "step done";
  });
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
  });
  const { observability, histograms } = recordingObservability(settings);
  const activities = createActivityTestHarness({
    settings,
    db: app.db,
    bus: new MemoryEventBus(),
    runtime,
    observability,
  });
  const result = await activities.runAgentTurn({
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  expect(result.status).toBe("idle");
  expect(scripted.calls).toBe(steps + 1);
  const gaps = histograms.filter(
    (entry) => entry.name === "opengeni_model_response_to_next_dispatch_seconds",
  );
  const phases = new Map<string, number[]>();
  for (const gap of gaps) {
    const phase = gap.labels?.phase ?? "unknown";
    phases.set(phase, [...(phases.get(phase) ?? []), gap.value * 1_000]);
  }
  const totals = phases.get("total") ?? [];
  expect(totals.length).toBe(steps);
  const summary = Object.fromEntries(
    [...phases].map(([phase, values]) => [phase, Math.round(median(values) * 10) / 10]),
  );
  const stepPhases = histograms.filter(
    (entry) => entry.name === "opengeni_model_step_phase_duration_seconds",
  );
  const stepSummary = new Map<string, number[]>();
  for (const entry of stepPhases) {
    const phase = entry.labels?.phase ?? "unknown";
    stepSummary.set(phase, [...(stepSummary.get(phase) ?? []), entry.value * 1_000]);
  }
  console.log(
    "OVERLAP_BENCH",
    JSON.stringify({
      wireFormat,
      steps,
      toolMs,
      modelMs: Number(process.env.OPENGENI_OVERLAP_BENCH_MODEL_MS ?? "0"),
      responseToNextDispatchMedianMs: summary,
      modelStepPhaseMedianMs: Object.fromEntries(
        [...stepSummary].map(([phase, values]) => [phase, Math.round(median(values) * 10) / 10]),
      ),
    }),
  );
  // Every call was recoverable before its tool started.
  expect(atToolStart).toHaveLength(steps);
  // Every call was recoverable before its tool started, in the same commit
  // as its response's usage.
  for (const state of atToolStart)
    expect(state).toEqual({ pendingRows: 1, createdEvents: 1, usageInSameCommit: 1 });
}

test("bench: response end to next dispatch over a multi-step local turn", async () => {
  await benchLocalTurn("chat");
});

test("bench: the same turn with the provider's own terminal event in the stream", async () => {
  await benchLocalTurn("responses");
});

test("a failed function batch keeps the completed peer when a command cannot start", async () => {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const scripted = new WireScriptedModel([
    {
      output: [
        functionCall("local_fixture", {}, "first"),
        functionCall("start_task", {}, "second"),
      ],
    },
    { output: [assistantMessage("Done.")] },
  ]);
  let executions = 0;
  const runtime = scriptedRuntime(scripted, async () => {
    executions++;
    return "peer committed";
  });
  const build = runtime.buildAgent;
  runtime.buildAgent = (...args) => {
    const agent = build(...args);
    // The order barrier makes the first tool finish before the second fails,
    // without splitting them into two responses or depending on a timer.
    const start = tool({
      name: "start_task",
      description: "Offline command start",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      strict: false,
      errorFunction: null,
      execute: async () => {
        const proof = await ModalCommandStartPreDispatchUnavailableError.ensureReady({
          waitForReady: (_deadline: number, callback: (error: Error) => void) =>
            callback(new Error("router not ready")),
        } as never).catch((error: Error) => error);
        throw new ToolCallCommandNotStartedError("second", proof);
      },
    });
    agent.tools.push(Object.assign(start, { exclusiveExecution: true }));
    return agent;
  };
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
  });
  const activities = createActivityTestHarness({
    settings,
    db: app.db,
    bus: new MemoryEventBus(),
    runtime,
    observability: recordingObservability(settings).observability,
  });
  const runAttempt = () =>
    activities.runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
  const result = await runAttempt();
  expect(executions).toBe(1);
  expect(scripted.calls).toBe(1);
  expect(result.status).toBe("recovering");
  expect((await runAttempt()).status).toBe("idle");
  expect(executions).toBe(1);
  const resumed = JSON.stringify(scripted.requests[1]!.input);
  expect(resumed.match(/peer committed/g)).toHaveLength(1);
  expect(resumed).toContain("was not started");
  const outputs = await sql`
    select payload->>'id' as id, payload->'output' as output, payload->'recovery'->>'outcome' as recovery
    from session_events where session_id = ${session.id} and type = 'agent.toolCall.output' order by sequence`;
  expect([...outputs]).toEqual([
    { id: "first", output: "peer committed", recovery: null },
    { id: "second", output: expect.anything(), recovery: "not_started" },
  ]);
  const history = await sql`
    select item_ordered->>'callId' as id, item_ordered->'output'->>'text' as value
    from session_history_items where session_id = ${session.id} and item_ordered->>'type' = 'function_call_result' order by position`;
  expect([...history]).toEqual([
    { id: "first", value: "peer committed" },
    { id: "second", value: expect.stringContaining("not started") },
  ]);
});

const CRASH_POINTS = [
  // The provider stream ended; nothing of the response is durable yet.
  "response_end",
  // Usage settlement started (lease renewed); the combined commit has not.
  "settlement_started",
  // Inside the combined transaction (usage event, history, call receipts and
  // created events written, not committed).
  "combined_write_during",
  // The combined transaction committed; the deferred ledger writes (usage
  // events, credit debit) have not run.
  "combined_committed",
  // The deferred ledger writes committed.
  "debit_committed",
  // The tool was invoked; its side effect has not happened.
  "tool_entry",
  // The tool's side effect happened; it has not returned.
  "tool_ran",
  // The tool returned; its output is not yet persisted.
  "tool_completed",
  // The tool's output is durable while its response's ledger writes are
  // still pending (tool results wait only for the response's usage commit).
  "output_before_debit",
  // Everything settled; the next model request is about to be sent.
  "next_dispatch",
] as const;

async function runCrashedAttempt(ctx: Ctx, sessionId: string, point: string, logFile: string) {
  const attemptId = crypto.randomUUID();
  const child = Bun.spawn(["bun", join(import.meta.dir, "fixtures/tool-call-crash-worker.ts")], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      TOOL_CRASH_APP_URL: shared.appUrl,
      TOOL_CRASH_ADMIN_URL: shared.adminUrl,
      TOOL_CRASH_SCHEMA: shared.schema,
      TOOL_CRASH_LOG: logFile,
      TOOL_CRASH_POINT: point,
      TOOL_CRASH_ACCOUNT_ID: ctx.accountId,
      TOOL_CRASH_WORKSPACE_ID: ctx.workspaceId,
      TOOL_CRASH_SESSION_ID: sessionId,
      TOOL_CRASH_ATTEMPT_ID: attemptId,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  return { attemptId, signal: child.signalCode, exitCode: child.exitCode, stdout, stderr };
}

async function durableTurnState(ctx: Ctx, sessionId: string) {
  const outputs = await sql<{ id: string }[]>`
    select payload->>'id' as id from session_events
    where session_id = ${sessionId} and type = 'agent.toolCall.output' order by sequence`;
  const created = await sql<{ id: string }[]>`
    select payload->>'id' as id from session_events
    where session_id = ${sessionId} and type = 'agent.toolCall.created' order by sequence`;
  const openCalls = await sql<{ call_id: string }[]>`
    select call_id from session_pending_tool_calls
    where session_id = ${sessionId} and result_recorded_at is null`;
  // The durable usage facts (a fenced attempt's is its rejected audit row),
  // and each response's ledger by source (`<turnId>:<responseId>`).
  const usageFacts = await sql<{ source_id: string; response_id: string; rejected: boolean }[]>`
    select distinct on (source_id) source_id, response_id, rejected from (
      select turn_id::text || ':' || (usage->>'sourceKey') as source_id,
        usage->>'sourceKey' as response_id, rejected, sequence
      from (
        select turn_id, sequence, type = 'turn.event.rejected_late' as rejected,
          case when type = 'agent.model.usage' then payload else payload->'rejectedPayload' end as usage
        from session_events
        where session_id = ${sessionId}
          and (type = 'agent.model.usage'
            or (type = 'turn.event.rejected_late' and payload->>'rejectedType' = 'agent.model.usage'))
      ) usage_rows
    ) facts order by source_id, sequence`;
  const ledger = await sql<{ kind: string; source_id: string }[]>`
    select event_type as kind, source_resource_id as source_id from usage_events
    where session_id = ${sessionId} and event_type in ('model.tokens', 'model.cost')
    union all
    select type as kind, source_id from credit_ledger_entries
    where account_id = ${ctx.accountId} and type = 'model_usage_debit'`;
  // The task usage-limit receipts (metered by the usage event or written
  // directly), by the same source identity.
  const receipts = await sql<{ source_id: string }[]>`
    select source_id from opengeni_private.session_usage_limit_receipts
    where source_session_id = ${sessionId}`;
  return { outputs, created, openCalls, usageFacts, ledger, receipts };
}

type TurnState = Awaited<ReturnType<typeof durableTurnState>>;
const LEDGER_KINDS = ["model.tokens", "model.cost", "model_usage_debit"] as const;
const ledgerFor = (state: TurnState, sourceId: string) =>
  Object.fromEntries(
    LEDGER_KINDS.map((kind) => [
      kind,
      state.ledger.filter((row) => row.kind === kind && row.source_id === sourceId).length,
    ]),
  );
const settledOnce = Object.fromEntries(LEDGER_KINDS.map((kind) => [kind, 1]));

/** Every durable usage fact has its whole ledger exactly once, and no ledger
 * row exists without its durable usage fact. */
function expectLedgerSettledOnce(state: TurnState, label: string) {
  for (const fact of state.usageFacts) {
    expect({ label, source: fact.source_id, ledger: ledgerFor(state, fact.source_id) }).toEqual({
      label,
      source: fact.source_id,
      ledger: settledOnce,
    });
  }
  const facts = new Set(state.usageFacts.map((fact) => fact.source_id));
  // Each task receipt is recorded once, for a durable usage fact.
  for (const row of state.receipts) {
    expect({
      label,
      receipt: row.source_id,
      count: state.receipts.filter((other) => other.source_id === row.source_id).length,
      recordedFact: facts.has(row.source_id),
    }).toEqual({ label, receipt: row.source_id, count: 1, recordedFact: true });
  }
  for (const row of state.ledger) {
    expect({ label, kind: row.kind, recordedFact: facts.has(row.source_id) }).toEqual({
      label,
      kind: row.kind,
      recordedFact: true,
    });
  }
}

// The attempt is fenced (declared dead and replaced) while call-1's response
// streams: it may not record the call, but the response's usage is recorded
// as its rejected audit row and its ledger is still finished exactly once.
const FENCED_POINTS = [
  // Not killed: the fenced attempt settles its own ledger and ends.
  "fenced",
  // Killed after the usage audit row committed, before its ledger writes.
  "fenced_usage_committed",
  // Killed after its ledger writes committed.
  "fenced_debit_committed",
] as const;

const CRASH_CASES = [
  // Worker-death recovery settles the dead attempt's owed ledger itself.
  ...CRASH_POINTS.map((point) => ({ point, recovery: "activity" as const })),
  // Without it (the recovery activity's settlement failed), the turn's next
  // attempt settles it before its first model request.
  { point: "combined_committed" as const, recovery: "next_attempt" as const },
  { point: "output_before_debit" as const, recovery: "next_attempt" as const },
  ...FENCED_POINTS.map((point) => ({ point, recovery: "activity" as const })),
  { point: "fenced_usage_committed" as const, recovery: "next_attempt" as const },
];

for (const { point, recovery } of CRASH_CASES) {
  test(`a worker killed at ${point} loses no tool call or usage (recovered by ${recovery})`, async () => {
    const ctx = await fixture();
    await applyCreditLedgerEntry(app.db, {
      accountId: ctx.accountId,
      type: "credit_topup",
      amountMicros: 100_000_000,
      idempotencyKey: crypto.randomUUID(),
    });
    const session = await startSession(ctx);
    const logFile = join(scratch, `${point}-${session.id}.jsonl`);
    const crashed = await runCrashedAttempt(ctx, session.id, point, logFile);
    const fenced = point.startsWith("fenced");
    if (point !== "fenced" && crashed.signal !== "SIGKILL") {
      throw new Error(
        `child did not crash at ${point} (exit ${crashed.exitCode}): ${crashed.stdout}\n${crashed.stderr.slice(-4_000)}`,
      );
    }
    if (point === "output_before_debit") {
      const slow = `tool_crash_slow_ledger_${session.id.replaceAll("-", "")}`;
      await sql.unsafe(`drop trigger ${slow} on usage_events; drop function ${slow}()`);
    }
    const atCrash = await durableTurnState(ctx, session.id);
    const crashLog = await readCrashLog(logFile);
    const call1Usage = (state: TurnState) =>
      state.usageFacts.filter((fact) => fact.response_id.startsWith("resp-call-1-"));
    if (point === "response_end" || point === "settlement_started") {
      // Nothing of the response is durable.
      expect(call1Usage(atCrash)).toHaveLength(0);
      expect(atCrash.created.map((row) => row.id)).toEqual(["call-0"]);
    }
    if (point === "combined_write_during") {
      // Killed inside the transaction: none of it is durable.
      expect(crashLog.some((entry) => entry.kind === "in_combined_write")).toBe(true);
      expect(call1Usage(atCrash)).toHaveLength(0);
      expect(atCrash.created.map((row) => row.id)).toEqual(["call-0"]);
    }
    if (point === "combined_committed") {
      // Usage and the call are durable together; the ledger is still owed.
      const [fact] = call1Usage(atCrash);
      expect(fact).toBeDefined();
      expect(atCrash.created.map((row) => row.id)).toEqual(["call-0", "call-1"]);
      expect(ledgerFor(atCrash, fact!.source_id)).toEqual({
        "model.tokens": 0,
        "model.cost": 0,
        model_usage_debit: 0,
      });
    }
    if (point === "output_before_debit") {
      // The call's output committed before its response's ledger finished,
      // and the next model request was never sent.
      expect(crashLog.some((entry) => entry.kind === "output_before_debit")).toBe(true);
      const [fact] = call1Usage(atCrash);
      expect(fact).toBeDefined();
      expect(atCrash.outputs.map((row) => row.id)).toEqual(["call-0", "call-1"]);
      expect(ledgerFor(atCrash, fact!.source_id)).not.toEqual(settledOnce);
      expect(crashLog.some((entry) => entry.kind === "response" && entry.step === "final")).toBe(
        false,
      );
    }
    if (point === "debit_committed") {
      const [fact] = call1Usage(atCrash);
      expect(ledgerFor(atCrash, fact!.source_id)).toEqual(settledOnce);
    }
    if (fenced) {
      // The fence landed during call-1's response; that attempt recorded
      // call-1's usage only as its rejected audit row, never the call.
      expect(crashLog.some((entry) => entry.kind === "fenced")).toBe(true);
      const [fact] = call1Usage(atCrash);
      expect(fact?.rejected).toBe(true);
      expect(atCrash.created.map((row) => row.id)).toEqual(["call-0"]);
      expect(crashLog.some((entry) => entry.kind === "tool" && entry.callId === "call-1")).toBe(
        false,
      );
      expect(ledgerFor(atCrash, fact!.source_id)).toEqual(
        point === "fenced_usage_committed"
          ? { "model.tokens": 0, "model.cost": 0, model_usage_debit: 0 }
          : settledOnce,
      );
    }

    const settings = crashTestSettings(shared.appUrl);
    const model = new HistoryScriptedModel({
      onResponse: (step, responseId) =>
        appendCrashLogInParent(logFile, { kind: "response", pid: process.pid, step, responseId }),
    });
    const runtime = scriptedRuntime(model, async (callId) => {
      const durable = await durableCallState(sql, session.id, callId);
      appendCrashLogInParent(logFile, { kind: "tool_entry", pid: process.pid, callId, ...durable });
      appendCrashLogInParent(logFile, { kind: "tool", pid: process.pid, callId });
      return `${callId} done`;
    });
    const activities = createActivityTestHarness({
      settings,
      db: app.db,
      bus: new MemoryEventBus(),
      runtime,
      observability: createObservability(settings, { component: "worker" }),
    });
    // Worker-death recovery, then the same turn's next attempt (in process).
    if (recovery === "activity") {
      const recovered = await activities.recoverDispatch({
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: session.id,
        attemptId: crashed.attemptId,
        timeoutType: "HEARTBEAT",
      });
      // A fenced attempt was already replaced by the orchestrator.
      if (!fenced) expect(recovered.action).toBe("recovering");
      // Owed ledger writes are finished by recovery itself, before (and
      // without) any further attempt.
      expectLedgerSettledOnce(await durableTurnState(ctx, session.id), `${point}: recovered`);
    } else if (!fenced) {
      const recovered = await recoverSessionDispatch(app.db, ctx.workspaceId, {
        sessionId: session.id,
        attemptId: crashed.attemptId,
        timeoutType: "HEARTBEAT",
        maxRedispatches: 3,
      });
      expect(recovered.action).toBe("recovering");
    }
    const recoveredState = await durableTurnState(ctx, session.id);
    expect(recoveredState.openCalls).toHaveLength(0);

    const resumed = await activities.runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(resumed.status).toBe("idle");

    const log = await readCrashLog(logFile);
    const final = await durableTurnState(ctx, session.id);
    const executions = new Map<string, number>();
    for (const entry of log) {
      if (entry.kind === "tool")
        executions.set(entry.callId, (executions.get(entry.callId) ?? 0) + 1);
    }
    // No tool started before its call, and its response's usage, were
    // recoverable, all in one commit.
    for (const entry of log) {
      if (entry.kind === "tool_entry") {
        expect({
          point,
          callId: entry.callId,
          pendingRows: entry.pendingRows,
          createdEvents: entry.createdEvents,
          usageInSameCommit: entry.usageInSameCommit,
        }).toEqual({
          point,
          callId: entry.callId,
          pendingRows: 1,
          createdEvents: 1,
          usageInSameCommit: 1,
        });
      }
    }
    // No duplicate execution: each call ran at most once across both attempts.
    expect(executions.get("call-0")).toBe(1);
    expect(executions.get("call-1") ?? 0).toBeLessThanOrEqual(1);
    // No lost tool call: every recorded or executed call has exactly one
    // durable result, and none is left open.
    const recordedCalls = new Set([...final.created.map((row) => row.id), ...executions.keys()]);
    for (const callId of recordedCalls) {
      expect({ callId, results: final.outputs.filter((row) => row.id === callId).length }).toEqual({
        callId,
        results: 1,
      });
    }
    expect(final.openCalls).toHaveLength(0);
    // A call recorded before the crash is never asked for again: recovery
    // closed it and the model saw its (interrupted) result.
    if (atCrash.created.some((row) => row.id === "call-1")) {
      expect(
        log.filter((entry) => entry.kind === "response" && entry.step === "call-1"),
      ).toHaveLength(1);
    }
    // No lost or doubled usage: every usage fact durable at the crash, and
    // every response of the resumed attempt, has its whole ledger exactly
    // once; no ledger row exists without its usage fact.
    expectLedgerSettledOnce(final, `${point}: final`);
    const facts = new Set(final.usageFacts.map((fact) => fact.response_id));
    for (const fact of atCrash.usageFacts) expect(facts.has(fact.response_id)).toBe(true);
    for (const entry of log) {
      if (entry.kind === "response" && entry.pid === process.pid)
        expect({ response: entry.responseId, fact: facts.has(entry.responseId) }).toEqual({
          response: entry.responseId,
          fact: true,
        });
    }
    console.log(
      "TOOL_CRASH_MATRIX",
      JSON.stringify({
        point,
        recovery,
        atCrash: {
          created: atCrash.created.map((row) => row.id),
          outputs: atCrash.outputs.map((row) => row.id),
          openCalls: atCrash.openCalls.map((row) => row.call_id),
          usageFacts: atCrash.usageFacts.length,
          ledgerRows: atCrash.ledger.length,
        },
        executions: Object.fromEntries(executions),
        modelResponses: log
          .filter((entry) => entry.kind === "response")
          .map((entry) => (entry as { step: string }).step),
        usageFacts: final.usageFacts.length,
        ledgerRows: final.ledger.length,
        receipts: final.receipts.length,
      }),
    );
  });
}

test("a ledger write that fails after the usage commit is finished once by failure settlement, and a settled turn lists nothing owed", async () => {
  const ctx = await fixture();
  await applyCreditLedgerEntry(app.db, {
    accountId: ctx.accountId,
    type: "credit_topup",
    amountMicros: 100_000_000,
    idempotencyKey: crypto.randomUUID(),
  });
  const session = await startSession(ctx);
  // The credit debit fails for this account (a ledger outage), after the
  // response's usage, history and tool call committed.
  const guard = `fail_model_debit_${ctx.accountId.replaceAll("-", "")}`;
  await sql.unsafe(`
    create function ${guard}() returns trigger language plpgsql as $$
    begin
      if new.type = 'model_usage_debit' and new.account_id = '${ctx.accountId}'::uuid then
        raise exception 'synthetic ledger outage';
      end if;
      return new;
    end $$;
    create trigger ${guard} before insert on credit_ledger_entries
      for each row execute function ${guard}()`);
  const settings = crashTestSettings(shared.appUrl);
  const executions: string[] = [];
  const activities = createActivityTestHarness({
    settings,
    db: app.db,
    bus: new MemoryEventBus(),
    runtime: scriptedRuntime(new HistoryScriptedModel(), async (callId) => {
      executions.push(callId);
      return `${callId} done`;
    }),
    observability: createObservability(settings, { component: "worker" }),
  });
  const attemptId = crypto.randomUUID();
  const outcome = await activities
    .runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    })
    .then(
      (result) => result.status,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
  expect(outcome).not.toBe("idle");
  // The sweep at the end of the session's work remembers how far everything is
  // settled, and only once it is: a failed one changes nothing.
  const sweep = () =>
    settleRecordedModelUsage(settings, app.db, {
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      since: new Date(Date.now() - 60 * 60 * 1000),
    });
  const mark = async () =>
    (
      await sql<{ settled: number; last: number }[]>`
        select usage_settled_sequence as settled, last_sequence as last
        from session_event_cursors where session_id = ${session.id}`
    )[0]!;
  await expect(sweep()).rejects.toThrow();
  expect((await mark()).settled).toBe(0);
  await sql.unsafe(`drop trigger ${guard} on credit_ledger_entries; drop function ${guard}()`);
  const failed = await durableTurnState(ctx, session.id);
  // The response's usage is durable; its debit is owed, not lost.
  expect(failed.usageFacts.length).toBeGreaterThan(0);
  const owed = failed.usageFacts.filter(
    (fact) => ledgerFor(failed, fact.source_id).model_usage_debit === 0,
  );
  expect(owed.length).toBeGreaterThan(0);

  // The attempt's failure settlement finishes it.
  await activities.failSessionAttempt({
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: session.id,
    attemptId,
    workflowId: `session-${session.id}`,
  });
  const settled = await durableTurnState(ctx, session.id);
  expectLedgerSettledOnce(settled, "failure settlement");
  // Every later boundary finds nothing owed: one listing query, no writes.
  const before = settled.ledger.length;
  expect(
    await settleRecordedModelUsage(settings, app.db, {
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
    }),
  ).toBe(0);
  expect(await sweep()).toBe(0);
  const { settled: settledThrough, last } = await mark();
  expect(settledThrough).toBe(last);
  // A response this version can't read is never taken as settled.
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_events (
        account_id, workspace_id, session_id, turn_id, turn_attempt_id, turn_generation,
        turn_association, sequence, type, payload, occurred_at, created_at
      )
      select account_id, workspace_id, session_id, turn_id, turn_attempt_id, turn_generation,
        turn_association, ${last + 1}, type,
        payload || ${tx.json({
          sourceKey: "unreadable",
          settlement: { version: 99, charges: { completionKey: `${session.id}:unreadable` } },
        })},
        now(), now()
      from session_events
      where session_id = ${session.id} and type = 'agent.model.usage'
        and turn_association = 'current'
      limit 1`;
    await tx`
      update session_event_cursors set last_sequence = ${last + 1}
      where session_id = ${session.id}`;
  });
  expect(await sweep()).toBe(0);
  expect(await mark()).toEqual({ settled: settledThrough, last: last + 1 });
  expect((await durableTurnState(ctx, session.id)).ledger.length).toBe(before);
  // No tool of the failed response ran twice.
  expect(new Set(executions).size).toBe(executions.length);
});

test("a tool result commits once its response's usage is durable, before that response's slowed ledger writes; the next model request still waits for them", async () => {
  const ctx = await fixture();
  await applyCreditLedgerEntry(app.db, {
    accountId: ctx.accountId,
    type: "credit_topup",
    amountMicros: 100_000_000,
    idempotencyKey: crypto.randomUUID(),
  });
  const session = await startSession(ctx);
  // Every ledger write of this session's responses is slow.
  const slow = `slow_ledger_${session.id.replaceAll("-", "")}`;
  await sql.unsafe(`
    create function ${slow}() returns trigger language plpgsql as $$
    begin
      if new.session_id = '${session.id}'::uuid then perform pg_sleep(0.4); end if;
      return new;
    end $$;
    create trigger ${slow} before insert on usage_events
      for each row execute function ${slow}()`);
  const order: string[] = [];
  let latestStep = "";
  const settings = crashTestSettings(shared.appUrl);
  const base = createObservability(settings, { component: "worker" });
  const observability: Observability = new Proxy(base, {
    get(target, key, receiver) {
      if (key === "observeHistogram") {
        return (input: { name: string; labels?: Record<string, string> }) => {
          if (
            input.name === "opengeni_model_step_phase_duration_seconds" &&
            input.labels?.phase === "response_usage_billing"
          )
            order.push(`billed:${latestStep}`);
          return target.observeHistogram(input as never);
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
  const outputDurableBeforeBilling: Record<string, boolean> = {};
  const activities = createActivityTestHarness({
    settings,
    db: app.db,
    bus: new MemoryEventBus(),
    runtime: scriptedRuntime(
      new HistoryScriptedModel({
        beforeResponse: (step) => {
          order.push(`request:${step}`);
          latestStep = step;
        },
      }),
      async (callId) => `${callId} done`,
    ),
    observability,
  });
  const watch = setInterval(() => {
    void sql<{ id: string }[]>`
      select payload->>'id' as id from session_events
      where session_id = ${session.id} and type = 'agent.toolCall.output'`.then((rows) => {
      for (const { id } of rows) {
        if (outputDurableBeforeBilling[id] === undefined)
          outputDurableBeforeBilling[id] = !order.includes(`billed:${id}`);
      }
    });
  }, 5);
  try {
    const result = await activities.runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(result.status).toBe("idle");
  } finally {
    clearInterval(watch);
    await sql.unsafe(`drop trigger ${slow} on usage_events; drop function ${slow}()`);
  }
  // Each response's ledger finished before the next model request was sent.
  expect(order).toEqual([
    "request:call-0",
    "billed:call-0",
    "request:call-1",
    "billed:call-1",
    "request:final",
    "billed:final",
  ]);
  // The tool results did not wait for those slowed ledger writes.
  expect(outputDurableBeforeBilling).toEqual({ "call-0": true, "call-1": true });
  expectLedgerSettledOnce(await durableTurnState(ctx, session.id), "slowed ledger");
});

test("a response's own history checkpoint failing after the model-call slot is released fails nothing: the next request runs and its usage is recorded", async () => {
  const ctx = await fixture();
  await applyCreditLedgerEntry(app.db, {
    accountId: ctx.accountId,
    type: "credit_topup",
    amountMicros: 100_000_000,
    idempotencyKey: crypto.randomUUID(),
  });
  const session = await startSession(ctx);
  // The first response's own (non-mandatory) history checkpoint rejects.
  const original = historySinkModule.createTurnHistorySink;
  let injected = 0;
  const create = spyOn(historySinkModule, "createTurnHistorySink").mockImplementation((deps) => {
    const sink = original(deps);
    const reconcile = sink.reconcileConversationTruth;
    sink.reconcileConversationTruth = (options) => {
      if (options === undefined && injected === 0) {
        injected += 1;
        return reconcile(options).then(() => {
          throw new Error("synthetic response history checkpoint failure");
        });
      }
      return reconcile(options);
    };
    return sink;
  });
  const executions: string[] = [];
  const steps: string[] = [];
  const settings = crashTestSettings(shared.appUrl);
  const activities = createActivityTestHarness({
    settings,
    db: app.db,
    bus: new MemoryEventBus(),
    runtime: scriptedRuntime(
      new HistoryScriptedModel({ beforeResponse: (step) => void steps.push(step) }),
      async (callId) => {
        executions.push(callId);
        return `${callId} done`;
      },
    ),
    observability: createObservability(settings, { component: "worker" }),
  });
  let result: Awaited<ReturnType<typeof activities.runAgentTurn>>;
  try {
    result = await activities.runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
  } finally {
    create.mockRestore();
  }
  expect(injected).toBe(1);
  expect(result.status).toBe("idle");
  expect(steps).toEqual(["call-0", "call-1", "final"]);
  expect(executions).toEqual(["call-0", "call-1"]);
  const state = await durableTurnState(ctx, session.id);
  // Every response's usage, including the requests after the failed
  // checkpoint, is recorded and settled exactly once.
  expect(state.usageFacts).toHaveLength(3);
  expectLedgerSettledOnce(state, "response checkpoint failure");
  // The history is durable anyway: later checkpoints persisted it.
  const history = await sql<{ type: string; call_id: string | null }[]>`
    select item_ordered->>'type' as type,
      coalesce(item_ordered->>'callId', item_ordered->>'call_id') as call_id
    from session_history_items where session_id = ${session.id} order by position`;
  for (const callId of ["call-0", "call-1"]) {
    expect(history.filter((row) => row.call_id === callId).map((row) => row.type)).toEqual([
      "function_call",
      "function_call_result",
    ]);
  }
});

/** Runs turns of a chat whose one response asks for three parallel calls. */
async function parallelCalls(execute: (callId: string, signal: AbortSignal) => Promise<string>) {
  const ctx = await fixture();
  const session = await startSession(ctx);
  const model = new WireScriptedModel([
    { output: ["c1", "c2", "c3"].map((callId) => functionCall("local_fixture", {}, callId)) },
    { output: [assistantMessage("Done.")] },
  ]);
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
  });
  const activities = createActivityTestHarness({
    settings,
    db: app.db,
    bus: new MemoryEventBus(),
    runtime: scriptedRuntime(model, execute),
    observability: createObservability(settings, { component: "worker" }),
  });
  const runTurn = (signal: AbortSignal) =>
    asyncLocalStorage.run(activityContext(signal), () =>
      activities.runAgentTurn({
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: { kind: "next" },
      }),
    );
  return { model, runTurn, sessionId: session.id };
}

// While the worker saves the finished call's result, the shutdown reaches the other calls.
// They may have taken effect, so the model must not read that they were stopped.
test.each([10, 40])(
  "a worker that shuts down %p ms after a parallel call ended reports the others as unknown",
  async (delayMs) => {
    const shutdown = new AbortController();
    const chat = await parallelCalls(async (callId, signal) => {
      if (callId === "c1") {
        setTimeout(() => shutdown.abort(new CancelledFailure("WORKER_SHUTDOWN")), delayMs);
        return "c1 done";
      }
      await new Promise((resolve) => signal.addEventListener("abort", resolve));
      throw signal.reason;
    });

    expect((await chat.runTurn(shutdown.signal)).status).toBe("recovering");
    expect((await chat.runTurn(new AbortController().signal)).status).toBe("idle");

    const unknown = expect.stringContaining("The side-effect outcome is unknown");
    const results = (chat.model.requests[1]!.input as { type: string }[]).filter(
      (item) => item.type === "function_call_result",
    );
    expect(results).toMatchObject([
      { callId: "c1", output: { text: "c1 done" } },
      { callId: "c2", output: { text: unknown } },
      { callId: "c3", output: { text: unknown } },
    ]);
  },
);

test("the calls of one response are settled together, after the last of them", async () => {
  const original = historySinkModule.createTurnHistorySink;
  const settled: string[][] = [];
  const create = spyOn(historySinkModule, "createTurnHistorySink").mockImplementation((deps) => {
    const sink = original(deps);
    const reconcile = sink.reconcileConversationTruth;
    sink.reconcileConversationTruth = (options) => {
      if (options?.completedToolCallIds) settled.push([...options.completedToolCallIds]);
      return reconcile(options);
    };
    return sink;
  });
  try {
    const delays: Record<string, number> = { c1: 200, c2: 0, c3: 100 };
    const chat = await parallelCalls(async (callId) => {
      await Bun.sleep(delays[callId]!);
      return `${callId} done`;
    });
    expect((await chat.runTurn(new AbortController().signal)).status).toBe("idle");
  } finally {
    create.mockRestore();
  }
  expect(settled).toEqual([["c1", "c2", "c3"]]);
});
