import { expect, test } from "bun:test";
import { RunContext, type MCPServer } from "@openai/agents";
import { testSettings } from "@opengeni/testing/settings";
import {
  buildOpenGeniAgent,
  PrefixedMcpServer,
  prepareAgentTools,
  type ConnectorActionPolicyHooks,
  type ConnectorActionToolCall,
} from "../src/index";
import { mcpToolWireName } from "../src/mcp-model-tool-name";
import { readToolReviewCurrentValues } from "../src/tool-review-current-values";

// An update tool declares its paired read in `_meta`. Before the person is
// asked, the approval reads the page with it, under the same account and
// only where that read would run unasked, and saves the current values with
// the approval. The model's tools never change.
const serverId = "pages";
const serverConfig = {
  id: serverId,
  name: "Pages",
  url: "https://pages-local.invalid/mcp",
  cacheToolsList: false,
  requireApproval: ["update_page"],
};
const schema = {
  type: "object",
  properties: { pageId: { type: "string" }, title: { type: "string" } },
  additionalProperties: false,
};
const declaration = {
  tool: "get_page",
  arguments: { pageId: { from: "pageId" } },
  at: "page",
  name: "title",
};

type Behaviour = "ok" | "fail" | "hang";

function localServer(options: {
  meta: boolean | "bridge";
  read: Behaviour;
  calls: string[];
  /** Whether get_page says it only reads. */
  readOnly?: boolean;
}): MCPServer {
  return {
    // A bridge in this process declares its reads with a method instead.
    ...(options.meta === "bridge"
      ? { currentValueRead: (tool: string) => (tool === "update_page" ? declaration : undefined) }
      : {}),
    name: serverId,
    cacheToolsList: false,
    connect: async () => {},
    close: async () => {},
    listTools: async () => [
      {
        name: "update_page",
        description: "Changes a page.",
        inputSchema: schema,
        ...(options.meta === true ? { _meta: { "opengeni/currentValueRead": declaration } } : {}),
      },
      {
        name: "get_page",
        description: "Reads a page.",
        inputSchema: schema,
        ...(options.readOnly === false ? {} : { annotations: { readOnlyHint: true } }),
      },
    ],
    callTool: async (name: string, args: Record<string, unknown>) => {
      options.calls.push(`${name}:${JSON.stringify(args)}`);
      if (name === "get_page" && options.read === "fail") throw new Error("provider down");
      if (name === "get_page" && options.read === "hang") return await new Promise(() => {});
      const page = { title: "Old title", secretToken: "never shown" };
      return [{ type: "text", text: JSON.stringify({ page }) }];
    },
  } as unknown as MCPServer;
}

async function harness(options: {
  meta?: boolean | "bridge";
  read?: Behaviour;
  /** The read's decision; "default" when no rule names it and its own default applies. */
  readDecision?: "allow" | "ask" | "default";
  /** The session asks before every tool of the server, the read included. */
  everyToolAsks?: boolean;
  /** Whether the read tool says it only reads (default true). */
  readOnly?: boolean;
}) {
  const settings = testSettings({
    sandboxBackend: "none",
    mcpServers: [options.everyToolAsks ? { ...serverConfig, requireApproval: true } : serverConfig],
  });
  const prepareCalls: ConnectorActionToolCall[] = [];
  const previews: ConnectorActionToolCall[] = [];
  const calls: string[] = [];
  const hooks: ConnectorActionPolicyHooks = {
    preview: async (call) => {
      previews.push(call);
      return {
        managed: true,
        decision:
          call.toolName !== "get_page"
            ? "ask"
            : options.readDecision === "default"
              ? call.defaultDecision
              : (options.readDecision ?? "allow"),
      };
    },
    prepare: async (call) => {
      prepareCalls.push(call);
      return { managed: true, decision: "ask" };
    },
    begin: async () => ({ allowed: true, managed: true, requestId: "request-1" }),
    complete: async () => {},
  };
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: serverId }], {
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333",
    turnId: "44444444-4444-4444-8444-444444444444",
    attemptId: "55555555-5555-4555-8555-555555555555",
    executionGeneration: 1,
    connectorActionPolicy: hooks,
    localMcpServers: [
      {
        id: serverId,
        server: localServer({
          meta: options.meta ?? true,
          read: options.read ?? "ok",
          calls,
          ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
        }),
      },
    ],
  });
  const agent = buildOpenGeniAgent(settings, [], {
    mcpServers: prepared.mcpServers,
    resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
    connectorActionPolicy: hooks,
  });
  const tools = await agent.getMcpTools(new RunContext());
  const name = mcpToolWireName(serverId, "update_page");
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool || tool.type !== "function") throw new Error("tool missing");
  return { prepared, prepareCalls, previews, calls, tools, tool, name };
}

test("an update's declared paired read fills its approval's current values", async () => {
  const { prepared, prepareCalls, previews, calls, tool } = await harness({});
  try {
    const args = { pageId: "p1", title: "New title" };
    expect(await tool.needsApproval(new RunContext(), args, "update-call")).toBe(true);
    expect(prepareCalls[0]?.reviewContext?.before).toEqual({ values: { title: "Old title" } });
    // A name only the read found (the page's old title) never reaches the
    // question every viewer sees; only the person read as sees read values.
    expect(prepareCalls[0]?.reviewContext?.title ?? "").not.toContain("Old title");
    // One read, with the update's own id; the update itself never ran.
    expect(calls).toEqual(['get_page:{"pageId":"p1"}']);
    // The read was checked exactly as a direct call of get_page would be, on
    // its own id, with its own default and action name.
    const readCheck = previews.find((call) => call.toolName === "get_page");
    expect(readCheck).toMatchObject({
      approvalId: "update-call:current-values",
      serverId,
      arguments: { pageId: "p1" },
      actionName: "get_page",
      defaultDecision: "allow",
    });
    expect(JSON.stringify(prepareCalls[0])).not.toContain("never shown");
  } finally {
    await prepared.close();
  }
});

test("the declaration never reaches the model: its tools are the same without it", async () => {
  const declared = await harness({});
  const plain = await harness({ meta: false });
  try {
    const modelView = (tools: unknown[]) =>
      JSON.stringify(
        tools.map((tool) => {
          const { name, description, parameters, strict } = tool as Record<string, unknown>;
          return { name, description, parameters, strict };
        }),
      );
    expect(modelView(declared.tools)).toBe(modelView(plain.tools));
    expect(modelView(declared.tools)).not.toContain("currentValueRead");
    // Whole catalog entries: what Codemode, tool search and ogtool list show.
    const entries = (prepared: typeof declared.prepared) =>
      JSON.stringify(prepared.attemptToolCatalog?.entries);
    expect(entries(declared.prepared)).toBe(entries(plain.prepared));
    expect(entries(declared.prepared)).toContain("Changes a page.");
  } finally {
    await declared.prepared.close();
    await plain.prepared.close();
  }
});

test("a declared read runs only with a tool that says it only reads", async () => {
  const writes = await harness({ readOnly: false });
  // A bridge in this process is trusted code: its declaration needs no hint.
  const bridged = await harness({ readOnly: false, meta: "bridge" });
  try {
    expect(
      await writes.tool.needsApproval(new RunContext(), { pageId: "p1", title: "N" }, "w"),
    ).toBe(true);
    expect(writes.calls).toEqual([]);
    expect(writes.prepareCalls[0]?.reviewContext?.before).toBeUndefined();
    expect(
      await bridged.tool.needsApproval(new RunContext(), { pageId: "p1", title: "N" }, "b"),
    ).toBe(true);
    expect(bridged.calls).toEqual(['get_page:{"pageId":"p1"}']);
  } finally {
    await writes.prepared.close();
    await bridged.prepared.close();
  }
});

test("a read the person's permissions would ask for isn't made", async () => {
  const { prepared, prepareCalls, calls, tool } = await harness({ readDecision: "ask" });
  try {
    expect(await tool.needsApproval(new RunContext(), { pageId: "p1", title: "N" }, "c2")).toBe(
      true,
    );
    expect(calls).toEqual([]);
    expect(prepareCalls[0]?.reviewContext?.before).toBeUndefined();
  } finally {
    await prepared.close();
  }
});

test("a read tool that asks by default isn't read without a rule allowing it", async () => {
  // No rule names get_page; a direct call of it would ask, as every tool here does.
  const asks = await harness({ readDecision: "default", everyToolAsks: true });
  const runs = await harness({ readDecision: "default" });
  try {
    const args = { pageId: "p1", title: "N" };
    expect(await asks.tool.needsApproval(new RunContext(), args, "c3")).toBe(true);
    expect(asks.calls).toEqual([]);
    expect(asks.prepareCalls[0]?.reviewContext?.before).toBeUndefined();
    // Where a direct call of it runs without asking, so does the read.
    expect(await runs.tool.needsApproval(new RunContext(), args, "c4")).toBe(true);
    expect(runs.calls).toEqual(['get_page:{"pageId":"p1"}']);
  } finally {
    await asks.prepared.close();
    await runs.prepared.close();
  }
});

test("a failing read asks without current values", async () => {
  const { prepared, prepareCalls, calls, tool } = await harness({ read: "fail" });
  try {
    expect(await tool.needsApproval(new RunContext(), { pageId: "p1", title: "N" }, "c3")).toBe(
      true,
    );
    expect(calls).toHaveLength(1);
    expect(prepareCalls).toHaveLength(1);
    expect(prepareCalls[0]?.reviewContext?.before).toBeUndefined();
  } finally {
    await prepared.close();
  }
});

test("a slow read is abandoned at the timeout; nothing throws", async () => {
  let aborted = false;
  const plan = {
    tool: "get_page",
    arguments: { pageId: "p1" },
    sent: { title: "N" },
    read: declaration,
    record: (result: unknown) => result as Record<string, unknown>,
  };
  const started = performance.now();
  const result = await readToolReviewCurrentValues({
    updateTool: "update_page",
    plan,
    options: { readAllowed: async () => true },
    timeoutMs: 50,
    execute: async (_tool, _args, signal) =>
      await new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve(undefined);
        });
      }),
  });
  expect(result).toEqual({});
  expect(aborted).toBe(true);
  expect(performance.now() - started).toBeLessThan(1_000);
  // A refused check, a throwing check, no check and a self-read make no read.
  let executed = 0;
  const execute = async () => {
    executed += 1;
    return { structuredContent: { title: "Old" } };
  };
  const base = { updateTool: "update_page", plan, execute };
  expect(
    await readToolReviewCurrentValues({ ...base, options: { readAllowed: async () => false } }),
  ).toEqual({});
  expect(
    await readToolReviewCurrentValues({
      ...base,
      options: {
        readAllowed: async () => {
          throw new Error("policy down");
        },
      },
    }),
  ).toEqual({});
  expect(await readToolReviewCurrentValues({ ...base, options: undefined })).toEqual({});
  expect(
    await readToolReviewCurrentValues({
      ...base,
      updateTool: "get_page",
      options: { readAllowed: async () => true },
    }),
  ).toEqual({});
  expect(executed).toBe(0);
  expect(
    await readToolReviewCurrentValues({ ...base, options: { readAllowed: async () => true } }),
  ).toEqual({ before: { values: { title: "Old" } } });
});

test("a bridge declares its paired read with a method", async () => {
  const { prepared, prepareCalls, calls, tool } = await harness({ meta: "bridge" });
  try {
    expect(await tool.needsApproval(new RunContext(), { pageId: "p9", title: "N" }, "c4")).toBe(
      true,
    );
    expect(calls).toEqual(['get_page:{"pageId":"p9"}']);
    expect(prepareCalls[0]?.reviewContext?.before).toEqual({ values: { title: "Old title" } });
  } finally {
    await prepared.close();
  }
});

// Opengeni's own updates read with the same tool, naming the GET action
// that reads what they change: the workspace's settings for a settings
// update. Anywhere else a read with the update's own tool is never made.
test("an app action update reads its current values with its paired GET", async () => {
  const calls: string[] = [];
  const inner = {
    name: "opengeni",
    cacheToolsList: false,
    connect: async () => {},
    close: async () => {},
    listTools: async () => [{ name: "admin_action_call", inputSchema: { type: "object" } }],
    callTool: async (name: string, args: Record<string, unknown>) => {
      calls.push(`${name}:${String(args.id)}`);
      const body = { id: "w1", settings: { memoryEnabled: true } };
      return [{ type: "text", text: JSON.stringify({ status: 200, body }) }];
    },
  } as unknown as MCPServer;
  const server = (firstParty: boolean) =>
    // The last argument marks the verified first-party Opengeni server.
    new (PrefixedMcpServer as unknown as new (...args: unknown[]) => PrefixedMcpServer)(
      inner,
      "opengeni",
      ...Array.from({ length: 14 }, (_, index) =>
        index === 3 ? "opengeni" : [1, 4, 6].includes(index) ? false : undefined,
      ),
      firstParty,
    );
  const args = {
    id: "updateWorkspaceSettings",
    pathParameters: { workspaceId: "w1" },
    body: { memoryEnabled: false },
  };
  const checked: string[] = [];
  const options = {
    readAllowed: async (tool: string, readArgs: Record<string, unknown>) => {
      checked.push(`${tool}:${String(readArgs.id)}`);
      return true;
    },
  };
  const context = await server(true).reviewContext("admin_action_call", args, options);
  expect(context.before).toEqual({ values: { memoryEnabled: true } });
  expect(checked).toEqual(["admin_action_call:getWorkspace"]);
  expect(calls).toEqual(["admin_action_call:getWorkspace"]);
  // The same call on a server that isn't Opengeni's own reads nothing.
  expect((await server(false).reviewContext("admin_action_call", args, options)).before).toBe(
    undefined,
  );
  expect(calls).toHaveLength(1);
});
