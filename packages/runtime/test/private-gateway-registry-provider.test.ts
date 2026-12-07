// A deployment-configured registry provider (OPENGENI_MODEL_PROVIDERS_JSON)
// that points at an OpenAI-compatible gateway on a private address, such as a
// LiteLLM proxy inside the cluster. Every test parses real environment values
// with getSettings as a production deployment, and sends requests through the
// run-scoped model router a turn uses (MultiProviderModelProvider) to a stub
// gateway listening on loopback, which the outbound policy treats like any
// other private address.
//
// What these pin:
// - the operator's registry base URL is not subject to the private-target
//   rule: it works with OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS
//   and OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS off or on;
// - that setting gates a connection added in the console (a custom
//   endpoint), which is refused at the same address while it is off;
// - `api: "chat"` and `api: "responses"`, `apiKeyEnv`, `defaultHeaders`,
//   `upstreamModelId`, and both stream idle bounds on this route.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Agent, Runner, tool } from "@openai/agents";
import { configuredProviders, getSettings, withDirectModelProviders } from "@opengeni/config";
import { directModelConnectionSpec } from "@opengeni/contracts";
import { z } from "zod";

import { startGateway, type Gateway } from "./openai-compatible-gateway-fixture";
import {
  buildProviderClient,
  classifyModelStreamIdleTimeoutError,
  MultiProviderModelProvider,
} from "../src/index";

// Unique to this file: configuredProviders resolves `apiKeyEnv` from the
// process environment at request time, as the API and workers do.
const GATEWAY_KEY_ENV = "OPENGENI_TEST_PRIVATE_GATEWAY_KEY_FIXTURE";
const GATEWAY_KEY = "sk-private-gateway-fixture";
const PRODUCT_MODEL = "gateway/fixture-model";
const UPSTREAM_MODEL = "fixture-upstream-model";
const DEPLOYMENT_OPENAI_KEY = "sk-deployment-openai-must-not-leak";

const encoder = new TextEncoder();

type PrivateTargetFlags = { modelEndpoints: boolean; integrations: boolean };

/** A production deployment's settings, parsed from environment values. */
function productionSettings(
  gateway: Gateway,
  flags: PrivateTargetFlags,
  provider: Record<string, unknown> = {},
  environment: Record<string, string> = {},
) {
  return getSettings({
    OPENGENI_ENVIRONMENT: "production",
    OPENGENI_OPENAI_API_KEY: DEPLOYMENT_OPENAI_KEY,
    OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS: String(flags.modelEndpoints),
    OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS: String(flags.integrations),
    [GATEWAY_KEY_ENV]: GATEWAY_KEY,
    OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
      {
        id: "private-gateway",
        label: "Private gateway",
        baseUrl: gateway.baseUrl,
        apiKeyEnv: GATEWAY_KEY_ENV,
        defaultHeaders: { "x-gateway-team": "platform" },
        models: [
          {
            id: PRODUCT_MODEL,
            upstreamModelId: UPSTREAM_MODEL,
            label: "Fixture",
          },
        ],
        ...provider,
      },
    ]),
    ...environment,
  });
}

const FLAGS_OFF: PrivateTargetFlags = {
  modelEndpoints: false,
  integrations: false,
};
const FLAG_CASES: Array<{ name: string; flags: PrivateTargetFlags }> = [
  { name: "both private-target settings off", flags: FLAGS_OFF },
  {
    name: "OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS on",
    flags: { modelEndpoints: true, integrations: false },
  },
];

let previousGatewayKey: string | undefined;
beforeAll(() => {
  previousGatewayKey = process.env[GATEWAY_KEY_ENV];
  process.env[GATEWAY_KEY_ENV] = GATEWAY_KEY;
});
afterAll(() => {
  if (previousGatewayKey === undefined) delete process.env[GATEWAY_KEY_ENV];
  else process.env[GATEWAY_KEY_ENV] = previousGatewayKey;
});

const gateways: Gateway[] = [];
function startedGateway(respond?: Parameters<typeof startGateway>[0]): Gateway {
  const started = startGateway(respond);
  gateways.push(started);
  return started;
}
afterEach(() => {
  for (const started of gateways.splice(0)) started.stop();
});

/** One streamed agent run with a function tool, routed by model name as a turn is. */
async function runToolTurn(settings: ReturnType<typeof getSettings>) {
  const lookups: string[] = [];
  const agent = new Agent({
    name: "Fixture",
    instructions: "Answer from the order lookup.",
    model: PRODUCT_MODEL,
    tools: [
      tool({
        name: "lookup_order",
        description: "Look up an order by its id.",
        parameters: z.object({ orderId: z.string() }),
        execute: async ({ orderId }) => {
          lookups.push(orderId);
          return `Order ${orderId} shipped on Tuesday.`;
        },
      }),
    ],
  });
  const runner = new Runner({
    modelProvider: new MultiProviderModelProvider(settings),
    tracingDisabled: true,
  });
  const result = await runner.run(agent, "Where is order A-17?", {
    stream: true,
  });
  let streamedText = "";
  for await (const event of result) {
    if (
      event.type === "raw_model_stream_event" &&
      event.data.type === "output_text_delta" &&
      typeof event.data.delta === "string"
    ) {
      streamedText += event.data.delta;
    }
  }
  await result.completed;
  return { finalOutput: result.finalOutput, streamedText, lookups };
}

describe("a registry provider on a private address serves a turn", () => {
  for (const { name, flags } of FLAG_CASES) {
    test(`Chat Completions: a streamed tool call and a streamed answer, with ${name}`, async () => {
      const stub = startedGateway();
      const settings = productionSettings(stub, flags);
      expect(settings.environment).toBe("production");
      expect(settings.modelEndpointsAllowPrivateNetworkTargets).toBe(flags.modelEndpoints);
      expect(settings.integrationsAllowPrivateNetworkTargets).toBe(false);

      const turn = await runToolTurn(settings);

      expect(turn.lookups).toEqual(["A-17"]);
      expect(turn.finalOutput).toBe("Order A-17 has shipped.");
      expect(turn.streamedText).toBe("Order A-17 has shipped.");
      expect(stub.requests).toHaveLength(2);
      for (const request of stub.requests) {
        expect(request.path).toBe("/v1/chat/completions");
        // The key named by apiKeyEnv, never the deployment's OpenAI key.
        expect(request.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
        expect(request.team).toBe("platform");
        expect(request.body.model).toBe(UPSTREAM_MODEL);
        expect(request.body.stream).toBe(true);
        expect(request.body.tools.map((entry: any) => entry.function.name)).toEqual([
          "lookup_order",
        ]);
      }
      // The second request replays the call and carries the tool's result.
      const replay = stub.requests[1]!.body.messages;
      const call = replay.find((message: any) => message.tool_calls?.length);
      expect(call.tool_calls[0]).toMatchObject({
        id: "call_lookup_1",
        function: { name: "lookup_order", arguments: '{"orderId":"A-17"}' },
      });
      expect(replay.at(-1)).toMatchObject({
        role: "tool",
        tool_call_id: "call_lookup_1",
        content: "Order A-17 shipped on Tuesday.",
      });
    });

    test(`Responses: a streamed tool call and a streamed answer, with ${name}`, async () => {
      const stub = startedGateway();
      const turn = await runToolTurn(productionSettings(stub, flags, { api: "responses" }));

      expect(turn.lookups).toEqual(["A-17"]);
      expect(turn.finalOutput).toBe("Order A-17 has shipped.");
      expect(turn.streamedText).toBe("Order A-17 has shipped.");
      expect(stub.requests).toHaveLength(2);
      for (const request of stub.requests) {
        // Plain HTTP: the Responses WebSocket transport is only for OpenAI and Azure hosts.
        expect(request.path).toBe("/v1/responses");
        expect(request.authorization).toBe(`Bearer ${GATEWAY_KEY}`);
        expect(request.team).toBe("platform");
        expect(request.body.model).toBe(UPSTREAM_MODEL);
        expect(request.body.stream).toBe(true);
        expect(request.body.tools.map((entry: any) => entry.name)).toEqual(["lookup_order"]);
      }
      const replay = stub.requests[1]!.body.input;
      expect(replay.find((item: any) => item.type === "function_call")).toMatchObject({
        call_id: "call_lookup_1",
        name: "lookup_order",
      });
      expect(replay.at(-1)).toMatchObject({
        type: "function_call_output",
        call_id: "call_lookup_1",
        output: "Order A-17 shipped on Tuesday.",
      });
    });
  }

  test('a keyless gateway is `kind: "anonymous"` and receives no Authorization header', async () => {
    const stub = startedGateway();
    const settings = productionSettings(stub, FLAGS_OFF, {
      kind: "anonymous",
      apiKeyEnv: undefined,
      defaultHeaders: undefined,
    });
    const turn = await runToolTurn(settings);
    expect(turn.finalOutput).toBe("Order A-17 has shipped.");
    expect(stub.requests.map((request) => request.authorization)).toEqual([null, null]);
  });

  test("the SDK retries a gateway 5xx within OPENGENI_OPENAI_MAX_RETRIES", async () => {
    let refused = false;
    const stub = startedGateway(() => {
      if (refused) return undefined;
      refused = true;
      return Response.json(
        { error: { message: "upstream unavailable", type: "server_error" } },
        { status: 503, headers: { "retry-after-ms": "1" } },
      );
    });
    const settings = productionSettings(stub, FLAGS_OFF, {}, { OPENGENI_OPENAI_MAX_RETRIES: "1" });
    const client = new MultiProviderModelProvider(settings).resolveBinding(PRODUCT_MODEL).client;
    const completion = await client.chat.completions.create({
      model: UPSTREAM_MODEL,
      messages: [{ role: "user", content: "Hi" }],
      stream: true,
    });
    let toolCalls = 0;
    for await (const event of completion) {
      toolCalls += event.choices[0]?.delta.tool_calls?.filter((call) => call.id).length ?? 0;
    }
    // The refused request and its one retry; the retry was answered.
    expect(stub.requests).toHaveLength(2);
    expect(toolCalls).toBe(1);
  });
});

describe("EU-only inference", () => {
  test("a gateway with no declared residency is refused before any request", async () => {
    const stub = startedGateway();
    // An organization's EU-only setting reaches a turn on its settings.
    const settings = {
      ...productionSettings(stub, FLAGS_OFF),
      requiredModelGeography: "eu" as const,
    };
    const failure = await runToolTurn(settings).then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(failure?.name).toBe("InferenceRegionRestrictedError");
    expect(stub.requests).toHaveLength(0);
  });
});

describe("the private-target setting gates console connections, not the registry", () => {
  const connection = {
    id: "00000000-0000-4000-8000-0000000ce074",
    version: 1,
    subjectId: null,
    kind: "api_key",
    status: "active",
    providerDomain: "gateway.example.com",
    metadata: {
      credentialRole: "direct_openai_compatible",
      directModelProvider: {
        provider: "openai_compatible",
        baseUrl: "https://gateway.example.com/v1",
        model: UPSTREAM_MODEL,
      },
    },
  };
  const spec = directModelConnectionSpec(connection)!;

  /** The same gateway, connected in the console as a workspace's custom endpoint. */
  async function consoleEndpointCall(stub: Gateway, flags: PrivateTargetFlags) {
    const settings = withDirectModelProviders(productionSettings(stub, flags), [
      { ...connection, apiKey: "workspace-endpoint-key" },
    ]);
    const provider = configuredProviders(settings).find(
      (candidate) => candidate.id === spec.providerId,
    )!;
    expect(provider.kind).toBe("direct-compatible-workspace");
    const client = buildProviderClient({ ...provider, baseUrl: stub.baseUrl }, settings);
    return await client.chat.completions
      .create({
        model: UPSTREAM_MODEL,
        messages: [{ role: "user", content: "Hi" }],
        stream: true,
      })
      .then(
        async (stream) => {
          for await (const _event of stream) {
            // Drain.
          }
          return null;
        },
        (error: unknown) => error as Error & { cause?: Error },
      );
  }

  test("off: the console endpoint is refused before any request; the registry provider at the same address works", async () => {
    const stub = startedGateway();
    const refusal = await consoleEndpointCall(stub, FLAGS_OFF);
    expect(refusal).toBeInstanceOf(Error);
    expect(String(refusal?.cause?.message ?? refusal?.message)).toMatch(
      /must use https|private or special-use network address/,
    );
    expect(stub.requests).toHaveLength(0);

    const turn = await runToolTurn(productionSettings(stub, FLAGS_OFF));
    expect(turn.finalOutput).toBe("Order A-17 has shipped.");
    expect(stub.requests).toHaveLength(2);
  });

  test("on: the console endpoint reaches the same private address", async () => {
    const stub = startedGateway();
    expect(
      await consoleEndpointCall(stub, {
        modelEndpoints: true,
        integrations: false,
      }),
    ).toBe(null);
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]).toMatchObject({
      path: "/v1/chat/completions",
      authorization: "Bearer workspace-endpoint-key",
    });
  });
});

describe("stream idle bounds on a registry provider", () => {
  /** A gateway that sends one chunk of a streamed answer and then goes silent. */
  function stalledGateway(): Gateway {
    return startedGateway(
      (request) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(firstChunk(request.body.model));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
  }

  /**
   * A gateway that sends one chunk of a streamed answer and then only SSE
   * comments, more often than the byte-idle limit, until the client hangs up.
   */
  function keepaliveOnlyGateway(intervalMs: number): Gateway {
    let timer: ReturnType<typeof setInterval> | undefined;
    return startedGateway(
      (request) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(firstChunk(request.body.model));
              timer = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": keep-alive\n\n"));
                } catch {
                  clearInterval(timer);
                }
              }, intervalMs);
            },
            cancel() {
              clearInterval(timer);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
  }

  function firstChunk(model: unknown): Uint8Array {
    return encoder.encode(
      `data: ${JSON.stringify({
        id: "chatcmpl-stalled",
        object: "chat.completion.chunk",
        created: 0,
        model,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "Or" },
            finish_reason: null,
          },
        ],
      })}\n\n`,
    );
  }

  async function stalledStreamFailure(settings: ReturnType<typeof getSettings>) {
    const client = new MultiProviderModelProvider(settings).resolveBinding(PRODUCT_MODEL).client;
    const startedAt = performance.now();
    let received = "";
    let failure: unknown;
    try {
      const stream = await client.chat.completions.create({
        model: UPSTREAM_MODEL,
        messages: [{ role: "user", content: "Hi" }],
        stream: true,
      });
      for await (const event of stream) received += event.choices[0]?.delta.content ?? "";
    } catch (error) {
      failure = error;
    }
    return { received, failure, elapsedMs: performance.now() - startedAt };
  }

  test("the provider's own streamIdleTimeoutMs ends a stalled stream with the typed error", async () => {
    const stub = stalledGateway();
    const settings = productionSettings(stub, FLAGS_OFF, {
      streamIdleTimeoutMs: 150,
      streamProgressTimeoutMs: 150,
    });
    // The deployment default (five minutes) is not what ended it.
    expect(settings.modelStreamIdleTimeoutMs).toBe(300_000);
    const { received, failure, elapsedMs } = await stalledStreamFailure(settings);
    expect(received).toBe("Or");
    expect(classifyModelStreamIdleTimeoutError(failure)).toMatchObject({
      provider: "private-gateway",
      kind: "bytes",
      idleTimeoutMs: 150,
    });
    expect(elapsedMs).toBeLessThan(5_000);
    // A stalled stream is not retried by the SDK: one request reached the gateway.
    expect(stub.requests).toHaveLength(1);
  });

  test("keepalive-only traffic ends at the provider's own streamProgressTimeoutMs", async () => {
    // SSE comments every 40 ms keep the 150 ms byte bound satisfied, so only
    // the progress bound can end this stream.
    const stub = keepaliveOnlyGateway(40);
    const settings = productionSettings(stub, FLAGS_OFF, {
      streamIdleTimeoutMs: 150,
      streamProgressTimeoutMs: 600,
    });
    // The deployment default (ten minutes) is not what ended it.
    expect(settings.modelStreamProgressTimeoutMs).toBe(600_000);
    const { received, failure, elapsedMs } = await stalledStreamFailure(settings);
    expect(received).toBe("Or");
    expect(classifyModelStreamIdleTimeoutError(failure)).toMatchObject({
      provider: "private-gateway",
      kind: "progress",
      idleTimeoutMs: 600,
    });
    expect(elapsedMs).toBeGreaterThanOrEqual(550);
    expect(elapsedMs).toBeLessThan(5_000);
    expect(stub.requests).toHaveLength(1);
  });

  test("without an override the deployment's OPENGENI_MODEL_STREAM_IDLE_TIMEOUT_MS applies", async () => {
    const stub = stalledGateway();
    const settings = productionSettings(
      stub,
      FLAGS_OFF,
      {},
      {
        OPENGENI_MODEL_STREAM_IDLE_TIMEOUT_MS: "150",
        OPENGENI_MODEL_STREAM_PROGRESS_TIMEOUT_MS: "150",
      },
    );
    const { failure } = await stalledStreamFailure(settings);
    expect(classifyModelStreamIdleTimeoutError(failure)).toMatchObject({
      provider: "private-gateway",
      kind: "bytes",
      idleTimeoutMs: 150,
    });
  });
});
