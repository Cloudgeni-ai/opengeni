import { describe, expect, test } from "bun:test";
import { codexRequestStorage, codexSubscriptionFetch } from "@opengeni/codex";
import { xaiSubscriptionFetch, xaiSubscriptionRequestStorage } from "@opengeni/xai-subscription";
import OpenAI from "openai";
import {
  type UnsuccessfulModelResponse,
  withModelCallLifecycle,
} from "../src/model-request-capture";
import { OpenGeniResponsesModel } from "../src/model-provider-routing";
import { modelResponseUsageFromResponse } from "../src/run-events";

// The subscription transports throw a failed terminal event instead of
// yielding it. The usage it carries must still be recorded, once, exactly.

const usage = {
  input_tokens: 1200,
  input_tokens_details: { cached_tokens: 1000 },
  output_tokens: 40,
  output_tokens_details: { reasoning_tokens: 30 },
  total_tokens: 1240,
};
const created = {
  type: "response.created",
  response: { id: "resp_1", status: "in_progress", output: [], usage: null },
};
const delta = {
  type: "response.output_text.delta",
  item_id: "msg_1",
  output_index: 0,
  delta: "Hello",
};

type Transport = "codex" | "xai";

async function run(transport: Transport, events: unknown[]) {
  const pending = [...events];
  const base = async () =>
    new Response(
      new ReadableStream({
        // One event per read, as they arrive from a provider.
        async pull(controller) {
          const event = pending.shift();
          if (!event) return controller.close();
          await Bun.sleep(1);
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  const model = new OpenGeniResponsesModel(
    new OpenAI({
      apiKey: "fixture",
      baseURL:
        transport === "codex"
          ? "https://chatgpt.com/backend-api/codex"
          : "https://cli-chat-proxy.grok.com/v1",
      fetch: (transport === "codex"
        ? codexSubscriptionFetch(base)
        : xaiSubscriptionFetch(base)) as typeof fetch,
      maxRetries: 0,
    }),
    transport === "codex" ? "gpt-5.6-sol" : "supergrok/grok-4.6",
    {
      id: transport,
      label: "Fixture",
      api: "responses",
      kind: transport === "codex" ? "codex-subscription" : "xai-subscription",
      builtin: true,
    },
  );
  const reports: UnsuccessfulModelResponse[] = [];
  let error: unknown;
  const drain = async () => {
    await withModelCallLifecycle(
      { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
      async () => {
        try {
          for await (const _event of model.getStreamedResponse({
            input: "hello",
            modelSettings: {},
            tools: [],
            handoffs: [],
            outputType: "text",
            tracing: false,
          })) {
            // Drain.
          }
        } catch (caught) {
          error = caught;
        }
      },
    );
  };
  if (transport === "codex") {
    await codexRequestStorage.run(
      {
        clientVersion: "0.1.0",
        sessionId: "session-1",
        installationId: "install-1",
        turnId: "turn-1",
        getToken: async () => ({ accessToken: "a", chatgptAccountId: "b", isFedramp: false }),
        refresh: async () => ({ accessToken: "a", chatgptAccountId: "b", isFedramp: false }),
        resolveModel: (slug) => slug,
      },
      drain,
    );
  } else {
    await xaiSubscriptionRequestStorage.run(
      {
        clientVersion: "1.0.1",
        sessionId: "session-1",
        turnId: "turn-1",
        getToken: async () => ({ accessToken: "a", userId: "u" }),
        refresh: async () => ({ accessToken: "a", userId: "u" }),
        resolveModel: (slug) => slug,
      },
      drain,
    );
  }
  return { reports, error };
}

const terminal = (status: "failed" | "incomplete", withUsage = true) => ({
  type: `response.${status}`,
  response: {
    id: "resp_1",
    status,
    output: [],
    ...(withUsage ? { usage } : {}),
    ...(status === "failed"
      ? { error: { code: "server_error", message: "failed" } }
      : { incomplete_details: { reason: "max_output_tokens" } }),
  },
});

describe.each(["codex", "xai"] as const)("%s terminal usage", (transport) => {
  for (const status of ["failed", "incomplete"] as const) {
    test(`a thrown ${status} terminal reports the provider's own usage once`, async () => {
      const { reports, error } = await run(transport, [created, delta, terminal(status)]);
      expect(error).toBeInstanceOf(Error);
      expect(reports.map((report) => report.status)).toEqual([status]);
      const [report] = reports;
      const reported = modelResponseUsageFromResponse(
        (report as { response?: unknown }).response as never,
      );
      expect(reported?.responseId).toBe("resp_1");
      expect(reported?.usage.inputTokens).toBe(1200);
      expect(reported?.usage.inputTokensDetails?.cached_tokens).toBe(1000);
      expect(reported?.usage.outputTokens).toBe(40);
      // Bookkeeping never leaks into what a log or a stored failure copies.
      expect(JSON.stringify(error)).not.toContain("terminalResponse");
    });
  }

  test("a terminal that opens the stream still reports its usage", async () => {
    const { reports } = await run(transport, [terminal("failed")]);
    expect(reports.map((report) => report.status)).toEqual(["failed"]);
  });

  test("a terminal without usage keeps the interruption estimate", async () => {
    const { reports } = await run(transport, [created, delta, terminal("failed", false)]);
    expect(reports).toEqual([
      { status: "interrupted", responseId: "resp_1", streamedText: "Hello" },
    ]);
  });
});
