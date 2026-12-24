#!/usr/bin/env bun
/**
 * Plays every seeded chat through one source tree and writes what it did: each
 * request body as sent, each turn's outcome, and the rows it stored. Only the
 * network is faked: the provider answers with the scenario's replies and the
 * first-party server offers its tools.
 *
 *   bun play.ts <source root> <fixture.json> <output.json>
 */
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { SCENARIOS, type Api, type Chat, type Reply, type Scenario } from "./scenarios";

export type SeededChat = {
  scenario: string;
  api: Api;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  sessionId: string;
};
export type Transcript = {
  chat: string;
  requests: { url: string; body: string }[];
  turns: unknown[];
  rows: Record<string, readonly unknown[]>;
};

export const MODEL_HOST = "https://transcripts.example.test/v1";
export const providerFor = (api: Api) => `transcript-${api}`;
export const modelFor = (api: Api) =>
  `${providerFor(api)}/${{ responses: "gpt-6-sol", chat: "glm-5", "anthropic-messages": "claude-opus-5-6" }[api]}`;

/** What a chat's settings add to the test defaults. Read by the seeder too. */
export function chatSettings(
  api: Api,
  { contextWindowTokens, maxModelCalls }: Pick<Scenario, "contextWindowTokens" | "maxModelCalls">,
) {
  return {
    // As in the product; the test defaults turn it off.
    lazyToolSearchEnabled: true,
    sandboxBackend: "none" as const,
    webSearchEnabled: false,
    openaiModel: modelFor(api),
    integrationsAllowPrivateNetworkTargets: true,
    ...(maxModelCalls ? { agentMaxModelCallsPerTurn: maxModelCalls } : {}),
    mcpServers: [
      {
        id: "opengeni",
        url: "http://127.0.0.1:8000/v1/workspaces/{workspaceId}/mcp",
        cacheToolsList: false,
      },
    ],
    modelProvidersJson: JSON.stringify([
      {
        id: providerFor(api),
        label: "Transcripts",
        api,
        ...(api === "responses" ? { wireProfile: "openai" } : {}),
        baseUrl: MODEL_HOST,
        apiKey: "fixture-key",
        models: [
          {
            id: modelFor(api),
            upstreamModelId: modelFor(api).split("/").at(-1),
            label: "Transcripts",
            reasoningEffort: true,
            capabilities: CAPABILITIES,
            ...(contextWindowTokens ? { contextWindowTokens } : {}),
          },
        ],
      },
    ]),
  };
}

/** A model that reasons, calls tools and sees images. */
const works = { upstream: "supported", runnable: true };
const missing = { upstream: "unsupported", runnable: false };
const CAPABILITIES = {
  reasoning: {
    ...works,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    required: false,
  },
  functionCalling: works,
  structuredOutput: missing,
  hostedTools: { webSearch: missing, xSearch: missing, codeExecution: missing },
  inputModalities: ["text", "image"],
  outputModalities: ["text"],
  transports: { sse: works, responsesWebSocket: missing, realtimeAudio: missing },
  latencyModes: [{ id: "standard", ...works }],
};

const OUTPUT_TOKENS = 5;
const inputTokens = (reply: Reply) => reply.inputTokens ?? 100;
const argumentsOf = (args: unknown) =>
  typeof args === "string" ? args : JSON.stringify(args ?? {});

const textOf = (message: Record<string, unknown>) =>
  (message.content as { text: string }[]).map(({ text }) => text);

type Answer = { events: unknown[]; final: unknown[]; json: unknown };
type RequestBody = { stream?: boolean; model?: string };

function responsesAnswer(reply: Reply, n: number): Answer {
  const events: unknown[] = [];
  const output: Record<string, unknown>[] = [];
  if (reply.reasoning)
    output.push({
      type: "reasoning",
      id: `rs_${n}`,
      summary: [{ type: "summary_text", text: reply.reasoning }],
      encrypted_content: `enc-${n}`,
    });
  const message = (text: string, callId?: string) => ({
    type: "message",
    id: callId ? `msg_${n}_${callId}` : `msg_${n}`,
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
  });
  if (reply.text) output.push(message(reply.text.join("")));
  for (const call of reply.calls ?? []) {
    output.push(
      call.toolSearch
        ? {
            type: "tool_search_call",
            id: `ts_${n}_${call.id}`,
            call_id: call.id,
            status: "completed",
            execution: "client",
            arguments: call.args,
          }
        : {
            type: "function_call",
            id: `fc_${n}_${call.id}`,
            call_id: call.id,
            name: call.name,
            status: "completed",
            arguments: argumentsOf(call.args),
          },
    );
    if (call.then) output.push(message(call.then, call.id));
  }
  const status =
    reply.end === "length" ? "incomplete" : reply.end === "failed" ? "failed" : "completed";
  const response = {
    id: `resp_${n}`,
    object: "response",
    status,
    output,
    ...(status === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    ...(status === "failed"
      ? { error: { code: "server_error", message: "The model had a problem." } }
      : {}),
    ...(reply.withoutUsage
      ? {}
      : {
          usage: {
            input_tokens: inputTokens(reply),
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: OUTPUT_TOKENS,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: inputTokens(reply) + OUTPUT_TOKENS,
          },
        }),
  };
  events.push({ type: "response.created", response: { id: `resp_${n}`, status: "in_progress" } });
  output.forEach((item, index) => {
    events.push({ type: "response.output_item.added", output_index: index, item });
    if (item.type === "message")
      for (const delta of item.id === `msg_${n}` ? reply.text! : textOf(item))
        events.push({
          type: "response.output_text.delta",
          item_id: item.id,
          output_index: index,
          content_index: 0,
          delta,
        });
    events.push({ type: "response.output_item.done", output_index: index, item });
  });
  const final = [{ type: `response.${status}`, response }];
  return { events, final, json: response };
}

function chatAnswer(body: RequestBody, reply: Reply, n: number): Answer {
  const events: unknown[] = [];
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: `chatcmpl_${n}`,
    object: "chat.completion.chunk",
    created: 0,
    model: body.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const toolCalls = (reply.calls ?? []).map((call, index) => ({
    index,
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: argumentsOf(call.args) },
  }));
  const finish = reply.end === "length" ? "length" : toolCalls.length > 0 ? "tool_calls" : "stop";
  const usageBody = {
    prompt_tokens: inputTokens(reply),
    completion_tokens: OUTPUT_TOKENS,
    total_tokens: inputTokens(reply) + OUTPUT_TOKENS,
  };
  if (reply.reasoning)
    events.push(chunk({ role: "assistant", reasoning_content: reply.reasoning }));
  for (const piece of reply.text ?? []) events.push(chunk({ role: "assistant", content: piece }));
  for (const call of toolCalls) events.push(chunk({ tool_calls: [call] }));
  const final = [
    chunk({}, finish),
    ...(reply.withoutUsage ? [] : [{ ...chunk({}), choices: [], usage: usageBody }]),
  ];
  const json = {
    id: `chatcmpl_${n}`,
    object: "chat.completion",
    created: 0,
    model: body.model,
    choices: [
      {
        index: 0,
        finish_reason: finish,
        message: {
          role: "assistant",
          content: reply.text?.join("") ?? "",
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    ...(reply.withoutUsage ? {} : { usage: usageBody }),
  };
  return { events, final, json };
}

/** Claude's own format: content blocks, with the signature Claude puts on its thinking. */
function messagesAnswer(body: RequestBody, reply: Reply, n: number): Answer {
  type Block = Record<string, unknown>;
  const blocks: { whole: Block; start: Block; deltas: Block[] }[] = [];
  if (reply.reasoning) {
    // Claude marks the signature of a note it wrote for the person.
    const kind = reply.progressUpdate ? "narration" : "reasoning";
    const signature = Buffer.from(`${kind} ${n}`).toString("base64");
    blocks.push({
      whole: { type: "thinking", thinking: reply.reasoning, signature },
      start: { type: "thinking", thinking: "", signature: "" },
      deltas: [
        { type: "thinking_delta", thinking: reply.reasoning },
        { type: "signature_delta", signature },
      ],
    });
  }
  if (reply.text)
    blocks.push({
      whole: { type: "text", text: reply.text.join("") },
      start: { type: "text", text: "" },
      deltas: reply.text.map((text) => ({ type: "text_delta", text })),
    });
  for (const call of reply.calls ?? []) {
    blocks.push({
      whole: { type: "tool_use", id: call.id, name: call.name, input: call.args ?? {} },
      start: { type: "tool_use", id: call.id, name: call.name, input: {} },
      deltas: [{ type: "input_json_delta", partial_json: argumentsOf(call.args) }],
    });
    if (call.then)
      blocks.push({
        whole: { type: "text", text: call.then },
        start: { type: "text", text: "" },
        deltas: [{ type: "text_delta", text: call.then }],
      });
  }
  const input = inputTokens(reply);
  const usage = reply.withoutUsage
    ? undefined
    : {
        input_tokens: 10,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: input - 30,
        output_tokens: OUTPUT_TOKENS,
      };
  const stop_reason =
    reply.end === "length" ? "max_tokens" : reply.calls?.length ? "tool_use" : "end_turn";
  const message = { id: `msg_${n}`, type: "message", role: "assistant", model: body.model };
  const events: unknown[] = [
    {
      type: "message_start",
      message: { ...message, content: [], stop_reason: null, ...(usage ? { usage } : {}) },
    },
  ];
  blocks.forEach(({ start, deltas }, index) => {
    events.push({ type: "content_block_start", index, content_block: start });
    for (const delta of deltas) events.push({ type: "content_block_delta", index, delta });
    // The provider closes a block it cannot finish only when it ends the message.
    if (!reply.end || reply.end === "completed" || index < blocks.length - 1)
      events.push({ type: "content_block_stop", index });
  });
  const final: unknown[] =
    reply.end === "failed"
      ? [{ type: "error", error: { type: "api_error", message: "The model had a problem." } }]
      : [
          ...(reply.end === "length"
            ? [{ type: "content_block_stop", index: blocks.length - 1 }]
            : []),
          {
            type: "message_delta",
            delta: { stop_reason, stop_sequence: null },
            ...(usage ? { usage: { output_tokens: OUTPUT_TOKENS } } : {}),
          },
          { type: "message_stop" },
        ];
  const content = blocks.map(({ whole }) => whole);
  return {
    events,
    final,
    json: { ...message, content, stop_reason, ...(usage ? { usage } : {}) },
  };
}

const connectionReset = () =>
  Object.assign(new Error("The socket connection was closed unexpectedly."), {
    code: "ECONNRESET",
  });

/** The provider turns the request away before it answers. */
function refusal(api: Api, status: number, n: number) {
  const type = status === 429 ? "rate_limit_error" : "overloaded_error";
  const error = { type, message: "Try again later." };
  return Response.json(api === "anthropic-messages" ? { type: "error", error } : { error }, {
    status,
    headers: { "request-id": `req_${n}`, "x-request-id": `req_${n}` },
  });
}

/** A reply in the provider's own streaming (or, when not asked to stream, JSON) format. */
function answer(api: Api, body: RequestBody, reply: Reply, n: number, signal?: AbortSignal | null) {
  if (typeof reply.refusedWith === "number") return refusal(api, reply.refusedWith, n);
  const { events, final, json } =
    api === "responses"
      ? responsesAnswer(reply, n)
      : api === "chat"
        ? chatAnswer(body, reply, n)
        : messagesAnswer(body, reply, n);
  const headers = { "request-id": `req_${n}`, "x-request-id": `req_${n}` };
  if (body.stream !== true) return Response.json(json, { headers });
  const encoder = new TextEncoder();
  const line = (event: unknown) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          if (reply.end === "reset") throw connectionReset();
          for (const event of events) controller.enqueue(line(event));
          await reply.whileStreaming?.();
          if (reply.end === "hang") {
            await new Promise<void>((_, reject) => {
              const abort = () => reject(signal?.reason ?? new Error("aborted"));
              if (signal?.aborted) abort();
              signal?.addEventListener("abort", abort, { once: true });
            });
          }
          if (reply.end === "broken") throw connectionReset();
          if (reply.end !== "cut-off") {
            for (const event of final) controller.enqueue(line(event));
            if (api === "chat") controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    }),
    { headers: { ...headers, "content-type": "text/event-stream" } },
  );
}

/** A first-party server that offers the scenario's searchable tools. */
function firstPartyServer(offered: Record<string, (args: unknown) => string>) {
  return async (_url: unknown, init?: RequestInit): Promise<Response> => {
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    const request = JSON.parse(String(init.body)) as {
      id?: number;
      method: string;
      params?: { name?: string; arguments?: unknown };
    };
    if (request.id === undefined) return new Response(null, { status: 202 });
    const result =
      request.method === "initialize"
        ? {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "transcripts", version: "1" },
          }
        : request.method === "tools/call"
          ? {
              content: [
                { type: "text", text: offered[request.params!.name!]!(request.params!.arguments) },
              ],
            }
          : {
              tools: Object.keys(offered).map((name) => ({
                name,
                description: `${name.replaceAll("_", " ")}.`,
                inputSchema: { type: "object", properties: { title: { type: "string" } } },
              })),
            };
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  };
}

type Activity = typeof import("@temporalio/activity");

/** Runs an activity as its Temporal worker does, so that it can be cancelled. */
function runInWorker<T>(temporal: Activity, signal: AbortSignal, run: () => Promise<T>) {
  const cancelled = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  cancelled.catch(() => undefined);
  const info = {
    activityId: crypto.randomUUID(),
    activityType: "runAgentTurn",
    attempt: 1,
    heartbeatTimeoutMs: 120_000,
    isLocal: false,
    taskQueue: "turns",
  };
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, log() {} };
  const context = new temporal.Context(
    info as never,
    cancelled,
    signal,
    () => undefined,
    undefined,
    log as never,
    undefined as never,
    {} as never,
  );
  return temporal.asyncLocalStorage.run(context, run);
}

async function main() {
  const root = resolve(process.argv[2]!);
  const chats = JSON.parse(await readFile(process.argv[3]!, "utf8")) as SeededChat[];
  const appUrl = process.env.OPENGENI_REPLAY_DATABASE_URL!;
  const admin = postgres(process.env.OPENGENI_REPLAY_ADMIN_URL!, { max: 1, onnotice: () => {} });

  // Provider clients bind `globalThis.fetch` when they are built, so the fake is in place first.
  let provider: ((url: string, init?: RequestInit) => Promise<Response>) | null = null;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(MODEL_HOST) || !provider) throw new Error(`Unexpected request to ${url}`);
    return await provider(url, init);
  }) as typeof fetch;

  const load = (path: string) => import(pathToFileURL(join(root, path)).href);
  const db = (await load("packages/db/src/index.ts")) as typeof import("@opengeni/db");
  const config = (await load("packages/config/src/index.ts")) as typeof import("@opengeni/config");
  const runtimes = (await load(
    "packages/runtime/src/index.ts",
  )) as typeof import("@opengeni/runtime");
  const { testSettings } = await load("packages/testing/src/settings.ts");
  const { MemoryEventBus } = await load("packages/testing/src/fakes.ts");
  const { createActivityTestHarness } = await load("apps/worker/src/activities.ts");
  const { tool } = (await import(
    Bun.resolveSync("@openai/agents", join(root, "packages/runtime"))
  )) as typeof import("@openai/agents");
  const temporal = (await import(
    Bun.resolveSync("@temporalio/activity", join(root, "apps/worker"))
  )) as Activity;
  const client = db.createDb(appUrl);
  const transcripts: Transcript[] = [];
  const faults: Error[] = [];

  for (const seeded of chats) {
    const scenario = SCENARIOS.find((candidate) => candidate.name === seeded.scenario)!;
    const { api, accountId, workspaceId, subjectId, sessionId } = seeded;
    const settings = testSettings({
      databaseUrl: appUrl,
      ...chatSettings(api, scenario),
    });
    const bus = new MemoryEventBus();
    const requests: Transcript["requests"] = [];
    const turns: unknown[] = [];
    let attempts = 0;
    let attemptId = "";
    let activity = new AbortController();
    const inSession = <T>(run: (tx: typeof client.db) => Promise<T>) =>
      db.withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, subjectId, (tx) =>
        tx.transaction((inner) => run(inner as unknown as typeof client.db)),
      );
    const chat: Chat = {
      turn: async (trigger) => {
        attempts += 1;
        attemptId = crypto.randomUUID();
        activity = new AbortController();
        try {
          turns.push(
            await runInWorker(temporal, activity.signal, () =>
              activities.runAgentTurn({
                accountId,
                workspaceId,
                sessionId,
                workflowId: `session-${sessionId}`,
                workflowRunId: crypto.randomUUID(),
                attemptId,
                trigger: trigger ?? { kind: "next" },
              }),
            ),
          );
        } catch (error) {
          turns.push({
            thrown: error instanceof Error ? `${error.name}: ${error.message}` : error,
          });
        }
      },
      send: async (text, delivery = "send") => {
        const sent = await inSession((tx) =>
          db.submitHumanPromptInTransaction(tx as never, {
            accountId,
            workspaceId,
            sessionId,
            subjectId,
            actor: { type: "human", subjectId },
            operationKey: crypto.randomUUID(),
            delivery,
            text,
            resources: [],
            reasoningEffortFallback: "medium",
            turnExecutionPolicy: config.resolveTurnExecutionPolicyV1(settings, {
              modelId: modelFor(api),
              requestedModelId: modelFor(api),
              modelSource: "explicit",
              reasoningEffort: "medium",
              reasoningSource: "explicit",
              latencyMode: "standard",
            }),
            source: "user",
          }),
        );
        // The API tells a running turn at once; without it a steer waits for a recheck.
        await bus.publish(workspaceId, sessionId, sent.events);
      },
      answer: async (response) => {
        const [question] = await admin`select id from session_human_input_requests
          where session_id = ${sessionId} and status = 'pending'`;
        if (!question) throw new Error("no question is waiting");
        const accepted = await db.acceptSessionHumanInputResponse(client.db, {
          accountId,
          workspaceId,
          sessionId,
          requestId: question.id,
          response,
          respondedBy: subjectId,
          canonicalHumanSession: true,
        });
        if (accepted.action !== "accepted") {
          turns.push({ answer: accepted });
          return;
        }
        await chat.turn({ kind: "approval", triggerEventId: accepted.event.id });
      },
      decide: async (callId, decision, answered = {}) => {
        const accepted = await db.acceptSessionApprovalDecision(client.db, {
          accountId,
          workspaceId,
          sessionId,
          subjectId,
          payload: { approvalId: callId, decision, ...answered },
        });
        if (accepted.action !== "accepted") {
          turns.push({ decision: accepted });
          return;
        }
        await chat.turn({ kind: "approval", triggerEventId: accepted.event.id });
      },
      stop: async () => {
        await inSession((tx) =>
          db.stopSessionWorkstreamInTransaction(tx as never, {
            accountId,
            workspaceId,
            sessionId,
            actor: { type: "human", subjectId },
            operationKey: crypto.randomUUID(),
          }),
        );
        // The session workflow settles the stop first and cancels the activity after that.
        await db.settleSessionAttemptInterruptions(client.db, workspaceId, sessionId, attemptId);
        activity.abort(new temporal.CancelledFailure("CANCELLED"));
      },
      loseWorker: async () => {
        await db.recoverSessionDispatch(client.db, workspaceId, {
          sessionId,
          attemptId,
          timeoutType: "HEARTBEAT",
          maxRedispatches: 3,
        });
        activity.abort(new temporal.CancelledFailure("HEARTBEAT_TIMEOUT"));
      },
      requestCompaction: async () => {
        await db.requestSessionCompaction(client.db, workspaceId, sessionId);
      },
      stored: async (type, count = 1) => {
        const deadline = Date.now() + 60_000;
        for (;;) {
          const [row] = await admin`select count(*)::int as events from session_events
            where session_id = ${sessionId} and type = ${type}`;
          if (row!.events >= count) return;
          if (Date.now() > deadline) throw new Error(`${count} ${type} events were never stored`);
          await Bun.sleep(10);
        }
      },
    };
    const script = scenario.script(chat, api);
    const runtime = runtimes.createProductionAgentRuntime({});
    const activities = createActivityTestHarness({
      settings,
      db: client.db,
      bus,
      runtime: {
        ...runtime,
        generateSessionTitle: async () => ({ title: null, usage: null }),
        prepareTools: (...args: Parameters<typeof runtimes.prepareAgentTools>) =>
          runtimes.prepareAgentTools(args[0], args[1], {
            ...args[2],
            mcpFetchImpl: firstPartyServer(scenario.searchable ?? {}) as never,
          }),
        buildAgent: (...args: Parameters<typeof runtime.buildAgent>) => {
          const agent = runtime.buildAgent(...args);
          for (const [name, scripted] of Object.entries(script.tools ?? {})) {
            const definition = tool({
              name,
              description: `Scripted ${name}`,
              parameters: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: true,
              },
              strict: false,
              ...(scripted.needsApproval ? { needsApproval: true } : {}),
              ...(scripted.fatal ? { errorFunction: null } : {}),
              ...(scripted.whenOffered
                ? { isEnabled: () => scripted.whenOffered!().then(() => true) }
                : {}),
              execute: async (input: unknown, _context: unknown, details: unknown) =>
                await scripted.run({
                  callId: (details as { toolCall: { callId: string } }).toolCall.callId,
                  args: input,
                }),
            });
            agent.tools.push(
              scripted.exclusive
                ? Object.assign(definition, { exclusiveExecution: true })
                : definition,
            );
          }
          return agent;
        },
      },
    });
    // A fault of the script would look like a connection error to the turn.
    let fault: unknown;
    provider = async (url, init) => {
      const body = await new Response(init?.body).text();
      requests.push({ url: url.slice(MODEL_HOST.length), body });
      const reply = script.replies[requests.length - 1];
      if (reply?.refusedWith === "no connection") throw connectionReset();
      try {
        if (!reply) throw new Error(`no reply for request ${requests.length}`);
        return answer(api, JSON.parse(body), reply, requests.length, init?.signal);
      } catch (error) {
        fault ??= error;
        throw error;
      }
    };
    await (script.play?.() ?? chat.turn());
    provider = null;
    if (requests.length < script.replies.length)
      fault ??= new Error(`${requests.length} of ${script.replies.length} replies were asked for`);
    if (fault) faults.push(new Error(`${scenario.name} (${api}): ${fault}`, { cause: fault }));
    const rows: Transcript["rows"] = {
      events:
        await admin`select turn_id, turn_generation, turn_association, type, payload, client_event_id, duplicate_reason, tool_name, tool_call_id
        from session_events where session_id = ${sessionId} order by sequence`,
      history:
        await admin`select turn_id, position, active, tool_call_id, item_ordered, item, provider_artifact_invalidation_reason
        from session_history_items where session_id = ${sessionId} order by position, active`,
      pendingCalls:
        await admin`select turn_id, execution_generation, call_id, call_type, call_item_ordered, result_item_ordered, event_output, interruption_kind, tied_reasoning_items_ordered, mcp_input_request
        from session_pending_tool_calls where session_id = ${sessionId} order by created_at, call_id`,
      runStates: await admin`select turn_id, state_version, serialized_run_state, pending_approvals
        from agent_run_states where session_id = ${sessionId} order by state_version`,
      turns:
        await admin`select id, status, source, prompt, execution_generation, cancel_reason, tools
        from session_turns where session_id = ${sessionId} order by position, created_at`,
      attempts: await admin`select turn_id, execution_generation, state, outcome
        from session_turn_attempts where session_id = ${sessionId} order by started_at`,
      usage:
        await admin`select model, input_tokens, output_tokens, total_tokens, response_status, usage_estimated
        from model_call_facts where session_id = ${sessionId} order by occurred_at, source_key`,
    };
    transcripts.push({ chat: `${scenario.name} (${api})`, requests, turns, rows });
    console.log(`${scenario.name} (${api}): ${requests.length} requests, ${attempts} attempts`);
  }
  await client.close();
  await admin.end();
  await writeFile(process.argv[4]!, JSON.stringify(transcripts, null, 1));
  if (faults.length > 0) throw new AggregateError(faults, faults.join("; "));
}

if (import.meta.main) {
  await main();
  process.exit(0);
}
