import { expect, test } from "bun:test";
import { antigravityRequest } from "../src/request";
import { antigravityGenerateBody } from "../src/transport";

const build = (model: string, extra: Record<string, unknown> = {}) =>
  antigravityGenerateBody({
    projected: antigravityRequest(
      {
        model,
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Hello" },
        ],
        // The CLI sends none of these, so they never reach Google.
        temperature: 0.2,
        top_p: 0.9,
        max_tokens: 10,
        stop: ["x"],
        ...extra,
      },
      new Set([model]),
    ),
    projectId: "shared-project",
    seed: "session",
    modelEnum: "MODEL_PLACEHOLDER_M1",
    maxOutputTokens: 262_144,
    now: 1_700_000_000_000,
  });

test("the CLI's top-level and request field order, with its fixed values", () => {
  const body = build("gemini-4-neon-high");
  expect(Object.keys(body)).toEqual([
    "project",
    "requestId",
    "request",
    "model",
    "userAgent",
    "requestType",
  ]);
  expect(Object.keys(body.request)).toEqual([
    "contents",
    "systemInstruction",
    "labels",
    "generationConfig",
    "sessionId",
  ]);
  expect(body).toMatchObject({ userAgent: "antigravity", requestType: "agent" });
  expect(body.request.systemInstruction).toEqual({ role: "user", parts: [{ text: "Be brief." }] });
  expect(body.request.generationConfig).toEqual({
    maxOutputTokens: 262_144,
    thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
  });
});

test("the thinking level follows the model: three named levels, and the number 100 for xhigh", () => {
  const level = (model: string) =>
    (build(model).request.generationConfig.thinkingConfig as { thinkingLevel?: unknown })
      .thinkingLevel;
  expect(level("gemini-4-neon-low")).toBe("LOW");
  expect(level("gemini-4-carbon-medium")).toBe("MEDIUM");
  expect(level("gemini-4-hydrogen-high")).toBe("HIGH");
  expect(level("gemini-4-neon-xhigh")).toBe(100);
  expect(level("gemini-3-flash")).toBeUndefined();
  expect(JSON.stringify(build("gemini-4-neon-xhigh").request.generationConfig)).toContain(
    '"thinkingLevel":100',
  );
});

test("a requested JSON response format is the only extra generation setting", () => {
  const body = build("gemini-4-neon-low", { response_format: { type: "json_object" } });
  expect(body.request.generationConfig).toMatchObject({
    maxOutputTokens: 262_144,
    responseMimeType: "application/json",
  });
});
