import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Agent, Runner, tool } from "@openai/agents";
import { z } from "zod";
import { gunzipSync } from "node:zlib";
import {
  antigravityQuotaResetAt,
  antigravitySubscriptionRequestStorage,
  antigravityWire,
  isAntigravitySubscriptionTransportError,
  type AntigravitySubscriptionRequestContext,
  type WireRequest,
} from "@opengeni/antigravity-subscription";
import {
  getSettings,
  resolveModelProviderForTurn,
  withAntigravitySubscriptionCatalogProvider,
} from "@opengeni/config";
import { MultiProviderModelProvider } from "../src/model-provider-routing";

const model = "gemini-fixture";
const product = `antigravity/${model}`;
const base = getSettings({ OPENGENI_ENV: "test" });
const settings = withAntigravitySubscriptionCatalogProvider(
  {
    ...base,
    antigravitySubscriptionEnabled: true,
    antigravitySubscriptionModels: [model, "gemini-not-connected"],
    antigravityClientVersion: "1.2.3",
    antigravityClientBuild: "1000000001",
  },
  [model],
);
const original = antigravityWire.request;
afterEach(() => {
  antigravityWire.request = original;
});

const generateUrl =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse";
const discovery = (url: string) =>
  url.includes("loadCodeAssist")
    ? { currentTier: { id: "free-tier" }, cloudaicompanionProject: "fixture-project" }
    : url.includes("fetchAvailableModels")
      ? { models: { [model]: { model: "MODEL_PLACEHOLDER_M1", maxOutputTokens: 4096 } } }
      : url.includes("userinfo")
        ? { id: "1", picture: "https://lh3.googleusercontent.com/a/fixture" }
        : {};

function harness(reply: (count: number) => Response) {
  const requests: {
    url: string;
    headers: Headers;
    headerNames: string[];
    raw: Uint8Array;
    body: Record<string, any>;
  }[] = [];
  const preamble: WireRequest[] = [];
  const events: string[] = [];
  const usage: unknown[] = [];
  const context: AntigravitySubscriptionRequestContext = {
    sessionId: "fixture-session",
    turnId: "fixture-turn",
    getToken: async () => ({ projectId: "fixture-project", accessToken: "fixture" }),
    refresh: async () => {
      events.push("refresh");
      return { projectId: "fixture-project", accessToken: "new-fixture" };
    },
    beforeProviderDispatch: ({ transportAttempt }) => {
      events.push(`admit:${transportAttempt}`);
    },
    onProviderRequestSettled: ({ transportAttempt, outcome }) => {
      events.push(`${outcome}:${transportAttempt}`);
    },
    onFinalContextUsage: (counters) => {
      usage.push(counters);
    },
  };
  antigravityWire.request = async (request) => {
    if (request.url !== generateUrl) {
      preamble.push(request);
      return Response.json(discovery(request.url));
    }
    events.push("send");
    const raw = request.body!;
    requests.push({
      url: request.url,
      headers: new Headers(request.headers),
      headerNames: Object.keys(request.headers),
      raw,
      body: JSON.parse(new TextDecoder().decode(gunzipSync(raw))),
    });
    return reply(requests.length);
  };
  const binding = new MultiProviderModelProvider(settings).resolveBinding(product);
  const call = () =>
    binding.client.chat.completions.create({
      model,
      messages: [{ role: "user", content: "hello" }],
    });
  return {
    context,
    requests,
    preamble,
    events,
    usage,
    binding,
    call: () => antigravitySubscriptionRequestStorage.run(context, async () => await call()),
  };
}

function answer(parts: unknown[], finishReason = "STOP") {
  return {
    response: {
      candidates: [{ index: 0, content: { role: "model", parts }, finishReason }],
      usageMetadata: {
        promptTokenCount: 30,
        cachedContentTokenCount: 20,
        candidatesTokenCount: 3,
        thoughtsTokenCount: 5,
        totalTokenCount: 38,
      },
    },
  };
}
function sse(...data: unknown[]) {
  const bytes = new TextEncoder().encode(
    data.map((value) => `data: ${JSON.stringify(value)}\r\n\r\n`).join(""),
  );
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

describe("Antigravity subscription transport", () => {
  for (const stream of [true, false] as const)
    test(`real SDK tool loop, stream=${stream}`, async () => {
      let executions = 0;
      const lookup = tool({
        name: "lookup",
        description: "Look up a number",
        parameters: z.object({ value: z.number() }),
        execute: async ({ value }) => {
          executions++;
          return String(value + 1);
        },
      });
      const h = harness((count) => {
        const value = answer(
          count === 1
            ? [
                { thought: true, text: "never visible" },
                {
                  functionCall: { name: "lookup", args: { value: 4 } },
                  thoughtSignature: "opaque",
                },
              ]
            : [{ text: "Five Å" }],
        );
        return sse(value);
      });
      const result = await antigravitySubscriptionRequestStorage.run(h.context, async () => {
        const agent = new Agent({
          name: "fixture",
          model: h.binding.model,
          instructions: "Use the tool.",
          tools: [lookup],
        });
        const runner = new Runner({ tracingDisabled: true });
        if (!stream) return (await runner.run(agent, "Compute it")).finalOutput;
        const run = await runner.run(agent, "Compute it", { stream: true });
        for await (const _event of run) {
          /* drain SDK */
        }
        await run.completed;
        return run.finalOutput;
      });
      expect(result).toBe("Five Å");
      expect(executions).toBe(1);
      expect(h.events).toEqual([
        "admit:1",
        "send",
        "response_received:1",
        "admit:1",
        "send",
        "response_received:1",
      ]);
      expect(h.requests).toHaveLength(2);
      // The CLI's calls before a turn are made once, not again for the tool loop.
      expect(h.preamble.filter((request) => request.url.endsWith("loadCodeAssist"))).toHaveLength(
        3,
      );
      expect(h.preamble.at(-1)!.url).toMatch(/loadCodeAssist$/u);
      const [first, second] = h.requests;
      expect(first!.url).toBe(generateUrl);
      expect(first!.headerNames).toEqual([
        "user-agent",
        "authorization",
        "content-encoding",
        "content-type",
        "x-aicode-account-track",
      ]);
      expect(first!.headers.get("user-agent")).toMatch(
        /^antigravity\/cli\/1\.2\.3 \(aidev_client; os_type=\w+; arch=\w+; cl=1000000001; auth_method=consumer\)$/u,
      );
      expect(first!.headers.get("x-aicode-account-track")).toBe("consumer");
      expect(first!.headers.get("content-encoding")).toBe("gzip");
      // Gzip as Go writes it: no timestamp, unknown OS.
      expect([...first!.raw.subarray(0, 10)]).toEqual([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
      expect(Object.keys(first!.body)).toEqual([
        "project",
        "requestId",
        "request",
        "model",
        "userAgent",
        "requestType",
      ]);
      expect(first!.body).toMatchObject({
        model,
        project: "fixture-project",
        userAgent: "antigravity",
        requestType: "agent",
      });
      expect(first!.body.requestId).toMatch(/^agent\/[0-9a-f-]{36}\/\d{13}\/[0-9a-f-]{36}\/1$/u);
      expect(second!.body.requestId.split("/").slice(0, 2)).toEqual(
        first!.body.requestId.split("/").slice(0, 2),
      );
      expect(second!.body.requestId.split("/")[3]).toBe(first!.body.requestId.split("/")[3]);
      expect(second!.body.requestId.endsWith("/3")).toBe(true);
      expect(Object.keys(first!.body.request)).toEqual([
        "contents",
        "systemInstruction",
        "tools",
        "labels",
        "generationConfig",
        "sessionId",
      ]);
      expect(first!.body.request.systemInstruction).toEqual({
        role: "user",
        parts: [{ text: "Use the tool." }],
      });
      expect(first!.body.request.generationConfig).toEqual({
        maxOutputTokens: 4096,
        thinkingConfig: { includeThoughts: true },
      });
      expect(first!.body.request.sessionId).toMatch(/^-?\d{1,19}$/u);
      expect(first!.body.request.sessionId).toBe(second!.body.request.sessionId);
      expect(first!.body.request.labels).toMatchObject({
        last_step_index: "0",
        model_enum: "MODEL_PLACEHOLDER_M1",
        trajectory_source: "CORTEX_TRAJECTORY_SOURCE_CLI",
        used_claude: "false",
      });
      expect(Object.keys(first!.body.request.labels)).toEqual(
        Object.keys(first!.body.request.labels).sort(),
      );
      expect(second!.body.request.labels.last_step_index).toBe("2");
      const declaration = first!.body.request.tools[0].functionDeclarations[0];
      expect(declaration.name).toBe("lookup");
      expect(declaration).toHaveProperty("parameters");
      expect(declaration).not.toHaveProperty("parametersJsonSchema");
      expect(first!.body.request).not.toHaveProperty("toolConfig");
      expect(first!.headers.get("authorization")).toBe("Bearer fixture");
      expect(first!.headers.has("openai-organization")).toBe(false);
      expect(first!.body).not.toHaveProperty("enabled_credit_types");
      expect(second!.body.request.systemInstruction).toEqual(first!.body.request.systemInstruction);
      expect(second!.body.request.contents[0]).toEqual(first!.body.request.contents[0]);
      const call = second!.body.request.contents[1].parts[0];
      expect(call).toMatchObject({
        functionCall: { name: "lookup", args: { value: 4 } },
        thoughtSignature: "opaque",
      });
      expect(second!.body.request.contents[2].role).toBe("model");
      expect(second!.body.request.contents[2].parts[0].functionResponse).toEqual({
        name: "lookup",
        id: call.functionCall.id,
        response: { output: "5" },
      });
      expect(JSON.stringify(second!.body)).not.toContain("never visible");
      expect(h.usage).toEqual(Array(2).fill({ inputTokens: 30, outputTokens: 8, totalTokens: 38 }));
    });

  for (const stream of [true, false] as const)
    test(`a model text turn replays its thought signature on the next request, stream=${stream}`, async () => {
      const h = harness((count) =>
        count === 1
          ? sse(
              answer([{ text: "Hello" }], ""),
              answer([{ thoughtSignature: "text-signature", text: "" }], "STOP"),
              { response: {} },
            )
          : sse(answer([{ text: "Again" }])),
      );
      const result = await antigravitySubscriptionRequestStorage.run(h.context, async () => {
        const agent = new Agent({
          name: "fixture",
          model: h.binding.model,
          instructions: "Reply.",
        });
        const runner = new Runner({ tracingDisabled: true });
        const run = async (input: Parameters<typeof runner.run>[1]) => {
          if (!stream) return await runner.run(agent, input);
          const streamed = await runner.run(agent, input, { stream: true });
          for await (const _event of streamed) {
            /* drain SDK */
          }
          await streamed.completed;
          return streamed;
        };
        const first = await run("Hi");
        return await run([...first.history, { role: "user", content: "More" }]);
      });
      expect(result.finalOutput).toBe("Again");
      const replay = h.requests[1]!.body.request.contents;
      expect(replay.map((content: { role: string }) => content.role)).toEqual([
        "user",
        "model",
        "user",
      ]);
      expect(replay[1].parts).toEqual([{ text: "Hello", thoughtSignature: "text-signature" }]);
      // A new user turn is an inbound edge of the CLI's step graph.
      expect(h.requests[1]!.body.request.labels.inbound_edges).toBe("2=");
      expect(h.requests[1]!.body.request.labels).toHaveProperty("last_execution_id");
      expect(h.requests[0]!.body.request.labels).not.toHaveProperty("inbound_edges");
    });

  test("a title request is its own conversation and makes none of the turn's CLI calls", async () => {
    const h = harness(() => sse(answer([{ text: "Title" }])));
    await antigravitySubscriptionRequestStorage.run(h.context, async () => await h.call());
    const mainIds = h.requests[0]!.body.requestId.split("/");
    const preambleCount = h.preamble.length;
    expect(preambleCount).toBeGreaterThan(8);
    const title = { ...h.context, conversation: "title" as const };
    await antigravitySubscriptionRequestStorage.run(
      title,
      async () =>
        await h.binding.client.chat.completions.create({
          model,
          messages: [{ role: "user", content: "hello" }],
        }),
    );
    expect(h.preamble).toHaveLength(preambleCount);
    const titleIds = h.requests[1]!.body.requestId.split("/");
    expect(titleIds[1]).not.toBe(mainIds[1]);
    expect(h.requests[1]!.body.request.sessionId).not.toBe(h.requests[0]!.body.request.sessionId);
  });

  test("the CLI's once-a-minute configuration read is owed to a turn that waited", async () => {
    const h = harness(() => sse(answer([{ text: "ok" }])));
    const reads = () => h.preamble.filter((request) => request.url.endsWith("v1alpha:fetchConfig"));
    await h.call();
    expect(reads()).toHaveLength(2);
    // Within a minute nothing is owed, and a title adds nothing of its own.
    await h.call();
    expect(reads()).toHaveLength(2);
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now + 150_000);
    try {
      await h.call();
    } finally {
      clock.mockRestore();
    }
    expect(reads()).toHaveLength(4);
    expect(reads().every((request) => request.method === "GET" && !request.body)).toBe(true);
  });

  test("only an explicit 401 permits one new dispatch with the same payload", async () => {
    const h = harness((n) =>
      n === 1 ? new Response(null, { status: 401 }) : sse(answer([{ text: "yes" }])),
    );
    expect((await h.call()).usage?.prompt_tokens_details?.cached_tokens).toBe(20);
    expect(h.events).toEqual([
      "admit:1",
      "send",
      "refused:1",
      "refresh",
      "admit:2",
      "send",
      "response_received:2",
    ]);
    expect(h.requests[1]!.body).toEqual(h.requests[0]!.body);
    expect(h.requests[1]!.headers.get("authorization")).toBe("Bearer new-fixture");
  });

  for (const status of [401, 403, 409, 429, 500, 504])
    test(`bounded HTTP ${status} failure without fallback`, async () => {
      const h = harness(
        () =>
          new Response("personal upstream error", {
            status,
            headers: { "retry-after": "7", "set-cookie": "not forwarded" },
          }),
      );
      const error = (await h.call().catch((e: unknown) => e)) as Error & { headers: Headers };
      expect(error).toMatchObject({ status });
      expect(error.message).not.toContain("personal upstream error");
      expect(error.headers.has("set-cookie")).toBe(false);
      expect(error.headers.get("retry-after")).toBe(status === 429 ? "7" : null);
      expect(isAntigravitySubscriptionTransportError(new Error("wrapped", { cause: error }))).toBe(
        [401, 403, 429].includes(status),
      );
      expect(h.requests).toHaveLength(status === 401 ? 2 : 1);
      expect(h.events.at(-1)).toBe(
        `${[409, 504].includes(status) ? "unknown" : "refused"}:${status === 401 ? 2 : 1}`,
      );
    });

  test("a usage-limit refusal without a retry time carries the reset of the turn's spent bucket", async () => {
    const fiveHourReset = Date.now() + 2 * 60 * 60_000;
    const weeklyReset = Date.now() + 3 * 24 * 60 * 60_000;
    const refusal = async (fiveHour: number, retryAfter?: string) => {
      const h = harness(
        () =>
          new Response(null, {
            status: 429,
            ...(retryAfter ? { headers: { "retry-after": retryAfter } } : {}),
          }),
      );
      const generate = antigravityWire.request;
      const summaryReads: string[] = [];
      antigravityWire.request = async (request) => {
        if (!request.url.includes("retrieveUserQuotaSummary")) return generate(request);
        summaryReads.push(request.url);
        return Response.json({
          groups: [
            {
              buckets: [
                {
                  bucketId: "gemini-weekly",
                  resetTime: new Date(weeklyReset).toISOString(),
                  remainingFraction: 0.7,
                },
                {
                  bucketId: "gemini-5h",
                  resetTime: new Date(fiveHourReset).toISOString(),
                  remainingFraction: 1 - fiveHour / 100,
                },
              ],
            },
          ],
        });
      };
      const error = await h.call().catch((e: unknown) => e);
      // The summary is the one the turn's opening calls make; nothing extra is sent.
      expect(summaryReads).toHaveLength(1);
      expect(h.requests).toHaveLength(1);
      expect(isAntigravitySubscriptionTransportError(error)).toBe(true);
      return antigravityQuotaResetAt(new Error("wrapped", { cause: error }));
    };
    // Spent, or near its limit when the turn read it: that bucket's reset.
    expect(await refusal(100)).toBe(Date.parse(new Date(fiveHourReset).toISOString()));
    expect(await refusal(95)).toBe(Date.parse(new Date(fiveHourReset).toISOString()));
    // Not explained by the limits, or Google named its own retry time: none.
    expect(await refusal(40)).toBeNull();
    expect(await refusal(100, "120")).toBeNull();
    expect(antigravityQuotaResetAt(new Error("unmarked"))).toBeNull();
  });

  test("a busy-model or pacing refusal never takes a near-limit bucket's reset", async () => {
    const fiveHourReset = Date.now() + 2 * 60 * 60_000;
    const weeklyReset = Date.now() + 5 * 24 * 60 * 60_000;
    const refusal = async (body: string | null) => {
      const h = harness(() => new Response(body, { status: 429 }));
      const generate = antigravityWire.request;
      antigravityWire.request = async (request) => {
        if (!request.url.includes("retrieveUserQuotaSummary")) return generate(request);
        return Response.json({
          groups: [
            {
              buckets: [
                {
                  bucketId: "gemini-weekly",
                  resetTime: new Date(weeklyReset).toISOString(),
                  remainingFraction: 0.05,
                },
                {
                  bucketId: "gemini-5h",
                  resetTime: new Date(fiveHourReset).toISOString(),
                  remainingFraction: 0.6,
                },
              ],
            },
          ],
        });
      };
      const error = (await h.call().catch((e: unknown) => e)) as Error;
      expect(h.requests).toHaveLength(1);
      expect(h.events.at(-1)).toBe("refused:1");
      // Google's body never reaches the error Opengeni hands its runtime.
      expect(error.message).not.toContain("MODEL_CAPACITY_EXHAUSTED");
      return antigravityQuotaResetAt(new Error("wrapped", { cause: error }));
    };
    const google = (reason: string) =>
      JSON.stringify({
        error: {
          code: 429,
          message: "Resource has been exhausted (e.g. check quota).",
          status: "RESOURCE_EXHAUSTED",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason,
              domain: "cloudcode-pa.googleapis.com",
            },
          ],
        },
      });
    // The weekly bucket was at 95% when the turn read it, but Google said the
    // model was busy: the shared fallback hour, not five days.
    expect(await refusal(google("MODEL_CAPACITY_EXHAUSTED"))).toBeNull();
    expect(await refusal(google("RATE_LIMIT_EXCEEDED"))).toBeNull();
    // A spent limit, or a refusal without a body, keeps the weekly reset.
    expect(await refusal(google("QUOTA_EXHAUSTED"))).toBe(
      Date.parse(new Date(weeklyReset).toISOString()),
    );
    expect(await refusal(null)).toBe(Date.parse(new Date(weeklyReset).toISOString()));
  });

  test("a spent-limit refusal's own reset wins over the turn's summary", async () => {
    const fiveHourReset = Date.now() + 2 * 60 * 60_000;
    const weeklyReset = Date.now() + 5 * 24 * 60 * 60_000;
    const googleReset = new Date(Date.now() + 3 * 60 * 60_000);
    googleReset.setUTCMilliseconds(0);
    const h = harness(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              status: "RESOURCE_EXHAUSTED",
              details: [
                {
                  "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                  reason: "QUOTA_EXHAUSTED",
                  domain: "cloudcode-pa.googleapis.com",
                  metadata: { quotaResetTimeStamp: googleReset.toISOString().replace(".000", "") },
                },
              ],
            },
          }),
          { status: 429 },
        ),
    );
    const generate = antigravityWire.request;
    antigravityWire.request = async (request) => {
      if (!request.url.includes("retrieveUserQuotaSummary")) return generate(request);
      return Response.json({
        groups: [
          {
            buckets: [
              {
                bucketId: "gemini-weekly",
                resetTime: new Date(weeklyReset).toISOString(),
                remainingFraction: 0.04,
              },
              {
                bucketId: "gemini-5h",
                resetTime: new Date(fiveHourReset).toISOString(),
                remainingFraction: 0.06,
              },
            ],
          },
        ],
      });
    };
    const error = await h.call().catch((e: unknown) => e);
    expect(h.requests).toHaveLength(1);
    expect(antigravityQuotaResetAt(new Error("wrapped", { cause: error }))).toBe(
      googleReset.getTime(),
    );
  });

  test("a refusal body that fails or overflows mid-read leaves the summary as the evidence", async () => {
    const weeklyReset = Date.now() + 4 * 24 * 60 * 60_000;
    const refusal = async (body: () => ReadableStream<Uint8Array>) => {
      const h = harness(() => new Response(body(), { status: 429 }));
      const generate = antigravityWire.request;
      antigravityWire.request = async (request) => {
        if (!request.url.includes("retrieveUserQuotaSummary")) return generate(request);
        return Response.json({
          groups: [
            {
              buckets: [
                {
                  bucketId: "gemini-weekly",
                  resetTime: new Date(weeklyReset).toISOString(),
                  remainingFraction: 0,
                },
              ],
            },
          ],
        });
      };
      const error = await h.call().catch((e: unknown) => e);
      expect(error).toMatchObject({ status: 429 });
      expect(h.requests).toHaveLength(1);
      expect(h.events.at(-1)).toBe("refused:1");
      return antigravityQuotaResetAt(new Error("wrapped", { cause: error }));
    };
    const expected = Date.parse(new Date(weeklyReset).toISOString());
    const encoder = new TextEncoder();
    // The stream breaks after its first chunk.
    expect(
      await refusal(() => {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error("connection reset"));
            else {
              sent = true;
              controller.enqueue(encoder.encode('{"error":{"code":429,'));
            }
          },
        });
      }),
    ).toBe(expected);
    // A busy-model reason past the 16 KiB read is never seen; the cut body names no reason.
    let cancelled = false;
    expect(
      await refusal(
        () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(`{"error":{"message":"${"x".repeat(20_000)}","details":[`),
              );
              controller.enqueue(encoder.encode('{"reason":"MODEL_CAPACITY_EXHAUSTED"}]}}'));
            },
            cancel() {
              cancelled = true;
            },
          }),
      ),
    ).toBe(expected);
    expect(cancelled).toBe(true);
  });

  test("a refusal body that never ends is read only briefly, after the refusal is recorded", async () => {
    const h = harness(
      () =>
        new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }), {
          status: 429,
        }),
    );
    const started = Date.now();
    const pending = h.call().catch((e: unknown) => e);
    // The ledger records the refusal before the body is read.
    await Bun.sleep(500);
    expect(h.events.at(-1)).toBe("refused:1");
    const error = await pending;
    expect(error).toMatchObject({ status: 429 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(h.events.at(-1)).toBe("refused:1");
  });
  test("missing custody, refused admission and a changed project cannot dispatch", async () => {
    const h = harness(() => new Response(null, { status: 401 }));
    await expect(
      h.binding.client.chat.completions
        .create({ model, messages: [{ role: "user", content: "hi" }] })
        .then((x) => x),
    ).rejects.toThrow();
    const admit = h.context.beforeProviderDispatch;
    h.context.beforeProviderDispatch = () => {
      throw new Error("admission denied");
    };
    await expect(h.call()).rejects.toThrow("admission denied");
    expect(h.requests).toHaveLength(0);
    h.context.beforeProviderDispatch = admit;
    h.context.refresh = async () => ({ projectId: "another", accessToken: "fixture" });
    await expect(h.call()).rejects.toThrow();
    expect(h.requests).toHaveLength(1);
  });
  test("an over-long prompt is a typed context overflow without Google's text", async () => {
    const message =
      "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).";
    const h = harness(() => Response.json({ error: { code: 400, message } }, { status: 400 }));
    const failure = await h.call().catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 400, code: "context_length_exceeded" });
    expect(String(failure)).not.toContain("1200000");
    expect(h.events).toEqual(["admit:1", "send", "refused:1"]);

    const other = harness(() =>
      Response.json({ error: { code: 400, message: "Private detail" } }, { status: 400 }),
    );
    const refused = (await other.call().catch((error: unknown) => error)) as { code?: unknown };
    expect(refused).toMatchObject({ status: 400 });
    expect(refused.code).not.toBe("context_length_exceeded");
    expect(String(refused)).not.toContain("Private detail");
  });
  test("an overloaded service keeps its retry time and is no account refusal", async () => {
    const h = harness(() => new Response(null, { status: 503, headers: { "retry-after": "7" } }));
    const failure = (await h.call().catch((error: unknown) => error)) as { headers: Headers };
    expect(failure).toMatchObject({ status: 503 });
    expect(failure.headers.get("retry-after")).toBe("7");
    expect(isAntigravitySubscriptionTransportError(failure)).toBe(false);
  });
  test("a refusal inside an accepted stream keeps its status and hides Google's text", async () => {
    const h = harness(() =>
      sse(answer([{ text: "partial" }], ""), {
        error: { code: 503, message: "Private overload detail", status: "UNAVAILABLE" },
      }),
    );
    const failure = await antigravitySubscriptionRequestStorage.run(h.context, async () => {
      try {
        const run = await h.binding.client.chat.completions.create({
          model,
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        });
        for await (const _event of run) {
          // Drain.
        }
      } catch (error) {
        return error;
      }
    });
    expect(failure).toMatchObject({ status: 503 });
    expect(String(failure)).not.toContain("Private");
    expect(h.events).toEqual(["admit:1", "send", "unknown:1"]);
  });
  test("network ambiguity and incomplete streams never replay", async () => {
    const h = harness(() => {
      throw new Error("offline");
    });
    await expect(h.call()).rejects.toThrow();
    expect(h.events).toEqual(["admit:1", "send", "unknown:1"]);
    const broken = harness(() => sse(answer([{ functionCall: { name: "lookup", args: {} } }], "")));
    await expect(
      antigravitySubscriptionRequestStorage.run(broken.context, async () => {
        const run = await broken.binding.client.chat.completions.create({
          model,
          messages: [{ role: "user", content: "hi" }],
          stream: true,
        });
        for await (const _event of run) {
          /* no STOP */
        }
      }),
    ).rejects.toMatchObject({ code: "antigravity_stream_interrupted" });
    expect(broken.events).toEqual(["admit:1", "send", "unknown:1"]);
  });
  test("truncated or declined tool calls cannot execute or trigger another send", async () => {
    for (const end of ["", "SAFETY", "MAX_TOKENS", "MALFORMED_FUNCTION_CALL"]) {
      let invoked = 0;
      const h = harness(() => sse(answer([{ functionCall: { name: "marker", args: {} } }], end)));
      const marker = tool({
        name: "marker",
        description: "Count",
        parameters: z.object({}),
        execute: async () => {
          invoked++;
          return "called";
        },
      });
      let failure: unknown;
      try {
        await antigravitySubscriptionRequestStorage.run(h.context, async () => {
          const runner = new Runner({ tracingDisabled: true });
          const run = await runner.run(
            new Agent({ name: "fixture", model: h.binding.model, tools: [marker] }),
            "go",
            { stream: true },
          );
          for await (const _event of run) {
            /* drain SDK */
          }
          await run.completed;
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeDefined();
      if (end) expect(failure).not.toMatchObject({ code: "antigravity_stream_interrupted" });
      expect(invoked).toBe(0);
      expect(h.events).toEqual(["admit:1", "send", "unknown:1"]);
    }
  });
  test("abort during admission settles once before any network call", async () => {
    const h = harness(() => sse(answer([{ text: "unexpected" }])));
    const controller = new AbortController();
    h.context.beforeProviderDispatch = () => {
      controller.abort();
    };
    await expect(
      antigravitySubscriptionRequestStorage.run(
        h.context,
        async () =>
          await h.binding.client.chat.completions.create(
            { model, messages: [{ role: "user", content: "go" }] },
            { signal: controller.signal },
          ),
      ),
    ).rejects.toThrow();
    expect(h.events).toEqual(["refused:1"]);
  });
  test("parallel function calls preserve call ids, signatures and user image parts", async () => {
    const h = harness(() => sse(answer([{ text: "ok" }])));
    const messages = [
      { role: "system", content: "Fixed" },
      { role: "developer", content: "Update" },
      {
        role: "user",
        content: [
          { type: "text", text: "See" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            type: "function",
            id: "a",
            function: { name: "left", arguments: "{}" },
            extra_content: { google: { thought_signature: "sig" } },
          },
          { type: "function", id: "b", function: { name: "right", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "a", content: "one" },
      { role: "tool", tool_call_id: "b", content: "two" },
    ];
    const snapshot = structuredClone(messages);
    await antigravitySubscriptionRequestStorage.run(
      h.context,
      async () =>
        await h.binding.client.chat.completions.create({ model, messages: messages as never }),
    );
    expect(messages).toEqual(snapshot);
    const request = h.requests[0]!.body.request;
    expect(request.systemInstruction.parts).toEqual([{ text: "Fixed" }]);
    expect(request.contents[0].parts).toEqual([{ text: "Update" }]);
    expect(request.contents[1].parts[1]).toEqual({
      inlineData: { mimeType: "image/png", data: "AAAA" },
    });
    expect(request.contents[2].parts[0].thoughtSignature).toBe("sig");
    expect(request.contents[2].parts[1]).not.toHaveProperty("thoughtSignature");
    expect(request.contents[3].parts).toEqual([
      { functionResponse: { name: "left", id: "a", response: { output: "one" } } },
      { functionResponse: { name: "right", id: "b", response: { output: "two" } } },
    ]);
  });
  test("disabled, unlisted, empty-account and EU-only routes cannot dispatch", () => {
    for (const empty of [base, withAntigravitySubscriptionCatalogProvider(settings, [])]) {
      expect(resolveModelProviderForTurn(empty, product)).toBeUndefined();
      expect(() => new MultiProviderModelProvider(empty).resolveBinding(product)).toThrow(
        "Antigravity",
      );
    }
    expect(() =>
      new MultiProviderModelProvider(settings).resolveBinding("antigravity/gemini-not-connected"),
    ).toThrow("Antigravity");
    expect(() =>
      new MultiProviderModelProvider({ ...settings, requiredModelGeography: "eu" }).resolveBinding(
        product,
      ),
    ).toThrow();
  });

  test("a leveled family is one model; its reasoning effort picks the CLI slug on the wire", async () => {
    const leveled = withAntigravitySubscriptionCatalogProvider(
      {
        ...settings,
        antigravitySubscriptionModels: [
          "gemini-4-neon-low",
          "gemini-4-neon-high",
          "gemini-4-neon-xhigh",
        ],
      },
      ["antigravity/gemini-4-neon-low", "antigravity/gemini-4-neon-xhigh"],
    );
    const resolved = resolveModelProviderForTurn(leveled, "antigravity/gemini-4-neon");
    expect(resolved?.model.upstreamModelId).toBe("gemini-4-neon");
    // Only the levels verified for the account, with the highest as default here.
    expect(resolved?.model.capabilities.reasoning).toMatchObject({
      runnable: true,
      efforts: ["low", "xhigh"],
      defaultEffort: "xhigh",
    });
    // The per-level id earlier releases stored still resolves to the family.
    expect(resolveModelProviderForTurn(leveled, "antigravity/gemini-4-neon-xhigh")?.model.id).toBe(
      "antigravity/gemini-4-neon",
    );
    const requests: Record<string, any>[] = [];
    const summaries: unknown[] = [];
    antigravityWire.request = async (request) => {
      if (request.url !== generateUrl) {
        if (request.url.includes("retrieveUserQuotaSummary"))
          return Response.json({ groups: [{ buckets: [{ bucketId: "gemini-5h" }] }] });
        return Response.json(
          request.url.includes("fetchAvailableModels")
            ? {
                models: Object.fromEntries(
                  ["gemini-4-neon-low", "gemini-4-neon-xhigh"].map((slug) => [
                    slug,
                    { model: "MODEL_PLACEHOLDER_M2", maxOutputTokens: 4096 },
                  ]),
                ),
              }
            : discovery(request.url),
        );
      }
      requests.push(JSON.parse(new TextDecoder().decode(gunzipSync(request.body!))));
      return sse(answer([{ text: "ok" }]));
    };
    const binding = new MultiProviderModelProvider(leveled).resolveBinding(
      "antigravity/gemini-4-neon",
    );
    const context: AntigravitySubscriptionRequestContext = {
      sessionId: "fixture-leveled",
      turnId: "fixture-turn",
      getToken: async () => ({ projectId: "fixture-project", accessToken: "fixture" }),
      refresh: async () => ({ projectId: "fixture-project", accessToken: "fixture" }),
      beforeProviderDispatch: () => {},
      onProviderRequestSettled: () => {},
      onQuotaSummary: (summary) => {
        summaries.push(summary);
      },
    };
    const completion = await antigravitySubscriptionRequestStorage.run(context, async () => {
      await binding.client.chat.completions.create({
        model: "gemini-4-neon",
        reasoning_effort: "low",
        messages: [{ role: "user", content: "hello" }],
      });
      return await binding.client.chat.completions.create({
        model: "gemini-4-neon",
        messages: [{ role: "user", content: "hello" }],
      });
    });
    expect(requests.map((body) => body.model)).toEqual([
      "gemini-4-neon-low",
      "gemini-4-neon-xhigh",
    ]);
    expect(requests[0]!.request.generationConfig.thinkingConfig.thinkingLevel).toBe("LOW");
    expect(requests[1]!.request.generationConfig.thinkingConfig.thinkingLevel).toBe(100);
    expect(completion.model).toBe("gemini-4-neon");
    // The quota summary the turn's opening calls read is handed to the turn once.
    expect(summaries).toEqual([{ groups: [{ buckets: [{ bucketId: "gemini-5h" }] }] }]);
  });
});
