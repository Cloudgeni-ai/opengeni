import { describe, expect, test } from "bun:test";
import {
  Agent,
  ModelRefusalError,
  toolSearchTool,
  type AgentInputItem,
  type AgentOutputItem,
  type ModelSettings,
  type SerializedTool,
  type Tool,
} from "@openai/agents";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import { Runner, agentThatCalls, modelThatStreams, readRun, testTool } from "./support/agent-loop";

const thought = {
  type: "reasoning",
  id: "thought",
  content: [{ type: "input_text", text: "let me look" }],
} as AgentOutputItem;

const toolNames = (tools: SerializedTool[]) =>
  tools.flatMap((tool) => (tool.type === "function" ? [tool.name] : []));

describe("what a model call sends", () => {
  test("leaves out a call without a result, and the reasoning that led to it", async () => {
    const { agent } = agentThatCalls(
      [assistantMessage("I will ask first.", "m1"), thought, functionCall("asks", {}, "c1")],
      [testTool("asks", () => "ran", { needsApproval: true })],
    );

    const result = await new Runner().run(agent, "go");

    expect(result.interruptions).toHaveLength(1);
    expect(result.history.map((item) => item.type)).toEqual(["message", "message"]);
  });

  test("keeps the reasoning of a call that has its result", async () => {
    const { agent, model } = agentThatCalls(
      [thought, functionCall("step", {}, "c1")],
      [testTool("step", () => "ok")],
    );

    await new Runner().run(agent, "go");

    expect((model.requests[1]!.input as AgentInputItem[]).map((item) => item.type)).toEqual([
      "message",
      "reasoning",
      "function_call",
      "function_call_result",
    ]);
  });

  test("takes the instructions and the items of the host's filter, each call once", async () => {
    const { agent, model } = agentThatCalls([], []);
    agent.instructions = "from the agent";
    const stored = (text: string) =>
      [
        functionCall("step", { text }, "c1"),
        {
          type: "function_call_result",
          name: "step",
          callId: "c1",
          status: "completed",
          output: { type: "text", text },
        },
      ] as AgentInputItem[];

    await new Runner({
      callModelInputFilter: () => ({
        input: [...stored("first"), ...stored("latest")],
        instructions: "from the filter",
      }),
    }).run(agent, "go");

    expect(model.requests[0]!.systemInstructions).toBe("from the filter");
    expect(model.requests[0]!.input).toEqual(stored("latest"));
  });

  test("leaves settings only GPT-5 knows out of another model's request", async () => {
    const model = new ScriptedModel("done");
    const provider = { getModel: async () => model };
    const settings: ModelSettings = {
      temperature: 0.5,
      reasoning: { effort: "high", summary: "auto" },
      text: { verbosity: "low" },
      providerData: { reasoning_effort: "high", text: { verbosity: "low" }, kept: true },
    };
    const sent = async (name: string) => {
      const agent = new Agent({ name: "loop", model: name, modelSettings: settings });
      await new Runner({ modelProvider: provider }).run(agent, "go");
      return model.requests.at(-1)!.modelSettings;
    };

    expect(await sent("gpt-5.4")).toEqual(settings);
    expect(await sent("another-model")).toEqual({
      temperature: 0.5,
      reasoning: {},
      text: {},
      providerData: { text: {}, kept: true },
    });
  });

  test("offers and runs the last of two tools with one name", async () => {
    const { agent, model } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [
        testTool("step", () => "ran the first", { description: "first" }),
        testTool("step", () => "ran the last", { description: "last" }),
      ],
    );

    await new Runner().run(agent, "go");

    expect(model.requests[0]!.tools).toMatchObject([{ name: "step", description: "last" }]);
    expect(JSON.stringify(model.requests[1]!.input)).toContain("ran the last");
  });

  test.each([
    [
      "an image with its media type and detail",
      { type: "image", image: { data: "QUJD", mediaType: "image/png" }, detail: "high" },
      { type: "input_image", image: "data:image/png;base64,QUJD", detail: "high" },
    ],
    [
      "an uploaded image by its ID",
      { type: "image", image: { fileId: "file-1" } },
      { type: "input_image", image: { id: "file-1" } },
    ],
    [
      "an image by its address",
      { type: "image", image: { url: "https://example.com/a.png" } },
      { type: "input_image", image: "https://example.com/a.png" },
    ],
    [
      "a file with its name",
      {
        type: "file",
        file: { data: "QUJD", mediaType: "application/pdf", filename: "plan.pdf" },
      },
      { type: "input_file", file: "data:application/pdf;base64,QUJD", filename: "plan.pdf" },
    ],
    [
      "an uploaded file by its ID",
      { type: "file", file: { id: "file-2", filename: "plan.pdf" } },
      { type: "input_file", file: { id: "file-2" }, filename: "plan.pdf" },
    ],
    [
      "a file by its address",
      { type: "file", file: { url: "https://example.com/plan.pdf" } },
      { type: "input_file", file: { url: "https://example.com/plan.pdf" } },
    ],
  ])("sends a tool's result: %s", async (_name, returned, sent) => {
    const { agent, model } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [testTool("step", () => returned)],
    );

    await new Runner().run(agent, "go");

    const result = (model.requests[1]!.input as AgentInputItem[]).at(-1);
    expect((result as { output: unknown }).output).toEqual([sent]);
  });
});

describe("what the model answers", () => {
  test("a response without an end fails the run", async () => {
    const model = modelThatStreams(async function* () {
      yield { type: "output_text_delta", delta: "half" };
    });

    const { error } = await readRun(
      await new Runner().run(new Agent({ name: "loop", model }), "go", { stream: true }),
    );

    expect((error as Error).message).toBe("Model did not produce a final response!");
  });

  test("a refusal ends the run", async () => {
    const model = new ScriptedModel([
      {
        output: [
          { ...assistantMessage("", "m1"), content: [{ type: "refusal", refusal: "I can't" }] },
        ] as AgentOutputItem[],
      },
    ]);

    const { error } = await readRun(
      await new Runner().run(new Agent({ name: "loop", model }), "go", { stream: true }),
    );

    expect(error).toBeInstanceOf(ModelRefusalError);
    expect(model.calls).toBe(1);
  });

  test("text beside a call isn't the answer", async () => {
    const { agent, model } = agentThatCalls(
      [assistantMessage("One moment.", "m1"), functionCall("step", {})],
      [testTool("step", () => "ok")],
    );

    const result = await new Runner().run(agent, "go");

    expect(result.finalOutput).toBe("done");
    expect(model.calls).toBe(2);
  });

  test("the host can supply a tool the request didn't offer", async () => {
    const { agent, model } = agentThatCalls([functionCall("later", {})], []);

    await new Runner().run(agent, "go", {
      resolveMissingFunctionTool: ({ name }) => testTool(name, () => "ran after all"),
    });

    expect(JSON.stringify(model.requests[1]!.input)).toContain("ran after all");
  });

  test("a call of an unknown tool gets an answer with the called name", async () => {
    const called = [
      functionCall("missing", {}, "c1"),
      { ...functionCall("missing", {}, "c2"), namespace: "server" } as AgentOutputItem,
    ];
    const answers = async (toolErrorFormatter?: () => string) => {
      const { agent, model } = agentThatCalls(called, []);
      await new Runner({ toolErrorFormatter }).run(agent, "go", {
        toolNotFoundBehavior: "return_error_to_model",
      });
      return (model.requests[1]!.input as AgentInputItem[]).flatMap((item) =>
        item.type === "function_call_result" ? [(item.output as { text: string }).text] : [],
      );
    };

    expect(await answers()).toEqual([
      "Tool 'missing' not found.",
      "Tool 'server.missing' not found.",
    ]);
    expect(await answers(() => "no such tool")).toEqual(["no such tool", "no such tool"]);
    // A formatter that fails doesn't fail the run.
    const broken = () => {
      throw new Error("no words");
    };
    expect(await answers(broken)).toEqual(await answers());
  });

  test("a namespace that repeats the tool's name still finds the tool", async () => {
    const { agent, model } = agentThatCalls(
      [{ ...functionCall("step", {}, "c1"), namespace: "step" } as AgentOutputItem],
      [testTool("step", () => "ran")],
    );

    await new Runner().run(agent, "go");

    expect(JSON.stringify(model.requests[1]!.input)).toContain("ran");
  });

  test("a call for another server's tool doesn't run the tool with that name", async () => {
    const { agent, model } = agentThatCalls(
      [{ ...functionCall("step", {}, "c1"), namespace: "server" } as AgentOutputItem],
      [testTool("step", () => "ran")],
    );

    await new Runner().run(agent, "go", { toolNotFoundBehavior: "return_error_to_model" });

    const sent = JSON.stringify(model.requests[1]!.input);
    expect(sent).toContain("server.step");
    expect(sent).not.toContain("ran");
  });
});

describe("tool search", () => {
  const search = (id = "s1", more: Record<string, unknown> = {}) =>
    ({
      type: "tool_search_call",
      id,
      status: "completed",
      arguments: { query: "anything" },
      providerData: { call_id: id, execution: "client" },
      ...more,
    }) as AgentOutputItem;

  /** An agent whose searches find what `find` returns; `responses` come before its answer. */
  function agentThatSearches(
    responses: AgentOutputItem[][],
    find: (search: number) => Tool<any>[],
    own: Tool<any>[] = [],
  ) {
    let searches = 0;
    const model = new ScriptedModel([
      ...responses.map((output) => ({ output })),
      { outputText: "done" },
    ]);
    const searchTool = toolSearchTool({
      execution: "client",
      execute: async () => find(++searches) as never,
    });
    const agent = new Agent({ name: "loop", model, tools: [searchTool, ...own] });
    const offered = () => model.requests.map(({ tools }) => toolNames(tools));
    return { agent, model, offered, searches: () => searches };
  }

  test("offers what a search found from the next model call on", async () => {
    const { agent, offered } = agentThatSearches(
      [[assistantMessage("Let me look.", "m1"), search()]],
      () => [testTool("found", () => "")],
    );

    await new Runner().run(agent, "go");

    expect(offered()).toEqual([[], ["found"]]);
  });

  test("shows a search what an earlier one of the same response found", async () => {
    const known: string[][] = [];
    const searchTool = toolSearchTool({
      execution: "client",
      execute: async ({ availableTools }) => {
        known.push(availableTools.flatMap((tool) => (tool.type === "function" ? [tool.name] : [])));
        return [testTool(`found${known.length}`, () => "")] as never;
      },
    });
    const { agent } = agentThatCalls([search("s1"), search("s2")], [searchTool]);

    await new Runner().run(agent, "go");

    expect(known).toEqual([[], ["found1"]]);
  });

  test("no longer offers a found tool that got disabled", async () => {
    let enabled = true;
    const { agent, offered } = agentThatSearches(
      [[search()], [functionCall("found", {}, "c1")]],
      () => [testTool("found", () => void (enabled = false), { isEnabled: () => enabled })],
    );

    await new Runner().run(agent, "go");

    expect(offered()).toEqual([[], ["found"], []]);
  });

  test("can't replace a tool the agent has of its own", async () => {
    const { agent } = agentThatSearches([[search()]], () => [testTool("own", () => "found")], [
      testTool("own", () => "own"),
    ]);

    const { error } = await readRun(await new Runner().run(agent, "go", { stream: true }));

    expect((error as Error).message).toContain("conflicts with an existing available tool");
  });

  test("doesn't run for a search that came with its answer", async () => {
    const answer = {
      type: "tool_search_output",
      id: "o1",
      status: "completed",
      tools: [],
      providerData: { call_id: "s1", execution: "client" },
    } as unknown as AgentOutputItem;
    const { agent, searches } = agentThatSearches([[search(), answer]], () => []);

    await readRun(await new Runner().run(agent, "go", { stream: true }));

    expect(searches()).toBe(0);
  });

  test("replaces what the same search found before", async () => {
    const { agent, offered } = agentThatSearches([[search()], [search()]], (n) =>
      n === 1
        ? [testTool("first", () => ""), testTool("also", () => "")]
        : [testTool("second", () => "")],
    );

    await new Runner().run(agent, "go");

    expect(offered()).toEqual([[], ["first", "also"], ["second"]]);
  });

  test("may replace a tool that an earlier search of the same response found", async () => {
    const { agent, model, offered } = agentThatSearches(
      [[search("s1"), search("s2")], [functionCall("found", {}, "c1")]],
      (n) => [testTool("found", () => `ran number ${n}`)],
    );

    await new Runner().run(agent, "go");

    expect(offered().at(-1)).toEqual(["found"]);
    expect(JSON.stringify(model.requests.at(-1)!.input)).toContain("ran number 2");
  });

  test("leaves a search the provider ran to the provider", async () => {
    const { agent, searches, model } = agentThatSearches(
      [
        [
          search("s1", { providerData: { call_id: "s1", execution: "server" } }),
          assistantMessage("found nothing", "m1"),
        ],
      ],
      () => [],
    );

    const result = await new Runner().run(agent, "go");

    expect(searches()).toBe(0);
    expect(model.calls).toBe(1);
    expect(result.finalOutput).toBe("found nothing");
  });
});
