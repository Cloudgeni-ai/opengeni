import { describe, expect, test } from "bun:test";
import type { Model, ModelRequest, ModelResponse } from "@openai/agents";
import type { ResolvedModelProvider } from "@opengeni/config";
import type OpenAI from "openai";
import { buildAnthropicRequest } from "../src/anthropic-messages/request";
import {
  runSingleModelCall,
  SingleModelCallFailedAnswerError,
  SingleModelCallProviderError,
  SingleModelCallUnsupportedError,
  type SingleModelCallRequest,
} from "../src/single-model-call";
import { normalizeModelCallUsage } from "../src/usage-telemetry";

function provider(
  api: ResolvedModelProvider["api"],
  kind = "api-key",
  wireProfile: ResolvedModelProvider["wireProfile"] = "openai",
): ResolvedModelProvider {
  return {
    id: `test-${api}`,
    label: "Test",
    kind,
    api,
    wireProfile,
    builtin: false,
    baseUrl: "https://example.test/v1",
    apiKey: "key",
    credentialSource: { kind: "deployment", mechanism: "api_key" },
    billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
  } as ResolvedModelProvider;
}

async function* iterate<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

function fakeClient(handlers: {
  chat?: (body: Record<string, unknown>) => unknown;
  responses?: (body: Record<string, unknown>) => unknown;
}) {
  const bodies: Record<string, unknown>[] = [];
  const client = {
    chat: {
      completions: {
        create: async (body: Record<string, unknown>) => {
          bodies.push(body);
          return handlers.chat!(body);
        },
      },
    },
    responses: {
      create: async (body: Record<string, unknown>) => {
        bodies.push(body);
        return handlers.responses!(body);
      },
    },
  } as unknown as OpenAI;
  return { client, bodies };
}

const REQUEST: SingleModelCallRequest = {
  messages: [
    { role: "system", content: "Translate to Norwegian." },
    {
      role: "user",
      content: [
        { type: "text", text: "Hello" },
        { type: "image", url: "https://example.test/a.png", detail: "low" },
      ],
    },
    { role: "assistant", content: "Hei" },
    { role: "system", content: "Be brief." },
    { role: "user", content: "World" },
  ],
  maxOutputTokens: 64,
  temperature: 0.3,
  topP: 0.8,
  reasoningEffort: "low",
  outputFormat: {
    type: "json_schema",
    name: "translation",
    schema: { type: "object", properties: { text: { type: "string" } } },
    strict: true,
  },
};

describe("runSingleModelCall on Chat Completions", () => {
  test("sends one request with every supported parameter", async () => {
    const { client, bodies } = fakeClient({
      chat: () => ({
        choices: [{ finish_reason: "length", message: { content: '{"text":"Verden"}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
      }),
    });
    const result = await runSingleModelCall(
      { client, provider: provider("chat"), modelId: "upstream-model" },
      { ...REQUEST, stop: ["END"] },
    );
    expect(bodies[0]).toEqual({
      model: "upstream-model",
      messages: [
        { role: "system", content: "Translate to Norwegian." },
        {
          role: "user",
          content: [
            { type: "text", text: "Hello" },
            { type: "image_url", image_url: { url: "https://example.test/a.png", detail: "low" } },
          ],
        },
        { role: "assistant", content: "Hei" },
        { role: "system", content: "Be brief." },
        { role: "user", content: "World" },
      ],
      max_tokens: 64,
      temperature: 0.3,
      top_p: 0.8,
      stop: ["END"],
      reasoning_effort: "low",
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "translation",
          schema: { type: "object", properties: { text: { type: "string" } } },
          strict: true,
        },
      },
    });
    expect(result.text).toBe('{"text":"Verden"}');
    expect(result.finishReason).toBe("length");
    expect(result.usage?.usage).toMatchObject({ inputTokens: 20, outputTokens: 5 });
  });

  test("streams deltas and reads usage from the final chunk", async () => {
    const { client, bodies } = fakeClient({
      chat: () =>
        iterate([
          { choices: [{ delta: { content: "Hei" } }] },
          { choices: [{ delta: { content: " verden" }, finish_reason: "stop" }] },
          { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
        ]),
    });
    const deltas: string[] = [];
    const result = await runSingleModelCall(
      { client, provider: provider("chat"), modelId: "m" },
      { messages: [{ role: "user", content: "Hello world" }] },
      { onTextDelta: (delta) => void deltas.push(delta) },
    );
    expect(bodies[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(deltas).toEqual(["Hei", " verden"]);
    expect(result).toMatchObject({ text: "Hei verden", finishReason: "stop" });
    expect(result.usage?.usage).toMatchObject({ inputTokens: 3, outputTokens: 2 });
  });
});

describe("runSingleModelCall with a server that counts reasoning outside completion_tokens", () => {
  // Vertex AI's form: 15 + 3 + 176 = 194.
  const google = {
    prompt_tokens: 15,
    completion_tokens: 3,
    total_tokens: 194,
    completion_tokens_details: { reasoning_tokens: 176 },
  };
  // OpenAI's form of the same call: reasoning is already inside.
  const openai = { ...google, completion_tokens: 179 };
  const call = async (usage: Record<string, unknown>, stream: boolean) => {
    const { client } = fakeClient({
      chat: () =>
        stream
          ? iterate([
              { choices: [{ delta: { content: "391" }, finish_reason: "stop" }] },
              { choices: [], usage },
            ])
          : { choices: [{ finish_reason: "stop", message: { content: "391" } }], usage },
    });
    const result = await runSingleModelCall(
      { client, provider: provider("chat"), modelId: "google/gemini-3.8-flash" },
      { messages: [{ role: "user", content: "What is 17 * 23?" }] },
      stream ? { onTextDelta: () => undefined } : {},
    );
    return normalizeModelCallUsage(result.usage!.usage);
  };
  for (const stream of [false, true])
    for (const [name, usage] of [
      ["Google's form", google],
      [
        "Google's form with the zero completion count left out",
        { ...google, completion_tokens: undefined, total_tokens: 191 },
      ],
      ["OpenAI's form", openai],
    ] as const)
      test(`${stream ? "streamed" : "non-streamed"}: ${name}`, async () => {
        const normalized = await call(usage, stream);
        const reasoningOnly = usage.completion_tokens === undefined;
        expect(normalized.telemetry).toMatchObject({
          inputTokens: 15,
          outputTokens: reasoningOnly ? 176 : 179,
          reasoningTokens: 176,
        });
        expect(normalized.totalTokens).toBe(reasoningOnly ? 191 : 194);
        expect(normalized.rejectedFields).toEqual([]);
      });
});

describe("runSingleModelCall on Responses", () => {
  test("leading system messages become instructions; later ones stay in place", async () => {
    const { client, bodies } = fakeClient({
      responses: () => ({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: '{"text":"Ver' }],
          },
        ],
        usage: { input_tokens: 9, output_tokens: 64, total_tokens: 73 },
      }),
    });
    const result = await runSingleModelCall(
      { client, provider: provider("responses"), modelId: "gpt" },
      { ...REQUEST, verbosity: "low" },
    );
    expect(bodies[0]).toEqual({
      model: "gpt",
      instructions: "Translate to Norwegian.",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "Hello" },
            { type: "input_image", image_url: "https://example.test/a.png", detail: "low" },
          ],
        },
        { role: "assistant", content: "Hei" },
        { role: "developer", content: "Be brief." },
        { role: "user", content: [{ type: "input_text", text: "World" }] },
      ],
      max_output_tokens: 64,
      temperature: 0.3,
      top_p: 0.8,
      reasoning: { effort: "low" },
      text: {
        verbosity: "low",
        format: {
          type: "json_schema",
          name: "translation",
          schema: { type: "object", properties: { text: { type: "string" } } },
          strict: true,
        },
      },
      store: false,
    });
    expect(result).toMatchObject({ text: '{"text":"Ver', finishReason: "length" });
  });

  test("Azure deployments are storeless too", async () => {
    const { client, bodies } = fakeClient({
      responses: () => ({ status: "completed", output: [] }),
    });
    await runSingleModelCall(
      { client, provider: provider("responses", "azure", "azure-openai"), modelId: "d" },
      { messages: [{ role: "user", content: "Hi" }] },
    );
    expect(bodies[0]).toHaveProperty("store", false);
  });

  test("an organization Azure deployment gets image parts as input_image and json_schema as text.format", async () => {
    const { client, bodies } = fakeClient({
      responses: () => ({
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: '{"caption":"A roof"}' }],
          },
        ],
        usage: { input_tokens: 120, output_tokens: 8, total_tokens: 128 },
      }),
    });
    const result = await runSingleModelCall(
      {
        client,
        provider: provider("responses", "direct-azure-organization", "azure-openai"),
        modelId: "captions",
      },
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Caption this." },
              { type: "image", url: "data:image/png;base64,AAAA", detail: "low" },
            ],
          },
        ],
        outputFormat: {
          type: "json_schema",
          name: "caption",
          schema: { type: "object", properties: { caption: { type: "string" } } },
          strict: true,
        },
      },
    );
    expect(bodies[0]).toMatchObject({
      model: "captions",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "Caption this." },
            { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "low" },
          ],
        },
      ],
      text: {
        format: {
          type: "json_schema",
          name: "caption",
          schema: { type: "object", properties: { caption: { type: "string" } } },
          strict: true,
        },
      },
      store: false,
    });
    expect(result.text).toBe('{"caption":"A roof"}');
    expect(result.usage?.usage).toMatchObject({ inputTokens: 120, outputTokens: 8 });
  });

  test("subscription backends always stream and parse raw events", async () => {
    const { client, bodies } = fakeClient({
      responses: () =>
        iterate([
          { type: "response.created" },
          { type: "response.output_text.delta", delta: "Hei" },
          { type: "response.output_text.delta", delta: "!" },
          {
            type: "response.completed",
            response: { status: "completed", usage: { input_tokens: 4, output_tokens: 2 } },
          },
        ]),
    });
    const result = await runSingleModelCall(
      { client, provider: provider("responses", "codex-subscription"), modelId: "gpt-6-luna" },
      { messages: [{ role: "user", content: "Hi" }] },
    );
    expect(bodies[0]).toMatchObject({ stream: true });
    expect(result).toMatchObject({ text: "Hei!", finishReason: "stop" });
    expect(result.usage?.usage).toMatchObject({ inputTokens: 4, outputTokens: 2 });
  });

  test("a final-only stream still emits its text once", async () => {
    const { client } = fakeClient({
      responses: () =>
        iterate([
          {
            type: "response.completed",
            response: {
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "Ok" }],
                },
              ],
            },
          },
        ]),
    });
    const deltas: string[] = [];
    const result = await runSingleModelCall(
      { client, provider: provider("responses"), modelId: "m" },
      { messages: [{ role: "user", content: "Hi" }] },
      { onTextDelta: (delta) => void deltas.push(delta) },
    );
    expect(deltas).toEqual(["Ok"]);
    expect(result.text).toBe("Ok");
  });

  test("a failed response is a provider error", async () => {
    const { client } = fakeClient({
      responses: () =>
        iterate([{ type: "response.failed", response: { error: { message: "overloaded" } } }]),
    });
    await expect(
      runSingleModelCall(
        { client, provider: provider("responses", "codex-subscription"), modelId: "m" },
        { messages: [{ role: "user", content: "Hi" }] },
      ),
    ).rejects.toThrow(SingleModelCallProviderError);
  });

  test("stop sequences are refused before any request", async () => {
    const { client, bodies } = fakeClient({ responses: () => ({}) });
    const error = await runSingleModelCall(
      { client, provider: provider("responses"), modelId: "m" },
      { messages: [{ role: "user", content: "Hi" }], stop: ["x"] },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SingleModelCallUnsupportedError);
    expect((error as SingleModelCallUnsupportedError).parameter).toBe("stop");
    expect(bodies).toHaveLength(0);
  });
});

describe("runSingleModelCall on Agents SDK models", () => {
  function scripted(response: Partial<ModelResponse>) {
    const requests: ModelRequest[] = [];
    const model = {
      getResponse: async (request: ModelRequest) => {
        requests.push(request);
        return { output: [], usage: {}, ...response } as ModelResponse;
      },
      getStreamedResponse: async function* (request: ModelRequest) {
        requests.push(request);
        yield { type: "output_text_delta", delta: "Hei" };
        yield { type: "response_done", response: { ...response, output: [] } };
      },
    } as unknown as Model;
    return { model, requests };
  }

  test("maps the request onto a tool-free model request", async () => {
    const { model, requests } = scripted({
      output: [
        {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Hei" }],
        },
      ],
      providerData: { anthropic: { stopReason: "max_tokens" } },
    });
    const result = await runSingleModelCall({ model }, REQUEST);
    const request = requests[0]!;
    expect(request.systemInstructions).toBe("Translate to Norwegian.");
    expect(request.tools).toEqual([]);
    expect(request.toolsExplicitlyProvided).toBe(true);
    expect(request.modelSettings).toMatchObject({
      maxTokens: 64,
      temperature: 0.3,
      topP: 0.8,
      reasoning: { effort: "low" },
    });
    expect(request.outputType).toMatchObject({ type: "json_schema", name: "translation" });
    expect(result).toMatchObject({ text: "Hei", finishReason: "length" });
  });

  test("streams deltas from the model", async () => {
    const { model } = scripted({});
    const deltas: string[] = [];
    const result = await runSingleModelCall(
      { model },
      { messages: [{ role: "user", content: "Hi" }] },
      { onTextDelta: (delta) => void deltas.push(delta) },
    );
    expect(deltas).toEqual(["Hei"]);
    expect(result.text).toBe("Hei");
  });

  test("needs a non-system message", async () => {
    const { model } = scripted({});
    await expect(
      runSingleModelCall({ model }, { messages: [{ role: "system", content: "x" }] }),
    ).rejects.toThrow(SingleModelCallUnsupportedError);
  });
});

test("Claude Messages receives caller stop sequences", () => {
  const body = buildAnthropicRequest(
    {
      input: "Hi",
      modelSettings: { providerData: { stop_sequences: ["END"] } },
      tools: [],
      handoffs: [],
      outputType: "text",
      tracing: false,
    },
    "claude-haiku-5-5",
    { anthropic: { auth: "api-key", cacheTtl: "5m", maxOutputTokens: 128000 } } as never,
    false,
  );
  expect(body.stop_sequences).toEqual(["END"]);
});

// A provider can answer 200 and say inside the answer that it failed.
const HI: SingleModelCallRequest = { messages: [{ role: "user", content: "Hi" }] };

describe("a Chat answer that says it failed", () => {
  const USAGE = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 };
  type ChatAnswer = {
    text?: string;
    finish?: unknown;
    choiceError?: unknown;
    error?: unknown;
    usage?: object;
  };

  async function ask(answer: ChatAnswer, stream: boolean) {
    const { text = "", finish, choiceError, error, usage = USAGE } = answer;
    const ending = {
      ...(finish === undefined ? {} : { finish_reason: finish }),
      ...(choiceError === undefined ? {} : { error: choiceError }),
    };
    const { client } = fakeClient({
      chat: () =>
        stream
          ? iterate([
              { choices: [{ delta: { content: text } }] },
              { choices: [{ delta: {}, ...ending }] },
              { choices: [], usage },
            ])
          : {
              choices: [{ message: { content: text }, ...ending }],
              ...(error === undefined ? {} : { error }),
              usage,
            },
    });
    const deltas: string[] = [];
    const outcome = await runSingleModelCall(
      { client, provider: provider("chat"), modelId: "m" },
      HI,
      stream ? { onTextDelta: (delta) => void deltas.push(delta) } : {},
    ).catch((caught: unknown) => caught);
    return { outcome, deltas };
  }

  for (const stream of [false, true]) {
    describe(stream ? "streamed" : "JSON", () => {
      test.each([
        ["finish_reason error without details", { finish: "error" }, undefined],
        ["finish_reason error after text", { text: "Partial", finish: "error" }, undefined],
        [
          "a numeric upstream status",
          { finish: "error", choiceError: { code: 502, message: "Upstream reset" } },
          502,
        ],
        [
          "a status sent as text",
          { finish: "error", choiceError: { code: "429", message: "Slow down" } },
          429,
        ],
        [
          "a rate-limit code",
          { finish: "error", choiceError: { code: "rate_limit_exceeded", message: "Slow down" } },
          429,
        ],
        [
          "a request code",
          { finish: "error", choiceError: { code: "invalid_prompt", message: "Bad input" } },
          400,
        ],
        [
          "an error and no finish reason after text",
          { text: "Partial", choiceError: { code: 502, message: "Upstream reset" } },
          502,
        ],
        [
          "a provider out of resources",
          { text: "Partial", finish: "insufficient_system_resource" },
          undefined,
        ],
        ["an aborted answer", { text: "Partial", finish: "aborted" }, undefined],
        ["an answer that ended in abort", { finish: "abort" }, undefined],
        ["an error sent as text", { text: "Partial", choiceError: "Upstream reset" }, undefined],
        [
          "only an error code beside an empty stop",
          { finish: "stop", choiceError: { code: 503 } },
          503,
        ],
        [
          "only a rate-limit type",
          { finish: "error", choiceError: { type: "rate_limit_error", message: "Slow down" } },
          429,
        ],
        [
          "only a request type",
          { finish: "error", choiceError: { type: "invalid_request_error", message: "Bad input" } },
          400,
        ],
        [
          "a credential code with a request type",
          {
            finish: "error",
            choiceError: {
              code: "invalid_api_key",
              type: "invalid_request_error",
              message: "Incorrect API key",
            },
          },
          undefined,
        ],
        [
          "an error beside an empty stop",
          { finish: "stop", choiceError: { message: "Upstream reset" } },
          undefined,
        ],
      ] as Array<[string, ChatAnswer, number | undefined]>)(
        "%s fails and keeps the usage",
        async (_name, answer, status) => {
          const { outcome, deltas } = await ask(answer, stream);
          expect(outcome).toBeInstanceOf(SingleModelCallFailedAnswerError);
          expect(outcome).toBeInstanceOf(SingleModelCallProviderError);
          const failure = outcome as SingleModelCallFailedAnswerError;
          expect(failure.status).toBe(status);
          expect(failure.usage?.usage).toMatchObject({ inputTokens: 20, outputTokens: 5 });
          expect(failure.message).toBe(
            typeof answer.choiceError === "string"
              ? answer.choiceError
              : ((answer.choiceError as { message?: string } | undefined)?.message ??
                  "The model request failed"),
          );
          expect(deltas).toEqual(stream && answer.text ? [answer.text] : []);
        },
      );

      test.each([
        ["error: null", { text: "Hei", finish: "stop", choiceError: null }, "stop"],
        ["an empty error", { finish: "stop", choiceError: {} }, "stop"],
        ["a blank error text", { finish: "stop", choiceError: " " }, "stop"],
        [
          "an error beside a complete answer",
          { text: "Hei", finish: "stop", choiceError: { message: "note" } },
          "stop",
        ],
        [
          "an error beside a cut-off answer",
          { text: "Hei", finish: "length", choiceError: { message: "note" } },
          "length",
        ],
        [
          "a content filter that explains itself",
          { finish: "content_filter", choiceError: { code: 403, message: "Filtered" } },
          "content_filter",
        ],
        ["an unknown finish reason", { text: "Hei", finish: "eos" }, "stop"],
        ["an empty answer", { finish: "stop" }, "stop"],
      ] as Array<[string, ChatAnswer, string]>)(
        "%s is still an answer",
        async (_name, answer, finishReason) => {
          const { outcome } = await ask(answer, stream);
          expect(outcome).toMatchObject({ text: answer.text ?? "", finishReason });
          expect(outcome).not.toHaveProperty("finishReasonMissing");
        },
      );

      test("a missing finish reason stays a stop answer and is only noted", async () => {
        for (const finish of [undefined, null]) {
          const { outcome } = await ask({ text: "Hei", finish }, stream);
          expect(outcome).toMatchObject({
            text: "Hei",
            finishReason: "stop",
            finishReasonMissing: true,
          });
        }
      });
    });
  }

  test("a 200 body that holds only an error fails", async () => {
    const { client } = fakeClient({
      chat: () => ({ error: { code: 503, message: "No capacity" } }),
    });
    const failure = await runSingleModelCall(
      { client, provider: provider("chat"), modelId: "m" },
      HI,
    ).catch((caught: unknown) => caught);
    expect(failure).toMatchObject({
      name: "SingleModelCallFailedAnswerError",
      status: 503,
      usage: null,
    });
  });

  test("an empty choice error does not hide the answer's own error", async () => {
    const { outcome } = await ask(
      { finish: "stop", choiceError: {}, error: { code: 503, message: "No capacity" } },
      false,
    );
    expect(outcome).toMatchObject({ name: "SingleModelCallFailedAnswerError", status: 503 });
  });

  test("a caller that disconnects mid-stream is not a missing finish reason", async () => {
    const abort = new AbortController();
    // The client library ends its iterator quietly when the signal aborts.
    const { client } = fakeClient({
      chat: () => iterate([{ choices: [{ delta: { content: "Partial" } }] }]),
    });
    const result = await runSingleModelCall(
      { client, provider: provider("chat"), modelId: "m" },
      { ...HI, signal: abort.signal },
      { onTextDelta: () => abort.abort() },
    );
    expect(result.text).toBe("Partial");
    expect(result).not.toHaveProperty("finishReasonMissing");
  });
});

describe("a Responses answer that says it failed", () => {
  const USAGE = { input_tokens: 20, output_tokens: 5, total_tokens: 25 };

  test("a JSON answer that was cancelled, or holds only an error, fails", async () => {
    for (const [body, status, usage] of [
      [{ status: "cancelled", output: [], usage: USAGE }, undefined, { inputTokens: 20 }],
      [{ error: { code: 429, message: "Slow down" } }, 429, null],
    ] as const) {
      const { client } = fakeClient({ responses: () => body });
      const failure = (await runSingleModelCall(
        { client, provider: provider("responses"), modelId: "m" },
        HI,
      ).catch((caught: unknown) => caught)) as SingleModelCallFailedAnswerError;
      expect(failure).toBeInstanceOf(SingleModelCallFailedAnswerError);
      expect(failure.status).toBe(status);
      if (usage) expect(failure.usage?.usage).toMatchObject(usage);
      else expect(failure.usage).toBeNull();
    }
  });

  test("a streamed final response that failed or was cancelled fails before its text is sent", async () => {
    for (const status of ["failed", "cancelled"]) {
      const { client } = fakeClient({
        responses: () =>
          iterate([
            {
              type: "response.completed",
              response: {
                status,
                error: { code: "server_error", message: "Upstream reset" },
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    content: [{ type: "output_text", text: "Partial" }],
                  },
                ],
                usage: USAGE,
              },
            },
          ]),
      });
      const deltas: string[] = [];
      const failure = (await runSingleModelCall(
        { client, provider: provider("responses"), modelId: "m" },
        HI,
        { onTextDelta: (delta) => void deltas.push(delta) },
      ).catch((caught: unknown) => caught)) as SingleModelCallFailedAnswerError;
      expect(failure).toBeInstanceOf(SingleModelCallFailedAnswerError);
      expect(failure.usage?.usage).toMatchObject({ inputTokens: 20, outputTokens: 5 });
      expect(deltas).toEqual([]);
    }
  });

  const output = [
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hei" }] },
  ];
  test.each([
    ["no status", { error: null, output }, "Hei"],
    ["no status and an error note", { error: { message: "note" }, output }, "Hei"],
    [
      "completed and an error note",
      { status: "completed", error: { message: "note" }, output },
      "Hei",
    ],
    ["neither status nor output, error null", { error: null }, ""],
    ["neither status nor output, an empty error", { error: {} }, ""],
  ])("a compatible server that sends %s still answers", async (_name, body, text) => {
    const { client } = fakeClient({ responses: () => ({ ...body, usage: USAGE }) });
    expect(
      await runSingleModelCall({ client, provider: provider("responses"), modelId: "m" }, HI),
    ).toMatchObject({ text, finishReason: "stop" });
  });
});
