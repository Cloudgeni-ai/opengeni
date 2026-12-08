import { describe, expect, test } from "bun:test";
import type { Model, ModelRequest, ModelResponse } from "@openai/agents";
import {
  applyPromptEpochPrefix,
  promptEpochPrefix,
  resolvePromptEpoch,
  type PromptEpochPrefix,
} from "../src/prompt-epoch";
import { ModelRequestCaptureModel, withModelCallLifecycle } from "../src/model-request-capture";
import {
  preparedCompactionRequest,
  withPreparedCompactionRequest,
} from "../src/prepared-compaction-request";

function fn(name: string, description: string, parameters: Record<string, unknown> = {}) {
  return {
    type: "function",
    name,
    description,
    parameters: {
      type: "object",
      properties: parameters,
      required: [],
      additionalProperties: false,
    },
    strict: true,
  };
}

function request(systemInstructions: string | undefined, tools: unknown[]): ModelRequest {
  return {
    ...(systemInstructions !== undefined ? { systemInstructions } : {}),
    input: [{ type: "message", role: "user", content: "Hi" }],
    modelSettings: {},
    tools,
    outputType: "text",
    handoffs: [],
    tracing: false,
  } as unknown as ModelRequest;
}

const EPOCH: PromptEpochPrefix = promptEpochPrefix(
  request("You are helpful. (v1)", [
    fn("read_file", "Read a file. (v1)", { path: { type: "string", description: "Path (v1)" } }),
    fn("search", "Search. (v1)", { query: { type: "string" } }),
    { type: "hosted_tool", name: "web_search", providerData: { type: "web_search" } },
  ]),
);

describe("applyPromptEpochPrefix", () => {
  test("sends the epoch's instructions and tool texts in the epoch's order", () => {
    const fresh = request("You are helpful. (v2, a release reworded this)", [
      { type: "hosted_tool", name: "web_search", providerData: { type: "web_search" } },
      fn("search", "Search. (v2)", { query: { type: "string" } }),
      fn("read_file", "Read a file. (v2)", { path: { type: "string", description: "Path (v2)" } }),
    ]);
    const applied = applyPromptEpochPrefix(fresh, EPOCH);
    expect(applied.systemInstructions).toBe("You are helpful. (v1)");
    expect(JSON.stringify(applied.tools)).toBe(
      JSON.stringify([
        fn("read_file", "Read a file. (v1)", {
          path: { type: "string", description: "Path (v1)" },
        }),
        fn("search", "Search. (v1)", { query: { type: "string" } }),
        { type: "hosted_tool", name: "web_search", providerData: { type: "web_search" } },
      ]),
    );
    expect(applied.input).toBe(fresh.input);
  });

  test("a tool whose parameters changed shape is sent as it now is", () => {
    const changed = fn("search", "Search. (v2)", {
      query: { type: "string" },
      limit: { type: "integer" },
    });
    const applied = applyPromptEpochPrefix(
      request("x", [fn("read_file", "Read a file. (v2)", { path: { type: "string" } }), changed]),
      EPOCH,
    );
    expect(applied.tools[0]).toEqual(
      fn("read_file", "Read a file. (v1)", {
        path: { type: "string", description: "Path (v1)" },
      }) as never,
    );
    expect(applied.tools[1]).toBe(changed as never);
  });

  test("new tools follow the epoch's tools; tools that are gone are not sent", () => {
    const added = fn("deploy", "Deploy.");
    const applied = applyPromptEpochPrefix(
      request("x", [added, fn("search", "Search. (v2)", { query: { type: "string" } })]),
      EPOCH,
    );
    expect(applied.tools.map((tool) => (tool as { name: string }).name)).toEqual([
      "search",
      "deploy",
    ]);
    expect((applied.tools[0] as { description: string }).description).toBe("Search. (v1)");
  });

  test("a request rendered without instructions keeps none", () => {
    const applied = applyPromptEpochPrefix(request(undefined, []), EPOCH);
    expect("systemInstructions" in applied).toBe(false);
  });

  test("a failing resolver sends the request as rendered", async () => {
    const fresh = request("fresh", [fn("search", "Search.")]);
    expect(
      await resolvePromptEpoch(fresh, async () => {
        throw new Error("database unavailable");
      }),
    ).toBe(fresh);
    expect(await resolvePromptEpoch(fresh, async () => null)).toBe(fresh);
    expect(await resolvePromptEpoch(fresh, undefined)).toBe(fresh);
  });
});

describe("the model wrapper", () => {
  test("sends the epoch and remembers it for compaction checkpoints", async () => {
    const sent: ModelRequest[] = [];
    const inner = {
      async getResponse(prepared: ModelRequest) {
        sent.push(prepared);
        return { output: [], usage: {} } as unknown as ModelResponse;
      },
      getStreamedResponse() {
        throw new Error("not streamed");
      },
    } as unknown as Model;
    const model = new ModelRequestCaptureModel(inner);
    const agent = {};
    const seen: PromptEpochPrefix[] = [];
    await withModelCallLifecycle(
      {
        promptEpoch: async (fresh) => {
          seen.push(fresh);
          return EPOCH;
        },
      },
      () =>
        withPreparedCompactionRequest(agent, () =>
          model.getResponse(
            request("You are helpful. (v2)", [
              fn("search", "Search. (v2)", { query: { type: "string" } }),
            ]),
          ),
        ),
    );
    expect(seen[0]?.instructions).toBe("You are helpful. (v2)");
    expect(sent[0]?.systemInstructions).toBe("You are helpful. (v1)");
    expect((sent[0]!.tools[0] as { description: string }).description).toBe("Search. (v1)");
    const checkpoint = preparedCompactionRequest(agent);
    expect(checkpoint.systemInstructions).toBe("You are helpful. (v1)");
    expect(JSON.stringify(checkpoint.tools)).toBe(JSON.stringify(sent[0]?.tools));
  });
});
