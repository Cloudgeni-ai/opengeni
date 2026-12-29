import { describe, expect, test } from "bun:test";
import { skillCatalogContextItem, SKILL_CATALOG_CONTEXT_PREFIX } from "@opengeni/contracts";
import { estimateTextTokens } from "../src/compaction/json-size";
import { joinPersistentAgentInstructionLayers } from "../src/index";
import {
  buildProviderRequestCapture,
  providerRequestContextParts,
} from "../src/model-context-inspector";

const byId = (parts: { id: string; estimatedTokens: number }[] | null) =>
  Object.fromEntries((parts ?? []).map((part) => [part.id, part]));

describe("provider request context parts", () => {
  test("a Responses body splits into instructions, tools, skills, tool results, files and conversation", () => {
    const instructions = "You are helpful. ".repeat(40);
    const body = JSON.stringify({
      model: "gpt-5",
      stream: true,
      store: false,
      instructions,
      tools: [{ type: "function", name: "search", parameters: { type: "object" } }],
      input: [
        skillCatalogContextItem("- skill-a: does a"),
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
        { type: "function_call", call_id: "c1", name: "search", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "result ".repeat(100) },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }],
        },
        { type: "reasoning", encrypted_content: "opaque", summary: [] },
      ],
      reasoning: { effort: "high" },
      prompt_cache_key: "k",
    });
    const { snapshot, contextParts } = buildProviderRequestCapture({
      provider: "openai",
      body,
      requestIndex: 1,
    });
    const parts = byId(contextParts);
    expect(Object.keys(parts).sort()).toEqual(
      ["conversation", "files", "instructions", "skills", "tool_results", "tools"].sort(),
    );
    expect(parts.instructions!.estimatedTokens).toBe(estimateTextTokens(instructions));
    expect(parts.tools!.estimatedTokens).toBe(snapshot.tokens.tools);
    expect(parts.skills!.estimatedTokens).toBeGreaterThan(0);
    expect(parts.tool_results!.estimatedTokens).toBeGreaterThan(100);
    // The image and the encrypted reasoning get nominal sizes, not zero.
    // (The image's nominal size plus its message's "user" role.)
    expect(parts.files!.estimatedTokens).toBe(1_000 + 1);
    // Request settings are not context.
    expect(parts.other).toBeUndefined();
    // Every measured input item is accounted for exactly once, plus the nominal ones.
    const input = snapshot.providerRequest!.parts.find((part) => part.key === "input")!;
    const knownItems = input.itemEstimatedTokens!.reduce<number>((sum, n) => sum + (n ?? 0), 0);
    expect(input.itemEstimatedTokens!.filter((n) => n === null)).toHaveLength(2);
    expect(
      parts.skills!.estimatedTokens +
        parts.tool_results!.estimatedTokens +
        parts.conversation!.estimatedTokens,
    ).toBeGreaterThan(knownItems);
  });

  test("encrypted content is sized by its length and an image beside text keeps the text", () => {
    const { contextParts } = buildProviderRequestCapture({
      provider: "openai",
      body: JSON.stringify({
        input: [
          { type: "reasoning", encrypted_content: "e".repeat(5_000), summary: [] },
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "look ".repeat(400) },
              { type: "input_image", image_url: `data:image/png;base64,${"A".repeat(50_000)}` },
            ],
          },
        ],
      }),
      requestIndex: 1,
    });
    const parts = byId(contextParts);
    expect(parts.conversation!.estimatedTokens).toBe(1_000);
    // The base64 image data is not counted as text.
    // Text beside the image at the usual text rate, plus the "user" role.
    expect(parts.files!.estimatedTokens).toBe(1_000 + 500 + 1);
  });

  test("tool definitions loaded by tool search count as tools, not tool results", () => {
    const loaded = JSON.stringify({ tools: [{ name: "x", parameters: { a: "b".repeat(400) } }] });
    const { contextParts } = buildProviderRequestCapture({
      provider: "openai",
      body: JSON.stringify({
        tools: [{ type: "function", name: "tool_search", parameters: {} }],
        input: [
          { type: "tool_search_call", call_id: "s1", arguments: {} },
          { type: "tool_search_output", call_id: "s1", tools: [{ name: "a", parameters: {} }] },
          { type: "function_call", call_id: "s2", name: "tool_search", arguments: "{}" },
          { type: "function_call_output", call_id: "s2", output: loaded },
          {
            type: "message",
            role: "developer",
            content:
              "These tools are now available. Call one by its name, or through tool_invoke with its name and a nested arguments object. Definitions:\n{}",
          },
          { type: "function_call", call_id: "r", name: "read", arguments: "{}" },
          { type: "function_call_output", call_id: "r", output: "file ".repeat(50) },
        ],
      }),
      requestIndex: 1,
    });
    const parts = byId(contextParts);
    expect(parts.tools!.estimatedTokens).toBeGreaterThan(estimateTextTokens(loaded));
    expect(parts.tool_results!.estimatedTokens).toBeLessThan(estimateTextTokens(loaded));
  });

  test("an Anthropic body puts tool results, system instructions and a folded skill catalog in their parts", () => {
    const catalogText = `${SKILL_CATALOG_CONTEXT_PREFIX}catalog\n</opengeni_skill_catalog>`;
    const body = JSON.stringify({
      model: "claude",
      max_tokens: 1000,
      system: [
        { type: "text", text: "System instructions. ".repeat(20) },
        { type: "text", text: catalogText },
      ],
      tools: [{ name: "search", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "search", input: {} }] },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(400) }],
        },
      ],
    });
    const { contextParts } = buildProviderRequestCapture({
      provider: "anthropic",
      body,
      requestIndex: 1,
    });
    const parts = byId(contextParts);
    expect(parts.instructions!.estimatedTokens).toBe(
      estimateTextTokens("System instructions. ".repeat(20)),
    );
    expect(parts.skills!.estimatedTokens).toBe(estimateTextTokens(catalogText));
    expect(parts.tool_results!.estimatedTokens).toBeGreaterThanOrEqual(100);
    expect(parts.tools!.estimatedTokens).toBeGreaterThan(0);
    expect(parts.conversation!.estimatedTokens).toBeGreaterThan(0);
  });

  test("Chat Completions: the leading system message is instructions and tool messages are tool results", () => {
    const { contextParts } = buildProviderRequestCapture({
      provider: "chat",
      body: JSON.stringify({
        model: "m",
        messages: [
          { role: "system", content: "rules ".repeat(50) },
          { role: "user", content: "question" },
          { role: "tool", tool_call_id: "1", content: "output ".repeat(50) },
        ],
      }),
      requestIndex: 1,
    });
    const parts = byId(contextParts);
    expect(parts.instructions!.estimatedTokens).toBeGreaterThan(0);
    expect(parts.tool_results!.estimatedTokens).toBeGreaterThan(0);
    expect(parts.conversation!.estimatedTokens).toBeGreaterThan(0);
  });

  test("unknown when the body is unavailable or continues server-side state", () => {
    expect(
      buildProviderRequestCapture({ provider: "x", body: null, requestIndex: 1 }).contextParts,
    ).toBeNull();
    expect(
      buildProviderRequestCapture({ provider: "x", body: "not json", requestIndex: 1 })
        .contextParts,
    ).toBeNull();
    expect(
      buildProviderRequestCapture({
        provider: "x",
        body: JSON.stringify({ previous_response_id: "resp_1", input: [] }),
        requestIndex: 1,
      }).contextParts,
    ).toBeNull();
    expect(
      buildProviderRequestCapture({
        provider: "x",
        body: JSON.stringify({ conversation: "conv_1", input: [] }),
        requestIndex: 1,
      }).contextParts,
    ).toBeNull();
  });

  test("unrecognized top-level content counts as other", () => {
    const { contextParts } = buildProviderRequestCapture({
      provider: "x",
      body: JSON.stringify({
        model: "m",
        input: "hello",
        prediction: { content: "abc ".repeat(20) },
      }),
      requestIndex: 1,
    });
    expect(byId(contextParts).other!.estimatedTokens).toBeGreaterThan(0);
    expect(byId(contextParts).conversation!.estimatedTokens).toBeGreaterThan(0);
  });

  test("Claude images and documents get a nominal size, not their base64 as text", () => {
    const { contextParts } = buildProviderRequestCapture({
      provider: "anthropic",
      body: JSON.stringify({
        model: "claude",
        max_tokens: 1000,
        system: "rules",
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          { role: "assistant", content: [{ type: "tool_use", id: "t", name: "shot", input: {} }] },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t",
                content: [
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: "A".repeat(200_000) },
                  },
                ],
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "document",
                source: {
                  type: "base64",
                  media_type: "application/pdf",
                  data: "B".repeat(200_000),
                },
              },
            ],
          },
        ],
      }),
      requestIndex: 1,
    });
    const parts = byId(contextParts);
    expect(parts.tool_results!.estimatedTokens).toBeLessThan(1_100);
    expect(parts.files!.estimatedTokens).toBeLessThan(2_100);
  });

  test("reasoning from earlier turns counts only when the model keeps it", () => {
    const encrypted = "e".repeat(5_000); // 1,000 nominal tokens
    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "first" }] },
      { type: "reasoning", encrypted_content: encrypted, summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "second" }] },
      { type: "reasoning", encrypted_content: encrypted, summary: [] },
    ];
    const conversation = (body: Record<string, unknown>) =>
      byId(
        buildProviderRequestCapture({
          provider: "openai",
          body: JSON.stringify({ ...body, input }),
          requestIndex: 1,
        }).contextParts,
      ).conversation!.estimatedTokens;
    const kept = conversation({ model: "gpt-6.2-astra" });
    // GPT-5.6 and later render earlier turns' reasoning by default.
    expect(conversation({ model: "gpt-5.6-sol" })).toBe(kept);
    expect(kept).toBeGreaterThan(2_000);
    // Earlier reasoning models and an explicit current_turn leave it out.
    expect(conversation({ model: "gpt-5.5" })).toBe(kept - 1_000);
    expect(conversation({ model: "openai/gpt-5-codex" })).toBe(kept - 1_000);
    expect(conversation({ model: "gpt-6.2-astra", reasoning: { context: "current_turn" } })).toBe(
      kept - 1_000,
    );
    expect(conversation({ model: "gpt-5.5", reasoning: { context: "all_turns" } })).toBe(kept);
  });

  test("Chat Completions: the skill catalog layers in the leading system message are skills", () => {
    const persistentLayers = [
      { id: "persona_and_core" as const, title: "Core", content: "Core rules. ".repeat(100) },
      {
        id: "skill_catalog" as const,
        title: "Skills",
        content: `${SKILL_CATALOG_CONTEXT_PREFIX}${"- skill: does things\n".repeat(100)}`,
      },
    ];
    const composed = joinPersistentAgentInstructionLayers(persistentLayers);
    const capture = (body: Record<string, unknown>) =>
      byId(
        buildProviderRequestCapture({
          provider: "p",
          body: JSON.stringify({ model: "m", ...body }),
          requestIndex: 1,
          persistentLayers,
        }).contextParts,
      );
    const responses = capture({
      instructions: composed,
      input: [{ type: "message", role: "user", content: "question" }],
    });
    const chat = capture({
      messages: [
        { role: "system", content: composed },
        { role: "user", content: "question" },
      ],
    });
    expect(responses.skills!.estimatedTokens).toBeGreaterThan(400);
    expect(chat.skills!.estimatedTokens).toBe(responses.skills!.estimatedTokens);
    expect(chat.instructions!.estimatedTokens).toBeGreaterThan(0);
  });

  test("a leading system message splits by the given layers", () => {
    const payload = {
      model: "m",
      messages: [
        { role: "system", content: "rules" },
        { role: "user", content: "question" },
      ],
    };
    const parts = byId(
      providerRequestContextParts({
        payload,
        parts: [
          { key: "model", estimatedTokens: 1 },
          { key: "messages", estimatedTokens: 1_010, itemEstimatedTokens: [1_000, 10] },
        ],
        layers: [
          { id: "persona_and_core", estimatedTokens: 700 },
          { id: "skill_catalog", estimatedTokens: 300 },
        ],
        anthropicInstructionsTokens: null,
      }),
    );
    expect(parts.instructions!.estimatedTokens).toBe(700);
    expect(parts.skills!.estimatedTokens).toBe(300);
    expect(parts.conversation!.estimatedTokens).toBe(10);
  });
});
