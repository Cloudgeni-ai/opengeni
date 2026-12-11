// Live end-to-end against a real LiteLLM proxy container, with no model
// provider key. Not part of the unit run (the file is not a `.test.ts`): it
// needs Docker and pulls the LiteLLM image. Run it with
//
//   bun test ./packages/runtime/test/litellm-gateway.e2e.ts
//
// It starts the proxy with a generated config and sends requests the way a
// turn does: environment values parsed by getSettings as a production
// deployment, a registry provider (OPENGENI_MODEL_PROVIDERS_JSON) whose base
// URL is the proxy, and the run-scoped model router. The proxy serves
//
//   - `mock-chat` and `mock-tool-call`: LiteLLM's built-in mock responses
//     (`mock_response`, `mock_tool_calls`), so LiteLLM itself produces the
//     answer and the tool call;
//   - `upstream-fixture`: an OpenAI-compatible stub on this computer that
//     LiteLLM forwards to, for a whole streamed tool loop (call, result,
//     answer) carried by LiteLLM in both directions.
//
// LiteLLM's mock mode has limits of its own, seen on the pinned image
// (LiteLLM 1.112.1): a streamed `mock_tool_calls` reply carries no tool call,
// and a streamed mock on /v1/responses fails inside LiteLLM. So the mock tool
// call and the Responses mock are requested without streaming, and streamed
// tool calls are covered through `upstream-fixture`.
//
// Set OPENGENI_LITELLM_IMAGE to try another LiteLLM image.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, Runner, tool } from "@openai/agents";
import { getSettings } from "@opengeni/config";
import { z } from "zod";

import { startGateway, type Gateway } from "./openai-compatible-gateway-fixture";
import { MultiProviderModelProvider } from "../src/index";

const LITELLM_IMAGE =
  process.env.OPENGENI_LITELLM_IMAGE ??
  "docker.litellm.ai/berriai/litellm@sha256:2a7674629d3fe9307c7906a2d72488de6a875e27228fbe0332756753ec4d24b2";
// Local fixture values for a throwaway container; not credentials for anything.
const LITELLM_MASTER_KEY = "sk-litellm-e2e-local-master";
const GATEWAY_KEY_ENV = "OPENGENI_TEST_LITELLM_E2E_KEY";
const MOCK_ANSWER = "Order A-17 has shipped.";

function docker(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString().trim(),
    stderr: result.stderr.toString().trim(),
  };
}

let upstream: Gateway;
let container: string | undefined;
let configDirectory: string | undefined;
let proxyBaseUrls: { published: string; containerAddress: string | null };
let previousKey: string | undefined;

async function answers(baseUrl: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl.replace(/\/v1$/, "")}/health/liveliness`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  if (!docker(["version", "--format", "{{.Server.Version}}"]).ok) {
    throw new Error("The LiteLLM end-to-end run needs a running Docker daemon");
  }
  previousKey = process.env[GATEWAY_KEY_ENV];
  process.env[GATEWAY_KEY_ENV] = LITELLM_MASTER_KEY;
  // LiteLLM reaches the stub from inside its container.
  upstream = startGateway(undefined, "0.0.0.0");
  // A closed local port: if LiteLLM ever skips its mock and calls the model's
  // provider, the request is refused here instead of leaving this computer.
  const mockApiBase = "      api_base: http://127.0.0.1:9/v1";
  configDirectory = mkdtempSync(join(tmpdir(), "opengeni-litellm-e2e-"));
  writeFileSync(
    join(configDirectory, "config.yaml"),
    [
      "model_list:",
      "  - model_name: mock-chat",
      "    litellm_params:",
      "      model: openai/mock-chat",
      mockApiBase,
      "      api_key: sk-not-a-real-key",
      `      mock_response: "${MOCK_ANSWER}"`,
      "  - model_name: mock-tool-call",
      "    litellm_params:",
      "      model: openai/mock-tool-call",
      mockApiBase,
      "      api_key: sk-not-a-real-key",
      "      mock_tool_calls:",
      "        - id: call_lookup_1",
      "          type: function",
      "          function:",
      "            name: lookup_order",
      `            arguments: '{"orderId":"A-17"}'`,
      "  - model_name: upstream-fixture",
      "    litellm_params:",
      "      model: openai/fixture-upstream-model",
      `      api_base: http://host.docker.internal:${upstream.port}/v1`,
      "      api_key: sk-not-a-real-key",
      "general_settings:",
      `  master_key: ${LITELLM_MASTER_KEY}`,
      "",
    ].join("\n"),
  );
  const started = docker([
    "run",
    "--detach",
    "--rm",
    "--publish",
    "127.0.0.1::4000",
    "--add-host",
    "host.docker.internal:host-gateway",
    "--volume",
    `${join(configDirectory, "config.yaml")}:/app/config.yaml:ro`,
    LITELLM_IMAGE,
    "--config",
    "/app/config.yaml",
    "--port",
    "4000",
  ]);
  if (!started.ok) throw new Error(`docker run failed: ${started.stderr}`);
  container = started.stdout;
  const port = docker(["port", container, "4000/tcp"]).stdout.split(":").at(-1);
  const published = `http://127.0.0.1:${port}/v1`;
  const deadline = Date.now() + 180_000;
  while (!(await answers(published, 2_000))) {
    if (Date.now() > deadline) {
      throw new Error(
        `LiteLLM did not start: ${docker(["logs", "--tail", "40", container]).stderr}`,
      );
    }
    await Bun.sleep(1_000);
  }
  // Where the container's own (RFC 1918) address is routable from here, use
  // it too: that is the address a private gateway has in a cluster.
  const address = docker([
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    container,
  ]).stdout;
  const direct = address ? `http://${address}:4000/v1` : null;
  proxyBaseUrls = {
    published,
    containerAddress: direct && (await answers(direct, 2_000)) ? direct : null,
  };
  console.info(
    `[litellm-e2e] image ${LITELLM_IMAGE}; proxy at ${published}` +
      (proxyBaseUrls.containerAddress
        ? ` and ${proxyBaseUrls.containerAddress}`
        : `; container address ${address || "unknown"} is not routable from this computer`),
  );
}, 240_000);

afterAll(() => {
  if (container) docker(["rm", "--force", container]);
  upstream?.stop();
  if (configDirectory) rmSync(configDirectory, { recursive: true, force: true });
  if (previousKey === undefined) delete process.env[GATEWAY_KEY_ENV];
  else process.env[GATEWAY_KEY_ENV] = previousKey;
});

function settingsFor(baseUrl: string, api: "chat" | "responses") {
  return getSettings({
    OPENGENI_ENVIRONMENT: "production",
    // Neither private-target setting is on: the registry does not need them.
    OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS: "false",
    OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS: "false",
    OPENGENI_OPENAI_API_KEY: "sk-deployment-openai-must-not-leak",
    [GATEWAY_KEY_ENV]: LITELLM_MASTER_KEY,
    OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
      {
        id: `litellm-${api}`,
        label: "LiteLLM",
        api,
        baseUrl,
        apiKeyEnv: GATEWAY_KEY_ENV,
        models: [
          { id: "litellm/mock-chat", upstreamModelId: "mock-chat" },
          { id: "litellm/mock-tool-call", upstreamModelId: "mock-tool-call" },
          { id: "litellm/upstream-fixture", upstreamModelId: "upstream-fixture" },
        ],
      },
    ]),
  });
}

async function runTurn(
  settings: ReturnType<typeof getSettings>,
  model: string,
  options: { tools: boolean; stopAtFirstTool?: boolean; stream?: boolean },
) {
  const lookups: string[] = [];
  const agent = new Agent({
    name: "Fixture",
    instructions: "Answer from the order lookup.",
    model,
    ...(options.tools
      ? {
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
        }
      : {}),
    // A mock that always answers with a tool call would loop forever.
    ...(options.stopAtFirstTool ? { toolUseBehavior: "stop_on_first_tool" as const } : {}),
  });
  const runner = new Runner({
    modelProvider: new MultiProviderModelProvider(settings),
    tracingDisabled: true,
  });
  if (options.stream === false) {
    const result = await runner.run(agent, "Where is order A-17?");
    return { finalOutput: result.finalOutput, streamedText: null, lookups };
  }
  const result = await runner.run(agent, "Where is order A-17?", { stream: true });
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

describe("a real LiteLLM proxy as a registry provider", () => {
  test("Chat Completions: a streamed answer from LiteLLM's mock response", async () => {
    const turn = await runTurn(settingsFor(proxyBaseUrls.published, "chat"), "litellm/mock-chat", {
      tools: false,
    });
    expect(turn.finalOutput).toBe(MOCK_ANSWER);
    expect(turn.streamedText).toBe(MOCK_ANSWER);
  }, 60_000);

  test("Chat Completions: a tool call from LiteLLM's mock tool calls runs the tool", async () => {
    const turn = await runTurn(
      settingsFor(proxyBaseUrls.published, "chat"),
      "litellm/mock-tool-call",
      { tools: true, stopAtFirstTool: true, stream: false },
    );
    expect(turn.lookups).toEqual(["A-17"]);
    expect(turn.finalOutput).toBe("Order A-17 shipped on Tuesday.");
  }, 60_000);

  test("Responses: an answer from LiteLLM's mock response", async () => {
    const turn = await runTurn(
      settingsFor(proxyBaseUrls.published, "responses"),
      "litellm/mock-chat",
      { tools: false, stream: false },
    );
    expect(turn.finalOutput).toBe(MOCK_ANSWER);
  }, 60_000);

  for (const api of ["chat", "responses"] as const) {
    const endpoint = api === "chat" ? "Chat Completions" : "Responses";

    test(`${endpoint}: a whole streamed tool loop through LiteLLM to an upstream`, async () => {
      const before = upstream.requests.length;
      const turn = await runTurn(
        settingsFor(proxyBaseUrls.published, api),
        "litellm/upstream-fixture",
        { tools: true },
      );
      expect(turn.lookups).toEqual(["A-17"]);
      expect(turn.finalOutput).toBe(MOCK_ANSWER);
      expect(turn.streamedText).toBe(MOCK_ANSWER);
      // What LiteLLM sent on: the same API, its own upstream model and key,
      // our tool, and (on the second request) the tool result.
      const forwarded = upstream.requests.slice(before);
      expect(forwarded).toHaveLength(2);
      for (const request of forwarded) {
        expect(request.path).toBe(api === "chat" ? "/v1/chat/completions" : "/v1/responses");
        expect(request.body.model).toBe("fixture-upstream-model");
        expect(request.body.stream).toBe(true);
        expect(request.authorization).toBe("Bearer sk-not-a-real-key");
        expect(JSON.stringify(request.body.tools)).toContain("lookup_order");
      }
      expect(JSON.stringify(forwarded[1]!.body)).toContain("Order A-17 shipped on Tuesday.");
    }, 60_000);
  }

  test("a wrong key is refused by LiteLLM and fails the request", async () => {
    process.env[GATEWAY_KEY_ENV] = "sk-wrong-key";
    try {
      const failure = await runTurn(
        // A distinct provider id, so no client built with the right key is reused.
        getSettings({
          OPENGENI_ENVIRONMENT: "production",
          OPENGENI_OPENAI_API_KEY: "sk-deployment-openai-must-not-leak",
          [GATEWAY_KEY_ENV]: "sk-wrong-key",
          OPENGENI_OPENAI_MAX_RETRIES: "0",
          OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
            {
              id: "litellm-wrong-key",
              baseUrl: proxyBaseUrls.published,
              apiKeyEnv: GATEWAY_KEY_ENV,
              models: [{ id: "litellm/mock-chat", upstreamModelId: "mock-chat" }],
            },
          ]),
        }),
        "litellm/mock-chat",
        { tools: false },
      ).then(
        () => null,
        (error: unknown) => error as { status?: number; cause?: { status?: number } },
      );
      expect(failure).not.toBeNull();
      expect(failure?.status ?? failure?.cause?.status).toBe(401);
    } finally {
      process.env[GATEWAY_KEY_ENV] = LITELLM_MASTER_KEY;
    }
  }, 60_000);

  test("the proxy's own private address works where it is routable", async () => {
    if (!proxyBaseUrls.containerAddress) {
      console.warn("[litellm-e2e] container address not routable here; covered on loopback only");
      return;
    }
    expect(new URL(proxyBaseUrls.containerAddress).hostname).toMatch(
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/,
    );
    const turn = await runTurn(
      settingsFor(proxyBaseUrls.containerAddress, "chat"),
      "litellm/upstream-fixture",
      { tools: true },
    );
    expect(turn.lookups).toEqual(["A-17"]);
    expect(turn.finalOutput).toBe(MOCK_ANSWER);
  }, 60_000);
});
