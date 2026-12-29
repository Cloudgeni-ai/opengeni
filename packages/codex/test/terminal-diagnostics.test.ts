import { describe, expect, test } from "bun:test";

import {
  type CodexModelRequestEvent,
  type CodexRequestContext,
  codexRequestStorage,
  codexSubscriptionFetch,
} from "../src";

const created = { type: "response.created", response: { id: "resp_1", status: "in_progress" } };
const blocked = {
  type: "error",
  error: {
    message: "Request blocked.",
    type: "invalid_request_error",
    param: null,
    code: "invalid_request_error",
  },
  response_id: "resp_1",
  sequence_number: 3,
};
const verdict = (parts: Record<string, unknown>) => ({
  type: "response.metadata",
  response_id: "resp_1",
  metadata: { openai_chatgpt_moderation_metadata: parts },
});
const allowedPrompt = {
  omnimod: {
    protection_type: "omnimod",
    outputs: [{ results: [{ category_flags: { A1: false, "S3+": false } }], is_blocked: false }],
  },
};

async function failure(events: unknown[], stream: boolean) {
  const seen: CodexModelRequestEvent[] = [];
  const context: CodexRequestContext = {
    clientVersion: "1.2.3",
    getToken: async () => ({
      accessToken: "token",
      chatgptAccountId: "account",
      isFedramp: false,
    }),
    refresh: async () => ({ accessToken: "token", chatgptAccountId: "account", isFedramp: false }),
    resolveModel: (model) => model,
    onModelRequestEvent: (event) => {
      seen.push(event);
    },
  };
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  let error: unknown;
  await codexRequestStorage.run(context, async () => {
    const response = await codexSubscriptionFetch(
      async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    )("https://chatgpt.com/backend-api/codex/responses", {
      method: "POST",
      body: JSON.stringify({ stream }),
    });
    await response.text().catch((cause) => {
      error = cause;
    });
  });
  const failed = seen.filter((event) => event.phase === "failed");
  expect(failed).toHaveLength(1);
  return { provider: failed[0]?.failureCause?.provider, error, seen };
}

describe.each([true, false])("what a failure inside the stream records (stream: %p)", (stream) => {
  test("a filter that stopped a tool call is named, with the response's ID", async () => {
    const { provider } = await failure(
      [
        created,
        verdict({
          prompt: allowedPrompt,
          generation: {},
          tool_call: { filter_v1: { is_blocked: true } },
          tool_response: {},
        }),
        blocked,
      ],
      stream,
    );
    expect(provider).toEqual({
      eventType: "error",
      errorType: "invalid_request_error",
      errorCode: "invalid_request_error",
      responseId: "resp_1",
      moderationBlocks: [{ part: "tool_call", filter: "filter_v1" }],
    });
  });

  test("the categories that fired are listed, and no text from the metadata is copied", async () => {
    const { provider, seen, error } = await failure(
      [
        created,
        verdict({
          prompt: {
            omnimod: {
              note: "private words",
              outputs: [
                {
                  is_blocked: true,
                  results: [
                    {
                      category_flags: { A1: false, "S3+": true, "private words": true, C1: "yes" },
                    },
                  ],
                },
              ],
            },
            "private words": { is_blocked: true },
          },
        }),
        { ...blocked, error: { ...blocked.error, param: "private words" } },
      ],
      stream,
    );
    expect(provider?.moderationBlocks).toEqual([
      { part: "prompt", filter: "omnimod", categories: ["S3+"] },
    ]);
    expect(JSON.stringify(seen)).not.toContain("private words");
    if (stream) expect(Object.keys(error as object)).not.toContain("providerDiagnostics");
  });

  test("results that blocked nothing, and no results at all, are told apart", async () => {
    const none = await failure([created, verdict({ prompt: allowedPrompt }), blocked], stream);
    expect(none.provider?.moderationBlocks).toEqual([]);
    const missing = await failure([created, blocked], stream);
    expect(missing.provider).toBeDefined();
    expect(missing.provider).not.toHaveProperty("moderationBlocks");
  });

  test("a code the provider left out is not filled in from the type", async () => {
    const { provider } = await failure(
      [
        created,
        {
          type: "response.failed",
          response: {
            id: "resp_2",
            status: "failed",
            error: { type: "invalid_request_error", message: "Request blocked." },
          },
        },
      ],
      stream,
    );
    expect(provider).toEqual({
      eventType: "response.failed",
      errorType: "invalid_request_error",
      responseId: "resp_2",
    });
  });

  test.each([
    ["empty", { prompt: {}, tool_call: {} }],
    ["allowed", { prompt: allowedPrompt, tool_call: { filter_v1: { is_blocked: false } } }],
  ])("a later report that is %s does not erase a block", async (_name, later) => {
    const { provider } = await failure(
      [
        created,
        verdict({ tool_call: { filter_v1: { is_blocked: true } } }),
        verdict(later),
        blocked,
      ],
      stream,
    );
    expect(provider?.moderationBlocks).toEqual([{ part: "tool_call", filter: "filter_v1" }]);
  });

  test("a block inside a single result is found, with only that result's categories", async () => {
    const { provider } = await failure(
      [
        created,
        verdict({
          generation: {
            omnimod: {
              outputs: [
                {
                  results: [
                    { is_blocked: false, category_flags: { A1: true } },
                    { is_blocked: true, category_flags: { "S3+": true, C1: false } },
                  ],
                },
              ],
            },
          },
        }),
        blocked,
      ],
      stream,
    );
    expect(provider?.moderationBlocks).toEqual([
      { part: "generation", filter: "omnimod", categories: ["S3+"] },
    ]);
  });

  test("four parts without any filter result are not a report that nothing was blocked", async () => {
    const { provider } = await failure(
      [created, verdict({ prompt: {}, generation: {}, tool_call: {}, tool_response: {} }), blocked],
      stream,
    );
    expect(provider).toBeDefined();
    expect(provider).not.toHaveProperty("moderationBlocks");
  });

  test("a filter that blocks in two reports is listed once, with the categories of both", async () => {
    const report = (category: string) =>
      verdict({
        tool_call: { filter_v1: { is_blocked: true, category_flags: { [category]: true } } },
      });
    const { provider } = await failure([created, report("A1"), report("C1"), blocked], stream);
    expect(provider?.moderationBlocks).toEqual([
      { part: "tool_call", filter: "filter_v1", categories: ["A1", "C1"] },
    ]);
  });
});

test("a completed answer records no failure, even when a filter reported on it", async () => {
  const seen: CodexModelRequestEvent[] = [];
  const events = [
    created,
    verdict({ tool_call: { filter_v1: { is_blocked: true } } }),
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [] } },
  ];
  const auth = { accessToken: "token", chatgptAccountId: "account", isFedramp: false };
  const text = await codexRequestStorage.run(
    {
      clientVersion: "1.2.3",
      getToken: async () => auth,
      refresh: async () => auth,
      resolveModel: (model) => model,
      onModelRequestEvent: (event) => {
        seen.push(event);
      },
    },
    async () =>
      (
        await codexSubscriptionFetch(
          async () =>
            new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
              headers: { "content-type": "text/event-stream" },
            }),
        )("https://chatgpt.com/backend-api/codex/responses", {
          method: "POST",
          body: JSON.stringify({ stream: true }),
        })
      ).text(),
  );
  expect(text).toContain("response.completed");
  expect(seen.at(-1)?.phase).toBe("completed");
  expect(seen.every((event) => !event.failureCause)).toBe(true);
});
