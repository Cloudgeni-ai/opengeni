import { describe, expect, test } from "bun:test";
import {
  Agent,
  Runner,
  setTracingDisabled,
  tool as functionTool,
  webSearchTool,
  type ModelRequest,
} from "@openai/agents";
import { z } from "zod";
import type { ResolvedModelProvider } from "@opengeni/config";
import { ANTHROPIC_PAUSE_TURN_MAX_REQUESTS } from "../src/anthropic-messages/paused-turn";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { anthropicResponse as parseAnthropicResponse } from "../src/anthropic-messages/response";
import { buildAnthropicRequest } from "../src/anthropic-messages/request";
import {
  anthropicSearchAccountScope,
  anthropicWebSearchQueries,
} from "../src/anthropic-web-search";
import { renderCompactionPromptInputForChat } from "../src/compaction/prompt-input";
import { projectHostedSearchEvidence, withSearchRecordForm } from "../src/hosted-search-evidence";
import { baseModelInputFilterForSettings } from "../src/model-input";
import { projectHistoryForProvider } from "../src/provider-history-adapter";

/** History as a session in the runtime form hands it to the Claude transport. */
const inRuntimeForm = (items: any[]): any[] =>
  items.map((item) =>
    item.type === "hosted_tool_call" ? withSearchRecordForm(item, "runtime") : item,
  );

setTracingDisabled(true);

const provider: ResolvedModelProvider = {
  id: "claude",
  label: "Claude",
  kind: "api-key",
  api: "anthropic-messages",
  wireProfile: "openai",
  builtin: false,
  baseUrl: "https://api.anthropic.com/v1",
  apiKey: "test-key",
  credentialSource: { kind: "deployment", mechanism: "api_key" },
  billing: { upstreamPayer: "deployment", metering: "external" },
};

/** Responses parsed directly in these tests were produced on the test provider's account. */
const testAccount = anthropicSearchAccountScope(provider);
const anthropicResponse = (
  value: Record<string, any>,
  requestId?: string,
  names?: Map<string, { name: string; namespace?: string }>,
  searchQueries?: ReadonlyMap<string, string>,
  requestUsages?: Record<string, any>[],
) => parseAnthropicResponse(value, requestId, names, searchQueries, requestUsages, testAccount);

/** A Claude subscription route signed in to one Claude account. */
const subscription = (accountUuid: string, token: string): ResolvedModelProvider => ({
  ...provider,
  apiKey: token,
  anthropic: {
    auth: "oauth",
    cacheTtl: "5m",
    maxOutputTokens: 32000,
    streamIdleTimeoutMs: 600000,
    identity: { accountUuid, deviceId: "a".repeat(64) },
  },
});

const hostedSearch = webSearchTool();
const lookupTool = {
  type: "function" as const,
  name: "lookup",
  description: "Lookup",
  parameters: {
    type: "object",
    properties: { key: { type: "string" } },
    required: ["key"],
    additionalProperties: false,
  },
  strict: true,
};
const serializedSearch = {
  type: "hosted_tool" as const,
  name: hostedSearch.name,
  providerData: (hostedSearch as any).providerData,
};

const request = (
  input: ModelRequest["input"],
  tools: ModelRequest["tools"] = [lookupTool, serializedSearch],
): ModelRequest => ({
  input,
  systemInstructions: "Instructions",
  modelSettings: {},
  tools,
  handoffs: [],
  outputType: "text",
  tracing: false,
});

const call = {
  type: "server_tool_use",
  id: "srvtoolu_1",
  name: "web_search",
  input: { query: "opengeni release notes" },
};
const results = {
  type: "web_search_tool_result",
  tool_use_id: "srvtoolu_1",
  content: [
    {
      type: "web_search_result",
      url: "https://example.com/notes",
      title: "Release notes",
      encrypted_content: "ENC_PAGE_1",
      page_age: "April 1, 2026",
    },
    {
      type: "web_search_result",
      url: "https://example.org/blog",
      title: "Blog",
      encrypted_content: "ENC_PAGE_2",
    },
  ],
};
const citation = {
  type: "web_search_result_location",
  url: "https://example.com/notes",
  title: "Release notes",
  encrypted_index: "ENC_INDEX_1",
  cited_text: "Version 2 adds search.",
};
const searchedContent = [
  { type: "text", text: "I'll look that up." },
  call,
  results,
  { type: "text", text: "Version 2 adds search.", citations: [citation] },
  { type: "text", text: " Anything else?" },
];

const message = (id: string, content: unknown[], stop = "end_turn", usage: object = {}) => ({
  id,
  type: "message",
  role: "assistant",
  content,
  stop_reason: stop,
  usage: { input_tokens: 10, output_tokens: 5, ...usage },
});

/** Request blocks without cache markers, which move with the conversation end. */
function unmarked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unmarked);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "cache_control")
        .map(([key, entry]) => [key, unmarked(entry)]),
    );
  return value;
}

function stream(events: unknown[], requestId = "req_test") {
  const bytes = new TextEncoder().encode(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream", "request-id": requestId } },
  );
}

/** The wire events Anthropic streams for one response with these blocks. */
function frames(id: string, content: any[], stop = "end_turn", usage: object = {}) {
  const events: unknown[] = [
    {
      type: "message_start",
      message: { ...message(id, [], null as any), usage: { input_tokens: 10 } },
    },
  ];
  for (const [index, block] of content.entries()) {
    if (block.type === "text") {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "text", text: "" },
      });
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "text_delta", text: block.text },
      });
      for (const entry of block.citations ?? [])
        events.push({
          type: "content_block_delta",
          index,
          delta: { type: "citations_delta", citation: entry },
        });
    } else if (block.type === "server_tool_use") {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "server_tool_use", id: block.id, name: block.name, input: {} },
      });
      const json = JSON.stringify(block.input);
      for (const partial_json of [json.slice(0, 5), json.slice(5)])
        events.push({
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json },
        });
    } else events.push({ type: "content_block_start", index, content_block: block });
    events.push({ type: "content_block_stop", index });
  }
  events.push({
    type: "message_delta",
    delta: { stop_reason: stop },
    usage: { output_tokens: 5, ...usage },
  });
  events.push({ type: "message_stop" });
  return events;
}

async function collect(model: AnthropicMessagesModel, req: ModelRequest) {
  const events: any[] = [];
  for await (const event of model.getStreamedResponse(req)) events.push(event);
  return events;
}

describe("Claude web search tool declaration", () => {
  test("the agent's hosted web search becomes Claude's server tool at its own position", () => {
    const body = buildAnthropicRequest(request("Hi"), "claude-opus-5-5", provider, false);
    expect(unmarked(body.tools)).toEqual([
      { name: "lookup", description: "Lookup", input_schema: lookupTool.parameters },
      { type: "web_search_20250305", name: "web_search" },
    ]);
    // The tools prefix is cached up to its last entry, the search tool.
    expect(body.tools.at(-1).cache_control).toEqual({ type: "ephemeral", ttl: "5m" });
  });

  test("no search tool is declared when the agent has no hosted web search", () => {
    const body = buildAnthropicRequest(request("Hi", [lookupTool]), "claude", provider, false);
    expect(body.tools.some((tool: any) => tool.name === "web_search")).toBe(false);
  });

  test("other hosted tools are still refused", () => {
    expect(() =>
      buildAnthropicRequest(
        request("Hi", [{ type: "hosted_tool", name: "file_search", providerData: {} } as any]),
        "claude",
        provider,
        false,
      ),
    ).toThrow("does not support the hosted_tool tool transport");
  });
});

describe("Claude web search responses", () => {
  test("a search, its results and cited text become a hosted search item and one cited answer", () => {
    const response = anthropicResponse(
      message("msg_1", searchedContent, "end_turn", {
        server_tool_use: { web_search_requests: 1 },
      }),
    );
    const [intro, search, answer] = response.output as any[];
    expect(response.output).toHaveLength(3);
    expect(intro.content[0]).toEqual({ type: "output_text", text: "I'll look that up." });
    expect(search).toMatchObject({
      type: "hosted_tool_call",
      id: "msg_1:1",
      name: "web_search_call",
      status: "completed",
      arguments: JSON.stringify({ query: "opengeni release notes" }),
      providerData: {
        type: "web_search_call",
        call_id: "srvtoolu_1",
        action: {
          type: "search",
          query: "opengeni release notes",
          sources: [
            { type: "url", url: "https://example.com/notes" },
            { type: "url", url: "https://example.org/blog" },
          ],
        },
      },
    });
    expect(search.providerData.anthropic.blocks).toEqual([call, results]);
    // Claude splits a cited answer into adjacent text blocks: they stay one
    // message, one part per block, each with its own citations.
    expect(answer.id).toBe("msg_1:3");
    expect(answer.content).toEqual([
      {
        type: "output_text",
        text: "Version 2 adds search.",
        providerData: { anthropic: { citations: [citation] } },
      },
      { type: "output_text", text: " Anything else?" },
    ]);
    expect((response.providerData as any).anthropic.webSearchRequests).toBe(1);
  });

  test("a failed search keeps its provider error code and is marked failed", () => {
    const failed = {
      type: "web_search_tool_result",
      tool_use_id: "srvtoolu_1",
      content: { type: "web_search_tool_result_error", error_code: "too_many_requests" },
    };
    const response = anthropicResponse(
      message("msg_1", [call, failed, { type: "text", text: "Search failed." }]),
    );
    expect(response.output[0]).toMatchObject({
      type: "hosted_tool_call",
      status: "failed",
      providerData: { error: { code: "too_many_requests" }, anthropic: { blocks: [call, failed] } },
    });
  });

  test("unknown server tools are refused instead of silently dropped", () => {
    expect(() =>
      anthropicResponse(
        message("msg_1", [{ type: "server_tool_use", id: "srvtoolu_x", name: "code_execution" }]),
      ),
    ).toThrow("Unsupported Claude server tool");
  });

  test("streaming assembles the query, results and citations exactly like the JSON response", async () => {
    const model = new AnthropicMessagesModel(provider, "claude", (async () =>
      stream(
        frames("msg_1", searchedContent, "end_turn", {
          server_tool_use: { web_search_requests: 1 },
        }),
      )) as typeof fetch);
    const events = await collect(model, request("Search"));
    const done = events.at(-1);
    expect(done.type).toBe("response_done");
    const expected = anthropicResponse(
      message("msg_1", searchedContent, "end_turn", {
        server_tool_use: { web_search_requests: 1 },
      }),
    );
    expect(done.response.output).toEqual(expected.output);
    expect(done.response.providerData.anthropic.webSearchRequests).toBe(1);
    expect(
      events.filter((event) => event.type === "output_text_delta").map((event) => event.itemId),
    ).toEqual(["msg_1:0", "msg_1:3", "msg_1:3"]);
  });
});

describe("Claude web search replay", () => {
  const history = (): any[] => [
    { role: "user", content: "What changed?" },
    ...anthropicResponse(message("msg_1", searchedContent)).output,
  ];

  test("the next request sends every search block and citation back exactly as received", () => {
    const body = buildAnthropicRequest(
      request([...history(), { role: "user", content: "Thanks" }]),
      "claude",
      provider,
      false,
    );
    expect(unmarked(body.messages[1])).toEqual({ role: "assistant", content: searchedContent });
  });

  test("the conversation prefix is byte-identical on every later request", () => {
    const first = buildAnthropicRequest(
      request([...history(), { role: "user", content: "Thanks" }]),
      "claude-opus-5-5",
      provider,
      false,
    );
    const later = buildAnthropicRequest(
      request([
        ...history(),
        { role: "user", content: "Thanks" },
        ...anthropicResponse(message("msg_2", [{ type: "text", text: "Welcome" }])).output,
        { role: "user", content: "One more" },
      ]),
      "claude-opus-5-5",
      provider,
      false,
    );
    expect(JSON.stringify(unmarked(later.tools))).toBe(JSON.stringify(unmarked(first.tools)));
    expect(JSON.stringify(unmarked(later.system))).toBe(JSON.stringify(unmarked(first.system)));
    expect(JSON.stringify(unmarked(later.messages.slice(0, first.messages.length)))).toBe(
      JSON.stringify(unmarked(first.messages)),
    );
  });

  test("the SDK keeps searches and citations in history and Claude receives them unchanged", async () => {
    const sent: any[] = [];
    const model = new AnthropicMessagesModel(provider, "claude", (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify(
          sent.length === 1
            ? message("msg_1", searchedContent)
            : message("msg_2", [{ type: "text", text: "Sure." }]),
        ),
      );
    }) as typeof fetch);
    const agent = new Agent({ name: "Test", model, tools: [webSearchTool()] });
    const runner = new Runner({ tracingDisabled: true });
    const first = await runner.run(agent, "What changed?");
    // The whole cited answer is the reply, not its last fragment.
    expect(first.finalOutput).toBe("Version 2 adds search. Anything else?");
    expect(first.newItems.filter((item: any) => item.type === "message_output_item")).toHaveLength(
      2,
    );
    expect(sent[0].tools).toEqual([
      { type: "web_search_20250305", name: "web_search", cache_control: expect.any(Object) },
    ]);
    await runner.run(agent, [...first.history, { role: "user", content: "Thanks" }]);
    expect(unmarked(sent[1].messages[1])).toEqual({ role: "assistant", content: searchedContent });
  });

  test("without the search tool, stored searches become readable facts with no encrypted data", () => {
    // In the runtime form the record is runtime input, never Claude's own words
    // to imitate; a session still in the assistant form keeps its earlier shape.
    for (const [items, role] of [
      [inRuntimeForm(history()), "user"],
      [history(), "assistant"],
    ] as const) {
      const body = buildAnthropicRequest(
        request([...items, { role: "user", content: "Thanks" }], [lookupTool]),
        "claude",
        provider,
        false,
      );
      const wire = JSON.stringify(body.messages);
      expect(wire).not.toContain("ENC_");
      expect(wire).not.toContain("server_tool_use");
      expect(wire).not.toContain("citations");
      expect(wire).toContain("https://example.com/notes");
      expect(wire).toContain("opengeni release notes");
      const records = body.messages.filter((entry: any) =>
        JSON.stringify(entry.content).includes("opengeni release notes"),
      );
      expect(records.map((entry: any) => entry.role)).toEqual([role]);
    }
  });

  test("a search record never splits a thinking reply from its tool call", () => {
    const thinking = { type: "thinking", thinking: "Plan", signature: "SIG_1" };
    const reply = anthropicResponse(
      message(
        "msg_1",
        [thinking, call, results, { type: "tool_use", id: "toolu_1", name: "lookup", input: {} }],
        "tool_use",
      ),
      undefined,
      new Map([["lookup", { name: "lookup" }]]),
    ).output;
    const toolResult = {
      type: "function_call_result",
      callId: "toolu_1",
      name: "lookup",
      status: "completed",
      output: "a result",
    };
    for (const tail of [[], [{ role: "user", content: "Thanks" }]]) {
      const input = inRuntimeForm([{ role: "user", content: "Go" }, ...reply, toolResult, ...tail]);
      // Without the search tool, Claude's own search becomes a readable record.
      const body = buildAnthropicRequest(request(input, [lookupTool]), "claude", provider, false);
      expect(body.messages.map((entry: any) => entry.role)).toEqual(["user", "assistant", "user"]);
      expect(body.messages[1].content.map((block: any) => block.type)).toEqual([
        "thinking",
        "tool_use",
      ]);
      const next = body.messages[2].content;
      expect(next[0].type).toBe("tool_result");
      expect(JSON.stringify(next[1])).toContain("opengeni release notes");
      expect(next.length).toBe(2 + tail.length);
    }
  });

  test("a run's model calls mark Claude's searches with the session's form for its transport", async () => {
    const settings = { openaiProviderItemIds: "keep" } as any;
    for (const [form, role] of [
      ["runtime", "user"],
      ["assistant", "assistant"],
    ] as const) {
      const filter = baseModelInputFilterForSettings(settings, { searchRecordForm: form });
      const filtered = await filter({
        modelData: { input: [...history(), { role: "user", content: "Thanks" }], instructions: "" },
        agent: {} as any,
        context: undefined,
      } as any);
      // Still native, so the same account with the search tool replays it as is.
      expect(filtered.input.filter((entry: any) => entry.type === "hosted_tool_call")).toHaveLength(
        1,
      );
      const body = buildAnthropicRequest(
        request(filtered.input, [lookupTool]),
        "claude",
        provider,
        false,
      );
      const records = body.messages.filter((entry: any) =>
        JSON.stringify(entry.content).includes("opengeni release notes"),
      );
      expect(records.map((entry: any) => entry.role)).toEqual([role]);
    }
  });

  test("a search deferred behind our tool call continues and its late result replays natively", () => {
    const deferred = anthropicResponse(
      message(
        "msg_1",
        [call, { type: "tool_use", id: "toolu_1", name: "lookup", input: { key: "a" } }],
        "tool_use",
      ),
      undefined,
      new Map([["lookup", { name: "lookup" }]]),
    ).output;
    const toolResult = {
      type: "function_call_result",
      callId: "toolu_1",
      name: "lookup",
      status: "completed",
      output: "a result",
    };
    const resume = request([{ role: "user", content: "Go" }, ...deferred, toolResult] as any);
    const resumed = buildAnthropicRequest(resume, "claude", provider, false);
    expect(unmarked(resumed.messages[1].content[0])).toEqual(call);
    expect(resumed.messages[2].content.map((block: any) => block.type)).toEqual(["tool_result"]);

    // Claude runs the deferred search first in the next response.
    const late = anthropicResponse(
      message("msg_2", [results, { type: "text", text: "Found it." }]),
      undefined,
      undefined,
      anthropicWebSearchQueries(resume.input),
    ).output as any[];
    expect(late[0]).toMatchObject({
      type: "hosted_tool_call",
      providerData: { call_id: "srvtoolu_1", action: { query: "opengeni release notes" } },
    });
    const next = buildAnthropicRequest(
      request([
        { role: "user", content: "Go" },
        ...deferred,
        toolResult,
        ...late,
        { role: "user", content: "Thanks" },
      ] as any),
      "claude",
      provider,
      false,
    );
    expect(unmarked(next.messages[1].content[0])).toEqual(call);
    expect(unmarked(next.messages[3].content[0])).toEqual(results);
    // The resumed request is an exact prefix of the next one.
    expect(JSON.stringify(unmarked(next.messages.slice(0, 3)))).toBe(
      JSON.stringify(unmarked(resumed.messages)),
    );
  });

  test("a thinking reply with a search after our tool call ends with the tool call", () => {
    const thinking = { type: "thinking", thinking: "Plan", signature: "SIG_1" };
    const reply = anthropicResponse(
      message(
        "msg_1",
        [thinking, { type: "tool_use", id: "toolu_1", name: "lookup", input: { key: "a" } }, call],
        "tool_use",
      ),
      undefined,
      new Map([["lookup", { name: "lookup" }]]),
    ).output;
    const toolResult = {
      type: "function_call_result",
      callId: "toolu_1",
      name: "lookup",
      status: "completed",
      output: "a result",
    };
    const turn = [{ role: "user", content: "Go" }, ...reply, toolResult] as any[];
    const notice = { role: "system", content: "A background command finished." };
    for (const input of [turn, [...turn, notice]]) {
      const body = buildAnthropicRequest(request(input), "claude", provider, false);
      const assistant = body.messages[1].content.map((block: any) => block.type);
      // The search never ran, so nothing of it remains in Claude's reply.
      expect(assistant).toEqual(["thinking", "tool_use"]);
      expect(unmarked(body.messages[1].content[0])).toEqual(thinking);
      expect(JSON.stringify(body.messages)).not.toContain("server_tool_use");
      expect(JSON.stringify(body.messages)).not.toContain("opengeni release notes");
      expect(body.messages[2].content[0].type).toBe("tool_result");
      expect(body.messages.at(-1).role).not.toBe("assistant");
    }

    // A later request keeps the same prefix.
    const first = buildAnthropicRequest(request(turn), "claude", provider, false);
    const later = buildAnthropicRequest(
      request([...turn, { role: "assistant", content: "Done" }, { role: "user", content: "Ok" }]),
      "claude",
      provider,
      false,
    );
    expect(JSON.stringify(unmarked(later.messages.slice(0, 3)))).toBe(
      JSON.stringify(unmarked(first.messages)),
    );
  });

  /**
   * Claude 4.6 and later refuse a request that continues the assistant's own
   * reply: one that ends on an assistant message, or on tool results after a
   * reply that carries anything past its first tool call. System messages do
   * not end the conversation.
   */
  const continuesReply = (body: any): boolean => {
    const turns = body.messages.filter((entry: any) => entry.role !== "system");
    const last = turns.at(-1);
    if (last?.role === "assistant") return true;
    if (!last?.content.every((block: any) => block.type === "tool_result")) return false;
    const reply: any[] = turns.at(-2)?.content ?? [];
    const firstCall = reply.findIndex((block) => block.type === "tool_use");
    return reply.slice(firstCall + 1).some((block) => block.type !== "tool_use");
  };

  test("a reply without thinking with a search after our tool call ends with the tool call", () => {
    // Claude Opus 5.5 wrote a note, called our tool, then started a search in
    // the same reply. Every later request ended inside that reply.
    const reply = anthropicResponse(
      message(
        "msg_1",
        [
          { type: "text", text: "Meanwhile, I'll check." },
          { type: "tool_use", id: "toolu_1", name: "lookup", input: { key: "a" } },
          call,
        ],
        "tool_use",
      ),
      undefined,
      new Map([["lookup", { name: "lookup" }]]),
    ).output;
    const toolResult = {
      type: "function_call_result",
      callId: "toolu_1",
      name: "lookup",
      status: "completed",
      output: "a result",
    };
    const turn = [{ role: "user", content: "Go" }, ...reply, toolResult] as any[];
    // The next turn, started by an agent message, adds only a system message.
    const update = { role: "system", content: "An agent message arrived." };
    for (const input of [turn, [...turn, update]]) {
      const body = buildAnthropicRequest(request(input), "claude-opus-5-5", provider, false);
      expect(body.messages[1].content.map((block: any) => block.type)).toEqual([
        "text",
        "tool_use",
      ]);
      expect(body.messages[1].content[0].text).toBe("Meanwhile, I'll check.");
      expect(JSON.stringify(body.messages)).not.toContain("server_tool_use");
      expect(JSON.stringify(body.messages)).not.toContain("opengeni release notes");
      expect(body.messages[2].content.map((block: any) => block.type)).toEqual(["tool_result"]);
      expect(continuesReply(body)).toBe(false);
    }

    // A later request keeps the same prefix.
    const first = buildAnthropicRequest(request(turn), "claude-opus-5-5", provider, false);
    const later = buildAnthropicRequest(
      request([...turn, { role: "assistant", content: "Done" }, { role: "user", content: "Ok" }]),
      "claude-opus-5-5",
      provider,
      false,
    );
    expect(JSON.stringify(unmarked(later.messages.slice(0, 3)))).toBe(
      JSON.stringify(unmarked(first.messages)),
    );
  });

  test("a run whose reply searches after our tool call reaches its answer", async () => {
    const sent: any[] = [];
    const model = new AnthropicMessagesModel(provider, "claude-opus-5-5", (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      if (continuesReply(body))
        return new Response(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message:
                "This model does not support assistant message prefill. The conversation must end with a user message.",
            },
          }),
          { status: 400 },
        );
      return new Response(
        JSON.stringify(
          sent.length === 1
            ? message(
                "msg_1",
                [
                  { type: "text", text: "Checking." },
                  { type: "tool_use", id: "toolu_1", name: "lookup", input: { key: "a" } },
                  call,
                ],
                "tool_use",
              )
            : message("msg_2", [{ type: "text", text: "Done." }]),
        ),
      );
    }) as typeof fetch);
    const agent = new Agent({
      name: "Test",
      model,
      tools: [
        functionTool({
          name: "lookup",
          description: "Lookup",
          parameters: z.object({ key: z.string() }),
          execute: async ({ key }) => `${key} result`,
        }),
        webSearchTool(),
      ],
    });
    const result = await new Runner({ tracingDisabled: true }).run(agent, "Go");
    expect(result.finalOutput).toBe("Done.");
    expect(sent).toHaveLength(2);
    expect(sent[1].messages.at(-1).content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "toolu_1",
    });
  });

  test("an interrupted search is left out and an orphaned result becomes a record, stably", () => {
    const interrupted = anthropicResponse(
      message(
        "msg_1",
        [call, { type: "tool_use", id: "toolu_1", name: "lookup", input: {} }],
        "tool_use",
      ),
      undefined,
      new Map([["lookup", { name: "lookup" }]]),
    ).output;
    const steered = [
      { role: "user", content: "Go" },
      ...interrupted,
      { type: "function_call_result", callId: "toolu_1", name: "lookup", output: "r" },
      { role: "user", content: "Actually, stop" },
    ] as any[];
    const body = buildAnthropicRequest(request(steered), "claude", provider, false);
    const wire = JSON.stringify(body.messages);
    expect(wire).not.toContain("server_tool_use");
    expect(wire).not.toContain("opengeni release notes");
    expect(body.messages[1].content.map((block: any) => block.type)).toEqual(["tool_use"]);
    // The same history later yields the same projection.
    const later = buildAnthropicRequest(
      request([...steered, { role: "assistant", content: "Ok" }, { role: "user", content: "Hi" }]),
      "claude",
      provider,
      false,
    );
    expect(JSON.stringify(unmarked(later.messages.slice(0, body.messages.length)))).toBe(
      JSON.stringify(unmarked(body.messages)),
    );

    // A result whose call was compacted away cannot be sent, nor its citations.
    const orphan = anthropicResponse(
      message("msg_3", [results, { type: "text", text: "Cited.", citations: [citation] }]),
    ).output;
    const compacted = buildAnthropicRequest(
      request([{ role: "user", content: "Summary" }, ...orphan, { role: "user", content: "Next" }]),
      "claude",
      provider,
      false,
    );
    const compactedWire = JSON.stringify(compacted.messages);
    expect(compactedWire).not.toContain("web_search_tool_result");
    expect(compactedWire).not.toContain("ENC_");
    // Claude's reply keeps its own words; the result's facts are a labelled
    // record in the next user message, never text in that reply.
    expect(unmarked(compacted.messages[1])).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "Cited." }],
    });
    const record = compacted.messages[2];
    expect(record.role).toBe("user");
    expect(record.content[0].text.startsWith("[Opengeni search record]\n")).toBe(true);
    expect(record.content[0].text).toContain("https://example.com/notes");
    expect(record.content.at(-1).text).toBe("Next");

    // A later answer citing that earlier search loses its citations too.
    const laterCited = anthropicResponse(
      message("msg_4", [{ type: "text", text: "Still cited.", citations: [citation] }]),
    ).output;
    const afterward = buildAnthropicRequest(
      request([
        { role: "user", content: "Summary" },
        ...orphan,
        { role: "user", content: "Next" },
        ...laterCited,
        { role: "user", content: "And?" },
      ]),
      "claude",
      provider,
      false,
    );
    expect(JSON.stringify(afterward.messages)).not.toContain("citations");
    expect(JSON.stringify(afterward.messages)).toContain("Still cited.");
    expect(JSON.stringify(unmarked(afterward.messages.slice(0, compacted.messages.length)))).toBe(
      JSON.stringify(unmarked(compacted.messages)),
    );
  });

  test("searches stored before the replay form keep the inert text their requests sent", () => {
    // Byte for byte what earlier requests of such a conversation carried.
    const stored = (items: any[]): any[] =>
      items.map((item) => {
        if (item.type !== "hosted_tool_call") return item;
        const { replayForm: _replayForm, ...anthropic } = item.providerData.anthropic;
        return { ...item, providerData: { ...item.providerData, anthropic } };
      });
    const interrupted = stored(
      anthropicResponse(
        message(
          "msg_1",
          [call, { type: "tool_use", id: "toolu_1", name: "lookup", input: {} }],
          "tool_use",
        ),
        undefined,
        new Map([["lookup", { name: "lookup" }]]),
      ).output,
    );
    const steered = buildAnthropicRequest(
      request([
        { role: "user", content: "Go" },
        ...interrupted,
        { type: "function_call_result", callId: "toolu_1", name: "lookup", output: "r" },
        { role: "user", content: "Actually, stop" },
      ]),
      "claude",
      provider,
      false,
    );
    expect(unmarked(steered.messages[1].content[0])).toEqual({
      type: "text",
      text: '[Opengeni historical web search fact; the page contents are no longer available]\n{"search":"not_completed","query":"opengeni release notes"}',
    });
    const orphan = stored(anthropicResponse(message("msg_3", [results])).output);
    const compacted = buildAnthropicRequest(
      request([{ role: "user", content: "Summary" }, ...orphan, { role: "user", content: "Next" }]),
      "claude",
      provider,
      false,
    );
    expect(unmarked(compacted.messages[1])).toEqual({
      role: "assistant",
      content: [
        {
          type: "text",
          text: '[Opengeni historical web search fact; the page contents are no longer available]\n{"search":"completed","results":[{"url":"https://example.com/notes","title":"Release notes"},{"url":"https://example.org/blog","title":"Blog"}]}',
        },
      ],
    });
  });
});

describe("Claude searches that cannot continue", () => {
  const names = new Map([["lookup", { name: "lookup" }]]);
  /** Claude asked for a search next to two of our tool calls, so the API deferred it. */
  const deferredReply = () =>
    anthropicResponse(
      message(
        "msg_1",
        [
          call,
          { type: "tool_use", id: "toolu_1", name: "lookup", input: { key: "a" } },
          { type: "tool_use", id: "toolu_2", name: "lookup", input: { key: "b" } },
        ],
        "tool_use",
      ),
      undefined,
      names,
    ).output as any[];
  const toolResults = ["toolu_1", "toolu_2"].map((callId) => ({
    type: "function_call_result",
    callId,
    name: "lookup",
    status: "completed",
    output: `${callId} result`,
  }));
  const build = (input: any[]) =>
    buildAnthropicRequest(request(input), "claude-opus-5-5", provider, false);
  /** Every assistant message of the request, as Claude would read its own words. */
  const assistantText = (body: any): string =>
    JSON.stringify(body.messages.filter((entry: any) => entry.role === "assistant"));

  test("a deferred search that another input interrupts never becomes Claude's own words", () => {
    // Production: the search Claude deferred behind our tool calls could not
    // continue, and Claude read an inert search fact in its own earlier reply.
    // It then wrote that fact out as its next visible message.
    const turn = [{ role: "user", content: "Go" }, ...deferredReply(), ...toolResults];
    for (const after of [
      { role: "system", content: "A background command finished." },
      { role: "user", content: "Actually, check something else" },
    ]) {
      const body = build([...turn, after]);
      expect(JSON.stringify(body.messages)).not.toContain("server_tool_use");
      expect(assistantText(body)).not.toContain("opengeni release notes");
      expect(assistantText(body)).not.toContain("web search");
      // A search that never ran carries nothing to keep: the reply is its tool calls.
      expect(body.messages[1].content.map((block: any) => block.type)).toEqual([
        "tool_use",
        "tool_use",
      ]);
      expect(JSON.stringify(body.messages)).not.toContain("opengeni release notes");

      // Every later request sends the same prefix.
      const later = build([
        ...turn,
        after,
        { role: "assistant", content: "Done" },
        { role: "user", content: "Ok" },
      ]);
      expect(JSON.stringify(unmarked(later.messages.slice(0, body.messages.length - 1)))).toBe(
        JSON.stringify(unmarked(body.messages.slice(0, -1))),
      );
    }
  });

  test("a deferred search Claude never answered leaves no text in its earlier reply", () => {
    const turn = [{ role: "user", content: "Go" }, ...deferredReply(), ...toolResults];
    // Only our results follow, so the search goes back natively for Claude to run.
    const resumed = build(turn);
    expect(unmarked(resumed.messages[1].content[0])).toEqual(call);
    // The next reply arrived without the search's result.
    const answer = anthropicResponse(message("msg_2", [{ type: "text", text: "Done." }])).output;
    const next = build([...turn, ...answer, { role: "user", content: "Thanks" }]);
    expect(JSON.stringify(next.messages)).not.toContain("server_tool_use");
    expect(assistantText(next)).not.toContain("opengeni release notes");
    expect(assistantText(next)).not.toContain("web search");
    expect(next.messages[1].content.map((block: any) => block.type)).toEqual([
      "tool_use",
      "tool_use",
    ]);
  });

  test("a reply that was only an unfinished search leaves no empty or thinking-only reply", () => {
    // A paused search still unfinished at the continuation limit, then the user wrote again.
    const thinking = { type: "thinking", thinking: "Search first", signature: "SIG_1" };
    const paused = anthropicResponse(message("msg_1", [thinking, call], "pause_turn")).output;
    const body = build([
      { role: "user", content: "Go" },
      ...paused,
      { role: "user", content: "Still there?" },
    ]);
    expect(unmarked(body.messages)).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Go" },
          { type: "text", text: "Still there?" },
        ],
      },
    ]);
  });

  test("a record waits for the next user message when the request continues Claude's reply", () => {
    // A result whose call was compacted away, in a reply the request continues.
    const orphan = anthropicResponse(
      message("msg_1", [results, { type: "text", text: "Found" }], "pause_turn"),
    ).output;
    const continued = build([{ role: "user", content: "Summary" }, ...orphan]);
    expect(continued.messages.at(-1).role).toBe("assistant");
    expect(JSON.stringify(continued.messages)).not.toContain("example.com");
    const next = build([
      { role: "user", content: "Summary" },
      ...orphan,
      { role: "user", content: "Next" },
    ]);
    expect(JSON.stringify(unmarked(next.messages.slice(0, 2)))).toBe(
      JSON.stringify(unmarked(continued.messages)),
    );
    expect(next.messages[2].content[0].text).toContain("https://example.com/notes");
  });

  test("a record that joins our tool results stops a deferred search there", () => {
    // Claude never runs a deferred search when anything but tool results
    // follows, so a record placed with them leaves that search out.
    const orphan = anthropicResponse(message("msg_0", [results])).output;
    const body = build([
      { role: "user", content: "Go" },
      ...orphan,
      ...deferredReply(),
      ...toolResults,
    ]);
    expect(JSON.stringify(body.messages)).not.toContain("server_tool_use");
    expect(body.messages[1].content.map((block: any) => block.type)).toEqual([
      "tool_use",
      "tool_use",
    ]);
    expect(body.messages[2].content.map((block: any) => block.type)).toEqual([
      "tool_result",
      "tool_result",
      "text",
    ]);
    expect(body.messages[2].content[2].text.startsWith("[Opengeni search record]\n")).toBe(true);
  });
});

describe("Claude replies that copy Claude's inert search text", () => {
  const copied =
    '[Opengeni historical web search fact; the page contents are no longer available]\n{"search":"not_completed","query":"opengeni release notes"}';
  const note =
    "[Opengeni omitted this assistant message: it copied the format of a runtime web-search record. Its contents are not search evidence.]";
  const forms = ["assistant", "runtime"] as const;
  /** History as a session in `form` hands it to the Claude transport. */
  const inForm = (items: any[], form: (typeof forms)[number]) =>
    items.map((item) =>
      projectHostedSearchEvidence(item, { preserveAnthropicNative: true, form }),
    ) as any[];

  test("a new copy is omitted from its first replay on, in either form", () => {
    // Claude wrote the copy as its own message, then searched for real.
    const reply = anthropicResponse(
      message("msg_1", [
        { type: "text", text: copied },
        call,
        results,
        { type: "text", text: "Found it." },
      ]),
    ).output as any[];
    const history = [
      { role: "user", content: "Go" },
      ...reply,
      { role: "user", content: "Thanks" },
    ];
    for (const form of forms) {
      const body = buildAnthropicRequest(request(inForm(history, form)), "claude", provider, false);
      expect(JSON.stringify(body.messages)).not.toContain("historical web search fact");
      expect(unmarked(body.messages[1].content[0])).toEqual({ type: "text", text: note });
      // The real search still goes back exactly as received.
      expect(unmarked(body.messages[1].content.slice(1, 3))).toEqual([call, results]);
    }
  });

  test("a copy stored before the mark keeps its bytes in every later request", () => {
    const stored = {
      type: "message",
      role: "assistant",
      id: "msg_0:0",
      status: "completed",
      content: [{ type: "output_text", text: copied }],
    };
    for (const form of forms) {
      expect(projectHostedSearchEvidence(stored, { form })).toBe(stored);
      const body = buildAnthropicRequest(
        request(
          inForm([{ role: "user", content: "Go" }, stored, { role: "user", content: "Ok" }], form),
        ),
        "claude",
        provider,
        false,
      );
      expect(unmarked(body.messages[1])).toEqual({
        role: "assistant",
        content: [{ type: "text", text: copied }],
      });
    }
  });

  test("a reply that only mentions that text stays Claude's own message", () => {
    const mention = `Earlier I wrote:\n${copied}`;
    const reply = anthropicResponse(message("msg_1", [{ type: "text", text: mention }])).output;
    expect(reply).toEqual([
      expect.objectContaining({ content: [{ type: "output_text", text: mention }] }),
    ]);
    const body = buildAnthropicRequest(
      request([{ role: "user", content: "Go" }, ...reply, { role: "user", content: "Ok" }]),
      "claude",
      provider,
      false,
    );
    expect(unmarked(body.messages[1].content)).toEqual([{ type: "text", text: mention }]);
  });
});

describe("Claude paused search turns", () => {
  test("a paused turn is continued with its content unchanged and merged into one response", async () => {
    const sent: any[] = [];
    const model = new AnthropicMessagesModel(provider, "claude", (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify(
          sent.length === 1
            ? message("msg_1", [{ type: "text", text: "Searching." }, call], "pause_turn", {
                cache_read_input_tokens: 100,
                server_tool_use: { web_search_requests: 0 },
              })
            : message("msg_2", [results, { type: "text", text: "Done." }], "end_turn", {
                cache_read_input_tokens: 200,
                server_tool_use: { web_search_requests: 1 },
              }),
        ),
        { headers: { "request-id": `req_${sent.length}` } },
      );
    }) as typeof fetch);
    const response = await model.getResponse(request([{ role: "user", content: "Search" }]));
    expect(sent).toHaveLength(2);
    expect(sent[1].tools).toEqual(sent[0].tools);
    expect(unmarked(sent[1].messages)).toEqual([
      { role: "user", content: [{ type: "text", text: "Search" }] },
      { role: "assistant", content: [{ type: "text", text: "Searching." }, call] },
    ]);
    expect(response.output.map((item: any) => item.id)).toEqual(["msg_1:0", "msg_1:1", "msg_1:3"]);
    expect((response.output[1] as any).providerData.anthropic.blocks).toEqual([call, results]);
    // Both requests are billed; each re-sent the whole prefix, so the
    // context size is the last request's input, not the sum.
    expect(response.usage.requests).toBe(2);
    expect(response.usage.inputTokens).toBe(320);
    expect(
      response.usage.requestUsageEntries?.map((entry) => [entry.inputTokens, entry.outputTokens]),
    ).toEqual([
      [110, 5],
      [210, 5],
    ]);
    expect(response.usage.requestUsageEntries?.[1]?.inputTokensDetails).toMatchObject({
      cached_tokens: 200,
    });
    expect((response.providerData as any).anthropic.webSearchRequests).toBe(1);
    expect(response.requestId).toBe("req_2");
  });

  test("streamed continuations keep one response and the merged item ids", async () => {
    let calls = 0;
    const model = new AnthropicMessagesModel(provider, "claude", (async () => {
      calls += 1;
      return calls === 1
        ? stream(frames("msg_1", [{ type: "text", text: "Searching." }, call], "pause_turn"))
        : stream(frames("msg_2", [results, { type: "text", text: "Done." }]));
    }) as typeof fetch);
    const events = await collect(model, request([{ role: "user", content: "Search" }]));
    expect(events.filter((event) => event.type === "response_started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "response_done")).toHaveLength(1);
    expect(
      events.filter((event) => event.type === "output_text_delta").map((event) => event.itemId),
    ).toEqual(["msg_1:0", "msg_1:3"]);
    expect(events.at(-1).response.output.map((item: any) => item.id)).toEqual([
      "msg_1:0",
      "msg_1:1",
      "msg_1:3",
    ]);
  });

  test("an answer that continues across a pause streams and stays one message", async () => {
    let calls = 0;
    const model = new AnthropicMessagesModel(provider, "claude", (async () => {
      calls += 1;
      return calls === 1
        ? stream(
            frames("msg_1", [call, results, { type: "text", text: "Part one." }], "pause_turn"),
          )
        : stream(frames("msg_2", [{ type: "text", text: " Part two." }]));
    }) as typeof fetch);
    const events = await collect(model, request([{ role: "user", content: "Search" }]));
    expect(
      events.filter((event) => event.type === "output_text_delta").map((event) => event.itemId),
    ).toEqual(["msg_1:2", "msg_1:2"]);
    const output = events.at(-1).response.output;
    expect(output.map((item: any) => item.id)).toEqual(["msg_1:0", "msg_1:2"]);
    expect(output[1].content.map((part: any) => part.text)).toEqual(["Part one.", " Part two."]);
  });

  test("a single request reports no per-request entries", async () => {
    const response = anthropicResponse(message("msg_1", [{ type: "text", text: "Hi" }]));
    expect(response.usage.requests).toBe(1);
    expect(response.usage.requestUsageEntries).toBeUndefined();
  });

  test("continuations are bounded", async () => {
    let calls = 0;
    const model = new AnthropicMessagesModel(provider, "claude", (async () => {
      calls += 1;
      return new Response(
        JSON.stringify(message(`msg_${calls}`, [{ type: "text", text: "." }], "pause_turn")),
      );
    }) as typeof fetch);
    await expect(model.getResponse(request([{ role: "user", content: "Go" }]))).rejects.toThrow(
      "paused its web search",
    );
    expect(calls).toBe(ANTHROPIC_PAUSE_TURN_MAX_REQUESTS);
  });
});

describe("Claude searches across Claude accounts", () => {
  // Anthropic encrypts results for the account that ran the search; any
  // other account rejects the request with "Invalid `encrypted_content`".
  const accountA = subscription("10000000-0000-4000-8000-00000000000a", "sk-ant-oat01-token-a");
  const accountB = subscription("10000000-0000-4000-8000-00000000000b", "sk-ant-oat01-token-b");
  const searchedOn = (account: ResolvedModelProvider): any[] => [
    { role: "user", content: "What changed?" },
    ...parseAnthropicResponse(
      message("msg_1", searchedContent),
      undefined,
      undefined,
      undefined,
      undefined,
      anthropicSearchAccountScope(account),
    ).output,
    { role: "user", content: "Thanks" },
  ];

  test("the account scope is opaque and never contains the credential", () => {
    expect(anthropicSearchAccountScope(accountA)).toBe(
      "claude-account:10000000-0000-4000-8000-00000000000a",
    );
    const keyed = anthropicSearchAccountScope(provider)!;
    expect(keyed).toStartWith("credential:");
    expect(keyed).not.toContain("test-key");
    expect(anthropicSearchAccountScope({ ...provider, apiKey: "other-key" })).not.toBe(keyed);
    expect(anthropicSearchAccountScope({ ...provider, apiKey: undefined })).toBeNull();
  });

  test("the account that ran the search gets its blocks and citations back exactly", () => {
    const body = buildAnthropicRequest(request(searchedOn(accountA)), "claude", accountA, false);
    expect(unmarked(body.messages[1])).toEqual({ role: "assistant", content: searchedContent });
  });

  test("another account gets readable facts with no encrypted data or citations", () => {
    const body = buildAnthropicRequest(request(searchedOn(accountA)), "claude", accountB, false);
    const wire = JSON.stringify(body.messages);
    expect(wire).not.toContain("ENC_");
    expect(wire).not.toContain("server_tool_use");
    expect(wire).not.toContain("web_search_tool_result");
    expect(wire).not.toContain("citations");
    expect(wire).toContain("https://example.com/notes");
    expect(wire).toContain("opengeni release notes");
    expect(wire).toContain("Version 2 adds search.");
    // The search tool itself stays declared, so new searches still work.
    expect(body.tools.some((tool: any) => tool.type === "web_search_20250305")).toBe(true);
  });

  test("a search stored without an account is never replayed natively to a credentialed account", () => {
    const unscoped = searchedOn(accountA).map((item) =>
      item.type === "hosted_tool_call"
        ? {
            ...item,
            providerData: {
              ...item.providerData,
              anthropic: { blocks: item.providerData.anthropic.blocks },
            },
          }
        : item,
    );
    const wire = JSON.stringify(
      buildAnthropicRequest(request(unscoped), "claude", accountA, false).messages,
    );
    expect(wire).not.toContain("ENC_");
    expect(wire).not.toContain("citations");
    expect(wire).toContain("https://example.com/notes");
  });

  test("after moving accounts, the prefix stays byte-identical on every later request", () => {
    const first = buildAnthropicRequest(request(searchedOn(accountA)), "claude", accountB, false);
    const later = buildAnthropicRequest(
      request([
        ...searchedOn(accountA),
        ...anthropicResponse(message("msg_2", [{ type: "text", text: "Welcome" }])).output,
        { role: "user", content: "One more" },
      ]),
      "claude",
      accountB,
      false,
    );
    expect(JSON.stringify(unmarked(later.messages.slice(0, first.messages.length)))).toBe(
      JSON.stringify(unmarked(first.messages)),
    );
  });

  test("a record never ends a reply that the request continues", () => {
    // The request continues Claude's own reply (as after a paused search), so
    // the readable record of its earlier search waits for the next user
    // message instead of ending the reply, and the reply can grow in place.
    const reply = searchedOn(accountA).slice(0, -1);
    const first = buildAnthropicRequest(request(inRuntimeForm(reply)), "claude", accountB, false);
    expect(first.messages.map((entry: any) => entry.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(first.messages)).not.toContain("opengeni release notes");
    const later = buildAnthropicRequest(
      request(
        inRuntimeForm([
          ...reply,
          ...anthropicResponse(message("msg_2", [{ type: "text", text: "More." }])).output,
          { role: "user", content: "Thanks" },
        ]),
      ),
      "claude",
      accountB,
      false,
    );
    expect(later.messages.map((entry: any) => entry.role)).toEqual(["user", "assistant", "user"]);
    const [user, answer] = unmarked(first.messages) as any[];
    const [laterUser, laterAnswer, next] = unmarked(later.messages) as any[];
    expect(laterUser).toEqual(user);
    expect(laterAnswer.content.slice(0, answer.content.length)).toEqual(answer.content);
    expect(JSON.stringify(next.content)).toContain("opengeni release notes");
  });

  test("a conversation that moves accounts between turns keeps working", async () => {
    const sent: any[] = [];
    const fetcher = (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify(
          sent.length === 1
            ? message("msg_1", searchedContent)
            : message(`msg_${sent.length}`, [{ type: "text", text: "Sure." }]),
        ),
      );
    }) as typeof fetch;
    const runner = new Runner({ tracingDisabled: true });
    const onA = new Agent({
      name: "Test",
      model: new AnthropicMessagesModel(accountA, "claude", fetcher),
      tools: [webSearchTool()],
    });
    const first = await runner.run(onA, "What changed?");
    const searchItem = first.history.find((item: any) => item.type === "hosted_tool_call") as any;
    expect(searchItem.providerData.anthropic.accountScope).toBe(
      anthropicSearchAccountScope(accountA),
    );
    const onB = new Agent({
      name: "Test",
      model: new AnthropicMessagesModel(accountB, "claude", fetcher),
      tools: [webSearchTool()],
    });
    await runner.run(onB, [...first.history, { role: "user", content: "Thanks" }]);
    expect(JSON.stringify(sent[1].messages)).not.toContain("ENC_");
    await runner.run(onA, [...first.history, { role: "user", content: "Thanks" }]);
    expect(unmarked(sent[2].messages[1])).toEqual({ role: "assistant", content: searchedContent });
  });

  test("a paused search continues natively on the same account", async () => {
    const sent: any[] = [];
    const model = new AnthropicMessagesModel(accountA, "claude", (async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify(
          sent.length === 1
            ? message("msg_1", [call, results], "pause_turn")
            : message("msg_2", [{ type: "text", text: "Done." }]),
        ),
      );
    }) as typeof fetch);
    await model.getResponse(request([{ role: "user", content: "Go" }]));
    expect(unmarked(sent[1].messages.at(-1))).toEqual({
      role: "assistant",
      content: [call, results],
    });
  });
});

describe("Claude searches outside the Claude transport", () => {
  const item = anthropicResponse(message("msg_1", [call, results])).output[0] as any;
  const cited = anthropicResponse(
    message("msg_1", [{ type: "text", text: "Cited.", citations: [citation] }]),
  ).output[0] as any;

  test("other providers receive readable search facts and plain cited text", () => {
    for (const api of ["responses", "chat"] as const) {
      for (const [projected, role] of [
        [projectHistoryForProvider([item, cited], api, { searchRecordForm: "runtime" }), "user"],
        [projectHistoryForProvider([withSearchRecordForm(item, "runtime"), cited], api), "user"],
        [projectHistoryForProvider([item, cited], api), "assistant"],
      ] as const) {
        const wire = JSON.stringify(projected);
        expect(wire).not.toContain("ENC_");
        expect(wire).not.toContain("anthropic");
        expect(wire).toContain("https://example.com/notes");
        expect(wire).toContain("Release notes");
        expect(wire).toContain("opengeni release notes");
        expect(projected[0]).toMatchObject({ type: "message", role });
      }
    }
    // Canonical history is untouched for a later switch back to Claude.
    expect(item.providerData.anthropic.blocks).toEqual([call, results]);
    expect(projectHistoryForProvider([item, cited], "anthropic-messages")).toEqual([item, cited]);
    // Kept native for Claude, marked with the session's form for its transport.
    const kept = projectHistoryForProvider([item, cited], "anthropic-messages", {
      searchRecordForm: "runtime",
    });
    expect(JSON.stringify(kept)).toBe(JSON.stringify([item, cited]));
    expect(projectHostedSearchEvidence(kept[0]!)).toMatchObject({ role: "user" });
  });

  test("the compaction transcript names the query and sources without encrypted pages", () => {
    const rendered = renderCompactionPromptInputForChat([item]);
    expect(rendered).toContain("opengeni release notes");
    expect(rendered).toContain("https://example.com/notes");
    expect(rendered).not.toContain("ENC_");
    expect(projectHostedSearchEvidence(item, { preserveAnthropicNative: true })).toBe(item);
  });
});

test("an organization that switched web search off fails with a clear, typed error", async () => {
  const model = new AnthropicMessagesModel(
    provider,
    "claude",
    (async () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "web search is not enabled for this organization",
          },
        }),
        { status: 400 },
      )) as typeof fetch,
  );
  await expect(model.getResponse(request([{ role: "user", content: "Go" }]))).rejects.toMatchObject(
    {
      code: "anthropic_web_search_disabled",
      message: expect.stringContaining("Web search is turned off for this Claude organization"),
    },
  );
});

describe("Claude citation tags in a reply", () => {
  // Written with an escape so tools acting on the tags leave this file alone.
  const cite = (index: string, text: string) => `\u003ccite index="${index}">${text}\u003c/cite>`;
  const toolUse = (name: string, input: object) => ({
    type: "tool_use",
    id: "toolu_1",
    name,
    input,
  });
  const argumentsOf = (output: any[]) =>
    JSON.parse(output.find((item) => item.type === "function_call").arguments);

  test("a wait_for_input reply links each tag to the search result its index names", () => {
    const reply = `${cite("1-2", "Earlier")}, ${cite("2-1", "Version 2 adds search.")} and ${cite("3-4, 3-5", "a blog")}; ${cite("9-1", "gone")}.`;
    const response = parseAnthropicResponse(
      message(
        "msg_1",
        [
          call,
          results,
          toolUse("opengeni__wait_for_input", { reason: "r", reply, timeoutSeconds: 60 }),
        ],
        "tool_use",
      ),
      undefined,
      undefined,
      undefined,
      undefined,
      testAccount,
      { requestSearchResults: () => [{ url: "https://earlier.example/a", title: "A" }] },
    );
    // The request's results come first, then the response's own, counted from 1.
    expect(argumentsOf(response.output as any[])).toEqual({
      reason: "r",
      reply:
        "[Earlier](https://earlier.example/a), [Version 2 adds search.](https://example.com/notes) and [a blog](https://example.org/blog); gone.",
      timeoutSeconds: 60,
    });
  });

  test("tags without any search results become their plain text", () => {
    const response = anthropicResponse(
      message(
        "msg_1",
        [toolUse("wait_for_input", { reply: `Fact: ${cite("1-1", "quoted")}.` })],
        "tool_use",
      ),
    );
    expect(argumentsOf(response.output as any[]).reply).toBe("Fact: quoted.");
  });

  test("a goal_complete reply is the final answer, so its tags become links too", () => {
    const evidence = `Checked ${cite("1-1", "kept")}.`;
    const response = anthropicResponse(
      message(
        "msg_1",
        [
          call,
          results,
          toolUse("opengeni__goal_complete", {
            evidence,
            reply: `Done: ${cite("1-1", "Version 2 adds search.")}`,
          }),
        ],
        "tool_use",
      ),
    );
    expect(argumentsOf(response.output as any[])).toEqual({
      // Evidence is ledger text, not the answer: it keeps its exact text.
      evidence,
      reply: "Done: [Version 2 adds search.](https://example.com/notes)",
    });
  });

  test("other tool arguments keep their exact text", () => {
    const patch = `*** Begin Patch\n+${cite("2-1", "kept")}\n*** End Patch`;
    const response = anthropicResponse(
      message(
        "msg_1",
        [call, results, toolUse("apply_patch", { patch, reply: patch })],
        "tool_use",
      ),
    );
    expect(argumentsOf(response.output as any[])).toEqual({ patch, reply: patch });
  });

  /** A conversation whose earlier answer searched on this account (two results). */
  const searchedHistory = (account: string | null = testAccount) =>
    [
      { role: "user", content: "What changed?" },
      ...parseAnthropicResponse(
        message("msg_1", searchedContent),
        undefined,
        undefined,
        undefined,
        undefined,
        account,
      ).output,
      { role: "user", content: "Quote it" },
    ] as ModelRequest["input"];
  const waitTool = {
    ...lookupTool,
    name: "opengeni__wait_for_input",
    parameters: {
      type: "object",
      properties: { reply: { type: "string" } },
      required: ["reply"],
      additionalProperties: false,
    },
  };
  const replying = (responses: unknown[]) => {
    let calls = 0;
    return new AnthropicMessagesModel(
      provider,
      "claude",
      (async () =>
        new Response(JSON.stringify(responses[calls++]), {
          headers: { "request-id": `req_${calls}` },
        })) as typeof fetch,
    );
  };

  test("a model request numbers the results its history sends before the response's", async () => {
    const history = searchedHistory();
    const model = new AnthropicMessagesModel(
      provider,
      "claude",
      (async () =>
        new Response(
          JSON.stringify(
            message(
              "msg_2",
              [toolUse("opengeni__wait_for_input", { reply: `See ${cite("2-1", "the blog")}.` })],
              "tool_use",
            ),
          ),
          { headers: { "request-id": "req_1" } },
        )) as typeof fetch,
    );
    const response = await model.getResponse(request(history, [waitTool, serializedSearch]));
    expect(argumentsOf(response.output as any[]).reply).toBe(
      "See [the blog](https://example.org/blog).",
    );
    const streamed = new AnthropicMessagesModel(provider, "claude", (async () =>
      stream(
        frames(
          "msg_3",
          [call, results, toolUse("opengeni__wait_for_input", { reply: `${cite("4-1", "Blog")}` })],
          "tool_use",
        ),
      )) as typeof fetch);
    const events = await collect(streamed, request(history, [waitTool, serializedSearch]));
    const done = events.find((event) => event.type === "response_done");
    // Two results in the history, then this response's: result 4 is its second.
    expect(argumentsOf(done.response.output).reply).toBe("[Blog](https://example.org/blog)");
  });
  test("a paused turn numbers the request's results, then the merged response's", async () => {
    const model = replying([
      message("msg_2", [call], "pause_turn"),
      message(
        "msg_3",
        [
          results,
          toolUse("opengeni__wait_for_input", {
            reply: `${cite("1-1", "old")} ${cite("4-1", "new")}`,
          }),
        ],
        "tool_use",
      ),
    ]);
    const response = await model.getResponse(
      request(searchedHistory(), [waitTool, serializedSearch]),
    );
    expect(argumentsOf(response.output as any[]).reply).toBe(
      "[old](https://example.com/notes) [new](https://example.org/blog)",
    );
  });

  test("another account's searches, sent as text, are not numbered", async () => {
    const other = anthropicSearchAccountScope(
      subscription("10000000-0000-4000-8000-00000000000b", "sk-ant-oat01-token-b"),
    );
    const model = replying([
      message(
        "msg_2",
        [
          { ...call, id: "srvtoolu_2" },
          { ...results, tool_use_id: "srvtoolu_2", content: [results.content[1]] },
          toolUse("opengeni__wait_for_input", { reply: `${cite("1-1", "only")}` }),
        ],
        "tool_use",
      ),
    ]);
    const response = await model.getResponse(
      request(searchedHistory(other), [waitTool, serializedSearch]),
    );
    expect(argumentsOf(response.output as any[]).reply).toBe("[only](https://example.org/blog)");
  });

  test("results after the reply's call are not numbered", () => {
    const response = parseAnthropicResponse(
      message(
        "msg_1",
        [toolUse("opengeni__wait_for_input", { reply: cite("1-1", "early") }), call, results],
        "tool_use",
      ),
      undefined,
      undefined,
      undefined,
      undefined,
      testAccount,
    );
    expect(argumentsOf(response.output as any[]).reply).toBe("early");
  });
});
