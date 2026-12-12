import { afterEach, describe, expect, test } from "bun:test";
import { Agent, Runner, tool } from "@openai/agents";
import { z } from "zod";
import {
  antigravitySubscriptionRequestStorage,
  isAntigravitySubscriptionTransportError,
  type AntigravitySubscriptionRequestContext,
} from "@opengeni/antigravity-subscription";
import {
  getSettings,
  resolveModelProviderForTurn,
  withAntigravitySubscriptionCatalogProvider,
} from "@opengeni/config";
import { MultiProviderModelProvider } from "../src/model-provider-routing";
import { requestBodyText } from "../src/replayable-json-body";

const model = "gemini-fixture";
const product = `antigravity/${model}`;
const base = getSettings({ OPENGENI_ENV: "test" });
const settings = withAntigravitySubscriptionCatalogProvider(
  {
    ...base,
    antigravitySubscriptionEnabled: true,
    antigravitySubscriptionModels: [model, "gemini-not-connected"],
  },
  [model],
);
const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

function harness(reply: (count: number) => Response) {
  const requests: { url: string; headers: Headers; body: Record<string, any> }[] = [];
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
  globalThis.fetch = (async (input, init) => {
    expect(init?.redirect).toBe("error");
    events.push("send");
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(await requestBodyText(init?.body)),
    });
    return reply(requests.length);
  }) as typeof fetch;
  const binding = new MultiProviderModelProvider(settings).resolveBinding(product);
  const call = () =>
    binding.client.chat.completions.create({
      model,
      messages: [{ role: "user", content: "hello" }],
    });
  return {
    context,
    requests,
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
        return stream ? sse(value) : Response.json(value);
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
      const [first, second] = h.requests;
      expect(first!.url).toBe(
        `https://daily-cloudcode-pa.googleapis.com/v1internal:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
      );
      expect(first!.body).toMatchObject({
        model,
        project: "fixture-project",
        request: { session_id: "fixture-session" },
      });
      expect(first!.body.request.tools[0].functionDeclarations[0].name).toBe("lookup");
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
      expect(second!.body.request.contents[2].parts[0].functionResponse).toEqual({
        name: "lookup",
        id: call.functionCall.id,
        response: { output: "5" },
      });
      expect(JSON.stringify(second!.body)).not.toContain("never visible");
      expect(h.usage).toEqual(Array(2).fill({ inputTokens: 30, outputTokens: 8, totalTokens: 38 }));
    });

  test("only an explicit 401 permits one new dispatch with the same payload", async () => {
    const h = harness((n) =>
      n === 1 ? new Response(null, { status: 401 }) : Response.json(answer([{ text: "yes" }])),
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
    const h = harness(() => Response.json(answer([{ text: "unexpected" }])));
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
    const h = harness(() => Response.json(answer([{ text: "ok" }])));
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
});
