import { expect, test } from "bun:test";
import { antigravityModelFamilies, antigravitySlugLevel } from "../src/models";
import { antigravityRequest } from "../src/request";
import { antigravityGenerateBody } from "../src/transport";

const familiesOf = (slugs: string[]) =>
  new Map(antigravityModelFamilies(slugs).map((family) => [family.family, family]));

/** A request for the CLI slug `model`: its family at its level, as Opengeni sends it. */
const build = (model: string, extra: Record<string, unknown> = {}) => {
  const { family, level } = antigravitySlugLevel(model);
  return antigravityGenerateBody({
    projected: antigravityRequest(
      {
        model: family,
        ...(level ? { reasoning_effort: level } : {}),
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
      familiesOf([model]),
    ),
    projectId: "shared-project",
    seed: "session",
    modelEnum: "MODEL_PLACEHOLDER_M1",
    maxOutputTokens: 262_144,
    now: 1_700_000_000_000,
  });
};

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

test("one model per family: the reasoning effort picks the CLI's slug for that level", () => {
  const families = familiesOf([
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-3-flash",
  ]);
  const project = (model: string, effort?: string) =>
    antigravityRequest(
      {
        model,
        ...(effort ? { reasoning_effort: effort } : {}),
        messages: [{ role: "user", content: "Hello" }],
      },
      families,
    );
  expect(project("gemini-4-neon", "low")).toMatchObject({
    model: "gemini-4-neon-low",
    requestedModel: "gemini-4-neon",
  });
  expect(project("gemini-4-neon", "xhigh").model).toBe("gemini-4-neon-xhigh");
  // No effort, or one the family does not offer: the CLI's default level.
  expect(project("gemini-4-neon").model).toBe("gemini-4-neon-high");
  expect(project("gemini-4-neon", "max").model).toBe("gemini-4-neon-high");
  // A model without levels runs as itself.
  expect(project("gemini-3-flash", "high").model).toBe("gemini-3-flash");
  // A level slug is not a model of its own, and an unknown family is refused.
  expect(() => project("gemini-4-neon-high")).toThrow("unavailable");
  expect(() => project("gemini-4-carbon", "high")).toThrow("unavailable");
});
