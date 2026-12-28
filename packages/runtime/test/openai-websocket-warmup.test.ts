import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenAIResponsesModel, type ModelRequest } from "@openai/agents";
import type { ResolvedModelProvider, Settings } from "@opengeni/config";
import {
  OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
  responsesTransport,
  withResponsesConversation,
} from "@opengeni/network/responses-websocket";
import {
  instrumentedModelFetch,
  openAIAgentsRequestHeaders,
  warmOpenAIResponsesWebSocket,
  type OpenAIResponsesWarmupSkip,
} from "../src/model-provider-client";
import { WORKER_RUNTIME_EXTERNALS } from "../../../scripts/assemble-server-runtime";
import { copyRuntimeDependencies } from "../../../scripts/copy-runtime-dependencies";
import { withModelTransportStartedObserver } from "../src/model-preparation-diagnostics";
import { ReplayableJsonOpenAI } from "../src/replayable-json-body";

class FakeSocket {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  constructor(readonly headers: Record<string, string>) {}
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  emit(event: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

test("an Azure OpenAI turn's warmed socket carries its first model request", async () => {
  const sockets: FakeSocket[] = [];
  const httpCalls: string[] = [];
  const transport = responsesTransport(
    async (input) => {
      httpCalls.push(String(input));
      return new Response("unexpected", { status: 500 });
    },
    {
      endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
      createSocket: (_url: string, headers: Record<string, string>) => {
        const socket = new FakeSocket(headers);
        sockets.push(socket);
        queueMicrotask(() => socket.open());
        return socket as never;
      },
      connectTimeoutMs: 1_000,
    },
  );
  // The production client shape: the transport under the instrumented fetch,
  // Azure's api-key header instead of a bearer.
  const client = new ReplayableJsonOpenAI({
    apiKey: "fixture-key",
    baseURL: "https://fixture.openai.azure.com/openai/v1",
    maxRetries: 0,
    defaultHeaders: { Authorization: null, "api-key": "fixture-key" },
    fetch: instrumentedModelFetch("azure", transport as unknown as typeof fetch, true),
  });
  const provider = { id: "azure", kind: "builtin", api: "responses" } as ResolvedModelProvider;
  const settings = { openaiResponsesWebSocketEnabled: true } as Settings;
  let dispatchCheckpoints = 0;
  const inTurn = <T>(fn: () => T) =>
    withResponsesConversation("conversation", () =>
      withModelTransportStartedObserver(() => {
        dispatchCheckpoints += 1;
      }, fn),
    );

  await inTurn(() =>
    warmOpenAIResponsesWebSocket({ provider, client, upstreamModelId: "gpt-fixture" }, settings),
  );
  // A connection only: no request, no dispatch checkpoint, no HTTP.
  expect(sockets).toHaveLength(1);
  expect(sockets[0]!.headers["api-key"]).toBe("fixture-key");
  await Bun.sleep(1);
  expect(sockets[0]!.sent).toEqual([]);
  expect(dispatchCheckpoints).toBe(0);
  expect(httpCalls).toEqual([]);

  // The model SDK's own request (its headers, including its User-Agent) must
  // find the warmed connection rather than open a second one.
  const model = new OpenAIResponsesModel(client as never, "gpt-fixture");
  const request: ModelRequest = {
    input: "hi",
    modelSettings: {},
    tools: [],
    handoffs: [],
    outputType: "text",
    tracing: false,
  };
  const events = inTurn(async () => {
    const types: string[] = [];
    for await (const event of model.getStreamedResponse(request)) types.push(event.type);
    return types;
  });
  for (let i = 0; i < 200 && !sockets[0]!.sent.length; i++) await Bun.sleep(1);
  expect(sockets).toHaveLength(1);
  expect(sockets[0]!.sent[0]).toMatchObject({ type: "response.create", model: "gpt-fixture" });
  sockets[0]!.emit({ type: "response.created", response: { id: "r1", output: [] } });
  sockets[0]!.emit({
    type: "response.completed",
    response: { id: "r1", output: [], usage: { input_tokens: 1, output_tokens: 1 } },
  });
  expect(await events).toContain("response_done");
  expect(sockets).toHaveLength(1);
  expect(dispatchCheckpoints).toBe(1);
  expect(httpCalls).toEqual([]);

  // Warming for the same model keeps the connection; another model's turn gets
  // its own, opened ahead of its first request.
  await inTurn(() =>
    warmOpenAIResponsesWebSocket({ provider, client, upstreamModelId: "gpt-fixture" }, settings),
  );
  expect(sockets).toHaveLength(1);
  await inTurn(() =>
    warmOpenAIResponsesWebSocket({ provider, client, upstreamModelId: "gpt-other" }, settings),
  );
  expect(sockets).toHaveLength(2);
  expect(sockets[0]!.readyState).toBe(3);
  expect(sockets[1]!.sent).toEqual([]);
});

test("a warm-up never sends a request over HTTP", async () => {
  const httpCalls: string[] = [];
  const client = new ReplayableJsonOpenAI({
    apiKey: "fixture-key",
    baseURL: "https://fixture.openai.azure.com/openai/v1",
    maxRetries: 0,
    fetch: instrumentedModelFetch(
      "azure",
      (async (input: RequestInfo | URL) => {
        httpCalls.push(String(input));
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
      false,
    ),
  });
  const provider = { id: "azure", kind: "builtin", api: "responses" } as ResolvedModelProvider;
  await withResponsesConversation("conversation", () =>
    warmOpenAIResponsesWebSocket({ provider, client, upstreamModelId: "gpt-fixture" }, {
      openaiResponsesWebSocketEnabled: true,
    } as Settings),
  );
  expect(httpCalls).toEqual([]);
});

test("the SDK request headers resolve without a runtime package lookup", () => {
  expect(openAIAgentsRequestHeaders()?.["User-Agent"]).toMatch(/^Agents\/JavaScript \d+\.\d+\.\d+/);
});

test("the SDK request headers resolve inside the production worker bundle", async () => {
  const runtime = await mkdtemp(join(tmpdir(), "warmup-bundle-"));
  try {
    // Stage the native external this entry loads in the worker's real layout.
    // The SDK must still resolve from the bundle, not the checkout or a download.
    await copyRuntimeDependencies(join(import.meta.dir, "../../.."), runtime, "apps/worker", [
      "sharp",
    ]);
    const outdir = join(runtime, "apps/worker/dist/process");
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "fixtures/openai-agents-request-headers-entry.ts")],
      outdir,
      target: "bun",
      format: "esm",
      splitting: true,
      external: WORKER_RUNTIME_EXTERNALS,
    });
    expect(built.success).toBe(true);
    const entry = built.outputs.find((output) => output.kind === "entry-point")!.path;
    const run = Bun.spawnSync([process.execPath, "--no-install", entry], {
      cwd: outdir,
      env: { ...process.env, NODE_PATH: "" },
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const headers = JSON.parse(run.stdout.toString().trim()) as Record<string, string> | null;
    expect(headers?.["User-Agent"]).toBe(openAIAgentsRequestHeaders()!["User-Agent"]);
  } finally {
    await rm(runtime, { recursive: true, force: true });
  }
}, 120_000);

test("a skipped warm-up says why", async () => {
  const skipped: OpenAIResponsesWarmupSkip[] = [];
  const client = new ReplayableJsonOpenAI({ apiKey: "k", maxRetries: 0 });
  const route = (api: string, kind = "builtin") => ({
    provider: { id: "p", kind, api } as ResolvedModelProvider,
    client,
    upstreamModelId: "m",
  });
  const enabled = { openaiResponsesWebSocketEnabled: true } as Settings;
  await warmOpenAIResponsesWebSocket(
    route("responses"),
    { openaiResponsesWebSocketEnabled: false } as Settings,
    (reason) => skipped.push(reason),
  );
  await warmOpenAIResponsesWebSocket(route("chat"), enabled, (reason) => skipped.push(reason));
  await warmOpenAIResponsesWebSocket(route("responses", "codex-subscription"), enabled, (reason) =>
    skipped.push(reason),
  );
  expect(skipped).toEqual(["websocket_disabled", "not_responses_api", "subscription_provider"]);
});
