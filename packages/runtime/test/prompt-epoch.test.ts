import { describe, expect, test } from "bun:test";
import type { Model, ModelRequest, ModelResponse } from "@openai/agents";
import {
  PROMPT_EPOCH_MAX_TOOLS_WITH_KEPT,
  applyPromptEpochPrefix,
  extendPromptEpochTools,
  promptEpochPrefix,
  resolvePromptEpoch,
  widenedPromptEpochSchema,
  type PromptEpochPrefix,
} from "../src/prompt-epoch";
import { withModelCallLifecycle } from "../src/model-call-lifecycle";
import { ModelRequestCaptureModel } from "../src/model-request-capture";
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
      query: { type: "array", items: { type: "string" } },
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

  test("new tools follow the epoch's tools; a gone function tool is still sent, a hosted one is not", () => {
    const added = fn("deploy", "Deploy.");
    const applied = applyPromptEpochPrefix(
      request("x", [added, fn("search", "Search. (v2)", { query: { type: "string" } })]),
      EPOCH,
    );
    expect(JSON.stringify(applied.tools)).toBe(
      JSON.stringify([
        fn("read_file", "Read a file. (v1)", {
          path: { type: "string", description: "Path (v1)" },
        }),
        fn("search", "Search. (v1)", { query: { type: "string" } }),
        added,
      ]),
    );
  });

  test("a gone tool is not sent beside another tool with its name, or without its settings", () => {
    const names = (epoch: PromptEpochPrefix, tools: unknown[]) =>
      applyPromptEpochPrefix(request("x", tools), epoch).tools.map((tool) => [
        tool.type,
        (tool as { name: string }).name,
      ]);
    const hosted = { type: "hosted_tool", name: "search", providerData: {} };
    expect(names(EPOCH, [hosted])).toEqual([
      ["function", "read_file"],
      ["hosted_tool", "search"],
    ]);
    // An epoch from before settings were recorded cannot repeat the exact tool.
    const earlier = {
      ...EPOCH,
      tools: EPOCH.tools.map(({ settings: _settings, ...tool }) => tool),
    };
    expect(names(earlier, [])).toEqual([]);
    // A request that still has the tools completes it.
    const completed = extendPromptEpochTools(
      earlier.tools,
      promptEpochPrefix(
        request("x", [
          fn("read_file", "Read a file. (v2)", { path: { type: "string" } }),
          fn("search", "Search. (v2)", { query: { type: "string" } }),
        ]),
      ).tools,
    )!;
    expect(completed).toEqual(EPOCH.tools);
  });

  test("gone tools never take a request past the most tools a provider accepts", () => {
    const many = Array.from({ length: PROMPT_EPOCH_MAX_TOOLS_WITH_KEPT - 2 }, (_, index) =>
      fn(`tool_${index}`, "A tool."),
    );
    expect(applyPromptEpochPrefix(request("x", many), EPOCH).tools).toHaveLength(
      PROMPT_EPOCH_MAX_TOOLS_WITH_KEPT,
    );
    const more = [...many, fn("one_more", "A tool.")];
    expect(applyPromptEpochPrefix(request("x", more), EPOCH).tools).toHaveLength(more.length);
  });

  test("a request rendered without instructions keeps none", () => {
    const applied = applyPromptEpochPrefix(request(undefined, []), EPOCH);
    expect("systemInstructions" in applied).toBe(false);
  });

  test("a changed literal value is a changed shape, even when it holds a description", () => {
    const mode = (description: string) =>
      fn("search", "Search. (v2)", {
        query: { type: "string" },
        mode: { const: { kind: "exact", description } },
        scope: { enum: [{ description }], default: { description }, description: "Scope (v2)" },
      });
    const epoch = promptEpochPrefix(request("x", [mode("old")]));
    // A reworded annotation keeps the epoch's text…
    const reworded = applyPromptEpochPrefix(request("x", [mode("old")]), {
      ...epoch,
      tools: [{ ...epoch.tools[0]!, description: "Search. (v1)" }],
    });
    expect((reworded.tools[0] as { description: string }).description).toBe("Search. (v1)");
    // …but a different literal is what the running tool accepts: sent as it now is.
    const changed = mode("new");
    const applied = applyPromptEpochPrefix(request("x", [changed]), {
      ...epoch,
      tools: [{ ...epoch.tools[0]!, description: "Search. (v1)" }],
    });
    expect(applied.tools[0]).toBe(changed as never);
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
    // Names an earlier request kept are not carried over to it.
    let kept: ReadonlySet<string> = new Set(["gone"]);
    await resolvePromptEpoch(
      fresh,
      async () => null,
      (names) => (kept = names),
    );
    expect([...kept]).toEqual([]);
  });
});

describe("a tool whose parameters only widen keeps the epoch's text", () => {
  const kinds = (values: string[], maxItems: number, description = "Kinds (v1)") => ({
    kinds: {
      type: "array",
      maxItems,
      description,
      items: { type: "string", enum: values },
    },
    limit: { type: "integer", minimum: 1, maximum: 100 },
  });
  const v1 = fn("debug", "Read diagnostics. (v1)", kinds(["console", "download"], 2));
  const epoch = promptEpochPrefix(request("x", [v1]));

  test("an added enum value and a raised bound keep the epoch's text and parameters", () => {
    const v2 = fn(
      "debug",
      'Read diagnostics. Include "request" too. (v2)',
      kinds(["console", "download", "request"], 3, "Kinds (v2)"),
    );
    expect(widenedPromptEpochSchema(v2.parameters, v1.parameters)).toBe(true);
    const applied = applyPromptEpochPrefix(request("x", [v2]), epoch);
    expect(JSON.stringify(applied.tools)).toBe(JSON.stringify([v1]));
    // Nothing is sent fresh, so the stored epoch stays as it is.
    expect(extendPromptEpochTools(epoch.tools, promptEpochPrefix(request("x", [v2])).tools)).toBe(
      null,
    );
  });

  test("a new optional argument keeps the epoch's text and parameters", () => {
    const v2 = fn("debug", "Read diagnostics, also after a time. (v2)", {
      after: { type: "integer", description: "New." },
      ...kinds(["console", "download"], 2),
    });
    expect(widenedPromptEpochSchema(v2.parameters, v1.parameters)).toBe(true);
    // An argument the current tool no longer has is another shape.
    expect(widenedPromptEpochSchema(v1.parameters, v2.parameters)).toBe(false);
    const applied = applyPromptEpochPrefix(request("x", [v2]), epoch);
    expect(JSON.stringify(applied.tools)).toBe(JSON.stringify([v1]));
    expect(extendPromptEpochTools(epoch.tools, promptEpochPrefix(request("x", [v2])).tools)).toBe(
      null,
    );
  });

  test("a new property is another shape where its name was an ordinary value before", () => {
    const text = { type: "string" };
    const object = (extra: Record<string, unknown>, properties: Record<string, unknown>) => ({
      type: "object",
      ...extra,
      properties,
    });
    const gains = (extra: Record<string, unknown>, before: Record<string, unknown> = { a: text }) =>
      widenedPromptEpochSchema(
        object(extra, { ...before, b: { type: "integer" } }),
        object(extra, before),
      );
    for (const extra of [{}, { additionalProperties: false }, { additionalProperties: true }]) {
      expect(gains(extra)).toBe(true);
    }
    expect(gains({ additionalProperties: false }, {})).toBe(true);
    // Free-form objects: any name was already allowed, with any or a given type.
    expect(gains({}, {})).toBe(false);
    expect(gains({ additionalProperties: text })).toBe(false);
    expect(gains({ patternProperties: { "^b": text } })).toBe(false);
    expect(gains({ required: ["b"] })).toBe(false);
    // Nested in a list, a new optional property still only widens.
    const list = (items: unknown) => ({ type: "array", items });
    expect(
      widenedPromptEpochSchema(
        list(object({}, { a: text, b: text })),
        list(object({}, { a: text })),
      ),
    ).toBe(true);
  });

  test("an argument that need not be given any more only widens a tool", () => {
    const object = (required?: string[]) => ({
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" } },
      ...(required ? { required } : {}),
    });
    expect(widenedPromptEpochSchema(object(["a"]), object(["a", "b"]))).toBe(true);
    expect(widenedPromptEpochSchema(object(), object(["a"]))).toBe(true);
    expect(widenedPromptEpochSchema(object(["a"]), object())).toBe(false);
    expect(widenedPromptEpochSchema(object(["b"]), object(["a"]))).toBe(false);
    // Under "not" fewer required arguments refuse more calls.
    expect(widenedPromptEpochSchema({ not: object(["a"]) }, { not: object(["a", "b"]) })).toBe(
      false,
    );
  });

  test("anything else changes the shape", () => {
    const changed = (properties: Record<string, unknown>) =>
      fn("debug", "Read diagnostics. (v2)", properties).parameters;
    const base = kinds(["console", "download"], 2);
    for (const parameters of [
      // A value removed, or a bound tightened: an earlier call may fail.
      changed(kinds(["console"], 2)),
      changed(kinds(["console", "download"], 1)),
      changed({ ...base, limit: { type: "integer", minimum: 2, maximum: 100 } }),
      // A new required property, a renamed one, a changed type or a new keyword.
      {
        ...(changed({ ...base, after: { type: "integer" } }) as Record<string, unknown>),
        required: ["after"],
      },
      changed({ kinds: base.kinds, max: base.limit }),
      changed({ ...base, limit: { type: "number", minimum: 1, maximum: 100 } }),
      changed({ ...base, limit: { type: "integer", minimum: 1, maximum: 100, multipleOf: 2 } }),
    ]) {
      expect(widenedPromptEpochSchema(parameters, v1.parameters)).toBe(false);
      const applied = applyPromptEpochPrefix(request("x", [{ ...v1, parameters }]), epoch);
      expect((applied.tools[0] as { parameters: unknown }).parameters).toBe(parameters);
    }
  });

  test("an equal schema widens whatever its key order, without being rebuilt", () => {
    const reordered = {
      additionalProperties: false,
      required: [],
      properties: kinds(["console", "download"], 2),
      type: "object",
    };
    expect(widenedPromptEpochSchema(reordered, v1.parameters)).toBe(true);
    // Every request compares every tool with its epoch, so an unchanged one
    // is read once: rebuilding it without annotations reads its keys again.
    let listed = 0;
    const counted = new Proxy(structuredClone(v1.parameters), {
      ownKeys: (target) => {
        listed += 1;
        return Reflect.ownKeys(target);
      },
    });
    expect(widenedPromptEpochSchema(counted, v1.parameters)).toBe(true);
    expect(listed).toBe(1);
    // An undeclared key is not an equal one, though both read as undefined.
    expect(
      widenedPromptEpochSchema(
        { type: "string", enum: undefined, format: "date" },
        { type: "string", format: "date", minLength: 1 },
      ),
    ).toBe(false);
  });

  test("only schema keywords widen, never literal values or property names", () => {
    const schema = (properties: Record<string, unknown>) => ({
      type: "object",
      properties,
      required: [],
      additionalProperties: false,
    });
    // A literal that holds an enum is a literal: a value added to it changes it.
    expect(
      widenedPromptEpochSchema(
        schema({ mode: { const: { enum: ["a", "b"] } } }),
        schema({ mode: { const: { enum: ["a"] } } }),
      ),
    ).toBe(false);
    // A property named after a keyword is a property.
    expect(
      widenedPromptEpochSchema(
        schema({ enum: { type: "string" }, maxItems: { type: "integer" } }),
        schema({ enum: { type: "string" }, maxItems: { type: "number" } }),
      ),
    ).toBe(false);
    // Under anyOf and inside properties, an enum still widens.
    expect(
      widenedPromptEpochSchema(
        schema({ kind: { anyOf: [{ enum: ["a", "b"] }, { type: "null" }] } }),
        schema({ kind: { anyOf: [{ enum: ["a"] }, { type: "null" }] } }),
      ),
    ).toBe(true);
  });

  test("subschemas widen only where accepting more cannot reject an earlier call", () => {
    const widened = (current: unknown, earlier: unknown) =>
      widenedPromptEpochSchema(
        { type: "object", properties: { value: current } },
        { type: "object", properties: { value: earlier } },
      );
    const ab = { type: "string", enum: ["a", "b"] };
    const a = { type: "string", enum: ["a"] };
    // Positions where a looser subschema accepts more.
    expect(widened({ anyOf: [ab, { type: "null" }] }, { anyOf: [a, { type: "null" }] })).toBe(true);
    expect(widened({ allOf: [ab, { minLength: 1 }] }, { allOf: [a, { minLength: 1 }] })).toBe(true);
    expect(widened({ type: "array", items: ab }, { type: "array", items: a })).toBe(true);
    expect(
      widened(
        { type: "object", properties: { kind: ab }, additionalProperties: ab },
        { type: "object", properties: { kind: a }, additionalProperties: a },
      ),
    ).toBe(true);
    expect(
      widened(
        { if: { type: "string" }, then: ab, else: { type: "integer", maximum: 10 } },
        { if: { type: "string" }, then: a, else: { type: "integer", maximum: 5 } },
      ),
    ).toBe(true);
    // `not`: a value added under it is one the schema now rejects.
    expect(widened({ not: ab }, { not: a })).toBe(false);
    expect(widened({ not: { maximum: 10 } }, { not: { maximum: 5 } })).toBe(false);
    // `oneOf`: a loosened branch that overlaps another rejects values both match.
    expect(
      widened(
        { oneOf: [{ enum: ["a", "b"] }, { enum: ["b"] }] },
        { oneOf: [{ enum: ["a"] }, { enum: ["b"] }] },
      ),
    ).toBe(false);
    // `if`: a looser condition sends values to a stricter `then`.
    expect(
      widened(
        { if: { maximum: 10 }, then: { maximum: 3 } },
        { if: { maximum: 5 }, then: { maximum: 3 } },
      ),
    ).toBe(false);
    // ...and a looser `then` beside a changed `if` is not a widening either.
    expect(widened({ if: { maximum: 10 }, then: ab }, { if: { maximum: 5 }, then: a })).toBe(false);
    // `contains` with `maxContains`: more matching items may exceed the limit.
    expect(
      widened(
        { type: "array", contains: ab, maxContains: 1 },
        { type: "array", contains: a, maxContains: 1 },
      ),
    ).toBe(false);
    // `$defs` reached through `$ref` under `not`.
    expect(
      widenedPromptEpochSchema(
        {
          $defs: { kind: ab },
          type: "object",
          properties: { value: { not: { $ref: "#/$defs/kind" } } },
        },
        {
          $defs: { kind: a },
          type: "object",
          properties: { value: { not: { $ref: "#/$defs/kind" } } },
        },
      ),
    ).toBe(false);
    expect(
      widenedPromptEpochSchema(
        { definitions: { kind: ab }, type: "object" },
        { definitions: { kind: a }, type: "object" },
      ),
    ).toBe(false);
    // A keyword it does not know is never assumed to widen.
    expect(widened({ futureKeyword: ab }, { futureKeyword: a })).toBe(false);
  });
});

describe("extendPromptEpochTools", () => {
  const names = (tools: readonly { name: string }[] | null) => tools?.map((tool) => tool.name);

  test("nothing to add when the request sends only the epoch's tools", () => {
    const fresh = promptEpochPrefix(
      request("x", [fn("search", "Search. (v2)", { query: { type: "string" } })]),
    );
    expect(extendPromptEpochTools(EPOCH.tools, fresh.tools)).toBeNull();
  });

  test("appends new tools in the request's order and keeps tools the request left out", () => {
    const fresh = promptEpochPrefix(
      request("x", [fn("alpha", "Alpha."), fn("search", "Search. (v2)"), fn("zeta", "Zeta.")]),
    );
    expect(names(extendPromptEpochTools(EPOCH.tools, fresh.tools))).toEqual([
      "read_file",
      "search",
      "web_search",
      "alpha",
      "zeta",
    ]);
  });

  test("replaces in place a tool whose parameters changed shape", () => {
    const changed = fn("search", "Search. (v2)", {
      query: { type: "array", items: { type: "string" } },
    });
    const fresh = promptEpochPrefix(request("x", [changed]));
    const extended = extendPromptEpochTools(EPOCH.tools, fresh.tools)!;
    expect(names(extended)).toEqual(["read_file", "search", "web_search"]);
    expect(extended[1]).toEqual(fresh.tools[0]!);
  });

  test("the grown list sends this request exactly as the epoch did", () => {
    const fresh = request("fresh", [
      fn("zeta", "Zeta."),
      fn("search", "Search. (v2)", { query: { type: "string" }, limit: { type: "integer" } }),
      fn("read_file", "Read a file. (v2)", { path: { type: "string" } }),
      fn("alpha", "Alpha."),
    ]);
    const extended = extendPromptEpochTools(EPOCH.tools, promptEpochPrefix(fresh).tools)!;
    expect(JSON.stringify(applyPromptEpochPrefix(fresh, { ...EPOCH, tools: extended }))).toBe(
      JSON.stringify(applyPromptEpochPrefix(fresh, EPOCH)),
    );
  });

  test("a release that rewords a tool added later keeps its first-sent text and place", () => {
    const first = request("x", [fn("zeta", "Zeta. (v1)"), fn("search", "Search. (v1)")]);
    const grown = {
      ...EPOCH,
      tools: extendPromptEpochTools(EPOCH.tools, promptEpochPrefix(first).tools)!,
    };
    const later = request("x", [
      fn("alpha", "Alpha. (v2)"),
      fn("search", "Search. (v2)"),
      fn("zeta", "Zeta. (v2)"),
    ]);
    const sentFirst = applyPromptEpochPrefix(first, grown).tools.map((tool) =>
      JSON.stringify(tool),
    );
    const sentLater = applyPromptEpochPrefix(later, grown).tools.map((tool) =>
      JSON.stringify(tool),
    );
    expect(sentLater.slice(0, sentFirst.length)).toEqual(sentFirst);
    expect(names(sentLater.map((tool) => JSON.parse(tool) as { name: string }))).toEqual([
      "read_file",
      "search",
      "zeta",
      "alpha",
    ]);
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
    expect((sent[0]!.tools[1] as { description: string }).description).toBe("Search. (v1)");
    const checkpoint = preparedCompactionRequest(agent);
    expect(checkpoint.systemInstructions).toBe("You are helpful. (v1)");
    expect(JSON.stringify(checkpoint.tools)).toBe(JSON.stringify(sent[0]?.tools));
  });
});
