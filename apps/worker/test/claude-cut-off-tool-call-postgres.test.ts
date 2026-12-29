import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ResolvedModelProvider } from "@opengeni/config";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getSessionHistoryItems,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
} from "@opengeni/db";
import {
  createProductionAgentRuntime,
  type OpenGeniRuntime,
  prepareAgentTools,
} from "@opengeni/runtime";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { AnthropicMessagesModel } from "../../../packages/runtime/src/anthropic-messages";
import { instrumentedModelFetch } from "../../../packages/runtime/src/model-provider-client";
import { createActivityTestHarness } from "../src/activities";

// Claude responses that end before they are whole, through the production
// worker turn, the real Claude adapter and PostgreSQL. Only the provider's
// HTTP endpoint and the first-party tool server are scripted.

const PRIVATE = "PRIVATE-PATCH-TEXT";
const NOTICE =
  "Not run: your reply was cut off, so none of its calls ran. Make them again, with less in each reply.";
const TOOL = "opengeni__sandbox_file_publish";

type Block = { block: Record<string, unknown>; delta: Record<string, unknown>; open?: boolean };
type Answer = { blocks: Block[]; stop: string | null };

const text = (value: string, open = false): Block => ({
  block: { type: "text", text: "" },
  delta: { type: "text_delta", text: value },
  open,
});
const call = (id: string, path: string): Block => ({
  block: { type: "tool_use", id, name: TOOL, input: {} },
  delta: { type: "input_json_delta", partial_json: JSON.stringify({ path }) },
});
/** A call that stops in the middle of its arguments. */
const cutCall = (id: string, open = true): Block => ({
  block: { type: "tool_use", id, name: TOOL, input: {} },
  delta: { type: "input_json_delta", partial_json: `{"path":"${PRIVATE}` },
  open,
});
const cut = (id: string): Answer => ({ blocks: [cutCall(id)], stop: null });
const done: Answer = { blocks: [text("Published in parts.")], stop: "end_turn" };

const pricing = {
  inputMicrosPerMillionTokens: 4_000_000,
  cachedInputMicrosPerMillionTokens: 400_000,
  outputMicrosPerMillionTokens: 20_000_000,
  marginBps: 0,
};

function sse(id: string, { blocks, stop }: Answer) {
  const frames = [
    {
      type: "message_start",
      message: { id, content: [], usage: { input_tokens: 1_000, output_tokens: 1 } },
    },
    ...blocks.flatMap(({ block, delta, open }, index) => [
      { type: "content_block_start", index, content_block: block },
      { type: "content_block_delta", index, delta },
      ...(open ? [] : [{ type: "content_block_stop", index }]),
    ]),
    ...(stop
      ? [{ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 10 } }]
      : []),
    { type: "message_stop" },
  ];
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream", "request-id": `req_${id}` },
  });
}

describe("a Claude response that ends before it is whole", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  const endpoints: Array<{ stop(force?: boolean): unknown }> = [];
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("claude-cut-off");
    if (!acquired) throw new Error("PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    for (const endpoint of endpoints) await endpoint.stop(true);
    await client?.close();
    await shared?.release();
  }, 60_000);

  /** A chat whose model gives `answers` in order; `attempt` runs its turn on a worker. */
  async function chat(answers: Answer[]) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `account-${suffix}`,
      accountName: "Cut off",
      workspaceExternalSource: "test",
      workspaceExternalId: `workspace-${suffix}`,
      workspaceName: "Cut off",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
    await shared.admin`INSERT INTO credit_ledger_entries(account_id,type,amount_micros,idempotency_key)
      VALUES (${scope.accountId},'grant',100000000,${`cut-off:${suffix}`})`;
    const session = await createSession(client.db, {
      ...scope,
      initialMessage: "Publish the report.",
      resources: [],
      tools: [],
      metadata: {},
      model: "claude-fixture",
      reasoningEffort: "medium",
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
    const requests: Array<{ messages: any[] }> = [];
    const endpoint = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (incoming) => {
        requests.push((await incoming.json()) as { messages: any[] });
        const answer = answers[requests.length - 1];
        return answer
          ? sse(`msg_${suffix}_${requests.length}`, answer)
          : new Response("a stopped turn must never request another model step", { status: 400 });
      },
    });
    endpoints.push(endpoint);
    const provider = {
      id: "claude-fixture",
      label: "Fixture",
      api: "anthropic-messages",
      kind: "api-key",
      builtin: false,
      apiKey: "fixture",
      baseUrl: endpoint.url.origin,
      anthropic: { auth: "api-key" },
    } as unknown as ResolvedModelProvider;
    const published: string[] = [];
    const mcpFetchImpl = async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const request = JSON.parse(String(init.body));
      if (request.id === undefined) return new Response(null, { status: 202 });
      let result: unknown;
      if (request.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "first-party-fake", version: "1" },
        };
      } else if (request.method === "tools/list") {
        result = {
          tools: [
            {
              name: "sandbox_file_publish",
              inputSchema: {
                type: "object",
                properties: { path: { type: "string" } },
                required: ["path"],
              },
            },
          ],
        };
      } else {
        published.push(request.params.arguments.path);
        result = { content: [{ type: "text", text: "Published." }] };
      }
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    };
    const attempt = async () => {
      const model = new AnthropicMessagesModel(
        provider,
        "claude-opus-4-6",
        instrumentedModelFetch(provider.id, fetch),
      );
      const production = createProductionAgentRuntime({ model });
      const runtime: OpenGeniRuntime = {
        ...production,
        generateSessionTitle: undefined,
        configure: () => undefined,
        prepareTools: async (...args: Parameters<typeof prepareAgentTools>) =>
          await prepareAgentTools(args[0], args[1], {
            ...args[2],
            mcpFetchImpl: mcpFetchImpl as never,
          }),
        resolveTurnModel: () =>
          ({
            provider,
            client: {},
            model,
            configured: {
              id: "claude-fixture",
              label: "Fixture",
              providerId: "claude-fixture",
              providerLabel: "Fixture",
              api: "anthropic-messages",
              contextWindowTokens: 1_000_000,
              effectiveContextWindowTokens: 1_000_000,
              autoCompactTokenLimit: 900_000,
              reasoningEffort: false,
              hostedWebSearch: false,
              inputModalities: ["text"],
            },
          }) as unknown as ReturnType<OpenGeniRuntime["resolveTurnModel"]>,
      } as OpenGeniRuntime;
      const activities = createActivityTestHarness({
        settings: testSettings({
          databaseUrl: shared.appUrl,
          openaiModel: "claude-fixture",
          sandboxBackend: "none",
          lazyToolSearchEnabled: false,
          integrationsAllowPrivateNetworkTargets: true,
          contextWindowTokens: 1_000_000,
          billingMode: "stripe",
          modelPricingJson: JSON.stringify({
            "claude-fixture": pricing,
            "scripted-model": pricing,
          }),
          mcpServers: [
            {
              id: "opengeni",
              url: "http://127.0.0.1:8000/v1/workspaces/{workspaceId}/mcp",
              cacheToolsList: false,
            },
          ],
        }),
        db: client.db,
        bus: new MemoryEventBus(),
        runtime,
      });
      const result = await activities.runAgentTurn({
        ...scope,
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        trigger: { kind: "next" },
      });
      if (result.status === "unclaimed") throw new Error("Expected a claimed turn");
      const events = await listSessionEvents(client.db, scope.workspaceId, session.id, {
        limit: 1_000,
      });
      const facts = await shared.admin<
        Array<{ response_status: string | null; input_tokens: string; priced_cost_micros: string }>
      >`SELECT response_status, input_tokens, priced_cost_micros FROM model_call_facts
        WHERE workspace_id=${scope.workspaceId} ORDER BY occurred_at, source_key`;
      const [charged] = await shared.admin<Array<{ micros: string }>>`
        SELECT coalesce(-sum(amount_micros),0)::text AS micros FROM credit_ledger_entries
        WHERE account_id=${scope.accountId} AND amount_micros < 0`;
      return {
        result,
        events,
        turn: await getSessionTurn(client.db, scope.workspaceId, result.turnId),
        history: (await getSessionHistoryItems(client.db, scope.workspaceId, session.id)).map(
          (row) => row.item,
        ),
        facts: facts.map((fact) => ({
          status: fact.response_status,
          input: Number(fact.input_tokens),
          charged: Number(fact.priced_cost_micros),
        })),
        chargedMicros: Number(charged!.micros),
        lastInputTokens: (
          await shared.admin<Array<{ last_input_tokens: number | null }>>`
            SELECT last_input_tokens FROM sessions WHERE id=${session.id}`
        )[0]!.last_input_tokens,
      };
    };
    return { attempt, requests, published };
  }

  const answers = (events: Awaited<ReturnType<typeof listSessionEvents>>) =>
    events
      .filter((event) => event.type === "agent.message.completed")
      .map((event) => (event.payload as { text: string }).text);
  const unpaid = { status: "interrupted", input: 1_000, charged: 0 };
  // 1,000 input at $4/M and 10 output at $20/M.
  const paid = { status: null, input: 1_000, charged: 4_200 };

  test("inside a tool call: the turn goes on, nothing partial runs, and it is not charged", async () => {
    const { attempt, requests, published } = await chat([
      { blocks: [text("Publishing now."), cutCall("t1")], stop: null },
      { blocks: [call("t2", "part-1.md")], stop: "tool_use" },
      done,
    ]);
    const actual = await attempt();
    expect(actual.turn?.status).toBe("completed");
    expect(published).toEqual(["part-1.md"]);
    expect(answers(actual.events)).toEqual(["Publishing now.", "Published in parts."]);
    const types = actual.events.map((event) => event.type);
    expect(types).not.toContain("turn.failed");
    expect(
      actual.events
        .filter((event) => event.type === "agent.toolCall.output")
        .map((event) => (event.payload as { error?: boolean }).error ?? false),
    ).toEqual([true, false]);
    expect(JSON.stringify(requests[1]!.messages.at(-1))).toContain(NOTICE);
    expect(actual.history.filter((item) => item.callId === "t1")).toMatchObject([
      { type: "function_call", arguments: '{"_cut_off":true}' },
      { type: "function_call_result", output: { text: NOTICE } },
    ]);
    // Its tokens are one fact without a charge; the other two are paid as always.
    expect(actual.facts.filter((fact) => fact.status !== null)).toEqual([unpaid]);
    expect(actual.facts.filter((fact) => fact.status === null)).toEqual([paid, paid]);
    expect(actual.chargedMicros).toBe(2 * paid.charged);
    expect(JSON.stringify([actual.events, actual.history, requests])).not.toContain(PRIVATE);
  }, 60_000);

  test("an output limit runs none of the reply's calls, then each once when made again", async () => {
    const { attempt, requests, published } = await chat([
      { blocks: [call("t1", "one.md"), cutCall("t2", false)], stop: "max_tokens" },
      { blocks: [call("t3", "one.md"), call("t4", "two.md")], stop: "tool_use" },
      done,
    ]);
    const actual = await attempt();
    expect(actual.turn?.status).toBe("completed");
    expect(published.sort()).toEqual(["one.md", "two.md"]);
    expect(JSON.stringify(requests[1]!.messages.at(-1)).split(NOTICE)).toHaveLength(3);
    expect(answers(actual.events)).toEqual(["Published in parts."]);
    expect(actual.facts).toHaveLength(3);
    expect(actual.facts.filter((fact) => fact.charged === 0)).toMatchObject([{ input: 1_000 }]);
    expect(actual.chargedMicros).toBe(2 * paid.charged);
    expect(JSON.stringify([actual.events, actual.history])).not.toContain(PRIVATE);
  }, 60_000);

  test("a turn that ends on cut-offs keeps the context size of its last whole response", async () => {
    const { attempt } = await chat([
      { blocks: [call("t0", "small.md")], stop: "tool_use" },
      cut("t1"),
      cut("t2"),
      cut("t3"),
    ]);
    const actual = await attempt();
    expect(actual.turn?.status).toBe("completed");
    expect(actual.lastInputTokens).toBe(1_000);
    expect(actual.chargedMicros).toBe(paid.charged);
  }, 60_000);

  test("three cut-off calls end the turn with a message a person can act on", async () => {
    const { attempt, requests, published } = await chat([cut("t1"), cut("t2"), cut("t3")]);
    const actual = await attempt();
    expect(requests).toHaveLength(3);
    expect(published).toEqual([]);
    expect(actual.turn?.status).toBe("completed");
    expect(answers(actual.events)).toEqual([
      "Opengeni stopped this turn because 3 of the model's replies were cut off, so none of their tool calls ran. Ask for the work in smaller parts.",
    ]);
    expect(actual.facts).toEqual([unpaid, unpaid, unpaid]);
    expect(actual.chargedMicros).toBe(0);
  }, 60_000);

  test.each([
    ["an open text block", { blocks: [text("Half", true)], stop: "end_turn" }],
    ["no final message_delta", { blocks: [text("Half")], stop: null }],
  ] as const)(
    "%s: the same turn is tried again",
    async (_name, broken) => {
      const { attempt, requests } = await chat([{ ...broken, blocks: [...broken.blocks] }, done]);
      const first = await attempt();
      expect(first.result.status).toBe("recovering");
      expect(first.events.map((event) => event.type)).not.toContain("turn.failed");
      expect(JSON.stringify(first.events)).toContain(`req_msg_`);
      const second = await attempt();
      expect(second.result.turnId).toBe(first.result.turnId);
      expect(second.turn?.status).toBe("completed");
      expect(requests).toHaveLength(2);
      expect(answers(second.events)).toEqual(["Published in parts."]);
      expect(second.facts).toHaveLength(2);
      expect(second.chargedMicros).toBe(paid.charged);
    },
    60_000,
  );
});
