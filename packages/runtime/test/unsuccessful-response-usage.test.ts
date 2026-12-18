import { describe, expect, test } from "bun:test";
import { getOrCreateTrace } from "@openai/agents-core";
import OpenAI from "openai";
import { OpenGeniResponsesModel } from "../src/model-provider-routing";
import { ModelPreemption } from "../src/model-preemption";
import {
  withModelCallLifecycle,
  type UnsuccessfulModelResponse,
} from "../src/model-request-capture";
import { ResponsesStreamingTerminalError } from "../src/responses-terminal-error";
import { modelResponseUsageFromResponse } from "../src/run-events";

// The provider bills the tokens a failed or incomplete response reports. The
// Agents SDK throws before its response_done, so the usage must be reported
// from the transport before the request fails.

const usage = {
  input_tokens: 1200,
  input_tokens_details: { cached_tokens: 1000 },
  output_tokens: 40,
  output_tokens_details: { reasoning_tokens: 30 },
  total_tokens: 1240,
};

function sse(events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function model(
  fetch: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
  kind: "api-key" | "codex-subscription" = "api-key",
) {
  return new OpenGeniResponsesModel(
    new OpenAI({ apiKey: "fixture", fetch: fetch as typeof globalThis.fetch, maxRetries: 0 }),
    "fixture",
    {
      id: kind === "api-key" ? "openai" : "codex",
      label: "Fixture",
      api: "responses",
      kind,
      builtin: true,
    },
  );
}

const request = {
  input: "hello",
  modelSettings: {},
  tools: [],
  handoffs: [],
  outputType: "text" as const,
  tracing: false as const,
};

async function streamReports(
  responsesModel: OpenGeniResponsesModel,
): Promise<{ reports: UnsuccessfulModelResponse[]; error: unknown; types: string[] }> {
  const reports: UnsuccessfulModelResponse[] = [];
  const types: string[] = [];
  let error: unknown;
  await withModelCallLifecycle(
    {
      onUnsuccessfulModelResponse: async (report) => {
        reports.push(report);
      },
    },
    async () => {
      try {
        for await (const event of responsesModel.getStreamedResponse(request)) {
          types.push(event.type);
        }
      } catch (caught) {
        error = caught;
      }
    },
  );
  return { reports, error, types };
}

const created = {
  type: "response.created",
  response: { id: "resp_1", status: "in_progress", output: [], usage: null },
};

describe("usage of unsuccessful Responses terminals", () => {
  test("a failed response reports its usage before the request fails", async () => {
    const { reports, error } = await streamReports(
      model(async () =>
        sse([
          created,
          {
            type: "response.failed",
            response: {
              id: "resp_1",
              status: "failed",
              output: [],
              usage,
              error: { code: "server_error", message: "failed" },
            },
          },
        ]),
      ),
    );
    expect(error).toBeInstanceOf(ResponsesStreamingTerminalError);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.status).toBe("failed");
    const reported = modelResponseUsageFromResponse(reports[0]!.response);
    expect(reported?.responseId).toBe("resp_1");
    expect(reported?.usage.inputTokens).toBe(1200);
    expect(reported?.usage.outputTokens).toBe(40);
  });

  test("an incomplete response reports its usage before the SDK rejects it", async () => {
    const { reports, error, types } = await streamReports(
      model(async () =>
        sse([
          created,
          {
            type: "response.incomplete",
            response: {
              id: "resp_1",
              status: "incomplete",
              incomplete_details: { reason: "max_output_tokens" },
              output: [],
              usage,
            },
          },
        ]),
      ),
    );
    expect(error).toBeInstanceOf(Error);
    expect(types).not.toContain("response_done");
    expect(reports.map((report) => report.status)).toEqual(["incomplete"]);
    expect(modelResponseUsageFromResponse(reports[0]!.response)?.usage.totalTokens).toBe(1240);
  });

  test("a subscription transport reports a failed response too", async () => {
    const { reports, error } = await streamReports(
      model(
        async () =>
          sse([
            created,
            {
              type: "response.failed",
              response: {
                id: "resp_1",
                status: "failed",
                output: [],
                usage,
                error: { code: "server_error", message: "failed" },
              },
            },
          ]),
        "codex-subscription",
      ),
    );
    expect(error).toBeInstanceOf(Error);
    expect(reports.map((report) => report.status)).toEqual(["failed"]);
  });

  test("a completed response and a failure without usage report nothing", async () => {
    const completed = await streamReports(
      model(async () =>
        sse([
          created,
          {
            type: "response.completed",
            response: { id: "resp_1", status: "completed", output: [], usage },
          },
        ]),
      ),
    );
    expect(completed.error).toBeUndefined();
    expect(completed.types).toContain("response_done");
    expect(completed.reports).toEqual([]);

    const withoutUsage = await streamReports(
      model(async () =>
        sse([
          created,
          {
            type: "response.failed",
            response: {
              id: "resp_1",
              status: "failed",
              output: [],
              error: { code: "server_error", message: "failed" },
            },
          },
        ]),
      ),
    );
    expect(withoutUsage.error).toBeInstanceOf(ResponsesStreamingTerminalError);
    expect(withoutUsage.reports).toEqual([]);
  });

  test("a host recording failure never replaces the request's own failure", async () => {
    let error: unknown;
    await withModelCallLifecycle(
      {
        onUnsuccessfulModelResponse: async () => {
          throw new Error("recording failed");
        },
      },
      async () => {
        try {
          for await (const _event of model(async () =>
            sse([
              created,
              {
                type: "response.failed",
                response: {
                  id: "resp_1",
                  status: "failed",
                  output: [],
                  usage,
                  error: { code: "server_error", message: "failed" },
                },
              },
            ]),
          ).getStreamedResponse(request)) {
          }
        } catch (caught) {
          error = caught;
        }
      },
    );
    expect(error).toBeInstanceOf(ResponsesStreamingTerminalError);
  });

  test("a non-streamed incomplete response reports its usage", async () => {
    const reports: UnsuccessfulModelResponse[] = [];
    let error: unknown;
    await withModelCallLifecycle(
      { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
      async () => {
        try {
          await getOrCreateTrace(() =>
            model(async () =>
              Response.json({
                id: "resp_2",
                object: "response",
                status: "incomplete",
                incomplete_details: { reason: "max_output_tokens" },
                output: [],
                usage,
              }),
            ).getResponse(request),
          );
        } catch (caught) {
          error = caught;
        }
      },
    );
    expect(String(error)).toContain("response.incomplete");
    expect(reports.map((report) => report.status)).toEqual(["incomplete"]);
    const [report] = reports;
    expect(
      report?.status === "incomplete" && modelResponseUsageFromResponse(report.response),
    ).toMatchObject({
      responseId: "resp_2",
    });
  });
});

/**
 * A provider stream that sends `events`, then stays open until the request
 * is aborted (or, with `fail`, breaks as a lost connection would).
 */
function openStream(events: unknown[], fail = false) {
  return async (_url: string | URL | Request, init?: RequestInit) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const event of events) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        }
        if (fail) {
          setTimeout(() => controller.error(new Error("connection reset")), 5);
          return;
        }
        init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), {
          once: true,
        });
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
}

const streaming = [
  created,
  { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "Hello " },
  { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "there" },
];

/** Read until the streamed text arrives, then abort with `reason`. */
async function abortMidStream(
  fetch: ReturnType<typeof openStream>,
  reason: unknown,
): Promise<{ reports: UnsuccessfulModelResponse[]; types: string[]; error: unknown }> {
  const reports: UnsuccessfulModelResponse[] = [];
  const types: string[] = [];
  const controller = new AbortController();
  let error: unknown;
  await withModelCallLifecycle(
    { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
    async () => {
      try {
        for await (const event of model(fetch).getStreamedResponse({
          ...request,
          signal: controller.signal,
        })) {
          types.push(event.type);
          if (event.type === "output_text_delta" && event.delta === "there") {
            controller.abort(reason);
          }
        }
      } catch (caught) {
        error = caught;
      }
    },
  );
  return { reports, types, error };
}

describe("interrupted Responses streams", () => {
  test("a cancelled request reports its interruption with the streamed output", async () => {
    const { reports, error } = await abortMidStream(
      openStream(streaming),
      new Error("turn cancelled"),
    );
    expect(error).toBeDefined();
    expect(reports).toEqual([
      { status: "interrupted", responseId: "resp_1", streamedText: "Hello there" },
    ]);
  });

  test("a lost connection reports its interruption", async () => {
    const reports: UnsuccessfulModelResponse[] = [];
    let error: unknown;
    await withModelCallLifecycle(
      { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
      async () => {
        try {
          for await (const _event of model(openStream(streaming, true)).getStreamedResponse(
            request,
          )) {
          }
        } catch (caught) {
          error = caught;
        }
      },
    );
    expect(error).toBeDefined();
    expect(reports).toEqual([
      { status: "interrupted", responseId: "resp_1", streamedText: "Hello there" },
    ]);
  });

  test("a Steer's preemption ends with its own response and reports no interruption", async () => {
    const { reports, types, error } = await abortMidStream(
      openStream(streaming),
      new ModelPreemption(),
    );
    expect(error).toBeUndefined();
    expect(types.at(-1)).toBe("response_done");
    expect(reports).toEqual([]);
  });

  test("a request that ends before the provider created its response reports nothing", async () => {
    const reports: UnsuccessfulModelResponse[] = [];
    let error: unknown;
    await withModelCallLifecycle(
      { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
      async () => {
        try {
          for await (const _event of model(
            openStream([{ type: "error", code: "rate_limit_exceeded", message: "slow down" }]),
          ).getStreamedResponse(request)) {
          }
        } catch (caught) {
          error = caught;
        }
      },
    );
    expect(error).toBeDefined();
    expect(reports).toEqual([]);
  });

  test("a subscription transport reports a cancelled request too", async () => {
    const reports: UnsuccessfulModelResponse[] = [];
    const controller = new AbortController();
    await withModelCallLifecycle(
      { onUnsuccessfulModelResponse: async (report) => void reports.push(report) },
      async () => {
        try {
          for await (const event of model(
            openStream(streaming),
            "codex-subscription",
          ).getStreamedResponse({ ...request, signal: controller.signal })) {
            if (event.type === "output_text_delta" && event.delta === "there") controller.abort();
          }
        } catch {
          // The cancellation itself.
        }
      },
    );
    expect(reports.map((report) => report.status)).toEqual(["interrupted"]);
  });
});
