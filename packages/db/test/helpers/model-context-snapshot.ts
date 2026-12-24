import type { ModelContextSnapshot } from "@opengeni/contracts";

/** The snapshot of one model request, with this request body. */
export function snapshotFixture(requestIndex: number, body: string): ModelContextSnapshot {
  return {
    version: 1,
    capturedAt: new Date(Date.UTC(2026, 9, 8, 12, 0, requestIndex)).toISOString(),
    source: "model_request",
    requestIndex,
    instructions: "You are a careful assistant. ".repeat(200),
    providerRequest: {
      provider: "openai",
      body,
      parts: [{ key: "input", estimatedTokens: 10, utf8Bytes: body.length }],
    },
    layers: [
      {
        id: "persona_and_core",
        title: "Core",
        content: "Core instructions. ".repeat(100),
        utf8Bytes: 1_900,
        estimatedTokens: 400,
      },
    ],
    tools: [
      {
        name: "search",
        type: "function",
        visibility: "eager",
        description: "Search the docs",
        schema: { type: "object", properties: { query: { type: "string" } } },
        utf8Bytes: 120,
        estimatedTokens: 30,
      },
    ],
    skills: [],
    tokens: { instructions: 400, tools: 30, prefix: 430 },
  };
}
