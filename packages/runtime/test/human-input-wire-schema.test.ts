import { describe, expect, test } from "bun:test";
import { RunContext } from "@openai/agents";
import {
  allAgentCapabilities,
  noneAgentCapabilities,
  RequestHumanInputToolInput,
  type ResolvedAgentCapabilities,
  type ResolvedAgentConfig,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import {
  buildOpenGeniAgent,
  HUMAN_INPUT_TOOL_NAME,
  serializeHumanInputRequests,
} from "../src/index";
import { HUMAN_INPUT_CARDS_DESCRIPTION } from "../src/agent/human-input-tool";
import beforeCards from "./fixtures/human-input-before-cards.json";
import { humanInputVariants } from "./fixtures/human-input-variants";

type Node = {
  properties?: Record<string, Node>;
  required?: string[];
  enum?: unknown[];
  items?: Node;
};

function config(overrides: Partial<ResolvedAgentCapabilities>): ResolvedAgentConfig {
  return {
    version: 1,
    from: "all",
    capabilities: { ...allAgentCapabilities(), ...overrides },
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "request",
  };
}

// The schema as sent to the model, not the zod source.
async function wireSchema(agentConfig: ResolvedAgentConfig | null) {
  const agent = buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], {
    ...(agentConfig ? { agentConfig } : {}),
    skillCatalog: [],
  });
  const tools = await agent.getAllTools(new RunContext());
  const tool = tools.find((candidate) => candidate.name === "request_human_input") as
    | { parameters: Node; strict?: boolean }
    | undefined;
  if (!tool) throw new Error("request_human_input is not attached");
  return { schema: tool.parameters, strict: tool.strict };
}

function without(full: Node, secrets: boolean, skillReview: boolean): Node {
  const schema = structuredClone(full);
  const question = schema.properties!.questions!.items!;
  const drop = (field: string) => {
    delete question.properties![field];
    question.required = question.required!.filter((name) => name !== field);
  };
  if (!secrets) {
    drop("secret");
    question.properties!.kind!.enum = question.properties!.kind!.enum!.filter(
      (value) => value !== "secret",
    );
  }
  if (!skillReview) drop("skillReview");
  return schema;
}

describe("request_human_input as sent", () => {
  // The fixture was written by the version before decision cards. A change of
  // the question tool itself, for every chat, writes it anew from
  // `humanInputVariants()`; decision cards never do.
  test("without decision cards it is byte for byte what it was before them", async () => {
    for (const extra of [{}, { decisionCards: false }]) {
      const sent = await humanInputVariants(extra);
      expect(Object.keys(sent)).toEqual(Object.keys(beforeCards));
      for (const [name, before] of Object.entries(beforeCards)) {
        expect({ name, sent: JSON.stringify(sent[name]) }).toEqual({
          name,
          sent: JSON.stringify(before),
        });
      }
    }
  });

  test("beside decision cards it adds only which to use, and a priority", async () => {
    for (const [name, tool] of Object.entries(await humanInputVariants({ decisionCards: true }))) {
      const before = beforeCards[name as keyof typeof beforeCards];
      expect(tool.description).toBe(`${before.description} ${HUMAN_INPUT_CARDS_DESCRIPTION}`);
      const { properties, required, ...rest } = structuredClone(tool.parameters) as Node;
      const { priority, ...others } = properties!;
      expect(priority).toBeDefined();
      expect({
        ...rest,
        properties: others,
        required: required!.filter((field) => field !== "priority"),
      }).toEqual(before.parameters as Node);
      expect(required).toContain("priority");
      expect(tool.strict).toBe(before.strict);
    }
  });

  test("without decision cards a priority the model makes up costs it nothing", async () => {
    const question = { id: "box", kind: "text", prompt: "Which box?" };
    const ask = async (decisionCards: boolean, change: Record<string, unknown>) => {
      const agent = buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], {
        decisionCards,
        skillCatalog: [],
      });
      const tool = (await agent.getAllTools(new RunContext())).find(
        (each) => each.name === HUMAN_INPUT_TOOL_NAME,
      ) as unknown as { inputGuardrails: { run: (input: unknown) => Promise<unknown> }[] };
      const args = JSON.stringify({ questions: [question], ...change });
      const { behavior } = (await tool.inputGuardrails[0]!.run({
        toolCall: { arguments: args },
      })) as { behavior: { type: string; message?: string } };
      return { args, says: behavior.type === "allow" ? "allow" : behavior.message };
    };
    const wrong = await ask(false, { priority: "high" });
    expect(wrong.says).toBe("allow");
    const [asked] = serializeHumanInputRequests([
      { rawItem: { callId: "call", name: HUMAN_INPUT_TOOL_NAME, arguments: wrong.args } },
    ]);
    expect(asked!.input.questions).toMatchObject([question]);
    expect(asked!.input).not.toHaveProperty("priority");
    expect((await ask(true, { priority: "high" })).says).toStartWith("Nothing was asked");

    // The database can't store a NUL, and refuses the whole pause with it.
    const nul = "Nothing was asked: a text in the request_human_input arguments contains a NUL";
    for (const change of [
      { priority: { level: 4, because: "a\0b" } },
      { questions: [{ ...question, prompt: "Which\0 box?" }] },
    ]) {
      expect((await ask(true, change)).says).toStartWith(nul);
    }
    expect((await ask(true, { priority: { level: 4, because: "Not \\u0000" } })).says).toBe(
      "allow",
    );
  });

  // Asking questions is one of the essentials of "none"; humanInput: false
  // (or an unattended session) is how an embedder turns it off.
  test('"none" keeps the question tool and humanInput: false removes it', async () => {
    const attached = async (capabilities: ResolvedAgentCapabilities) => {
      const agent = buildOpenGeniAgent(testSettings({ sandboxBackend: "none" }), [], {
        agentConfig: { ...config({}), from: "none", capabilities },
        skillCatalog: [],
      });
      const tools = await agent.getAllTools(new RunContext());
      return tools.some((tool) => tool.name === HUMAN_INPUT_TOOL_NAME);
    };
    expect(await attached(noneAgentCapabilities())).toBe(true);
    expect(await attached({ ...noneAgentCapabilities(), humanInput: false })).toBe(false);
  });

  test("a reduced schema is the full one minus only the disabled fields", async () => {
    const full = await wireSchema(null);
    expect((await wireSchema(config({}))).schema).toEqual(full.schema);
    const size = (schema: Node) => JSON.stringify(schema).length;
    for (const [label, overrides, secrets, skillReview] of [
      ["secrets, Skills read", { skills: "read" }, true, false],
      ["no secrets, Skill management", { secrets: false }, false, true],
      ["neither", { secrets: false, skills: false }, false, false],
    ] as const) {
      const reduced = await wireSchema(config(overrides));
      expect({ label, schema: reduced.schema }).toEqual({
        label,
        schema: without(full.schema, secrets, skillReview),
      });
      expect(reduced.strict).toBe(full.strict);
      expect(size(reduced.schema)).toBeLessThan(size(full.schema));
    }
  });

  test("no variant carries allowOther or the $schema marker", async () => {
    for (const agentConfig of [
      null,
      config({}),
      config({ skills: "read" }),
      config({ secrets: false, skills: false }),
    ]) {
      const { schema } = await wireSchema(agentConfig);
      const question = schema.properties!.questions!.items!;
      expect(Object.keys(schema)).not.toContain("$schema");
      expect(Object.keys(question.properties!)).not.toContain("allowOther");
      expect(question.required).not.toContain("allowOther");
      // Every other question field is still sent.
      expect(Object.keys(question.properties!).sort()).toEqual([...question.required!].sort());
    }
  });

  test("a call without allowOther still parses, and choice requests still offer Other", async () => {
    const call = {
      questions: [
        {
          id: "pick",
          kind: "single_select",
          prompt: "Which one?",
          label: null,
          helpText: null,
          skillReview: null,
          secret: null,
          options: [{ id: "a", label: "A", description: null, recommended: null, preview: null }],
          required: true,
          confirm: null,
          validation: null,
        },
      ],
      allowSkip: false,
      expiresInSeconds: null,
    };
    expect(RequestHumanInputToolInput.parse(call).questions[0]!.allowOther).toBe(false);
    const [serialized] = serializeHumanInputRequests([
      {
        name: HUMAN_INPUT_TOOL_NAME,
        rawItem: {
          callId: "pick-call",
          name: HUMAN_INPUT_TOOL_NAME,
          arguments: JSON.stringify(call),
        },
      },
    ]);
    expect(serialized!.input.questions[0]!.allowOther).toBe(true);
  });
});
