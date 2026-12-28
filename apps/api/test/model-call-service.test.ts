import { describe, expect, test } from "bun:test";
import { CodexReloginRequired, type CodexUsagePayload } from "@opengeni/codex";
import {
  configuredModels,
  getSettings,
  ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX,
  withOrganizationAzureOpenAICatalogProvider,
} from "@opengeni/config";
import { ModelCallError } from "@opengeni/core";
import {
  AnthropicSchemaEnforcementError,
  InferenceRegionRestrictedError,
  SingleModelCallFailedAnswerError,
  SingleModelCallUnsupportedError,
} from "@opengeni/runtime";
import {
  assertModelSupportsRequest,
  codexIncludedUsageAvailable,
  publicModelCallError,
  servedBySingleModelCalls,
} from "../src/model-calls/service";
import { recordMissingFinishReason } from "../src/model-calls/missing-finish-reason-metric";

const NOW = Date.parse("2026-10-10T12:00:00Z");

function window(percent: number, resetAt: string | null = "2026-10-10T15:00:00Z") {
  return {
    used: percent,
    limit: 100,
    remaining: 100 - percent,
    percent,
    resetAt,
    resetAfterSeconds: null,
    limitWindowSeconds: 18000,
  };
}

function usage(overrides: Partial<CodexUsagePayload> = {}): CodexUsagePayload {
  return {
    status: "ok",
    planType: "pro",
    fiveHour: window(20),
    weekly: window(40),
    limitReached: false,
    fetchedAt: "2026-10-10T12:00:00Z",
    rateLimitResetCredits: null,
    ...overrides,
  };
}

describe("codexIncludedUsageAvailable", () => {
  test("admits an account with included usage left", () => {
    expect(codexIncludedUsageAvailable(usage(), NOW)).toBe(true);
  });

  test.each([
    ["limit reached", usage({ limitReached: true })],
    ["limit status", usage({ status: "limit_reached" })],
    ["exhausted window", usage({ fiveHour: window(100) })],
    ["unknown usage", usage({ status: "error" })],
    ["no data", usage({ status: "no-data" })],
    ["no windows", usage({ fiveHour: null, weekly: null })],
    ["exhausted without reset", usage({ weekly: window(100, null) })],
  ])("never spends extra credits: %s", (_label, payload) => {
    expect(codexIncludedUsageAvailable(payload, NOW)).toBe(false);
  });

  test("an exhausted window whose reset has passed is available again", () => {
    expect(
      codexIncludedUsageAvailable(usage({ fiveHour: window(100, "2026-10-10T11:00:00Z") }), NOW),
    ).toBe(true);
  });
});

describe("publicModelCallError", () => {
  test("keeps public errors and client aborts", () => {
    const refusal = new ModelCallError({ status: 402, type: "insufficient_quota", message: "x" });
    expect(publicModelCallError(refusal)).toBe(refusal);
    const abort = new DOMException("Aborted", "AbortError");
    expect(publicModelCallError(abort)).toBe(abort);
  });

  test("a route that is not EU under EU-only maps to 422 region_restricted", () => {
    const mapped = publicModelCallError(new InferenceRegionRestrictedError("gpt-global"));
    expect(mapped).toMatchObject({
      status: 422,
      code: "region_restricted",
      param: "model",
    });
    expect((mapped as ModelCallError).message).toContain("not supported in EU");
  });

  test("an unsupported parameter names it", () => {
    const mapped = publicModelCallError(new SingleModelCallUnsupportedError("stop", "no stop"));
    expect(mapped).toMatchObject({ status: 400, param: "stop", code: "unsupported_parameter" });
  });

  test("provider statuses map to public statuses", () => {
    expect(publicModelCallError(Object.assign(new Error("slow"), { status: 429 }))).toMatchObject({
      status: 429,
      type: "rate_limit_error",
    });
    expect(
      publicModelCallError(Object.assign(new Error("bad schema"), { status: 400 })),
    ).toMatchObject({ status: 400, message: "bad schema" });
    const credential = publicModelCallError(
      Object.assign(new Error("invalid api key sk-secret"), { status: 401 }),
    ) as ModelCallError;
    expect(credential.status).toBe(502);
    expect(credential.message).not.toContain("sk-secret");
  });

  test("an answer that says it failed maps like the same HTTP failure", () => {
    const mapped = (failure: unknown) =>
      publicModelCallError(new SingleModelCallFailedAnswerError(failure, null));
    expect(mapped({ code: "rate_limit_exceeded", message: "Slow down" })).toMatchObject({
      status: 429,
      code: "provider_rate_limited",
    });
    expect(mapped({ code: 400, message: "Bad schema" })).toMatchObject({
      status: 400,
      code: "provider_rejected_request",
      message: "Bad schema",
    });
    for (const failure of [
      undefined,
      "reset at 10.0.0.1",
      { code: 401, message: "invalid api key sk-secret" },
      {
        code: "invalid_api_key",
        type: "invalid_request_error",
        message: "Incorrect API key provided: sk-secret",
      },
      { code: 502, message: "reset at 10.0.0.1" },
    ])
      expect(mapped(failure)).toMatchObject({
        status: 502,
        code: "provider_error",
        message: "The model request failed.",
      });
  });

  test("a structured output that never matched its schema says so", () => {
    expect(
      publicModelCallError(
        new AnthropicSchemaEnforcementError({ detail: "stop_reason schema_enforcement_failed" }),
      ),
    ).toMatchObject({
      status: 502,
      type: "api_error",
      code: "schema_enforcement_failed",
      message: "The model could not produce output that matches the requested schema.",
    });
  });

  test("a disconnected subscription asks for reconnection", () => {
    expect(publicModelCallError(new CodexReloginRequired("expired"))).toMatchObject({
      status: 503,
      code: "subscription_reconnect_required",
    });
  });

  test("unknown failures stay generic", () => {
    const mapped = publicModelCallError(new Error("socket hang up at 10.0.0.1")) as ModelCallError;
    expect(mapped.status).toBe(502);
    expect(mapped.message).toBe("The model request failed.");
  });
});

describe("servedBySingleModelCalls", () => {
  const selection = (credentialSource: unknown) =>
    ({ model: { id: "m", credentialSource } }) as Parameters<typeof servedBySingleModelCalls>[0];

  test("a SuperGrok subscription model is neither listed nor served (core completion is Codex-only)", () => {
    expect(
      servedBySingleModelCalls(selection({ kind: "connected_subscription", provider: "xai" })),
    ).toBe(false);
  });

  test("Codex, Claude and every other credential source stay served", () => {
    for (const provider of ["codex", "claude"])
      expect(
        servedBySingleModelCalls(selection({ kind: "connected_subscription", provider })),
      ).toBe(true);
    expect(servedBySingleModelCalls(selection({ kind: "deployment" }))).toBe(true);
  });
});

describe("assertModelSupportsRequest on an organization Azure OpenAI deployment", () => {
  const models = configuredModels(
    withOrganizationAzureOpenAICatalogProvider(
      getSettings({ OPENGENI_ENV: "test", OPENGENI_OPENAI_API_KEY: "sk-deployment" }),
      {
        endpoint: "https://contoso.openai.azure.com/openai/v1",
        models: [
          { upstreamModelId: "vision", listPricingModelId: "gpt-6.1-terra" },
          { upstreamModelId: "unpriced" },
        ] as never,
      },
    ),
  );
  const model = (deployment: string) =>
    models.find(
      (candidate) => candidate.id === `${ORGANIZATION_AZURE_OPENAI_MODEL_ID_PREFIX}${deployment}`,
    )!;
  const image = {
    messages: [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "Caption this." },
          { type: "image" as const, url: "data:image/png;base64,AAAA" },
        ],
      },
    ],
  };
  const structured = {
    messages: [{ role: "user" as const, content: "Extract." }],
    outputFormat: {
      type: "json_schema" as const,
      name: "rows",
      schema: { type: "object" },
      strict: true,
    },
  };
  const code = (run: () => void) => {
    try {
      run();
      return null;
    } catch (error) {
      return error instanceof ModelCallError ? error.code : String(error);
    }
  };

  test("a deployment priced as a reviewed GPT model accepts images and JSON-schema output", () => {
    expect(code(() => assertModelSupportsRequest(model("vision"), image))).toBeNull();
    expect(code(() => assertModelSupportsRequest(model("vision"), structured))).toBeNull();
  });

  test("a deployment without a reviewed basis is still refused both", () => {
    expect(code(() => assertModelSupportsRequest(model("unpriced"), image))).toBe(
      "unsupported_content",
    );
    expect(code(() => assertModelSupportsRequest(model("unpriced"), structured))).toBe(
      "unsupported_parameter",
    );
  });
});

test("the missing finish reason counter has closed labels and never throws", () => {
  const counted: unknown[] = [];
  const answer = { stream: true, text: false };
  recordMissingFinishReason({ incrementCounter: (input) => void counted.push(input) }, answer);
  expect(counted).toMatchObject([
    {
      name: "opengeni_model_call_missing_finish_reason_total",
      labels: { stream: "true", output: "empty" },
    },
  ]);
  const broken = {
    incrementCounter: () => {
      throw new Error("sink down");
    },
  };
  expect(() => recordMissingFinishReason(broken, answer)).not.toThrow();
  expect(() => recordMissingFinishReason(null, answer)).not.toThrow();
});
