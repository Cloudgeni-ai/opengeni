import { describe, expect, test } from "bun:test";
import { type Permission, signDelegatedAccessToken } from "@opengeni/contracts";
import {
  type EmbeddingCallInput,
  type EmbeddingCallOutput,
  ModelCallError,
  type ModelCallService,
} from "@opengeni/core";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

const SECRET = "embeddings-route-secret";
const WORKSPACE = "00000000-0000-4000-8000-000000000021";
const ACCOUNT = "00000000-0000-4000-8000-000000000022";
const URL = `/v1/workspaces/${WORKSPACE}/embeddings`;
const MODEL = "organization-azure-openai/text-embedding-3-large";
const PROVIDER_BODY =
  '{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.0123456789012345678,-1.50E-3]}],"model":"text-embedding-3-large","usage":{"prompt_tokens":2,"total_tokens":2}}';

function fakeService(
  behavior: (input: EmbeddingCallInput) => Promise<EmbeddingCallOutput> = async () => ({
    model: MODEL,
    body: new TextEncoder().encode(PROVIDER_BODY),
  }),
) {
  const calls: EmbeddingCallInput[] = [];
  const service: ModelCallService = {
    listModels: async () => [],
    call: async () => {
      throw new Error("chat completions are not used here");
    },
    embed: async (input) => {
      calls.push(input);
      return await behavior(input);
    },
  };
  return { service, calls };
}

function app(service: ModelCallService | null) {
  return createApp({
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: SECRET,
      voiceInputProviderOrder: "",
    }),
    db: {} as never,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    transcription: null,
    modelCalls: service,
  });
}

async function post(service: ModelCallService | null, body: unknown, permissions?: Permission[]) {
  const authorization = `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: ACCOUNT,
    workspaceId: WORKSPACE,
    subjectId: "tester",
    permissions: permissions ?? ["sessions:create"],
    principalKind: "service",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}`;
  return await app(service).request(URL, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("embeddings route", () => {
  test("requires authentication and session-create access", async () => {
    const { service } = fakeService();
    const anonymous = await app(service).request(URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: "x" }),
    });
    expect(anonymous.status).toBe(401);
    expect((await post(service, { model: MODEL, input: "x" }, ["sessions:read"])).status).toBe(403);
  });

  test("passes the request on and answers with the provider's body unchanged", async () => {
    const { service, calls } = fakeService();
    const response = await post(service, {
      model: MODEL,
      input: ["first"],
      dimensions: 512,
      encoding_format: "float",
      tenantLabel: "customer-a",
      user: "ignored",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.text()).toBe(PROVIDER_BODY);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      subjectId: "tester",
      request: {
        model: MODEL,
        input: ["first"],
        dimensions: 512,
        encoding_format: "float",
        tenantLabel: "customer-a",
      },
    });
    expect(calls[0]!.request).not.toHaveProperty("user");
    expect(calls[0]!.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test.each([
    ["a missing model", { input: "x" }, "model"],
    ["an empty input", { model: MODEL, input: "" }, "input"],
    ["too many inputs", { model: MODEL, input: Array.from({ length: 2049 }, () => "x") }, "input"],
    ["too many characters", { model: MODEL, input: ["a".repeat(3_000_001)] }, "input"],
    [
      "an unknown encoding",
      { model: MODEL, input: "x", encoding_format: "int8" },
      "encoding_format",
    ],
  ])("%s is a typed 400 before any provider call", async (_label, body, param) => {
    const { service, calls } = fakeService();
    const response = await post(service, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { type: "invalid_request_error", code: "invalid_value", param },
    });
    expect(calls).toHaveLength(0);
  });

  test("a provider rate limit answers 429 with the provider's retry-after headers", async () => {
    const { service } = fakeService(async () => {
      throw new ModelCallError({
        status: 429,
        type: "rate_limit_error",
        code: "provider_rate_limited",
        message: "The model provider is rate limiting requests. Retry later.",
        headers: { "retry-after-ms": "1500", "retry-after": "2" },
      });
    });
    const response = await post(service, { model: MODEL, input: "x" });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after-ms")).toBe("1500");
    expect(response.headers.get("retry-after")).toBe("2");
    expect(await response.json()).toMatchObject({
      error: { type: "rate_limit_error", code: "provider_rate_limited" },
    });
  });

  test("a non-embedding model is a typed 400", async () => {
    const { service } = fakeService(async () => {
      throw new ModelCallError({
        status: 400,
        type: "invalid_request_error",
        code: "model_not_embedding",
        param: "model",
        message: "not an embedding model",
      });
    });
    const response = await post(service, { model: "codex/gpt-6-luna", input: "x" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "model_not_embedding", param: "model" },
    });
  });

  test("is unavailable without the model call service", async () => {
    const response = await post(null, { model: MODEL, input: "x" });
    expect(response.status).toBe(503);
  });
});
