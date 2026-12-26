import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tool } from "@openai/agents";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getActiveSessionHistoryItems,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import { createProductionAgentRuntime, type OpenGeniRuntime } from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { APIError } from "openai";
import { ChatTurnFold } from "../../../packages/sdk/src/chat/fold";
import { buildTimeline } from "../../../packages/react/src/timeline/projection";
import { createOpenGeniText } from "../../../packages/react/src/messages/runtime";
import { createActivityTestHarness } from "../src/activities";

// An OpenAI-compatible provider that answers HTTP 200 and then sends an error
// event, through the production worker, the real Chat Completions client and
// PostgreSQL. Only the provider's HTTP endpoint is scripted.

const MODEL = "acme/model";
const SERVER_ERROR = {
  message:
    "The model provider returned 200 OK but emitted no content, reasoning, or tool calls. " +
    "Likely an unsupported request parameter that the provider silently dropped.",
  type: "server_error",
  code: "server_error",
};
const ANSWER = "Order A-17 has shipped.";

type Reply = (id: string) => unknown[];
type ChatRequest = { messages: Array<{ role: string }> };

/** The error arrives last and late, so that the text before it is shown first. */
function paced(events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const [index, event] of events.entries()) {
          if (index > 0 && index === events.length - 1) await Bun.sleep(300);
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const chunk = (id: string, delta: object, finishReason: string | null = null) => ({
  id,
  object: "chat.completion.chunk",
  created: 0,
  model: "upstream-model",
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});
const usage = (id: string) => ({
  id,
  object: "chat.completion.chunk",
  created: 0,
  model: "upstream-model",
  choices: [],
  usage: { prompt_tokens: 1_000, completion_tokens: 10, total_tokens: 1_010 },
});
const callChunks = (id: string) => [
  chunk(id, {
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id: "call_lookup_1",
        type: "function",
        function: { name: "lookup_order", arguments: "" },
      },
    ],
  }),
  chunk(id, { tool_calls: [{ index: 0, function: { arguments: '{"orderId":"A-17"}' } }] }),
  chunk(id, {}, "tool_calls"),
];
const answer: Reply = (id) => [
  chunk(id, { role: "assistant", content: ANSWER }),
  chunk(id, {}, "stop"),
  usage(id),
];
const toolCall: Reply = (id) => [...callChunks(id), usage(id)];
const failure =
  (error: object = SERVER_ERROR): Reply =>
  () => [{ error }];
/** The provider opens its answer (role only) and then sends the error. */
const failureAfterOpening =
  (error: object = SERVER_ERROR): Reply =>
  (id) => [chunk(id, { role: "assistant", content: "" }), { error }];
const PARTIAL = "Order A-17 ";
const failureAfterText: Reply = (id) => [
  chunk(id, { role: "assistant", content: PARTIAL }),
  { error: SERVER_ERROR },
];
const failureAfterUsage: Reply = (id) => [
  chunk(id, { role: "assistant", content: PARTIAL }),
  usage(id),
  { error: SERVER_ERROR },
];
const failureAfterToolCall: Reply = (id) => [...callChunks(id), { error: SERVER_ERROR }];

// The same partial answer and failure from a Responses provider.
const responsesMessage = (id: string, text: string, status: string) => ({
  id: `msg_${id}`,
  type: "message",
  role: "assistant",
  status,
  content: [{ type: "output_text", text, annotations: [], logprobs: [] }],
});
const responsesBase = (id: string, status: string, output: object[] = []) => ({
  id,
  object: "response",
  created_at: 0,
  model: "upstream-model",
  status,
  output,
});
const responsesText = (id: string, text: string) => [
  { type: "response.created", response: responsesBase(id, "in_progress") },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { ...responsesMessage(id, "", "in_progress"), content: [] },
  },
  {
    type: "response.output_text.delta",
    item_id: `msg_${id}`,
    output_index: 0,
    content_index: 0,
    delta: text,
  },
];
const responsesFailureAfterText: Reply = (id) => [
  ...responsesText(id, PARTIAL),
  {
    type: "response.failed",
    response: { ...responsesBase(id, "failed"), error: SERVER_ERROR },
  },
];
const responsesAnswer: Reply = (id) => {
  const item = responsesMessage(id, ANSWER, "completed");
  return [
    ...responsesText(id, ANSWER),
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        ...responsesBase(id, "completed", [item]),
        usage: { input_tokens: 1_000, output_tokens: 10, total_tokens: 1_010 },
      },
    },
  ];
};

describe("an error event in a Chat Completions stream (production worker, PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  const endpoints: Array<{ stop(force?: boolean): unknown }> = [];
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("chat-stream-server-error");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    for (const endpoint of endpoints) await endpoint.stop(true);
    await client?.close();
    await shared?.release();
  }, 60_000);

  /** Run one turn, a fresh attempt per recovery, until it settles. */
  async function turn(
    replies: Reply[],
    options: { toolError?: () => Error; api?: "chat" | "responses" } = {},
  ) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "chat-stream-server-error",
      accountExternalId: suffix,
      accountName: "Chat stream error",
      workspaceExternalSource: "chat-stream-server-error",
      workspaceExternalId: suffix,
      workspaceName: "Chat stream error",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
    const requests: ChatRequest[] = [];
    const endpoint = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (incoming) => {
        requests.push((await incoming.json()) as ChatRequest);
        // The last scripted reply repeats, as a permanent fault would.
        const reply = replies[Math.min(requests.length, replies.length) - 1]!;
        return paced(reply(`resp-${suffix}-${requests.length}`));
      },
    });
    endpoints.push(endpoint);
    const settings = testSettings({
      databaseUrl: shared.appUrl,
      sandboxBackend: "none",
      openaiModel: MODEL,
      modelProvidersJson: JSON.stringify([
        {
          id: "acme",
          api: options.api ?? "chat",
          baseUrl: `${endpoint.url.origin}/v1`,
          apiKey: "fake-test-key",
          models: [{ id: MODEL, upstreamModelId: "upstream-model" }],
        },
      ]),
    });
    const session = await createSession(client.db, {
      ...scope,
      initialMessage: "Where is order A-17?",
      resources: [],
      tools: [],
      metadata: {},
      model: MODEL,
      reasoningEffort: "low",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
    });
    await initializeSessionStartAtomically(client.db, {
      ...scope,
      sessionId: session.id,
      clientEventId: `initial:${suffix}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: null,
    });
    let toolRuns = 0;
    const production = createProductionAgentRuntime();
    const runtime: OpenGeniRuntime = {
      ...production,
      generateSessionTitle: undefined,
      buildAgent: (...args) => {
        const agent = production.buildAgent(...args);
        agent.tools.push(
          tool({
            name: "lookup_order",
            description: "Look up an order",
            parameters: {
              type: "object" as const,
              properties: { orderId: { type: "string" } },
              required: ["orderId"],
              additionalProperties: false as const,
            },
            strict: false,
            ...(options.toolError ? { errorFunction: null } : {}),
            execute: async () => {
              toolRuns += 1;
              if (options.toolError) throw options.toolError();
              return "shipped";
            },
          }),
        );
        return agent;
      },
    };
    const activities = createActivityTestHarness({
      settings,
      db: client.db,
      bus: new MemoryEventBus(),
      runtime,
    });
    const statuses: string[] = [];
    while (statuses.length < 12) {
      const result = await activities.runAgentTurn({
        ...scope,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      statuses.push(result.status);
      if (result.status !== "recovering") break;
    }
    const events = await listSessionEvents(client.db, scope.workspaceId, session.id, {
      limit: 1_000,
    });
    const payloads = (type: string) =>
      events
        .filter((event) => event.type === type)
        .map((event) => event.payload as Record<string, unknown>);
    return {
      accountId: scope.accountId,
      sessionId: session.id,
      statuses,
      requests,
      toolRuns,
      events,
      types: events.map((event) => event.type),
      payloads,
      failed: payloads("turn.failed")[0],
      history: (await getActiveSessionHistoryItems(client.db, scope.workspaceId, session.id)).map(
        (row) => row.item as unknown as Record<string, unknown>,
      ),
    };
  }

  /** A retry sends the failed request again, then the worker's recovery notice. */
  function expectRepeated(failed: ChatRequest, retry: ChatRequest) {
    expect(retry.messages.slice(0, failed.messages.length)).toEqual(failed.messages);
    expect(retry.messages.slice(failed.messages.length).map((message) => message.role)).toEqual([
      "system",
    ]);
    expect({ ...retry, messages: [] }).toEqual({ ...failed, messages: [] });
  }

  /** The assistant text an SDK caller and the web timeline show for the turn. */
  function shown(events: Awaited<ReturnType<typeof turn>>["events"]) {
    const fold = new ChatTurnFold("workspace", "session", null);
    for (const event of events) fold.push(event);
    return {
      sdk: fold.text,
      timeline: buildTimeline(createOpenGeniText(), events).flatMap((item) =>
        item.kind === "agent-message" ? [item.text] : [],
      ),
    };
  }

  const assistantTexts = (history: Array<Record<string, unknown>>) =>
    history
      .filter((item) => item.role === "assistant")
      .map((item) =>
        (item.content as Array<{ text?: string }>).map((part) => part.text ?? "").join(""),
      );

  for (const [name, reply] of [
    ["is the first event", failure()],
    ["follows an opening chunk", failureAfterOpening()],
    ["carries the HTTP status as a number", failure({ message: "Upstream failed.", code: 502 })],
  ] as const)
    test(`the same turn recovers when the error ${name}`, async () => {
      const result = await turn([reply, answer]);
      expect(result.statuses).toEqual(["recovering", "idle"]);
      expect(result.requests).toHaveLength(2);
      expectRepeated(result.requests[0]!, result.requests[1]!);
      expect(result.failed).toBeUndefined();
      expect(assistantTexts(result.history)).toEqual([ANSWER]);
      // Only the call that answered is metered.
      expect(result.payloads("agent.model.usage")).toHaveLength(1);
    }, 120_000);

  test("after partial text the turn recovers exactly as a Responses stream does", async () => {
    const chat = await turn([failureAfterText, answer]);
    const responses = await turn([responsesFailureAfterText, responsesAnswer], {
      api: "responses",
    });
    for (const result of [chat, responses]) {
      expect(result.statuses).toEqual(["recovering", "idle"]);
      expect(result.requests).toHaveLength(2);
      expect(result.failed).toBeUndefined();
      // The unfinished text is neither kept nor sent back to the model.
      expect(JSON.stringify(result.requests[1])).not.toContain(PARTIAL.trim() + '"');
      expect(assistantTexts(result.history)).toEqual([ANSWER]);
      expect(result.payloads("agent.message.completed")).toHaveLength(1);
      // Clients keep what was shown and put the whole answer in its own message.
      expect(shown(result.events)).toEqual({
        sdk: `${PARTIAL.trim()}\n\n${ANSWER}`,
        timeline: [PARTIAL.trim(), ANSWER],
      });
    }
  }, 120_000);

  test("partial text without a response id still ends the turn", async () => {
    // Clients could not tell the retry's text from the text already shown.
    const withoutId =
      (reply: Reply): Reply =>
      (id) =>
        reply(id).map((event) => ({ ...(event as object), id: undefined }));
    const result = await turn([withoutId(failureAfterText), withoutId(answer)]);
    expect(result.statuses).toEqual(["failed"]);
    expect(result.requests).toHaveLength(1);
    expect(result.failed).toMatchObject({ code: "provider_stream_failed", retryable: false });
    // Before any text, a missing id does not matter.
    const early = await turn([withoutId(failureAfterOpening()), withoutId(answer)]);
    expect(early.statuses).toEqual(["recovering", "idle"]);
    expect(shown(early.events)).toEqual({ sdk: ANSWER, timeline: [ANSWER] });
  }, 120_000);

  test("a tool that finished before the error is not run again", async () => {
    const result = await turn([toolCall, failure(), answer]);
    expect(result.statuses).toEqual(["recovering", "idle"]);
    expect(result.requests).toHaveLength(3);
    expect(result.toolRuns).toBe(1);
    expectRepeated(result.requests[1]!, result.requests[2]!);
    expect(assistantTexts(result.history)).toEqual([ANSWER]);
    expect(result.payloads("agent.model.usage")).toHaveLength(2);
  }, 120_000);

  test("a tool call whose own response failed runs only once the model repeats it", async () => {
    const result = await turn([failureAfterToolCall, toolCall, answer]);
    expect(result.statuses).toEqual(["recovering", "idle"]);
    expect(result.requests).toHaveLength(3);
    expect(result.toolRuns).toBe(1);
    expect(result.history.filter((item) => item.type === "function_call")).toHaveLength(1);
  }, 120_000);

  test("a permanent fault stops at the existing limit with a clear error", async () => {
    const result = await turn([failureAfterOpening()]);
    expect(result.statuses).toEqual([...Array(5).fill("recovering"), "failed"]);
    expect(result.requests).toHaveLength(6);
    expect(result.payloads("turn.failed")).toHaveLength(1);
    expect(result.failed).toMatchObject({
      code: "provider_unavailable",
      retryable: false,
      recoveryExhausted: true,
      lastRetryableError: SERVER_ERROR.message,
      providerErrorCode: "server_error",
      providerErrorType: "server_error",
    });
    expect(String(result.failed!.error)).toContain("Retried 5 times without success.");
    expect(result.payloads("agent.model.usage")).toEqual([]);
  }, 180_000);

  test("a failed call is recorded once and charged nothing", async () => {
    const result = await turn([failureAfterUsage, answer]);
    expect(result.statuses).toEqual(["recovering", "idle"]);
    expect(result.payloads("agent.model.usage")).toHaveLength(1);
    const facts = await shared.admin`
      select source_key, response_status, priced_cost_micros::int as cost
      from model_call_facts where session_id = ${result.sessionId} order by recorded_at`;
    expect(facts.map((fact) => ({ ...fact }))).toEqual([
      { source_key: expect.stringMatching(/-1$/), response_status: "interrupted", cost: 0 },
      { source_key: expect.stringMatching(/-2$/), response_status: null, cost: 0 },
    ]);
    const [ledger] = await shared.admin`
      select count(*)::int as count from credit_ledger_entries
      where account_id = ${result.accountId}`;
    expect(ledger!.count).toBe(0);
  }, 120_000);

  test("a rate code is retried as a rate limit", async () => {
    const result = await turn([
      failure({ message: "Slow down.", code: "rate_limit_exceeded", type: "server_error" }),
      answer,
    ]);
    expect(result.statuses).toEqual(["recovering", "idle"]);
    expect(result.payloads("turn.recovery.requested")[0]).toMatchObject({
      code: "provider_rate_limited",
    });
  }, 120_000);

  for (const [name, error, code] of [
    [
      "request",
      { message: "Bad tool schema.", code: "invalid_value", type: "server_error" },
      undefined,
    ],
    [
      "safety",
      { message: "Refused.", code: "content_policy_violation", type: "server_error" },
      "provider_safety_refusal",
    ],
    [
      "quota",
      {
        message: "You exceeded your current quota.",
        code: "insufficient_quota",
        type: "insufficient_quota",
      },
      "provider_quota_exhausted",
    ],
    [
      "quota code with a server type",
      { message: "No quota.", code: "insufficient_quota", type: "server_error" },
      "provider_quota_exhausted",
    ],
    ["unrecognized", { message: "Nope.", code: "new_code", type: "new_type" }, undefined],
    ["numeric 400", { message: "Bad tool schema.", code: 400, type: "server_error" }, undefined],
    [
      "numeric 429 quota",
      {
        message: "You exceeded your current quota, please check your plan and billing details.",
        code: 429,
      },
      "provider_quota_exhausted",
    ],
    [
      "numeric 403 with a quota type",
      { message: "Too many requests.", code: 403, type: "insufficient_quota" },
      "provider_quota_exhausted",
    ],
    [
      "numeric 400 with a quota type",
      { message: "Quota used, please try again later.", code: 400, type: "insufficient_quota" },
      "provider_quota_exhausted",
    ],
  ] as const)
    test(`a ${name} code still ends the turn after one request`, async () => {
      const result = await turn([failure(error), answer]);
      expect(result.statuses).toEqual(["failed"]);
      expect(result.requests).toHaveLength(1);
      expect(result.failed!.code as string | undefined).toBe(code);
      expect(result.failed!.retryable).not.toBe(true);
    }, 120_000);

  test("a context overflow code still compacts instead of repeating the request", async () => {
    const result = await turn([
      failure({ message: "Too long.", code: "context_length_exceeded", type: "server_error" }),
      answer,
    ]);
    expect(result.statuses).toEqual(["idle"]);
    expect(result.payloads("turn.recovery.requested")).toEqual([]);
  }, 120_000);

  test("a numeric 402 waits for credit after one request, as the string does", async () => {
    for (const code of [402, "402"]) {
      const result = await turn([
        failure({ message: "Payment required.", code, type: "server_error" }),
        answer,
      ]);
      expect(result.statuses).toEqual(["waiting_capacity"]);
      expect(result.requests).toHaveLength(1);
    }
  }, 120_000);

  test("a failed compaction request recovers exactly as on a Responses stream", async () => {
    const overflow = { message: "Too long.", code: "context_length_exceeded" };
    const responsesFailure =
      (error: object): Reply =>
      (id) => [
        { type: "response.created", response: responsesBase(id, "in_progress") },
        { type: "response.failed", response: { ...responsesBase(id, "failed"), error } },
      ];
    for (const [api, fail, good] of [
      ["chat", failure, answer],
      ["responses", responsesFailure, responsesAnswer],
    ] as const) {
      const once = await turn([fail(overflow), fail(SERVER_ERROR), good], { api });
      expect(once.statuses).toEqual(["recovering", "idle"]);
      expect(once.requests).toHaveLength(3);
      // The overflowed request, then the first compaction request and its five retries.
      const always = await turn([fail(overflow), fail(SERVER_ERROR)], { api });
      expect(always.statuses).toEqual([...Array(5).fill("recovering"), "failed"]);
      expect(always.requests).toHaveLength(7);
      expect(always.failed).toMatchObject({ code: "provider_unavailable" });
    }
  }, 240_000);

  test("a tool's error with the same code or class is no provider failure", async () => {
    for (const toolError of [
      () => Object.assign(new Error("Lookup failed."), { code: "server_error" }),
      () => Object.assign(new Error("Lookup failed."), { code: "500", type: "server_error" }),
      () => new APIError(undefined, SERVER_ERROR, undefined, new Headers()),
    ]) {
      const result = await turn([toolCall, answer], { toolError });
      expect(result.statuses).toEqual(["failed"]);
      expect(result.toolRuns).toBe(1);
      expect(result.requests).toHaveLength(1);
      expect(result.failed!.code).not.toBe("provider_unavailable");
    }
  }, 180_000);
});
