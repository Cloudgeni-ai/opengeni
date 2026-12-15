import { expect, test } from "bun:test";
import { tool, type MCPServer } from "@openai/agents";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  buildOpenGeniAgent,
  PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES,
  prepareAgentTools,
  runAgentStream,
} from "../src/index";

/**
 * A server whose tools/list is held open until released. With an attempt
 * scope the listing runs inside the deferred preparation's catalog build, as
 * remote servers' listings do in production.
 */
async function slowRemote() {
  let release!: () => void;
  const listed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const state = { listing: true, lookups: 0, catalogs: 0 };
  const server: MCPServer = {
    name: "slow",
    cacheToolsList: false,
    async connect() {},
    async close() {},
    async listTools() {
      await listed;
      state.listing = false;
      return [
        { name: "lookup", description: "Look up", inputSchema: { type: "object", properties: {} } },
      ];
    },
    async callTool() {
      state.lookups += 1;
      return [{ type: "text", text: "found" }];
    },
    async invalidateToolsCache() {},
  };
  const settings = testSettings({
    sandboxBackend: "none",
    lazyToolSearchEnabled: true,
    mcpServers: [{ id: "slow", url: "https://slow.invalid/mcp", cacheToolsList: false }],
  });
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: "slow" }], {
    deferNonEagerUntilToolDemand: true,
    deferredPreparationStart: "provider-dispatch",
    localMcpServers: [{ id: "slow", server }],
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333",
    turnId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    executionGeneration: 1,
    onAttemptToolCatalog: async () => {
      state.catalogs += 1;
    },
  });
  return { settings, prepared, release, state };
}

/** Stands in for the sandbox shell tool; records whether the listing was still open. */
function shellTool(onRun: () => void | Promise<void>) {
  return tool({
    name: "exec_command",
    description: "Run a command",
    parameters: {
      type: "object",
      properties: { cmd: { type: "string" } },
      required: ["cmd"],
      additionalProperties: false,
    },
    strict: true,
    execute: async () => {
      await onRun();
      return "ok";
    },
  });
}

function agentFor(
  fixture: Awaited<ReturnType<typeof slowRemote>>,
  model: ScriptedModel,
  shell: ReturnType<typeof shellTool>,
  options: { independent: readonly string[]; ready?: Promise<void> },
) {
  const agent = buildOpenGeniAgent(fixture.settings, [], {
    mcpServers: fixture.prepared.mcpServers,
    skillCatalog: [],
    lazyToolTransport: "openai_native",
    toolPreparationReady: options.ready ?? fixture.prepared.ready!.then(() => undefined),
    startToolPreparation: fixture.prepared.startDeferredPreparation!,
    preparationIndependentToolNames: options.independent,
  });
  return agent.clone({ model, tools: [...agent.tools, shell] });
}

async function drain(
  agent: ReturnType<typeof agentFor>,
  settings: ReturnType<typeof testSettings>,
) {
  const stream = await runAgentStream(agent, "List the files", settings);
  for await (const _event of stream.toStream()) {
    /* drain */
  }
  await stream.completed;
}

test("a shell call runs while a remote tool listing is still loading", async () => {
  const fixture = await slowRemote();
  const shellRanWhileListing: boolean[] = [];
  const model = new ScriptedModel([
    { output: [functionCall("exec_command", { cmd: "ls" }, "shell-call")] },
    { outputText: "DONE" },
  ]);
  try {
    const agent = agentFor(
      fixture,
      model,
      shellTool(() => {
        shellRanWhileListing.push(fixture.state.listing);
      }),
      { independent: ["skill_read", ...PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES] },
    );
    // The whole turn finishes without the listing.
    await drain(agent, fixture.settings);
    expect(shellRanWhileListing).toEqual([true]);
    expect(model.requests).toHaveLength(2);
    expect(fixture.state.listing).toBe(true);
  } finally {
    fixture.release();
    await fixture.prepared.close();
  }
});

test("without the sandbox exemption (the previous rule) the shell call waits for the listing", async () => {
  const fixture = await slowRemote();
  const shellRanWhileListing: boolean[] = [];
  const model = new ScriptedModel([
    { output: [functionCall("exec_command", { cmd: "ls" }, "shell-call")] },
    { outputText: "DONE" },
  ]);
  try {
    const agent = agentFor(
      fixture,
      model,
      shellTool(() => {
        shellRanWhileListing.push(fixture.state.listing);
      }),
      { independent: ["skill_read"] },
    );
    const run = drain(agent, fixture.settings);
    await Bun.sleep(200);
    expect(shellRanWhileListing).toEqual([]);
    fixture.release();
    await run;
    expect(shellRanWhileListing).toEqual([false]);
  } finally {
    fixture.release();
    await fixture.prepared.close();
  }
});

test("a remote tool call in the same response still waits for the listing", async () => {
  const fixture = await slowRemote();
  const shellRanWhileListing: boolean[] = [];
  const model = new ScriptedModel([
    {
      output: [
        functionCall("exec_command", { cmd: "ls" }, "shell-call"),
        functionCall("slow__lookup", {}, "lookup-call"),
      ],
    },
    { outputText: "DONE" },
  ]);
  try {
    const agent = agentFor(
      fixture,
      model,
      shellTool(() => {
        shellRanWhileListing.push(fixture.state.listing);
      }),
      { independent: ["skill_read", ...PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES] },
    );
    const run = drain(agent, fixture.settings);
    await Bun.sleep(200);
    expect(shellRanWhileListing).toEqual([]);
    expect(fixture.state.lookups).toBe(0);
    fixture.release();
    await run;
    expect(shellRanWhileListing).toEqual([false]);
    expect(fixture.state.lookups).toBe(1);
  } finally {
    fixture.release();
    await fixture.prepared.close();
  }
});

test("a preparation that fails after an early shell call fails the turn with its exact error", async () => {
  const fixture = await slowRemote();
  const failure = new Error("required connector listing failed");
  let fail!: (error: Error) => void;
  const ready = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  void ready.catch(() => undefined);
  const model = new ScriptedModel([
    { output: [functionCall("exec_command", { cmd: "ls" }, "shell-call")] },
    { outputText: "DONE" },
  ]);
  try {
    const agent = agentFor(
      fixture,
      model,
      shellTool(async () => {
        fail(failure);
        await ready.catch(() => undefined);
      }),
      { independent: ["skill_read", ...PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES], ready },
    );
    let thrown: unknown;
    try {
      await drain(agent, fixture.settings);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
    // The failure stopped the turn before the next provider request.
    expect(model.requests).toHaveLength(1);
  } finally {
    fixture.release();
    await fixture.prepared.close();
  }
});
