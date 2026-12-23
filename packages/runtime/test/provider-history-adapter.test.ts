import { describe, expect, test } from "bun:test";
import type { ModelRequest } from "@openai/agents";
import {
  agentInstructionsContextItem,
  agentInstructionsContextText,
  skillCatalogContextItem,
  workspaceFilesystemContextItem,
  workspaceGovernanceContextItem,
} from "@opengeni/contracts";
import { hostedSearchFixture } from "./fixtures/hosted-search";
import { anthropicMessages } from "../src/anthropic-messages/messages";
import { TURN_OPERATIONAL_NOTICE_PREFIX } from "../src/compaction/constants";
import {
  chatRouteHoistsSystemMessages,
  isToolDisclosureText,
  MACHINE_CONTINUATION_TEXT,
  projectHistoryForProvider,
  requestToolRouter,
  ProviderHistoryIncompatibleError,
  responsesRouteDeclaresAdditionalTools,
  responsesRouteHoistsSystemMessages,
  toolDisclosureItem,
} from "../src/provider-history-adapter";

type Item = Record<string, unknown>;
const C = (id: string): Item => ({
  type: "function_call",
  callId: id,
  name: "run",
  arguments: "{}",
});
const R = (id: string): Item => ({ type: "function_call_result", callId: id, output: id });
const OBSERVE = {
  type: "function",
  name: "interaction__browser_observe",
  description: "Observe a tab.",
  parameters: { type: "object", properties: { targetId: { type: "string" } } },
  strict: false,
};

describe("tool disclosure projection", () => {
  const disclosure = toolDisclosureItem([OBSERVE], { viaToolInvoke: true });
  const history = [
    { type: "message", role: "user", content: "open the page" },
    C("a"),
    C("b"),
    R("a"),
    R("b"),
    disclosure,
  ];

  test("Responses declares the tools with one additional_tools item where the route accepts it", () => {
    const projected = projectHistoryForProvider(history, "responses", {
      declaresAdditionalTools: true,
    });
    expect(projected.slice(0, 5)).toEqual(history.slice(0, 5));
    expect(projected[5]).toEqual({
      type: "unknown",
      providerData: { type: "additional_tools", role: "developer", tools: [OBSERVE] },
    });
  });

  test("other Responses routes get a developer message with the definitions as text", () => {
    const projected = projectHistoryForProvider(history, "responses");
    expect(projected.slice(0, 5)).toEqual(history.slice(0, 5));
    // Only the wire message: the disclosure marker never reaches the provider.
    expect(projected[5]).toEqual({
      type: "unknown",
      providerData: { type: "message", role: "developer", content: disclosure.content },
    });
    expect(projectHistoryForProvider(history, "responses")).toEqual(projected);
  });

  test("a tool_invoke-only declaration is sent as recorded only to a request that declares tool_invoke", () => {
    const invokeOnly = toolDisclosureItem([OBSERVE], { viaToolInvoke: true, invokeOnly: true });
    const native = toolDisclosureItem([OBSERVE], { viaToolInvoke: false });
    const fn = (name: string) => ({ type: "function", name });
    const generic = requestToolRouter([fn("tool_search"), fn("tool_invoke")]);
    const nativeSearch = requestToolRouter([
      { type: "hosted_tool", providerData: { type: "tool_search" } },
    ]);
    const declared = requestToolRouter([fn(String(OBSERVE.name)), fn("exec_command")]);
    const undeclared = requestToolRouter([fn("exec_command")]);
    expect(generic).toEqual({ kind: "tool_invoke" });
    expect(nativeSearch).toEqual({ kind: "native_search" });
    expect(declared.kind).toBe("none");
    const byName = `These tools are now available: ${String(OBSERVE.name)}. Call them by name.`;
    const text = (item: Record<string, unknown>) =>
      typeof item.content === "string"
        ? item.content
        : (item.providerData as { content: unknown }).content;
    for (const api of ["responses", "chat", "anthropic-messages"] as const) {
      const sent = (item: Record<string, unknown>, options = {}) =>
        projectHistoryForProvider([item], api, options).map(text);
      // No router given, or a generic request: the recorded text.
      expect(sent(invokeOnly)).toEqual([invokeOnly.content]);
      expect(sent(invokeOnly, { toolRouter: generic })).toEqual([invokeOnly.content]);
      // Native search has no tool_invoke, and it binds a call by name.
      expect(sent(invokeOnly, { toolRouter: nativeSearch })).toEqual([native.content]);
      // No router: the request declares the tool itself, or the notice is left out.
      expect(sent(invokeOnly, { toolRouter: declared })).toEqual([byName]);
      expect(sent(invokeOnly, { toolRouter: undeclared })).toEqual([]);
      // The earlier text also offered the call by name: sent as recorded.
      for (const toolRouter of [nativeSearch, declared, undeclared])
        expect(sent(disclosure, { toolRouter })).toEqual([disclosure.content]);
    }
    expect(isToolDisclosureText(byName)).toBe(true);
    // A hoisting route's machine-origin user message carries the same text.
    const hoisted = projectHistoryForProvider(
      [{ type: "message", role: "user", content: "open the page" }, invokeOnly],
      "responses",
      { toolRouter: nativeSearch, runtimeNoticesAsMachineInput: true },
    )[1] as { role: string; content: string };
    expect(hoisted.role).toBe("user");
    expect(hoisted.content).toEndWith(String(native.content));
    // A route that declares the tools natively ignores the text.
    expect(
      projectHistoryForProvider([invokeOnly], "responses", {
        toolRouter: undeclared,
        declaresAdditionalTools: true,
      })[0],
    ).toEqual({
      type: "unknown",
      providerData: { type: "additional_tools", role: "developer", tools: [OBSERVE] },
    });
  });

  test("only verified Responses routes receive additional_tools", () => {
    expect(responsesRouteDeclaresAdditionalTools("codex-subscription")).toBe(true);
    for (const kind of [
      "openai",
      "azure-openai",
      "azure-mai",
      "direct-openai-workspace",
      "direct-azure-workspace",
      "xai-subscription",
      "supergrok-subscription",
      "api-key",
      "vercel-gateway-managed",
      "openrouter-workspace",
    ]) {
      expect(responsesRouteDeclaresAdditionalTools(kind)).toBe(false);
    }
  });

  test("with tool_invoke the text carries the definitions; otherwise it asks for a tool_search load", () => {
    expect(String(disclosure.content)).toStartWith(
      "These tools are now available. Call one by its name, or through tool_invoke with its name and a nested arguments object. Definitions:\n",
    );
    // A generic disclosure recorded since invokeOnly existed: a provider that
    // only accepts declared tool names turns a call by the tool's own name into
    // a call to another tool, so the text offers tool_invoke alone.
    const invokeOnly = toolDisclosureItem([OBSERVE], { viaToolInvoke: true, invokeOnly: true });
    expect(String(invokeOnly.content)).toBe(
      `These tools are now available through tool_invoke: pass the tool's exact name and a nested arguments object. Do not call one by its own name, which may run a different tool. Definitions:\n${JSON.stringify({ tools: [OBSERVE] })}`,
    );
    expect(isToolDisclosureText(String(invokeOnly.content))).toBe(true);
    const native = toolDisclosureItem([OBSERVE], { viaToolInvoke: false });
    expect(String(native.content)).toBe(
      'These tools are now available: interaction__browser_observe. Load them with tool_search using names ["interaction__browser_observe"], then call them by name.',
    );
    // The definitions still ride along for routes that declare them natively.
    expect(
      projectHistoryForProvider([native], "responses", { declaresAdditionalTools: true })[0],
    ).toEqual({
      type: "unknown",
      providerData: { type: "additional_tools", role: "developer", tools: [OBSERVE] },
    });
  });

  test("Claude gets a system message with the definitions after the step's results", () => {
    const projected = projectHistoryForProvider(history, "anthropic-messages");
    expect(projected[5]).toEqual({
      type: "message",
      role: "system",
      content: disclosure.content,
    });
    const messages = anthropicMessages(projected as ModelRequest["input"]);
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "system",
    ]);
    const system = JSON.stringify(messages.at(-1)!.content);
    expect(system).toContain("tool_invoke");
    expect(system).toContain("interaction__browser_observe");
  });

  test("Chat gets a system message, or a machine-origin user message where systems are hoisted", () => {
    const chat = projectHistoryForProvider(history, "chat");
    expect(chat[5]).toEqual({ type: "message", role: "system", content: disclosure.content });
    const gemini = projectHistoryForProvider(history, "chat", { hoistsSystemMessages: true });
    expect(gemini[5]!.role).toBe("user");
    expect(String(gemini[5]!.content)).toStartWith(
      "Opengeni tool update (machine-origin input; no new human message).\n",
    );
    expect(String(gemini[5]!.content)).toEndWith(String(disclosure.content));
    // The item depends only on itself, so replays reproduce the same prefix.
    expect(projectHistoryForProvider(history, "chat")).toEqual(chat);
  });

  test("the definitions are the frozen JSON, and only Gemini routes count as hoisting", () => {
    const content = String(disclosure.content);
    expect(JSON.parse(content.slice(content.indexOf("\n") + 1))).toEqual({ tools: [OBSERVE] });
    for (const model of ["google/gemini-2.5-flash-lite", "gemini-3-pro", "vertex/gemini-2.5"]) {
      expect(chatRouteHoistsSystemMessages(model)).toBe(true);
    }
    for (const model of ["openai/gpt-4.1-nano", "anthropic/claude-haiku-4.5", "fixture"]) {
      expect(chatRouteHoistsSystemMessages(model)).toBe(false);
    }
  });
});

describe("projectHistoryForProvider", () => {
  test("included search evidence stays inert and in order on every provider API", () => {
    const items = [
      { type: "message", role: "user", content: "Find docs" },
      hostedSearchFixture(),
      { type: "function_call", callId: "checkpoint", name: "checkpoint", arguments: "{}" },
      { type: "function_call_result", callId: "checkpoint", output: "ACK" },
    ];
    const before = structuredClone(items);
    for (const api of ["responses", "chat", "anthropic-messages"] as const) {
      // A session in the runtime form gets runtime input, never the model's
      // own speech it could learn to imitate; one still in the assistant form
      // keeps the projection its earlier requests sent.
      for (const [options, role] of [
        [{ searchRecordForm: "runtime" }, "user"],
        [{ searchRecordForm: "assistant" }, "assistant"],
        [{}, "assistant"],
      ] as const) {
        const projected = projectHistoryForProvider(items, api, options);
        expect(projected).toHaveLength(items.length);
        expect(projected[1]).toMatchObject({ type: "message", role });
        expect(JSON.stringify(projected[1]!.content)).toContain("exactly seven colors");
        expect(projected[2]).toBe(items[2]);
        expect(projected[3]).toBe(items[3]);
        expect(projectHistoryForProvider(projected, api, options)).toBe(projected);
        expect(items).toEqual(before);
      }
    }
  });
  test("a search record never separates a tool call from its result on any provider API", () => {
    const call = (callId: string) => ({
      type: "function_call",
      callId,
      name: "lookup",
      arguments: "{}",
    });
    const result = (callId: string) => ({ type: "function_call_result", callId, output: "ok" });
    const items = [
      { type: "message", role: "user", content: "Find docs" },
      call("a"),
      call("b"),
      hostedSearchFixture(),
      result("a"),
      hostedSearchFixture(),
      result("b"),
      call("c"),
      result("c"),
    ];
    const before = structuredClone(items);
    const runtime = { searchRecordForm: "runtime" } as const;
    for (const api of ["responses", "chat", "anthropic-messages"] as const) {
      const projected = projectHistoryForProvider(items, api, runtime);
      const shape = projected.map((item) =>
        item.type === "message" && item.role === "user" && item !== items[0]
          ? "record"
          : String(item.type),
      );
      expect(shape).toEqual([
        "message",
        "function_call",
        "function_call",
        "function_call_result",
        "function_call_result",
        "record",
        "record",
        "function_call",
        "function_call_result",
      ]);
      // Stable: projecting the projection changes nothing.
      expect(projectHistoryForProvider(projected, api, runtime)).toBe(projected);
      expect(items).toEqual(before);
    }
    // Claude receives each result right after its call.
    const claude = anthropicMessages(
      projectHistoryForProvider(items, "anthropic-messages", runtime) as ModelRequest["input"],
    );
    expect(claude.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(claude[2]!.content.map((block: any) => block.type)).toEqual([
      "tool_result",
      "tool_result",
      "text",
      "text",
    ]);
    // A record outside any open call stays exactly where it was.
    const settled = [call("a"), result("a"), hostedSearchFixture(), call("b"), result("b")];
    expect(
      projectHistoryForProvider(settled, "chat", runtime).map((item) =>
        item.type === "message" ? "record" : item.type,
      ),
    ).toEqual([
      "function_call",
      "function_call_result",
      "record",
      "function_call",
      "function_call_result",
    ]);
  });

  test("every request's projection is a prefix of the next one's, in both forms, on every API", () => {
    const call = (callId: string) => ({
      type: "function_call",
      callId,
      name: "lookup",
      arguments: "{}",
    });
    const result = (callId: string) => ({ type: "function_call_result", callId, output: "ok" });
    const user = (content: string) => ({ type: "message", role: "user", content });
    const assistant = (content: string) => ({ type: "message", role: "assistant", content });
    // Each step is what one later request adds; a request goes out once its
    // calls have results, unless stored history lost one. Claude can write
    // text and search after its own tool call, before the results.
    const steps: Item[][] = [
      [user("u1"), call("lost")],
      [user("u2"), hostedSearchFixture(), assistant("a1")],
      [
        user("u3"),
        call("a"),
        hostedSearchFixture(),
        assistant("after the call"),
        call("b"),
        result("a"),
        result("b"),
      ],
      [hostedSearchFixture(), assistant("a2")],
      [call("c"), hostedSearchFixture()],
      [user("u4")],
    ];
    for (const api of ["responses", "chat", "anthropic-messages"] as const) {
      for (const searchRecordForm of ["assistant", "runtime"] as const) {
        let history: Item[] = [];
        let previous: string[] = [];
        for (const step of steps) {
          history = [...history, ...step];
          const sent = projectHistoryForProvider(history, api, { searchRecordForm }).map((item) =>
            JSON.stringify(item),
          );
          expect(sent.slice(0, previous.length)).toEqual(previous);
          previous = sent;
        }
        // The open calls' results still follow their calls directly.
        const final = projectHistoryForProvider(history, api, { searchRecordForm });
        const at = (item: Item) => final.indexOf(item);
        expect(
          at(history.find((item) => item.callId === "b" && item.type === "function_call")!),
        ).toBe(
          at(history.find((item) => item.callId === "a" && item.type === "function_call_result")!) -
            1,
        );
      }
    }
  });

  test("legacy Chat raw reasoning is left out of another API, never resent as text", () => {
    const text = "Synthetic reasoning. ".repeat(2000);
    const answer = { type: "message", role: "assistant", content: "Answer" };
    const items = [
      { type: "reasoning", content: [], rawContent: [{ type: "reasoning_text", text }] },
      answer,
    ];
    const before = JSON.stringify(items);
    for (const api of ["responses", "anthropic-messages"] as const) {
      const projected = projectHistoryForProvider(items, api);
      expect(projected).toEqual([answer]);
      expect(JSON.stringify(projected)).not.toContain("Synthetic reasoning");
      expect(projectHistoryForProvider(projected, api)).toBe(projected);
      expect(JSON.stringify(items)).toBe(before);
    }
  });

  test("native encrypted/signed reasoning keeps references only on its own API", () => {
    const rawContent = [{ type: "reasoning_text", text: "Native raw text" }];
    const items = [
      { type: "reasoning", content: [], rawContent, providerData: { encrypted_content: "opaque" } },
      { type: "reasoning", content: [], rawContent, encrypted_content: "opaque" },
      {
        type: "reasoning",
        content: [],
        rawContent,
        providerData: {
          anthropic: {
            block: {
              type: "thinking",
              thinking: "Native raw text",
              signature: "signature-fixture",
            },
          },
        },
      },
      { type: "reasoning", content: [{ type: "input_text", text: "Native summary" }], rawContent },
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "Answer",
            providerData: {
              annotations: [
                {
                  type: "url_citation",
                  url: "https://example.test/source",
                  title: "Fixture",
                  start_index: 0,
                  end_index: 6,
                },
              ],
            },
          },
        ],
      },
    ];
    const responses = [items[0]!, items[1]!, items[3]!, items[4]!];
    expect(projectHistoryForProvider(responses, "responses")).toBe(responses);
    const claude = [items[2]!, items[4]!];
    expect(projectHistoryForProvider(claude, "anthropic-messages")).toBe(claude);
  });

  test("Responses removes only Chat reply metadata from assistant text/refusal parts", () => {
    const items = [
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "Answer",
            providerData: { role: "assistant", tools: [], reasoning_content: "Summary" },
          },
          {
            type: "refusal",
            refusal: "Cannot help",
            providerData: { role: "assistant", refusal: "Cannot help", annotations: [] },
          },
          { type: "output_text", text: "Cited", providerData: { annotations: [] } },
        ],
      },
    ];
    const before = JSON.stringify(items);
    const projected = projectHistoryForProvider(items, "responses");
    expect(projected[0]!.content).toEqual([
      { type: "output_text", text: "Answer" },
      { type: "refusal", refusal: "Cannot help" },
      items[0]!.content[2],
    ]);
    // The legacy reasoning that rode in the reply metadata is left out too.
    expect(JSON.stringify(projected)).not.toContain("Summary");
    expect((projected[0]!.content as unknown[])[2]).toBe(items[0]!.content[2]);
    expect(JSON.stringify(items)).toBe(before);
    expect(projectHistoryForProvider(projected, "responses")).toBe(projected);
    const claude = projectHistoryForProvider(items, "anthropic-messages");
    expect(claude).toEqual(projected);
    expect(projectHistoryForProvider(claude, "anthropic-messages")).toBe(claude);
  });

  test("Responses uses canonical history by reference", () => {
    const items = [{ type: "tool_search_call", call_id: "search-1", execution: "client" }];
    const projected = projectHistoryForProvider(items, "responses");
    expect(projected).toBe(items);
    expect(projected[0]).toBe(items[0]);
  });

  test("Responses strips the Chat function envelope while retaining independent call extensions", () => {
    const items = [
      {
        type: "function_call",
        name: "lookup",
        arguments: "{}",
        callId: "call-fixture",
        providerData: {
          type: "function",
          function: { name: "lookup", arguments: "{}" },
          namespace: "tools",
        },
      },
    ];
    const before = JSON.stringify(items);
    const projected = projectHistoryForProvider(items, "responses");
    expect(projected).toEqual([{ ...items[0], providerData: { namespace: "tools" } }]);
    expect(projectHistoryForProvider(projected, "responses")).toBe(projected);
    expect(JSON.stringify(items)).toBe(before);
  });

  test("Codex subscription A to B to A keeps the same opaque Responses history", () => {
    const reasoning = {
      type: "reasoning",
      id: "rs-transferable",
      content: [{ type: "input_text", text: "readable summary" }],
      providerData: { encrypted_content: "opaque-codex-history" },
    };
    const canonical = [reasoning];

    const onA = projectHistoryForProvider(canonical, "responses");
    const onB = projectHistoryForProvider(onA, "responses");
    const backOnA = projectHistoryForProvider(onB, "responses");

    expect(onA).toBe(canonical);
    expect(onB).toBe(canonical);
    expect(backOnA).toBe(canonical);
    expect(backOnA[0]).toBe(reasoning);
    expect(reasoning.providerData.encrypted_content).toBe("opaque-codex-history");
  });

  test("already portable Chat history remains byte-identical by reference", () => {
    const items = [
      { type: "message", role: "system", content: "rules" },
      { type: "message", role: "user", content: "question" },
      { type: "function_call", callId: "call-1", name: "lookup", arguments: "{}" },
      { type: "function_call_result", callId: "call-1", output: "answer" },
    ];
    const projected = projectHistoryForProvider(items, "chat");
    expect(projected).toBe(items);
  });

  test("Chat maps unsupported provider records to bounded historical facts without mutation", () => {
    const searchCall = {
      type: "tool_search_call",
      execution: "client",
      providerData: { callId: "search-1" },
      arguments: { query: "mail" },
    };
    const searchOutput = {
      type: "tool_search_output",
      execution: "client",
      providerData: { callId: "search-1" },
      tools: [{ type: "function", name: "codex_apps__gmail_search" }],
    };
    const namespacedCall = {
      type: "function_call",
      namespace: "gmail",
      name: "search",
      providerData: { callId: "call-1" },
      arguments: "{}",
    };
    const namespacedResult = {
      type: "function_call_result",
      providerData: { callId: "call-1" },
      output: "done",
    };
    const items = [searchCall, searchOutput, namespacedCall, namespacedResult];

    const projected = projectHistoryForProvider(items, "chat");

    expect(projected).not.toBe(items);
    expect(projected).toHaveLength(items.length);
    expect(projected.every((item) => item.type === "message" && item.role === "assistant")).toBe(
      true,
    );
    expect(searchCall.execution).toBe("client");
    expect(namespacedCall.namespace).toBe("gmail");
  });

  test("Chat preserves developer instructions by projecting their role to system", () => {
    const developer = { type: "message", role: "developer", content: "keep this instruction" };
    const projected = projectHistoryForProvider([developer], "chat");
    expect(projected).toEqual([
      { type: "message", role: "system", content: "keep this instruction" },
    ]);
    expect(developer.role).toBe("developer");
  });

  test("Chat normalizes structured system/developer text without rewriting history on replay", () => {
    for (const role of ["system", "developer"]) {
      const item = {
        type: "message",
        role,
        content: [
          { type: "input_text", text: "first instruction" },
          { type: "input_text", text: "second instruction" },
        ],
      };
      const original = JSON.stringify(item);
      for (let request = 0; request < 2; request++)
        expect(projectHistoryForProvider([item], "chat")).toEqual([
          {
            type: "message",
            role: "system",
            content: "first instruction\nsecond instruction",
          },
        ]);
      expect(JSON.stringify(item)).toBe(original);
    }
  });

  test("Chat keeps the SDK-supported file-search hosted record by reference", () => {
    const item = {
      type: "hosted_tool_call",
      name: "file_search_call",
      id: "file-search-1",
      status: "completed",
      providerData: { queries: ["invoice"] },
    };
    const items = [item];
    const projected = projectHistoryForProvider(items, "chat");
    expect(projected).toBe(items);
    expect(projected[0]).toBe(item);
  });

  test("remote compaction blocks a Chat switch and leaves canonical history intact", () => {
    const compaction = { type: "compaction", encrypted_content: "opaque" };
    const items = [compaction];
    expect(() => projectHistoryForProvider(items, "chat")).toThrow(
      ProviderHistoryIncompatibleError,
    );
    expect(items).toEqual([compaction]);
  });
});

/**
 * What Chat Completions would reject: the SDK's Chat converter puts
 * consecutive function calls into one assistant `tool_calls` message and ends
 * that message at any other item. Each tool message must answer a call of the
 * assistant message directly before its run of tool messages (else `orphan`),
 * and every call must be answered in that run (else `unanswered`).
 */
function chatToolProblems(items: Item[]): string[] {
  const problems: string[] = [];
  let group: Set<string> | null = null;
  let unanswered = new Set<string>();
  let previous: unknown;
  const endRun = () => {
    for (const id of unanswered) problems.push(`unanswered ${id}`);
    unanswered = new Set();
  };
  for (const item of items) {
    const id = String(item.callId ?? (item.providerData as Item | undefined)?.callId);
    if (item.type === "function_call") {
      if (previous !== "function_call" || !group) {
        endRun();
        group = new Set();
      }
      group.add(id);
      unanswered.add(id);
    } else if (item.type === "function_call_result") {
      if (!group?.has(id) || !unanswered.delete(id)) problems.push(`orphan ${id}`);
    } else {
      endRun();
      group = null;
    }
    previous = item.type;
  }
  endRun();
  return problems;
}

describe("historical facts never separate a tool call from its result", () => {
  const user = (content: string): Item => ({ type: "message", role: "user", content });
  const searchCall = (id: string): Item => ({
    type: "tool_search_call",
    execution: "client",
    providerData: { callId: id },
    arguments: { query: "synthetic" },
  });
  const searchOutput = (id: string): Item => ({
    type: "tool_search_output",
    execution: "client",
    providerData: { callId: id },
    tools: [{ type: "function", name: "synthetic_tool" }],
  });
  const isFact = (item: Item) =>
    item.type === "message" &&
    item.role === "assistant" &&
    typeof item.content === "string" &&
    item.content.startsWith("[Opengeni historical");
  const shape = (items: Item[]) => items.map((item) => (isFact(item) ? "fact" : String(item.type)));
  // One Responses step: three function calls and a client-executed tool
  // search in one parallel batch, the search's output first.
  const parallelStep = (): Item[] => [
    user("do the thing"),
    C("a"),
    C("b"),
    C("c"),
    searchCall("d"),
    searchOutput("d"),
    R("a"),
    R("b"),
    R("c"),
    { type: "message", role: "assistant", content: "done" },
  ];

  test("Chat moves the tool-search facts after the batch's results", () => {
    const items = parallelStep();
    const before = structuredClone(items);
    const projected = projectHistoryForProvider(items, "chat");
    expect(chatToolProblems(projected)).toEqual([]);
    expect(projected.slice(0, 4)).toEqual(items.slice(0, 4));
    expect(projected.slice(4, 7)).toEqual([R("a"), R("b"), R("c")]);
    expect(projected.slice(7, 9).every(isFact)).toBe(true);
    expect(String(projected[7]!.content)).toContain("tool_search_call");
    expect(String(projected[8]!.content)).toContain("tool_search_output");
    expect(projected[9]).toBe(items[9]);
    expect(items).toEqual(before);
    // Stable: projecting the projection changes nothing.
    expect(projectHistoryForProvider(projected, "chat")).toBe(projected);
  });

  test("Chat keeps every kind of fact out of an open batch, in order", () => {
    const namespaced: Item = {
      type: "function_call",
      namespace: "mail",
      name: "search",
      callId: "n",
      arguments: "{}",
    };
    const items: Item[] = [
      user("go"),
      C("a"),
      { type: "shell_call", callId: "s", action: { commands: ["true"] } },
      C("b"),
      namespaced,
      { type: "hosted_tool_call", name: "code_interpreter_call", id: "h" },
      { type: "computer_call", callId: "x", action: { type: "screenshot" } },
      R("a"),
      { type: "shell_call_output", callId: "s", output: [] },
      R("n"),
      { type: "computer_call_result", callId: "x", output: { type: "computer_screenshot" } },
      R("b"),
      C("e"),
      { type: "apply_patch_call", callId: "p", operation: { type: "delete_file", path: "x" } },
      R("e"),
      { type: "apply_patch_call_output", callId: "p", status: "completed" },
    ];
    const projected = projectHistoryForProvider(items, "chat");
    expect(chatToolProblems(projected)).toEqual([]);
    expect(shape(projected)).toEqual([
      "message",
      "function_call",
      "function_call",
      "function_call_result",
      "function_call_result",
      "fact",
      "fact",
      "fact",
      "fact",
      "fact",
      "fact",
      "fact",
      "function_call",
      "function_call_result",
      "fact",
      "fact",
    ]);
    const factTypes = projected
      .filter(isFact)
      .map((item) => /historical (\S+) fact/.exec(String(item.content))?.[1]);
    expect(factTypes).toEqual([
      "shell_call",
      "function_call",
      "hosted_tool_call",
      "computer_call",
      "shell_call_output",
      "function_call_result",
      "computer_call_result",
      "apply_patch_call",
      "apply_patch_call_output",
    ]);
  });

  test("Chat projection of each request is a prefix of the next one's", () => {
    const steps: Item[][] = [
      parallelStep(),
      [user("again"), C("e"), searchCall("f"), searchOutput("f"), R("e")],
      [user("more"), C("g"), C("h"), R("g"), searchOutput("i"), R("h")],
    ];
    let history: Item[] = [];
    let previous: string[] = [];
    for (const step of steps) {
      history = [...history, ...step];
      const projected = projectHistoryForProvider(history, "chat");
      const sent = projected.map((item) => JSON.stringify(item));
      expect(sent.slice(0, previous.length)).toEqual(previous);
      expect(chatToolProblems(projected)).toEqual([]);
      previous = sent;
    }
  });

  test("a stored call that never got a result holds nothing back past the next person message", () => {
    // History repair normally drops such a call before projection.
    const items = [user("lost"), C("lost"), searchCall("g"), user("next"), C("h"), R("h")];
    const projected = projectHistoryForProvider(items, "chat");
    expect(shape(projected)).toEqual([
      "message",
      "function_call",
      "fact",
      "message",
      "function_call",
      "function_call_result",
    ]);
    expect(chatToolProblems(projected)).toEqual(["unanswered lost"]);
  });

  test("Chat moves runtime notices inside a step after its results; a person's message ends it", () => {
    const notice: Item = { type: "message", role: "developer", content: "runtime notice" };
    const items = [user("go"), C("a"), C("b"), R("a"), notice, searchOutput("d"), R("b")];
    const projected = projectHistoryForProvider(items, "chat");
    expect(chatToolProblems(projected)).toEqual([]);
    expect(projected.slice(0, 5)).toEqual([user("go"), C("a"), C("b"), R("a"), R("b")]);
    expect(projected[5]).toMatchObject({ role: "system", content: "runtime notice" });
    expect(isFact(projected[6]!)).toBe(true);

    // A tool disclosure that Chat receives as a machine-origin user message.
    const disclosure = toolDisclosureItem([OBSERVE], { viaToolInvoke: true });
    const hoisted = projectHistoryForProvider(
      [user("go"), C("a"), C("b"), R("a"), disclosure, searchOutput("d"), R("b")],
      "chat",
      { hoistsSystemMessages: true },
    );
    expect(chatToolProblems(hoisted)).toEqual([]);
    expect(hoisted.map((item) => item.role ?? item.type)).toEqual([
      "user",
      "function_call",
      "function_call",
      "function_call_result",
      "function_call_result",
      "user",
      "assistant",
    ]);

    // A person's message is never moved; the calls it interrupts stay open.
    const steered = [user("go"), C("a"), C("b"), R("a"), user("stop"), R("b")];
    expect(projectHistoryForProvider(steered, "chat")).toBe(steered);
  });

  test("Claude keeps facts inside the reply and moves them only out of a step's results", () => {
    // The tool-search output before the results stays in the assistant reply.
    const items = parallelStep();
    const projected = projectHistoryForProvider(items, "anthropic-messages");
    expect(projected.map((item) => item.type)).toEqual(items.map((item) => item.type));
    expect(
      anthropicMessages(projected as ModelRequest["input"]).map((message) => message.role),
    ).toEqual(["user", "assistant", "user", "assistant"]);

    // An output and a system notice that came between the step's results move
    // back before them, so the next reply still starts with its own thinking.
    const thinking: Item = {
      type: "reasoning",
      content: [],
      providerData: {
        anthropic: { block: { type: "thinking", thinking: "next", signature: "sig" } },
      },
    };
    const notice: Item = { type: "message", role: "system", content: "runtime notice" };
    const between = [
      user("go"),
      C("a"),
      C("b"),
      searchCall("d"),
      R("a"),
      notice,
      searchOutput("d"),
      R("b"),
      thinking,
      C("e"),
      R("e"),
    ];
    const moved = projectHistoryForProvider(between, "anthropic-messages");
    expect(moved.map((item) => item.type)).toEqual([
      "message",
      "function_call",
      "function_call",
      "tool_search_call",
      "message",
      "tool_search_output",
      "function_call_result",
      "function_call_result",
      "reasoning",
      "function_call",
      "function_call_result",
    ]);
    const claude = anthropicMessages(moved as ModelRequest["input"]);
    expect(claude.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "system",
      "assistant",
      "user",
    ]);
    expect(claude[2]!.content.map((block: any) => block.type)).toEqual([
      "tool_result",
      "tool_result",
    ]);
    expect(claude[4]!.content[0]).toMatchObject({ type: "thinking" });
  });
});

describe("machine-started continuation after an answered turn", () => {
  const ask: Item = { type: "message", role: "user", content: "Connect the CRM" };
  const reply: Item = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "Connect it with the card above." }],
  };
  const update: Item = { type: "message", role: "system", content: "Setup completed." };
  const anchor = { type: "message", role: "user", content: MACHINE_CONTINUATION_TEXT };
  const roles = (items: Item[]) =>
    items.map((item) =>
      item.type === "unknown"
        ? `unknown:${(item.providerData as Item).role}`
        : String(item.role ?? item.type),
    );

  for (const api of ["responses", "chat"] as const) {
    test(`${api}: a system update after the reply never leaves the request ending on that reply`, () => {
      const items = [ask, reply, update];
      const original = JSON.stringify(items);
      const projected = projectHistoryForProvider(items, api);
      expect(projected).toEqual([ask, reply, anchor, update]);
      expect(JSON.stringify(items)).toBe(original);
    });

    test(`${api}: the next request of the turn keeps the same prefix`, () => {
      const answer: Item = {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Connected." }],
      };
      const first = projectHistoryForProvider([ask, reply, update], api);
      const next = projectHistoryForProvider([ask, reply, update, answer], api);
      expect(next.slice(0, first.length)).toEqual(first);
      expect(next.at(-1)).toEqual(answer);
    });

    test(`${api}: a person's message after the system message needs no anchor`, () => {
      const items = [ask, reply, update, { type: "message", role: "user", content: "Go on" }];
      expect(projectHistoryForProvider(items, api)).toEqual(items);
    });

    test(`${api}: a system message after a tool result needs no anchor`, () => {
      const items = [ask, C("a"), R("a"), update];
      expect(projectHistoryForProvider(items, api)).toEqual(items);
    });
  }

  test("responses: a developer reminder after the reply gets one anchor before the run", () => {
    const reminder: Item = { type: "message", role: "developer", content: "Reply now." };
    const projected = projectHistoryForProvider([ask, reply, update, reminder], "responses");
    expect(roles(projected)).toEqual(["user", "assistant", "user", "system", "unknown:developer"]);
    expect(projected[2]).toEqual(anchor);
  });
});

describe("Responses routes that move later system messages to the top of the prompt", () => {
  const NOTICE = "Opengeni runtime notice (machine-origin input; no new human message).";
  const hoisting = { runtimeNoticesAsMachineInput: true } as const;
  const layout: Item = { type: "message", role: "developer", content: "Workspace layout." };
  const rules: Item = { type: "message", role: "system", content: "Workspace rules." };
  const ask: Item = { type: "message", role: "user", content: "List the files" };
  const READY = `${TURN_OPERATIONAL_NOTICE_PREFIX}Sandbox is ready.`;
  const turnNotice: Item = { type: "message", role: "system", content: READY };
  const reply: Item = {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "Two files." }],
  };
  const nextAsk: Item = { type: "message", role: "user", content: "Open the first" };
  const STILL_READY = `${TURN_OPERATIONAL_NOTICE_PREFIX}Sandbox is still ready.`;
  const nextNotice: Item = {
    type: "message",
    role: "system",
    content: [{ type: "input_text", text: STILL_READY }],
  };
  const firstTurn = [layout, rules, ask, turnNotice, C("a"), R("a"), reply];
  const secondTurn = [...firstTurn, nextAsk, nextNotice];

  test("only Amazon Ergo through Vercel AI Gateway counts as hoisting", () => {
    for (const kind of [
      "vercel-gateway-managed",
      "vercel-gateway-workspace",
      "vercel-gateway-organization",
    ]) {
      expect(responsesRouteHoistsSystemMessages(kind, "amazon/ergo-1.0")).toBe(true);
      expect(responsesRouteHoistsSystemMessages(kind, "moonshotai/kimi-k3")).toBe(false);
      expect(responsesRouteHoistsSystemMessages(kind, "amazon/nova-pro")).toBe(false);
    }
    expect(responsesRouteHoistsSystemMessages("codex-subscription", "amazon/ergo-1.0")).toBe(false);
    expect(responsesRouteHoistsSystemMessages("api-key", "amazon/ergo-1.0")).toBe(false);
  });

  test("the opening messages keep their role and each later turn notice stays in place as a user message", () => {
    const original = JSON.stringify(secondTurn);
    const projected = projectHistoryForProvider(secondTurn, "responses", hoisting);
    expect(projected).toEqual([
      { type: "unknown", providerData: layout },
      rules,
      ask,
      { type: "message", role: "user", content: `${NOTICE}\n${READY}` },
      C("a"),
      R("a"),
      reply,
      nextAsk,
      { type: "message", role: "user", content: `${NOTICE}\n${STILL_READY}` },
    ]);
    // Canonical history is never rewritten.
    expect(JSON.stringify(secondTurn)).toBe(original);
  });

  test("a new turn only extends the previous request, so an exact-prefix cache still reads", () => {
    const first = projectHistoryForProvider(firstTurn, "responses", hoisting);
    const second = projectHistoryForProvider(secondTurn, "responses", hoisting);
    expect(second.slice(0, first.length)).toEqual(first);
    // No system or developer message remains after the conversation started.
    for (const item of second.slice(2)) {
      expect(item.role === "system" || item.role === "developer").toBe(false);
      expect(item.type).not.toBe("unknown");
    }
  });

  test("instruction and governance blocks keep the developer role that lets them replace earlier ones", () => {
    const edited = agentInstructionsContextItem(
      agentInstructionsContextText({
        kind: "revision",
        revision: 2,
        instructions: "Always answer in English.",
      }),
    );
    const deleted = agentInstructionsContextItem(agentInstructionsContextText({ kind: "deleted" }));
    const governance = workspaceGovernanceContextItem("Answer formally.");
    for (const block of [edited, deleted, governance]) {
      const items = [layout, ask, turnNotice, reply, nextAsk, block, nextNotice];
      const projected = projectHistoryForProvider(items, "responses", hoisting);
      // The block goes on the wire exactly as on every other Responses route.
      expect(projected[5]).toEqual({ type: "unknown", providerData: block });
      expect(projected[5]).toEqual(projectHistoryForProvider(items, "responses")[5]!);
      // The turn notices around it are still relocated.
      expect(projected[2]!.role).toBe("user");
      expect(projected[6]!.role).toBe("user");
    }
  });

  test("other system and developer messages keep their role", () => {
    // A delivered machine update, a reminder and the other context blocks may
    // carry instructions, so only an explicit runtime notice is relocated.
    const update: Item = { type: "message", role: "system", content: "Setup completed." };
    const reminder: Item = { type: "message", role: "developer", content: "Reply now." };
    const lookalike: Item = { type: "message", role: "developer", content: READY };
    for (const later of [
      update,
      reminder,
      lookalike,
      skillCatalogContextItem("- deploy: ship a release"),
      workspaceFilesystemContextItem("/workspace/app"),
    ]) {
      const items = [ask, reply, nextAsk, later];
      expect(projectHistoryForProvider(items, "responses", hoisting)).toEqual(
        projectHistoryForProvider(items, "responses"),
      );
    }
    // A machine-started turn keeps its continuation anchor.
    expect(projectHistoryForProvider([ask, reply, update], "responses", hoisting)).toEqual([
      ask,
      reply,
      { type: "message", role: "user", content: MACHINE_CONTINUATION_TEXT },
      update,
    ]);
  });

  test("a later tool declaration keeps its tool-update wording", () => {
    const disclosure = toolDisclosureItem([OBSERVE], { viaToolInvoke: true });
    const projected = projectHistoryForProvider([ask, C("a"), R("a"), disclosure], "responses", {
      ...hoisting,
    });
    expect(projected[3]!.role).toBe("user");
    expect(String(projected[3]!.content)).toBe(
      `Opengeni tool update (machine-origin input; no new human message).\n${String(disclosure.content)}`,
    );
  });

  test("a notice inside a tool step waits for the step's last result; a person's message ends it", () => {
    const notice = { type: "message", role: "user", content: `${NOTICE}\n${READY}` };
    // Between two results of one step.
    const between = [ask, C("a"), C("b"), R("a"), turnNotice, R("b")];
    const original = JSON.stringify(between);
    expect(projectHistoryForProvider(between, "responses", hoisting)).toEqual([
      ask,
      C("a"),
      C("b"),
      R("a"),
      R("b"),
      notice,
    ]);
    expect(JSON.stringify(between)).toBe(original);
    // Between a call and its result.
    expect(
      projectHistoryForProvider([ask, C("a"), turnNotice, R("a"), reply], "responses", hoisting),
    ).toEqual([ask, C("a"), R("a"), notice, reply]);
    // The next request of the turn keeps the same prefix.
    const first = projectHistoryForProvider(between, "responses", hoisting);
    const next = projectHistoryForProvider([...between, reply, nextAsk], "responses", hoisting);
    expect(next.slice(0, first.length)).toEqual(first);
    // A person's message is never moved, and the notice waits no further than it.
    expect(
      projectHistoryForProvider([ask, C("a"), turnNotice, nextAsk, R("a")], "responses", hoisting),
    ).toEqual([ask, C("a"), notice, nextAsk, R("a")]);
  });

  test("a later system message that is not plain text keeps its role", () => {
    const pictured: Item = {
      type: "message",
      role: "system",
      content: [{ type: "input_image", image: "data:image/png;base64,AAAA" }],
    };
    const projected = projectHistoryForProvider([ask, pictured], "responses", hoisting);
    expect(projected).toEqual([ask, pictured]);
  });

  test("other Responses routes are unchanged", () => {
    const projected = projectHistoryForProvider(secondTurn, "responses");
    expect(projected[3]).toBe(turnNotice);
    expect(projected.at(-1)).toBe(nextNotice);
  });
});
