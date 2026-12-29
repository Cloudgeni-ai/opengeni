import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setTracingDisabled, type ModelRequest } from "@openai/agents";
import { getOrCreateTrace } from "@openai/agents-core";
import {
  configuredModels,
  configuredProviders,
  setBedrockDiscoveredModels,
  type ResolvedModelProvider,
} from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import {
  bedrockChatFetch,
  discoverBedrockModels,
  resetBedrockFallbacksForTests,
  setBedrockCredentialProviderForTests,
  withBedrockCaller,
} from "../src/bedrock";
import { modelRequestPolicyForProvider } from "../src/model-provider-request-policy";
import {
  MultiProviderModelProvider,
  OpenGeniChatCompletionsModel,
  resolveTurnModel,
} from "../src/model-provider-routing";
import { ReplayableJsonOpenAI, requestBodyText } from "../src/replayable-json-body";
import { modelResponseUsageFromResponse } from "../src/run-events";
import { normalizeModelCallUsage } from "../src/usage-telemetry";

setTracingDisabled(true);

const ERGO = "global.amazon.ergo-1.0";
const ROLE = "arn:aws:iam::123456789012:role/opengeni-bedrock-users";

function settingsFor(region: string, attribution = false) {
  return testSettings({
    bedrockRegion: region,
    bedrockModels: `${ERGO},us.amazon.ergo-1.0,eu.anthropic.claude-opus-5-5`,
    ...(attribution ? { bedrockAttributionRoleArn: ROLE } : {}),
  });
}
function chatProvider(region = "eu-west-1", attribution = false): ResolvedModelProvider {
  const provider = configuredProviders(settingsFor(region, attribution)).find(
    (candidate) => candidate.id === "bedrock-chat",
  );
  if (!provider) throw new Error("no Bedrock Chat Completions provider");
  return provider;
}

const completion = (usage: Record<string, unknown> = {}) => ({
  id: "chatcmpl-ergo",
  object: "chat.completion",
  created: 1,
  model: ERGO,
  usage: { prompt_tokens: 40_000, completion_tokens: 20, total_tokens: 40_020, ...usage },
  choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
});

type Call = { url: string; headers: Headers; body: any };
function recorder(...responses: (() => Response)[]) {
  const calls: Call[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const text = await requestBodyText(init?.body);
    calls.push({
      url,
      headers: new Headers(init?.headers),
      body: url.includes("sts.") ? text : text ? JSON.parse(text) : undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected request to ${url}`);
    return next();
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

/** The shared Chat Completions adapter on the Bedrock route, with a recording network. */
/** An error body far past the read limit, counting what was read of it. */
function largeErrorBody(head: string, status: number) {
  const seen = { bytes: 0, cancelled: false };
  const filler = new TextEncoder().encode("x".repeat(16 * 1024));
  const body = new ReadableStream<Uint8Array>(
    {
      start: (controller) => controller.enqueue(new TextEncoder().encode(head)),
      pull(controller) {
        if (seen.bytes >= 4 * 1024 * 1024) return controller.close();
        seen.bytes += filler.byteLength;
        controller.enqueue(filler);
      },
      cancel: () => {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { seen, response: () => new Response(body, { status }) };
}

function ergoModel(provider: ResolvedModelProvider, network: typeof globalThis.fetch) {
  const client = new ReplayableJsonOpenAI(
    {
      apiKey: "opengeni-amazon-bedrock",
      baseURL: provider.baseUrl!,
      maxRetries: 0,
      fetch: bedrockChatFetch(provider, network),
    },
    { modelRequestPolicy: modelRequestPolicyForProvider(provider) },
  );
  return new OpenGeniChatCompletionsModel(client, ERGO, undefined, provider.id);
}

const request = (overrides: Partial<ModelRequest> = {}): ModelRequest => ({
  input: "Hello",
  systemInstructions: "Stable instructions",
  modelSettings: {},
  tools: [],
  handoffs: [],
  outputType: "text",
  tracing: false,
  ...overrides,
});

const breakpoint = (message: any) =>
  Array.isArray(message.content) &&
  message.content.at(-1)?.prompt_cache_breakpoint?.mode === "explicit";

beforeEach(() => {
  setBedrockCredentialProviderForTests(async () => ({
    accessKeyId: "AKIDPOD",
    secretAccessKey: "pod-secret",
    sessionToken: "pod-token",
  }));
  resetBedrockFallbacksForTests();
});
afterEach(() => {
  setBedrockCredentialProviderForTests(undefined);
  setBedrockDiscoveredModels([]);
});

describe("Amazon Bedrock Chat Completions route", () => {
  test("Claude stays on Messages; Ergo gets its own Chat Completions provider", () => {
    const providers = configuredProviders(settingsFor("eu-west-1"));
    const messages = providers.find((provider) => provider.id === "bedrock")!;
    expect(messages.api).toBe("anthropic-messages");
    expect(messages.baseUrl).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1");
    const models = configuredModels(settingsFor("eu-west-1"));
    const on = (id: string) => models.filter((model) => model.providerId === id);
    expect(on("bedrock").map((model) => model.upstreamModelId)).toEqual([
      "eu.anthropic.claude-opus-5-5",
    ]);
    const chat = chatProvider();
    expect(chat.api).toBe("chat");
    expect(chat.baseUrl).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1");
    expect(chat.bedrock).toEqual({ region: "eu-west-1" });
    expect(on("bedrock-chat").map((model) => [model.id, model.label])).toEqual([
      ["bedrock/global.amazon.ergo-1.0", "Amazon Ergo 1.0 (Global)"],
      ["bedrock/us.amazon.ergo-1.0", "Amazon Ergo 1.0 (US)"],
    ]);
  });

  test("signs with SigV4, sends no bearer, and marks the stable prefix for Bedrock's explicit cache", async () => {
    const { calls, fetch } = recorder(() =>
      Response.json(completion(), { headers: { "x-amzn-requestid": "aws-req" } }),
    );
    const model = ergoModel(chatProvider(), fetch);
    const result = await getOrCreateTrace(() => model.getResponse(request()));
    expect(result.output.length).toBeGreaterThan(0);
    const [call] = calls;
    expect(call!.url).toBe(
      "https://bedrock-runtime.eu-west-1.amazonaws.com/openai/v1/chat/completions",
    );
    expect(call!.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDPOD\/\d{8}\/eu-west-1\/bedrock\/aws4_request, SignedHeaders=[^,]*content-type[^,]*, Signature=[0-9a-f]{64}$/u,
    );
    expect(call!.headers.get("x-amz-security-token")).toBe("pod-token");
    expect(call!.headers.get("authorization")).not.toContain("opengeni-amazon-bedrock");
    expect(call!.body.model).toBe(ERGO);
    expect(call!.body.prompt_cache_options).toEqual({ mode: "explicit" });
    expect(call!.body.messages.map(breakpoint)).toEqual([true, true]);
    expect(call!.body.messages[0]).toMatchObject({ role: "system" });
  });

  test("breakpoints follow the Claude placement: system, the previous request's end, the newest message", () => {
    const policy = modelRequestPolicyForProvider(chatProvider());
    const messages = [
      { role: "system", content: "Stable instructions" },
      { role: "user", content: "Check the build." },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "run", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      { role: "assistant", content: "It passed." },
      { role: "user", content: "Thanks." },
    ];
    const body = policy({
      path: "/chat/completions",
      body: { model: ERGO, messages },
    })!.body!;
    expect((body.messages as any[]).map(breakpoint)).toEqual([
      true,
      false,
      false,
      true,
      false,
      true,
    ]);
    // Caller-owned cache fields and non-reviewed models are left alone.
    for (const owned of [
      { model: ERGO, messages, prompt_cache_options: { mode: "implicit" } },
      { model: "global.amazon.nova-pro-v1:0", messages },
    ])
      expect(policy({ path: "/chat/completions", body: owned })?.body?.messages ?? messages).toBe(
        messages,
      );
  });

  test("cache reads and writes from Bedrock's usage reach telemetry", async () => {
    const { fetch } = recorder(() =>
      Response.json(
        completion({ prompt_tokens_details: { cached_tokens: 32_000, cache_write_tokens: 512 } }),
      ),
    );
    const response = await getOrCreateTrace(() =>
      ergoModel(chatProvider(), fetch).getResponse(request()),
    );
    const telemetry = normalizeModelCallUsage(
      modelResponseUsageFromResponse(response)!.usage,
    ).telemetry;
    expect(telemetry.cachedTokens).toBe(32_000);
    expect(telemetry.cacheWriteTokens).toBe(512);
  });

  test("a refusal naming the breakpoints keeps the system prompt's, and later requests skip the rest", async () => {
    const refusal = () =>
      Response.json(
        {
          error: {
            message: "prompt_cache_breakpoint is not supported on messages for this model",
            type: "invalid_request_error",
            code: "validation_error",
          },
        },
        { status: 400 },
      );
    const { calls, fetch } = recorder(
      refusal,
      () => Response.json(completion()),
      () => Response.json(completion()),
    );
    const model = ergoModel(chatProvider(), fetch);
    await getOrCreateTrace(() => model.getResponse(request()));
    await getOrCreateTrace(() => model.getResponse(request({ input: "Again" })));
    expect(calls.map((call) => call.body.messages.map(breakpoint))).toEqual([
      [true, true],
      [true, false],
      [true, false],
    ]);
    expect(calls.every((call) => call.body.prompt_cache_options?.mode === "explicit")).toBe(true);
    expect(calls.some((call) => call.headers.has("x-opengeni-bedrock-injected-cache"))).toBe(false);
  });

  // A strict tool with `unions` nullable parameters, one of them nested.
  const strictTool = (name: string, unions: number) => ({
    type: "function" as const,
    name,
    description: name,
    strict: true,
    parameters: {
      type: "object" as const,
      properties: {
        nested: {
          type: "object",
          properties: { value: { type: ["string", "null"] } },
          required: ["value"],
          additionalProperties: false,
        },
        ...Object.fromEntries(
          Array.from({ length: unions - 1 }, (_, index) => [
            `field${index}`,
            { anyOf: [{ type: "string" }, { type: "null" }] },
          ]),
        ),
      },
      required: ["nested", ...Array.from({ length: unions - 1 }, (_, index) => `field${index}`)],
      additionalProperties: false,
    },
  });
  const strictFlags = (call: Call) => call.body.tools.map((tool: any) => tool.function.strict);

  test("tools past Bedrock's strict limits are sent non-strict, in order and the same way each time", async () => {
    const { calls, fetch } = recorder(
      () => Response.json(completion()),
      () => Response.json(completion()),
      () => Response.json(completion()),
    );
    const model = ergoModel(chatProvider(), fetch);
    // 6 + 6 + 6 unions exceed 16: the third tool is relaxed, the small fourth still fits.
    const unionHeavy = [
      strictTool("a", 6),
      strictTool("b", 6),
      strictTool("c", 6),
      strictTool("d", 2),
    ];
    await getOrCreateTrace(() => model.getResponse(request({ tools: unionHeavy as any })));
    await getOrCreateTrace(() =>
      model.getResponse(request({ input: "Again", tools: unionHeavy as any })),
    );
    expect(calls.map(strictFlags)).toEqual([
      [true, true, false, true],
      [true, true, false, true],
    ]);
    // Relaxed tools keep their schema.
    expect(calls[0]!.body.tools[2].function.parameters).toEqual(unionHeavy[2]!.parameters);
    // At most 20 strict tools.
    const many = Array.from({ length: 22 }, (_, index) => ({
      ...strictTool(`t${index}`, 1),
      parameters: {
        type: "object" as const,
        properties: { q: { type: "string" } },
        required: ["q"],
        additionalProperties: false,
      },
    }));
    await getOrCreateTrace(() => model.getResponse(request({ tools: many as any })));
    expect(strictFlags(calls[2]!)).toEqual([
      ...Array.from({ length: 20 }, () => true),
      false,
      false,
    ]);
  });

  test("a refusal naming the strict tools is retried once with none strict", async () => {
    const refusal = () =>
      Response.json(
        {
          error: {
            message:
              "Too many union-typed parameters across strict tools: a request allows at most 8, this one has 9",
            type: "invalid_request_error",
            code: "validation_error",
          },
        },
        { status: 400 },
      );
    const { calls, fetch } = recorder(refusal, () => Response.json(completion()));
    const model = ergoModel(chatProvider(), fetch);
    const result = await getOrCreateTrace(() =>
      model.getResponse(request({ tools: [strictTool("a", 9)] as any })),
    );
    expect(result.output.length).toBeGreaterThan(0);
    expect(calls.map(strictFlags)).toEqual([[true], [false]]);
    // The refused tool list keeps none strict: the refusal is paid once.
    const again = recorder(() => Response.json(completion()));
    const next = ergoModel(chatProvider(), again.fetch);
    await getOrCreateTrace(() =>
      next.getResponse(request({ input: "Again", tools: [strictTool("a", 9)] as any })),
    );
    expect(again.calls.map(strictFlags)).toEqual([[false]]);
  });

  test("an oversized refusal is still recognized, and one that stands is cut and redacted", async () => {
    const refusal = largeErrorBody('{"error":{"message":"Too many strict tools ', 400);
    const final = largeErrorBody("Refused for 123456789012 ", 400);
    const { calls, fetch } = recorder(refusal.response, final.response);
    const model = ergoModel(chatProvider(), fetch);
    const error: any = await getOrCreateTrace(() =>
      model.getResponse(request({ tools: [strictTool("a", 9)] as any })),
    ).catch((caught) => caught);
    expect(calls.map(strictFlags)).toEqual([[true], [false]]);
    expect(error.status).toBe(400);
    expect(String(error.message)).not.toContain("123456789012");
    for (const { seen } of [refusal, final]) {
      expect(seen.cancelled).toBe(true);
      expect(seen.bytes).toBeLessThan(128 * 1024);
    }
  });

  test("unions under a property named like a keyword still count", async () => {
    const { calls, fetch } = recorder(() => Response.json(completion()));
    const model = ergoModel(chatProvider(), fetch);
    const nullable = { anyOf: [{ type: "string" }, { type: "null" }] };
    // 16 unions fit; a 17th under a property literally named `default` does not.
    const reserved = {
      ...strictTool("a", 16),
      parameters: {
        ...strictTool("a", 16).parameters,
        properties: { ...strictTool("a", 16).parameters.properties, default: nullable },
        required: [...strictTool("a", 16).parameters.required, "default"],
      },
    };
    await getOrCreateTrace(() => model.getResponse(request({ tools: [reserved] as any })));
    expect(calls.map(strictFlags)).toEqual([[false]]);
  });

  test("strict and cache refusals are both handled, in either order", async () => {
    const strictRefusal = () =>
      Response.json(
        { error: { message: "Too many strict tools in this request", code: "validation_error" } },
        { status: 400 },
      );
    const cacheRefusal = () =>
      Response.json(
        { error: { message: "prompt_cache_options is not supported", code: "validation_error" } },
        { status: 400 },
      );
    for (const order of [
      [cacheRefusal, strictRefusal],
      [strictRefusal, cacheRefusal],
    ]) {
      resetBedrockFallbacksForTests();
      // The system-only step is refused too, so the cache steps back to none.
      const responses =
        order[0] === cacheRefusal
          ? [cacheRefusal, cacheRefusal, strictRefusal]
          : [strictRefusal, cacheRefusal, cacheRefusal];
      const { calls, fetch } = recorder(...responses, () => Response.json(completion()));
      const model = ergoModel(chatProvider(), fetch);
      const result = await getOrCreateTrace(() =>
        model.getResponse(request({ tools: [strictTool("a", 2)] as any })),
      );
      expect(result.output.length).toBeGreaterThan(0);
      const last = calls.at(-1)!;
      expect(strictFlags(last)).toEqual([false]);
      expect(last.body.prompt_cache_options).toBeUndefined();
      expect(calls).toHaveLength(4);
    }
  });

  test("a refusal of the cache fields themselves steps back to none within the same request", async () => {
    const refusal = () =>
      Response.json(
        { error: { message: "prompt_cache_options is not supported", code: "validation_error" } },
        { status: 400 },
      );
    const { calls, fetch } = recorder(
      refusal,
      refusal,
      () => Response.json(completion()),
      () => Response.json(completion()),
    );
    const model = ergoModel(chatProvider(), fetch);
    const result = await getOrCreateTrace(() => model.getResponse(request()));
    expect(result.output.length).toBeGreaterThan(0);
    await getOrCreateTrace(() => model.getResponse(request({ input: "Again" })));
    expect(
      calls.map((call) => [
        call.body.messages.some(breakpoint),
        call.body.prompt_cache_options !== undefined,
      ]),
    ).toEqual([
      [true, true],
      [true, true],
      [false, false],
      [false, false],
    ]);
  });

  test("a caller's own cache fields are never removed", async () => {
    const refusal = () =>
      Response.json(
        { error: { message: "prompt_cache_options mode is invalid", code: "validation_error" } },
        { status: 400 },
      );
    const { calls, fetch } = recorder(refusal);
    const model = ergoModel(chatProvider(), fetch);
    const refused: any = await getOrCreateTrace(() =>
      model.getResponse(
        request({ modelSettings: { promptCacheOptions: { mode: "implicit" } } as any }),
      ),
    ).catch((error) => error);
    expect(refused.status).toBe(400);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.prompt_cache_options).toEqual({ mode: "implicit" });
    expect(calls[0]!.body.messages.some(breakpoint)).toBe(false);
  });

  test("a remembered step-back leaves a caller's own cache fields alone", async () => {
    const refusal = () =>
      Response.json(
        { error: { message: "prompt_cache_options is not supported", code: "validation_error" } },
        { status: 400 },
      );
    const { calls, fetch } = recorder(
      refusal,
      refusal,
      () => Response.json(completion()),
      () => Response.json(completion()),
    );
    const model = ergoModel(chatProvider(), fetch);
    await getOrCreateTrace(() => model.getResponse(request()));
    await getOrCreateTrace(() =>
      model.getResponse(
        request({ modelSettings: { promptCacheOptions: { mode: "implicit" } } as any }),
      ),
    );
    expect(calls[3]!.body.prompt_cache_options).toEqual({ mode: "implicit" });
  });

  test("an unrelated refusal is returned as is, in OpenAI's shape and without the account id", async () => {
    const { calls, fetch } = recorder(
      () =>
        new Response(
          JSON.stringify({
            message:
              "User: arn:aws:iam::123456789012:user/x is not authorized to perform: bedrock:InvokeModel",
          }),
          {
            status: 403,
            headers: {
              "content-type": "application/json",
              "x-amzn-errortype": "AccessDeniedException:http://internal.amazon.com/",
            },
          },
        ),
      () =>
        Response.json(
          { error: { message: "Operation not allowed", code: "validation_error" } },
          { status: 400 },
        ),
    );
    const model = ergoModel(chatProvider(), fetch);
    const denied: any = await getOrCreateTrace(() => model.getResponse(request())).catch(
      (error) => error,
    );
    expect(denied.status).toBe(403);
    expect(denied.message).toContain("AccessDeniedException: User: arn:aws:iam::<account>:user/x");
    expect(denied.message).not.toContain("123456789012");
    const refused: any = await getOrCreateTrace(() => model.getResponse(request())).catch(
      (error) => error,
    );
    expect(refused.status).toBe(400);
    expect(refused.message).toContain("Operation not allowed");
    expect(calls).toHaveLength(2);
  });

  test("a person's requests are signed with their attribution role session", async () => {
    const sts = () =>
      new Response(
        `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>AKIDUSER</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>2099-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      );
    const { calls, fetch } = recorder(sts, () => Response.json(completion()));
    const model = ergoModel(chatProvider("eu-west-1", true), fetch);
    await withBedrockCaller("user_ada", () => getOrCreateTrace(() => model.getResponse(request())));
    expect(new URLSearchParams(calls[0]!.body).get("RoleSessionName")).toBe("og-user_ada");
    expect(calls[1]!.headers.get("authorization")).toContain("Credential=AKIDUSER/");
  });

  test("a turn resolves Ergo to the signed Chat Completions client with its declared reasoning", async () => {
    const original = globalThis.fetch;
    const { calls, fetch } = recorder(() => Response.json(completion()));
    globalThis.fetch = fetch;
    try {
      // A region of its own keeps this client out of other tests' cache.
      const resolved = resolveTurnModel(settingsFor("ap-southeast-2"), "bedrock/" + ERGO)!;
      expect(resolved.provider.id).toBe("bedrock-chat");
      await getOrCreateTrace(() =>
        resolved.model.getResponse(request({ modelSettings: { reasoning: { effort: "none" } } })),
      );
    } finally {
      globalThis.fetch = original;
    }
    const [call] = calls;
    expect(call!.url).toBe(
      "https://bedrock-runtime.ap-southeast-2.amazonaws.com/openai/v1/chat/completions",
    );
    expect(call!.headers.get("authorization")).toContain("/ap-southeast-2/bedrock/aws4_request");
    // Ergo always reasons and refuses "none": the declared default is sent instead.
    expect(call!.body.reasoning_effort).toBe("medium");
    expect(call!.body.prompt_cache_options).toEqual({ mode: "explicit" });
  });

  test("a bedrock/ model never falls back to another provider when Bedrock is off", async () => {
    const original = globalThis.fetch;
    const { calls, fetch } = recorder();
    globalThis.fetch = fetch;
    try {
      const settings = testSettings({
        openaiAllowedModels: `gpt-5.5,bedrock/${ERGO}`,
      });
      expect(configuredModels(settings).some((model) => model.id === `bedrock/${ERGO}`)).toBe(
        false,
      );
      expect(resolveTurnModel(settings, `bedrock/${ERGO}`)).toBeNull();
      await expect(
        new MultiProviderModelProvider(settings).getModel(`bedrock/${ERGO}`),
      ).rejects.toThrow("Amazon Bedrock is not available");
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toHaveLength(0);
  });

  test("a bedrock/ default model is routed and guarded like a named one", async () => {
    const original = globalThis.fetch;
    const { calls, fetch } = recorder();
    globalThis.fetch = fetch;
    try {
      const off = testSettings({ openaiModel: `bedrock/${ERGO}` });
      await expect(new MultiProviderModelProvider(off).getModel()).rejects.toThrow(
        "Amazon Bedrock is not available",
      );
      // As docs/amazon-bedrock.md configures a Bedrock-only deployment.
      const on = testSettings({
        openaiModel: `bedrock/${ERGO}`,
        openaiAllowedModels: `bedrock/${ERGO}`,
        bedrockRegion: "ca-central-1",
      });
      const binding = new MultiProviderModelProvider(on).resolveBinding();
      expect(binding.provider.id).toBe("bedrock-chat");
      expect(binding.modelId).toBe(ERGO);
    } finally {
      globalThis.fetch = original;
    }
    expect(calls).toHaveLength(0);
  });
});

describe("model discovery", () => {
  test("lists active Ergo profiles on the scopes Bedrock offers it", async () => {
    const fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/foundation-models") return Response.json({ modelSummaries: [] });
      if (url.searchParams.get("type") === "APPLICATION")
        return Response.json({ inferenceProfileSummaries: [] });
      return Response.json({
        inferenceProfileSummaries: [
          { inferenceProfileId: "global.amazon.ergo-1.0", status: "ACTIVE" },
          { inferenceProfileId: "us.amazon.ergo-1.0", status: "ACTIVE" },
          // Not a scope Bedrock offers Ergo on, and an unreviewed model.
          { inferenceProfileId: "eu.amazon.ergo-1.0", status: "ACTIVE" },
          { inferenceProfileId: "global.amazon.nova-2-lite-v1:0", status: "ACTIVE" },
          { inferenceProfileId: "global.anthropic.claude-opus-5-5", status: "ACTIVE" },
        ],
      });
    }) as typeof globalThis.fetch;
    const found = await discoverBedrockModels({ bedrockRegion: "us-east-1" }, fetch);
    expect(found).toEqual([
      { upstreamModelId: "global.amazon.ergo-1.0" },
      { upstreamModelId: "us.amazon.ergo-1.0" },
      { upstreamModelId: "global.anthropic.claude-opus-5-5" },
    ]);
    setBedrockDiscoveredModels(found);
    expect(
      configuredModels(testSettings({ bedrockRegion: "us-east-1" }))
        .filter((model) => model.providerId === "bedrock-chat")
        .map((model) => model.id),
    ).toEqual(["bedrock/global.amazon.ergo-1.0", "bedrock/us.amazon.ergo-1.0"]);
  });
});
