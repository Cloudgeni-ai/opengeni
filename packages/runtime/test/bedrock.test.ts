import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { setTracingDisabled, type ModelRequest } from "@openai/agents";
import {
  bedrockClaudeBaseModelId,
  configuredProviders,
  setBedrockDiscoveredModels,
  type ResolvedModelProvider,
} from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import { AnthropicMessagesModel } from "../src/anthropic-messages";
import { buildProviderClient } from "../src/model-provider-client";
import { resolveTurnModel } from "../src/model-provider-routing";
import {
  bedrockApplicationProfileBaseId,
  bedrockSessionName,
  discoverBedrockModels,
  resetBedrockFallbacksForTests,
  setBedrockCredentialProviderForTests,
  withBedrockCaller,
} from "../src/bedrock";

setTracingDisabled(true);

const ROLE = "arn:aws:iam::123456789012:role/opengeni-bedrock-users";
function bedrockProvider(attribution = false): ResolvedModelProvider {
  const provider = configuredProviders(
    testSettings({
      bedrockRegion: "eu-west-1",
      bedrockModels: "eu.anthropic.claude-opus-5-5",
      ...(attribution ? { bedrockAttributionRoleArn: ROLE } : {}),
    }),
  ).find((candidate) => candidate.id === "bedrock");
  if (!provider) throw new Error("no Bedrock provider");
  return provider;
}

const request = (overrides: Partial<ModelRequest> = {}): ModelRequest => ({
  input: "Hello",
  systemInstructions: "Instructions",
  modelSettings: {},
  tools: [],
  handoffs: [],
  outputType: "text",
  tracing: false,
  ...overrides,
});

const message = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "Hi" }],
  stop_reason: "end_turn",
  usage: {
    input_tokens: 3,
    output_tokens: 2,
    cache_read_input_tokens: 10,
    cache_creation_input_tokens: 5,
  },
};

type Call = { url: string; headers: Headers; body: string | undefined };
function recorder(...responses: (() => Response)[]) {
  const calls: Call[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: init?.body as string | undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    return next();
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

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

let credentialCalls = 0;
beforeEach(() => {
  credentialCalls = 0;
  setBedrockCredentialProviderForTests(async () => {
    credentialCalls += 1;
    return { accessKeyId: "AKIDPOD", secretAccessKey: "pod-secret", sessionToken: "pod-token" };
  });
  resetBedrockFallbacksForTests();
});
afterEach(() => {
  setBedrockCredentialProviderForTests(undefined);
  setBedrockDiscoveredModels([]);
});

describe("Amazon Bedrock Messages transport", () => {
  test("signs native Messages requests with SigV4 and sends no Anthropic credential", async () => {
    const { calls, fetch } = recorder(() => json(message, 200, { "x-amzn-requestid": "aws-req" }));
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const result = await model.getResponse(request());
    expect(result.responseId).toBe("msg_1");
    const [call] = calls;
    expect(call!.url).toBe("https://bedrock-runtime.eu-west-1.amazonaws.com/anthropic/v1/messages");
    expect(call!.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDPOD\/\d{8}\/eu-west-1\/bedrock\/aws4_request, SignedHeaders=[^,]*anthropic-version[^,]*, Signature=[0-9a-f]{64}$/u,
    );
    expect(call!.headers.get("x-amz-security-token")).toBe("pod-token");
    expect(
      call!.headers.get("x-amz-content-sha256") ?? call!.headers.get("x-amz-date"),
    ).toBeTruthy();
    expect(call!.headers.has("x-api-key")).toBe(false);
    const body = JSON.parse(call!.body!);
    expect(body.model).toBe("eu.anthropic.claude-opus-5-5");
    // The Opus 5.5 profile still applies through the Bedrock id: adaptive thinking and 128k output.
    expect(body.max_tokens).toBe(128_000);
  });

  test("streams Anthropic SSE through the signed transport and keeps Bedrock's request id", async () => {
    const frames = [
      { type: "message_start", message: { ...message, content: [], stop_reason: null } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    const { fetch } = recorder(
      () =>
        new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream", "x-amzn-requestid": "aws-stream" },
        }),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "global.anthropic.claude-opus-5-5",
      fetch,
    );
    const events: any[] = [];
    for await (const event of model.getStreamedResponse(request())) events.push(event);
    expect(
      events.some((event) => event.type === "output_text_delta" && event.delta === "Hello"),
    ).toBe(true);
    const done = events.find((event) => event.type === "response_done");
    expect(done.response.usage.outputTokens).toBe(4);
  });

  test("AWS errors keep their status, type and request id", async () => {
    const { fetch } = recorder(() =>
      json({ message: "Too many requests, please wait before trying again." }, 429, {
        "x-amzn-errortype":
          "ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/",
        "x-amzn-requestid": "aws-throttle",
      }),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const error: any = await model.getResponse(request()).catch((caught) => caught);
    expect(error.status).toBe(429);
    expect(error.request_id).toBe("aws-throttle");
    expect(error.errorType).toBe("rate_limit_error");
    expect(error.detail).toContain("ThrottlingException: Too many requests");
  });

  test("a refused beta is retried once without it and left out on that route afterwards", async () => {
    const { calls, fetch } = recorder(
      () =>
        json({ message: "invalid beta flag" }, 400, { "x-amzn-errortype": "ValidationException" }),
      () => json(message),
      () => json(message),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const thinking = request({ modelSettings: { reasoning: { effort: "medium" } } });
    await model.getResponse(thinking);
    expect(calls[0]!.headers.get("anthropic-beta")).toContain("context-1m-2025-08-07");
    expect(JSON.parse(calls[0]!.body!).thinking.block_binding).toBeDefined();
    expect(calls[1]!.headers.has("anthropic-beta")).toBe(false);
    expect(JSON.parse(calls[1]!.body!).thinking.block_binding).toBeUndefined();
    expect(JSON.parse(calls[1]!.body!).thinking.type).toBe("adaptive");
    await model.getResponse(thinking);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.headers.has("anthropic-beta")).toBe(false);
  });

  test("only the beta flag Bedrock names is dropped, and only for that model", async () => {
    const { calls, fetch } = recorder(
      () =>
        json({ message: "Unsupported beta: context-1m-2025-08-07" }, 400, {
          "x-amzn-errortype": "ValidationException",
        }),
      () => json(message),
      () => json(message),
    );
    const provider = bedrockProvider();
    const opus = new AnthropicMessagesModel(provider, "eu.anthropic.claude-opus-5-5", fetch);
    await opus.getResponse(request());
    const sent = calls[0]!.headers.get("anthropic-beta")!.split(",");
    expect(sent).toContain("context-1m-2025-08-07");
    const retried = calls[1]!.headers.get("anthropic-beta")?.split(",") ?? [];
    expect(retried).toEqual(sent.filter((flag) => flag !== "context-1m-2025-08-07"));
    const sonnet = new AnthropicMessagesModel(
      provider,
      "global.anthropic.claude-sonnet-5-5",
      fetch,
    );
    await sonnet.getResponse(request());
    // Another model keeps the flag.
    expect(calls[2]!.headers.get("anthropic-beta")).toContain("context-1m-2025-08-07");
    expect(calls).toHaveLength(3);
  });

  test("a refused forced tool choice is reported, not silently relaxed", async () => {
    const { calls, fetch } = recorder(() =>
      json({ message: "tool_choice type 'any' is not supported for this model" }, 400, {
        "x-amzn-errortype": "ValidationException",
      }),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const error: any = await model
      .getResponse(
        request({
          modelSettings: { toolChoice: "required" },
          tools: [
            {
              type: "function",
              name: "lookup",
              description: "Look up",
              parameters: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: false,
              },
              strict: true,
            },
          ],
        }),
      )
      .catch((caught) => caught);
    expect(error.status).toBe(400);
    expect(JSON.parse(calls[0]!.body!).tool_choice.type).toBe("any");
    expect(calls).toHaveLength(1);
  });

  test("AWS account ids are kept out of error messages", async () => {
    const { fetch } = recorder(() =>
      json(
        {
          message:
            "The provided model identifier arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/x is invalid.",
        },
        400,
        { "x-amzn-errortype": "ValidationException" },
      ),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const error: any = await model.getResponse(request()).catch((caught) => caught);
    expect(error.detail).toContain(
      "arn:aws:bedrock:eu-west-1:<account>:application-inference-profile/x",
    );
    expect(error.detail).not.toContain("123456789012");
  });

  test("an oversized error body is read only up to its limit and keeps the status", async () => {
    const large = largeErrorBody('{"message":"Refused for 123456789012 ', 400);
    const { calls, fetch } = recorder(large.response);
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const error: any = await model.getResponse(request()).catch((caught) => caught);
    expect(error.status).toBe(400);
    expect(String(error.message)).not.toContain("123456789012");
    expect(calls).toHaveLength(1);
    expect(large.seen.cancelled).toBe(true);
    expect(large.seen.bytes).toBeLessThan(128 * 1024);
  });

  test("an oversized model-list error is read only up to its limit", async () => {
    const large = largeErrorBody("", 503);
    const fetch = (async () => large.response()) as unknown as typeof globalThis.fetch;
    const error: any = await discoverBedrockModels({ bedrockRegion: "eu-west-1" }, fetch).catch(
      (caught) => caught,
    );
    expect(error.message).toContain("HTTP 503");
    expect(large.seen.cancelled).toBe(true);
    expect(large.seen.bytes).toBeLessThan(128 * 1024);
  });

  test("an oversized error is returned although cancelling its body never settles", async () => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array(128 * 1024)),
      cancel: () => new Promise<void>(() => {}),
    });
    const fetch = (async () =>
      new Response(body, { status: 503 })) as unknown as typeof globalThis.fetch;
    const error: any = await discoverBedrockModels({ bedrockRegion: "eu-west-1" }, fetch).catch(
      (caught) => caught,
    );
    expect(error.message).toContain("HTTP 503");
  });

  test("other refusals are not retried", async () => {
    const { calls, fetch } = recorder(() =>
      json({ message: "Operation not allowed" }, 400, {
        "x-amzn-errortype": "ValidationException",
      }),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const error: any = await model.getResponse(request()).catch((caught) => caught);
    expect(error.status).toBe(400);
    expect(error.detail).toBe("invalid_request_error: ValidationException: Operation not allowed");
    expect(calls).toHaveLength(1);
  });

  test("refused models and rejected AWS credentials name Amazon Bedrock, not a Claude account", async () => {
    // Bedrock's Messages route answers in Anthropic's shape (measured live).
    const { fetch } = recorder(
      () =>
        json(
          {
            type: "error",
            error: {
              type: "permission_error",
              message: "anthropic.claude-sonnet-5-5 is not available for this account.",
            },
          },
          403,
        ),
      () =>
        json(
          {
            type: "error",
            error: {
              type: "authentication_error",
              message: "The security token included in the request is invalid",
            },
          },
          401,
        ),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const denied: any = await model.getResponse(request()).catch((caught) => caught);
    expect(denied.code).toBe("anthropic_permission_denied");
    expect(denied.message).toStartWith("Amazon Bedrock denied this request (HTTP 403).");
    const unauthenticated: any = await model.getResponse(request()).catch((caught) => caught);
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.message).toStartWith(
      "Amazon Bedrock rejected the deployment's AWS credentials",
    );
    for (const error of [denied, unauthenticated]) {
      expect(error.message).not.toContain("Claude");
      expect(error.message).not.toContain("not available for this account");
    }
  });

  test("an expired AWS token reported as 403 gets the credentials wording", async () => {
    const { fetch } = recorder(() =>
      json({ message: "The security token included in the request is expired" }, 403, {
        "x-amzn-errortype": "ExpiredTokenException:http://internal.amazon.com/coral/",
      }),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-sonnet-4-6",
      fetch,
    );
    const expired: any = await model.getResponse(request()).catch((caught) => caught);
    expect(expired.code).toBe("anthropic_permission_denied");
    expect(expired.message).toStartWith("Amazon Bedrock rejected the deployment's AWS credentials");
    expect(expired.message).not.toContain("expired");
  });

  test("missing AWS credentials fail the request with a Bedrock error and send nothing", async () => {
    const missing = new Error(
      "Could not load credentials from any providers (arn:aws:iam::123456789012:role/x)",
    );
    missing.name = "CredentialsProviderError";
    setBedrockCredentialProviderForTests(async () => {
      throw missing;
    });
    const { calls, fetch } = recorder();
    const model = new AnthropicMessagesModel(
      bedrockProvider(),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const error: any = await model.getResponse(request()).catch((caught) => caught);
    expect(error.message).toBe(
      "Amazon Bedrock could not get AWS credentials for this deployment (CredentialsProviderError). Check the IAM role or AWS credentials Opengeni runs with (docs/amazon-bedrock.md).",
    );
    expect(error.cause).toBe(missing);
    expect(calls).toHaveLength(0);
  });

  test("a Bedrock-only deployment resolves its models for a turn without any OpenAI key", () => {
    const openaiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const settings = testSettings({
        openaiApiKey: undefined,
        bedrockRegion: "eu-west-1",
        bedrockModels: "eu.anthropic.claude-sonnet-5-5",
        openaiModel: "bedrock/eu.anthropic.claude-sonnet-5-5",
      });
      const resolved = resolveTurnModel(settings, "bedrock/eu.anthropic.claude-sonnet-5-5")!;
      expect(resolved.provider.id).toBe("bedrock");
      expect(resolved.model).toBeInstanceOf(AnthropicMessagesModel);
    } finally {
      if (openaiKey !== undefined) process.env.OPENAI_API_KEY = openaiKey;
    }
  });

  test("the Bedrock provider's SDK client never sends its placeholder credential", async () => {
    // Its own endpoint, so no client cached by another test is reused.
    const settings = testSettings({
      bedrockRegion: "eu-west-1",
      bedrockModels: "eu.anthropic.claude-opus-5-5",
      bedrockEndpointUrl:
        "https://vpce-placeholder-test.bedrock-runtime.eu-west-1.vpce.amazonaws.com",
    });
    const provider = configuredProviders(settings).find((candidate) => candidate.id === "bedrock")!;
    const sent: Headers[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(input instanceof Request ? input.headers : init?.headers));
      return json({ object: "list", data: [] });
    }) as typeof globalThis.fetch;
    try {
      await buildProviderClient(provider, settings).models.list();
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]!.has("authorization")).toBe(false);
    expect([...sent[0]!.values()].some((value) => value.includes("opengeni-amazon-bedrock"))).toBe(
      false,
    );
  });
});

describe("per-user cost attribution", () => {
  const sts =
    (key: string, expiresInMs = 3_600_000) =>
    () =>
      new Response(
        `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>${key}</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t-${key}</SessionToken><Expiration>${new Date(Date.now() + expiresInMs).toISOString()}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
        { headers: { "content-type": "text/xml" } },
      );

  test("each person's requests sign with their own role session, cached until near expiry", async () => {
    const { calls, fetch } = recorder(
      sts("AKIDALICE"),
      () => json(message),
      () => json(message),
      () => json(message),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(true),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    await withBedrockCaller("user_alice", () => model.getResponse(request()));
    await withBedrockCaller("user_alice", () => model.getResponse(request()));
    await model.getResponse(request());
    expect(calls.map((call) => new URL(call.url).hostname)).toEqual([
      "sts.eu-west-1.amazonaws.com",
      "bedrock-runtime.eu-west-1.amazonaws.com",
      "bedrock-runtime.eu-west-1.amazonaws.com",
      "bedrock-runtime.eu-west-1.amazonaws.com",
    ]);
    const assume = new URLSearchParams(calls[0]!.body!);
    expect(assume.get("Action")).toBe("AssumeRole");
    expect(assume.get("RoleArn")).toBe(ROLE);
    expect(assume.get("RoleSessionName")).toBe("og-user_alice");
    expect(calls[0]!.headers.get("authorization")).toContain("Credential=AKIDPOD/");
    expect(calls[1]!.headers.get("authorization")).toContain("Credential=AKIDALICE/");
    expect(calls[2]!.headers.get("authorization")).toContain("Credential=AKIDALICE/");
    // Work started by no one (background calls) uses the deployment identity.
    expect(calls[3]!.headers.get("authorization")).toContain("Credential=AKIDPOD/");
  });

  test("a session about to expire is renewed", async () => {
    const { calls, fetch } = recorder(
      sts("AKIDOLD", 60_000),
      () => json(message),
      sts("AKIDNEW"),
      () => json(message),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(true),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    await withBedrockCaller("user_bob", () => model.getResponse(request()));
    await withBedrockCaller("user_bob", () => model.getResponse(request()));
    expect(calls[3]!.headers.get("authorization")).toContain("Credential=AKIDNEW/");
  });

  test("a refused AssumeRole fails the request with the role and STS code, not a fallback", async () => {
    const { calls, fetch } = recorder(
      () =>
        new Response(
          "<ErrorResponse><Error><Code>AccessDenied</Code><Message>not authorized</Message></Error></ErrorResponse>",
          { status: 403 },
        ),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(true),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const error: any = await withBedrockCaller("user_carol", () =>
      model.getResponse(request()),
    ).catch((caught) => caught);
    expect(error.message).toContain("role/opengeni-bedrock-users");
    expect(error.message).not.toContain("123456789012");
    expect(error.message).toContain("AccessDenied");
    expect(calls).toHaveLength(1);
  });

  test("a failed renewal keeps the session that still works, then tries again", async () => {
    const { calls, fetch } = recorder(
      sts("AKIDSTILLVALID", 4 * 60_000),
      () => json(message),
      () => {
        throw new TypeError("fetch failed");
      },
      () => json(message),
      () => json(message),
      sts("AKIDRENEWED"),
      () => json(message),
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(true),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const ask = () => withBedrockCaller("user_erin", () => model.getResponse(request()));
    const signer = () => calls.at(-1)!.headers.get("authorization");
    const start = Date.now();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await ask();
      await ask();
      expect(signer()).toContain("Credential=AKIDSTILLVALID/");
      // Requests right after the failure don't each wait for STS again.
      await ask();
      expect(calls).toHaveLength(5);
      expect(signer()).toContain("Credential=AKIDSTILLVALID/");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).toContain("could not reach STS");
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/\d{12}/u);
      setSystemTime(start + 30_000);
      await ask();
      expect(calls).toHaveLength(7);
      expect(signer()).toContain("Credential=AKIDRENEWED/");
    } finally {
      warn.mockRestore();
      setSystemTime();
    }
  });

  test("a failed renewal of an expired session fails the request", async () => {
    const { calls, fetch } = recorder(
      sts("AKIDEXPIRED", 60_000),
      () => json(message),
      () => {
        throw new TypeError("fetch failed");
      },
      () => {
        throw new TypeError("fetch failed");
      },
    );
    const model = new AnthropicMessagesModel(
      bedrockProvider(true),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const ask = () => withBedrockCaller("user_frank", () => model.getResponse(request()));
    const start = Date.now();
    try {
      await ask();
      setSystemTime(start + 61_000);
      const error: any = await ask().catch((caught) => caught);
      expect(error.message).toContain("could not reach STS");
      expect(calls.every((call, index) => index === 1 || call.url.includes("//sts."))).toBe(true);
    } finally {
      setSystemTime();
    }
  });

  test("an unreachable STS fails the request with a clear error", async () => {
    const fetch = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof globalThis.fetch;
    const model = new AnthropicMessagesModel(
      bedrockProvider(true),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    const error: any = await withBedrockCaller("user_dan", () =>
      model.getResponse(request()),
    ).catch((caught) => caught);
    expect(error.message).toContain("could not reach STS");
    expect(error.message).toContain("TimeoutError");
  });

  test("concurrent people keep their own sessions, and no-subject work inside one uses the deployment", async () => {
    const calls: Call[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: new Headers(init?.headers), body: init?.body as string });
      if (url.includes("sts.")) {
        const name = new URLSearchParams(init!.body as string).get("RoleSessionName")!;
        await new Promise((resolve) => setTimeout(resolve, name.endsWith("a") ? 20 : 1));
        return sts(`AKID${name.slice(-1).toUpperCase()}`)();
      }
      return json(message);
    }) as typeof globalThis.fetch;
    const model = new AnthropicMessagesModel(
      bedrockProvider(true),
      "eu.anthropic.claude-opus-5-5",
      fetch,
    );
    await Promise.all([
      withBedrockCaller("user-a", () => model.getResponse(request({ input: "from a" }))),
      withBedrockCaller("user-b", () => model.getResponse(request({ input: "from b" }))),
    ]);
    await withBedrockCaller("user-a", () =>
      withBedrockCaller(null, () => model.getResponse(request({ input: "from no one" }))),
    );
    const signedWith = (input: string) => {
      const call = calls.find(
        (candidate) => candidate.url.includes("bedrock-runtime") && candidate.body!.includes(input),
      )!;
      return /Credential=(\w+)\//u.exec(call.headers.get("authorization")!)![1];
    };
    expect(signedWith("from a")).toBe("AKIDA");
    expect(signedWith("from b")).toBe("AKIDB");
    expect(signedWith("from no one")).toBe("AKIDPOD");
  });

  test("session names use the stable user id and never an email address", () => {
    expect(bedrockSessionName("user_2abcDEF")).toBe("og-user_2abcDEF");
    expect(bedrockSessionName("3f1c2e4a-1234-4abc-9def-0123456789ab")).toBe(
      "og-3f1c2e4a-1234-4abc-9def-0123456789ab",
    );
    expect(bedrockSessionName("user:3f1c2e4a-1234-4abc-9def-0123456789ab")).toMatch(
      /^og-user-3f1c2e4a-1234-4abc-9def-0123456789ab-[0-9a-f]{8}$/u,
    );
    // Ids that differ only in replaced characters keep distinct names.
    expect(bedrockSessionName("user:x")).not.toBe(bedrockSessionName("user/x"));
    expect(bedrockSessionName("user:x")).not.toBe(bedrockSessionName("user-x"));
    for (const id of ["harry@example.com", "x".repeat(80)]) {
      const name = bedrockSessionName(id);
      expect(name).toMatch(/^og-[0-9a-f]{40}$/u);
      expect(name.length).toBeLessThanOrEqual(64);
    }
  });
});

describe("model discovery", () => {
  test("lists active Claude profiles, on-demand models and application profiles with their base", async () => {
    const pages: Record<string, unknown> = {
      SYSTEM_DEFINED: {
        inferenceProfileSummaries: [
          { inferenceProfileId: "eu.anthropic.claude-opus-5-5", status: "ACTIVE" },
          { inferenceProfileId: "global.anthropic.claude-opus-5-5", status: "ACTIVE" },
          { inferenceProfileId: "eu.amazon.nova-pro-v1:0", status: "ACTIVE" },
          { inferenceProfileId: "eu.anthropic.claude-3-haiku-20240307-v1:0", status: "ACTIVE" },
        ],
      },
      APPLICATION: {
        inferenceProfileSummaries: [
          {
            inferenceProfileArn:
              "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/team-a",
            inferenceProfileName: "team-a",
            status: "ACTIVE",
            models: [
              { modelArn: "arn:aws:bedrock:eu-west-1::foundation-model/anthropic.claude-opus-5-5" },
              {
                modelArn:
                  "arn:aws:bedrock:eu-central-1::foundation-model/anthropic.claude-opus-5-5",
              },
            ],
          },
        ],
      },
    };
    const seen: string[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push(url.pathname + url.search);
      expect(new Headers(init?.headers).get("authorization")).toContain("/eu-west-1/bedrock/");
      if (url.pathname === "/foundation-models")
        return json({
          modelSummaries: [
            {
              modelId: "anthropic.claude-haiku-4-5-20251001-v1:0",
              modelLifecycle: { status: "ACTIVE" },
            },
          ],
        });
      return json(pages[url.searchParams.get("type")!]);
    }) as typeof globalThis.fetch;
    const found = await discoverBedrockModels({ bedrockRegion: "eu-west-1" }, fetch);
    expect(found).toEqual([
      { upstreamModelId: "eu.anthropic.claude-opus-5-5" },
      { upstreamModelId: "global.anthropic.claude-opus-5-5" },
      { upstreamModelId: "anthropic.claude-haiku-4-5-20251001-v1:0" },
      {
        upstreamModelId:
          "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/team-a",
        baseUpstreamModelId: "eu.anthropic.claude-opus-5-5",
        name: "team-a",
      },
    ]);
    expect(seen[0]).toContain("type=SYSTEM_DEFINED");
    setBedrockDiscoveredModels(found);
    expect(
      bedrockClaudeBaseModelId(
        "arn:aws:bedrock:eu-west-1:123456789012:application-inference-profile/team-a",
      ),
    ).toBe("claude-opus-5-5");
  });

  test("application profiles map to the system profile they copy", () => {
    const arn = (region: string) =>
      `arn:aws:bedrock:${region}::foundation-model/anthropic.claude-opus-5-5`;
    expect(bedrockApplicationProfileBaseId([arn("eu-west-1")], "eu-west-1")).toBe(
      "anthropic.claude-opus-5-5",
    );
    expect(bedrockApplicationProfileBaseId([arn(""), arn("eu-west-1")], "eu-west-1")).toBe(
      "global.anthropic.claude-opus-5-5",
    );
    expect(bedrockApplicationProfileBaseId([arn("us-east-1"), arn("us-west-2")], "us-east-1")).toBe(
      "us.anthropic.claude-opus-5-5",
    );
    expect(
      bedrockApplicationProfileBaseId(
        [arn("ap-northeast-1"), arn("ap-northeast-3")],
        "ap-northeast-1",
      ),
    ).toBe("jp.anthropic.claude-opus-5-5");
    expect(
      bedrockApplicationProfileBaseId(
        [arn("ap-northeast-1"), arn("ap-southeast-2"), arn("ap-south-1")],
        "ap-northeast-1",
      ),
    ).toBe("apac.anthropic.claude-opus-5-5");
    expect(
      bedrockApplicationProfileBaseId(
        [arn("ap-southeast-2"), arn("ap-southeast-4")],
        "ap-southeast-2",
      ),
    ).toBe("au.anthropic.claude-opus-5-5");
    // Regions in several geographies, without a global model ARN, are unknown.
    expect(
      bedrockApplicationProfileBaseId([arn("us-east-1"), arn("eu-west-1")], "us-east-1"),
    ).toBeUndefined();
  });
});
