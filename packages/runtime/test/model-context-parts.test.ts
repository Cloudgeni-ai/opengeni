import { describe, expect, test } from "bun:test";
import { skillCatalogContextItem, SKILL_CATALOG_CONTEXT_PREFIX } from "@opengeni/contracts";
import { estimateTextTokens } from "../src/context-compaction";
import { buildProviderRequestCapture } from "../src/model-context-inspector";

const byId = (parts: { id: string; estimatedTokens: number; unknownItems: number }[] | null) =>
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
    // The image cannot be estimated locally; encrypted reasoning neither.
    expect(parts.files).toEqual({ id: "files", estimatedTokens: 0, unknownItems: 1 });
    expect(parts.conversation!.unknownItems).toBe(1);
    // Request settings are not context.
    expect(parts.other).toBeUndefined();
    // Every known input item is accounted for exactly once.
    const input = snapshot.providerRequest!.parts.find((part) => part.key === "input")!;
    const knownItems = input.itemEstimatedTokens!.reduce<number>((sum, n) => sum + (n ?? 0), 0);
    expect(
      parts.skills!.estimatedTokens +
        parts.tool_results!.estimatedTokens +
        parts.conversation!.estimatedTokens,
    ).toBe(knownItems);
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
});
