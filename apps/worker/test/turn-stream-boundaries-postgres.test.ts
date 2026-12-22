import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { tool, type Model, type ModelRequest, type StreamEvent } from "@openai/agents";
import { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import {
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  initializeSessionStartAtomically,
  listSessionEvents,
  settleSessionAttemptInterruptions,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import {
  createProductionAgentRuntime,
  prepareAgentTools,
  waitForInputReply,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { turnContentEvents } from "@opengeni/testing/assertions";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { assistantMessage, functionCall, ScriptedModel } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createActivityTestHarness } from "../src/activities";

// What must hold where one model stream of a turn starts, ends, fails or is
// followed by another: driven through runAgentTurn on real PostgreSQL, with an
// offline model and only the runtime's own injection points.

setDefaultTimeout(120_000);
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("turn-stream-boundaries");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type RunStream = OpenGeniRuntime["runStream"];
type StreamOptions = NonNullable<Parameters<RunStream>[3]>;
type Settings = ReturnType<typeof testSettings>;

/** Keeps each request as it was sent: the SDK may reuse and extend its arrays. */
class RecordingModel extends ScriptedModel {
  sent: Array<Omit<ModelRequest, "signal">> = [];
  override async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const { signal: _signal, ...sent } = request;
    this.sent.push(JSON.parse(JSON.stringify(sent)));
    yield* super.getStreamedResponse(request);
  }
}

/** Counts the session-event subscriptions and recovery listeners still open. */
class CountingBus extends MemoryEventBus {
  opened = 0;
  open = 0;
  private track(release: () => unknown): () => boolean {
    this.opened += 1;
    this.open += 1;
    let released = false;
    return () => {
      if (!released) this.open -= 1;
      released = true;
      release();
      return true;
    };
  }
  override readonly sessionEventDurableFanout = ((base) => ({
    ...base,
    subscribeRecovery: (listener: (generation: number) => void) =>
      this.track(base.subscribeRecovery(listener)),
  }))(this.sessionEventDurableFanout);
  override async subscribe(...args: Parameters<MemoryEventBus["subscribe"]>) {
    return this.track(await super.subscribe(...args));
  }
}

async function chat(options: {
  model: Model;
  bus?: MemoryEventBus;
  settings?: Partial<Settings>;
  /** The offline tool's work; its result is `<callId> done`. */
  onTool?: (callId: string) => Promise<void>;
  runStream?: (run: RunStream, args: Parameters<RunStream>) => ReturnType<RunStream>;
  generateSessionTitle?: OpenGeniRuntime["generateSessionTitle"];
}) {
  const suffix = crypto.randomUUID();
  const subjectId = `user:${suffix}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "turn-stream-boundaries",
    accountExternalId: suffix,
    accountName: "Turn stream boundaries",
    workspaceExternalSource: "turn-stream-boundaries",
    workspaceExternalId: suffix,
    workspaceName: "Turn stream boundaries",
    subjectId,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  // Only a chat with the first-party tools is given a title.
  const titled = options.generateSessionTitle !== undefined;
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "Work through the steps",
    resources: [],
    tools: titled ? [{ kind: "mcp", id: "opengeni" }] : [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  const production = createProductionAgentRuntime({ model: options.model });
  const runtime: OpenGeniRuntime = {
    ...production,
    generateSessionTitle: options.generateSessionTitle,
    ...(options.runStream
      ? { runStream: (...args) => options.runStream!(production.runStream, args) }
      : {}),
    prepareTools: (...args: Parameters<typeof prepareAgentTools>) =>
      prepareAgentTools(args[0], args[1], {
        ...args[2],
        mcpFetchImpl: emptyMcpServer as never,
      }),
    buildAgent: (...args) => {
      const agent = production.buildAgent(...args);
      const gate = args[2]?.inputWaitYield;
      agent.tools.push(
        tool({
          name: "local_fixture",
          description: "Offline step",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          strict: false,
          execute: async (_input: unknown, _context: unknown, details: unknown) => {
            const callId = (details as { toolCall: { callId: string } }).toolCall.callId;
            await options.onTool?.(callId);
            return `${callId} done`;
          },
        }),
        // The first-party wait lives behind the MCP gateway; this accepts one
        // through the same attempt gate.
        tool({
          name: "wait_for_input",
          description: "Wait",
          parameters: {
            type: "object",
            properties: { reply: { type: "string" } },
            additionalProperties: false,
          },
          strict: false,
          execute: async (args: unknown) => {
            const request = { reply: waitForInputReply(args) };
            const refusal = await gate?.replyRefusal(request);
            if (refusal) return { isError: true, error: refusal };
            gate?.beginWait(request)(true);
            return { status: "waiting_for_input" };
          },
        }),
      );
      return agent;
    },
  };
  const activities = createActivityTestHarness({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "scripted-model",
      sandboxBackend: "none",
      ...(titled
        ? {
            integrationsAllowPrivateNetworkTargets: true,
            mcpServers: [
              {
                id: "opengeni",
                url: "http://127.0.0.1:8000/v1/workspaces/{workspaceId}/mcp",
                cacheToolsList: false,
              },
            ],
          }
        : {}),
      ...options.settings,
    }),
    db: client.db,
    bus: options.bus ?? new MemoryEventBus(),
    runtime,
  });
  let attemptId = "";
  const inSession = <T>(run: (tx: typeof client.db) => Promise<T>) =>
    withWorkspaceSessionActivityRls(client.db, workspaceId, (db) =>
      db.transaction((tx) => run(tx as unknown as typeof client.db)),
    );
  return {
    accountId,
    workspaceId,
    sessionId: session.id,
    runTurn: async () => {
      attemptId = crypto.randomUUID();
      return await activities.runAgentTurn({
        accountId,
        workspaceId,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        trigger: { kind: "next" },
      });
    },
    send: async (text: string, delivery: "send" | "add_or_send" = "send") => {
      // Core resolves every message's policy; here it is the running turn's.
      const [turn] = await shared.admin<Array<{ policy: unknown }>>`
        select metadata -> 'turnExecutionPolicyV1' as policy from session_turns
        where session_id = ${session.id} order by created_at limit 1`;
      return await inSession((tx) =>
        submitHumanPromptInTransaction(tx as never, {
          accountId,
          workspaceId,
          sessionId: session.id,
          subjectId,
          actor: { type: "human", subjectId },
          operationKey: crypto.randomUUID(),
          delivery,
          text,
          resources: [],
          ...(turn?.policy
            ? { turnExecutionPolicy: TurnExecutionPolicyV1.parse(turn.policy) }
            : {}),
          source: "user",
          reasoningEffortFallback: "medium",
        }),
      );
    },
    stop: () =>
      inSession((tx) =>
        stopSessionWorkstreamInTransaction(tx as never, {
          accountId,
          workspaceId,
          sessionId: session.id,
          actor: { type: "human", subjectId },
          operationKey: crypto.randomUUID(),
        }),
      ),
    /** What the session workflow does once a stopped attempt has ended. */
    settleStop: () =>
      settleSessionAttemptInterruptions(client.db, workspaceId, session.id, attemptId),
    events: async () =>
      turnContentEvents(
        await listSessionEvents(client.db, workspaceId, session.id, { after: 0, limit: 1_000 }),
      ),
  };
}

/** A first-party MCP server without tools. */
async function emptyMcpServer(_url: unknown, init?: RequestInit): Promise<Response> {
  if (init?.method !== "POST") return new Response(null, { status: 405 });
  const request = JSON.parse(String(init.body));
  if (request.id === undefined) return new Response(null, { status: 202 });
  const result =
    request.method === "initialize"
      ? {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "first-party-fake", version: "1" },
        }
      : { tools: [] };
  return Response.json({ jsonrpc: "2.0", id: request.id, result });
}

/** How a promise ended, or "waiting" when nothing releases it. */
async function outcome(promise: Promise<unknown>): Promise<unknown> {
  return await Promise.race([
    promise.then(
      () => "admitted",
      (error: unknown) => error,
    ),
    Bun.sleep(5_000).then(() => "waiting"),
  ]);
}

const unreadResponse = () =>
  ({ type: "response_done", response: { id: crypto.randomUUID() } }) as never;

test("a model call waiting for admission is released with the error of a stream that never starts", async () => {
  const refused = new Error("the stream could not be opened");
  let waiting: Promise<unknown> | undefined;
  const c = await chat({
    model: new ScriptedModel("never sampled"),
    runStream: async (_run, args) => {
      const options = args[3] as StreamOptions;
      // The next call waits for a response nobody will read any more.
      void options.onModelResponse!(unreadResponse()).catch(() => undefined);
      waiting = outcome(options.beforeModelRequest!("model_entry"));
      throw refused;
    },
  });
  await c.runTurn().catch(() => undefined);
  expect(await waiting).toBe(refused);
  expect((await c.events()).map((event) => event.type)).toContain("turn.failed");
});

test("a model call that comes after the stream ended is refused", async () => {
  let late: Promise<unknown> | undefined;
  const c = await chat({
    model: new ScriptedModel("All steps done."),
    runStream: async (run, args) => {
      const options = args[3] as StreamOptions;
      const stream = await run(...args);
      const toStream = stream.toStream.bind(stream);
      stream.toStream = () => {
        const reader = toStream().getReader();
        return new ReadableStream({
          async pull(controller) {
            const next = await reader.read();
            if (!next.done) return controller.enqueue(next.value);
            // One more response starts, but the reader is already gone.
            void options.onModelResponse!(unreadResponse()).catch(() => undefined);
            late = outcome(options.beforeModelRequest!("model_entry"));
            controller.close();
          },
          cancel: (reason) => reader.cancel(reason),
        }) as ReturnType<typeof toStream>;
      };
      return stream;
    },
  });
  expect((await c.runTurn()).status).toBe("idle");
  expect(await late).toMatchObject({
    message: "Model stream closed before response settlement",
  });
});

test("a wait's reply that repeats the turn's text from an earlier stream is not shown twice", async () => {
  const status = "Two of the ten reviews are done.";
  const model = new RecordingModel([
    { output: [assistantMessage(status, "msg_status"), functionCall("local_fixture", {}, "c1")] },
    { output: [functionCall("wait_for_input", { reply: status }, "c2")] },
    { error: new Error("an accepted wait must not reach another request") },
  ]);
  const c = await chat({
    model,
    // Taken in at the next model step: the same turn goes on in a new stream.
    onTool: async () => void (await c.send("Keep notes too", "add_or_send")),
  });
  expect((await c.runTurn()).status).toBe("idle");
  expect(model.calls).toBe(2);
  expect(JSON.stringify(model.sent[1]!.input)).toContain("Keep notes too");
  const events = await c.events();
  expect(
    events
      .filter((event) => event.type === "agent.message.completed")
      .map((event) => (event.payload as { text: string }).text),
  ).toEqual([status]);
  expect(events.find((event) => event.type === "turn.completed")?.payload).toEqual({
    output: "",
    reply: status,
  });
});

test("an empty response asks for a reply once, and the answer then ends the turn", async () => {
  const model = new RecordingModel([{ output: [] }, { outputText: "Here is the answer." }]);
  const c = await chat({ model });
  expect((await c.runTurn()).status).toBe("idle");
  expect(model.calls).toBe(2);
  const events = await c.events();
  expect(
    events.filter((event) => event.type === "turn.completed").map((event) => event.payload),
  ).toEqual([{ output: "Here is the answer." }]);
});

for (const ending of ["success", "failure", "Stop"] as const) {
  test(`no Steer watch is left after ${ending}`, async () => {
    const bus = new CountingBus();
    let openWhileRunning = 0;
    const c = await chat({
      bus,
      model: new ScriptedModel([
        { output: [functionCall("local_fixture", {}, "c1")] },
        ending === "failure"
          ? { error: new Error("the provider refused") }
          : { outputText: "All steps done." },
      ]),
      onTool: async () => {
        openWhileRunning = bus.open;
        if (ending === "Stop") await c.stop();
      },
    });
    const result = await c.runTurn().catch((error: Error) => error.message);
    if (ending === "Stop") expect(result).toContain("TURN_ATTEMPT_FENCED");
    else
      expect((await c.events()).map((event) => event.type)).toContain(
        ending === "success" ? "turn.completed" : "turn.failed",
      );
    // Its live subscription and its recovery listener.
    expect(openWhileRunning).toBe(2);
    expect(bus.open).toBe(0);
  });
}

test("each response is charged under the credit policy its own request was admitted with", async () => {
  const setPolicy = async (modelId: string) =>
    void (await shared.admin`select set_credit_promotion_policy(
      ${shared.admin.json({ defaultModelIds: [modelId] })}::jsonb, 'test operator', 'Test coverage')`);
  await setPolicy("scripted-model");
  const c = await chat({
    model: new ScriptedModel([
      { inputTokens: 1_000, output: [functionCall("local_fixture", {}, "c1")] },
      { inputTokens: 1_000, outputText: "All steps done." },
    ]),
    settings: {
      billingMode: "stripe",
      modelPricingJson: JSON.stringify({
        "scripted-model": {
          inputMicrosPerMillionTokens: 1_000_000,
          outputMicrosPerMillionTokens: 1_000_000,
        },
      }),
    },
    // The promotion stops covering this model between the turn's two requests.
    onTool: () => setPolicy("another-model"),
  });
  await applyCreditLedgerEntry(client.db, {
    accountId: c.accountId,
    type: "credit_topup",
    amountMicros: 100_000_000,
    idempotencyKey: crypto.randomUUID(),
  });
  await applyCreditLedgerEntry(client.db, {
    accountId: c.accountId,
    type: "grant",
    amountMicros: 100_000_000,
    eligibleModelIds: ["scripted-model"],
    sourceType: "verified_signup_trial",
    idempotencyKey: crypto.randomUUID(),
  });
  expect((await c.runTurn()).status).toBe("idle");
  const debits = await shared.admin<Array<{ covered: boolean }>>`
    select exists (
      select 1 from credit_debit_allocations allocation where allocation.debit_entry_id = debit.id
    ) as covered
    from credit_ledger_entries debit
    where debit.account_id = ${c.accountId} and debit.type = 'model_usage_debit'
    order by debit.created_at`;
  expect(debits.map((debit) => debit.covered)).toEqual([true, false]);
});

test("the provider stream is cancelled when recording what it sent fails", async () => {
  let cancelledAfterMs: number | null = null;
  const model: Model = {
    getResponse: async () => {
      throw new Error("streamed only");
    },
    async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
      yield { type: "response_started" };
      const startedAt = performance.now();
      // Keeps generating until the request is cancelled.
      while (performance.now() - startedAt < 20_000) {
        if (request.signal?.aborted) {
          cancelledAfterMs = performance.now() - startedAt;
          throw request.signal.reason;
        }
        yield { type: "output_text_delta", delta: "still generating " };
        await Bun.sleep(20);
      }
    },
  };
  const c = await chat({ model });
  await shared.admin.unsafe(`
    create function reject_streamed_text() returns trigger language plpgsql as $$
    begin
      if new.session_id = '${c.sessionId}'::uuid and new.type = 'agent.message.delta' then
        raise exception 'the event cannot be recorded';
      end if;
      return new;
    end $$;
    create trigger reject_streamed_text before insert on session_events
      for each row execute function reject_streamed_text()`);
  try {
    await c.runTurn().catch(() => undefined);
    const deadline = Date.now() + 5_000;
    while (cancelledAfterMs === null && Date.now() < deadline) await Bun.sleep(20);
  } finally {
    await shared.admin.unsafe(`
      drop trigger reject_streamed_text on session_events;
      drop function reject_streamed_text()`);
  }
  expect(cancelledAfterMs).not.toBeNull();
  expect((await c.events()).map((event) => event.type)).toContain("turn.failed");
});

test("a turn that ends while its title is still being written waits for the title", async () => {
  let titleAborted = false;
  const answered = Promise.withResolvers<void>();
  const c = await chat({
    model: new (class extends ScriptedModel {
      override async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
        yield* super.getStreamedResponse(request);
        answered.resolve();
      }
    })("All steps done."),
    generateSessionTitle: async (...args) => {
      const signal = args.flatMap((arg) =>
        arg && typeof arg === "object" && "signal" in arg ? [arg.signal as AbortSignal] : [],
      )[0];
      signal?.addEventListener("abort", () => (titleAborted = true), { once: true });
      await answered.promise;
      // The answer is complete; only the title is outstanding.
      await Bun.sleep(500);
      return { title: "Working through the steps", usage: null } as never;
    },
  });
  expect((await c.runTurn()).status).toBe("idle");
  expect(titleAborted).toBe(false);
  expect((await getSession(client.db, c.workspaceId, c.sessionId))?.title).toBe(
    "Working through the steps",
  );
});

test("a message sent after a Stop continues the stopped turn's request unchanged", async () => {
  const model = new RecordingModel([
    { output: [functionCall("local_fixture", {}, "c1")] },
    { output: [functionCall("local_fixture", {}, "c2")] },
    { outputText: "Picking up from there." },
  ]);
  const c = await chat({
    model,
    onTool: async (callId) => {
      if (callId === "c2") await c.stop();
    },
  });
  await expect(c.runTurn()).rejects.toThrow("TURN_ATTEMPT_FENCED");
  await c.settleStop();
  expect(model.calls).toBe(2);
  await c.send("What is the status?");
  expect((await c.runTurn()).status).toBe("idle");
  expect(model.calls).toBe(3);
  const [, stopped, next] = model.sent;
  const { input: stoppedInput, ...stoppedRest } = stopped!;
  const { input: nextInput, ...nextRest } = next!;
  expect(nextRest).toEqual(stoppedRest);
  // Byte for byte: the provider's cached prefix.
  const before = stoppedInput as unknown[];
  const after = nextInput as unknown[];
  expect(JSON.stringify(after.slice(0, before.length))).toBe(JSON.stringify(before));
  expect(after.slice(before.length)).toEqual([
    { type: "function_call", callId: "c2", name: "local_fixture", arguments: "{}" },
    {
      type: "function_call_result",
      name: "local_fixture",
      callId: "c2",
      output: {
        type: "text",
        text: "Tool execution was interrupted by stopped before its result was durably recorded. The side-effect outcome is unknown; inspect actual state before repeating the call.",
      },
    },
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: expect.stringMatching(/^\[Message sent [^\]]+\]$/) },
        { type: "input_text", text: "What is the status?" },
      ],
    },
  ]);
});
