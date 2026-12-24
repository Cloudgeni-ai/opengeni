import { expect, test } from "bun:test";
import { Agent, tool, type MCPServer, type Tool } from "@openai/agents";
import { installLazyToolRuntime } from "../src/lazy-tool-transport";
import type { McpToolReference } from "../src/mcp-model-tool-name";
import { keepToolListing } from "../src/tools/kept-tool-listing";

// The converted MCP tools stay for the turn as long as no server's list changes.

type Listed = { name: string };

function server(first: Listed[]) {
  const state = { list: first, reads: 0 };
  const listed = {
    listTools: async () => {
      state.reads += 1;
      return state.list;
    },
  } as unknown as MCPServer;
  return { listed, state };
}

/** Makes one new tool per listed name, as the SDK does, and counts how often. */
function listing(servers: MCPServer[]) {
  const agent = { mcpServers: servers };
  const calls = { count: 0, during: async () => {} };
  const wrappers: object[] = [{}];
  const list = keepToolListing(agent, wrappers, async () => {
    calls.count += 1;
    const names: Listed[] = [];
    for (const one of agent.mcpServers) names.push(...((await one.listTools()) as Listed[]));
    await calls.during();
    return names.map(({ name }) => ({ type: "function", name }) as unknown as Tool<any>);
  });
  const names = async () => (await list({})).map((listed) => (listed as { name: string }).name);
  return { agent, calls, list, names, wrappers };
}

test("a step gets the tools of the step before while no server's list changes", async () => {
  const one = server([{ name: "a" }, { name: "b" }]);
  const two = server([{ name: "c" }]);
  const { calls, list } = listing([one.listed, two.listed]);
  const first = await list({});
  const second = await list({});
  expect(calls.count).toBe(1);
  expect(second).toEqual(first);
  for (const [index, listed] of second.entries()) expect(listed).toBe(first[index]!);
});

test("a caller that changes the array it got changes nobody else's", async () => {
  const { list, names } = listing([server([{ name: "a" }, { name: "b" }]).listed]);
  (await list({})).pop();
  (await list({})).pop();
  expect(await names()).toEqual(["a", "b"]);
});

test("a server that became ready is there in the next step", async () => {
  const ready = server([{ name: "a" }]);
  const deferred = server([]);
  const { names } = listing([ready.listed, deferred.listed]);
  expect(await names()).toEqual(["a"]);
  deferred.state.list = [{ name: "late" }];
  expect(await names()).toEqual(["a", "late"]);
});

test("a server that gives an equal but new list is listed again", async () => {
  const one = server([{ name: "a" }]);
  const { calls, names } = listing([one.listed]);
  await names();
  one.state.list = [{ name: "a" }];
  expect(await names()).toEqual(["a"]);
  expect(calls.count).toBe(2);
});

test("a server that isn't ready keeps nothing from being kept", async () => {
  const absent = { listTools: async () => [] } as unknown as MCPServer;
  const { calls, names } = listing([server([{ name: "a" }]).listed, absent]);
  await names();
  expect(await names()).toEqual(["a"]);
  expect(calls.count).toBe(1);
});

test("a server that withdraws its tools is out of the next step", async () => {
  const one = server([{ name: "a" }]);
  const { names } = listing([one.listed, server([{ name: "b" }]).listed]);
  expect(await names()).toEqual(["a", "b"]);
  one.state.list = [];
  expect(await names()).toEqual(["b"]);
});

test("a wrapper installed after a listing is around the next step's tools", async () => {
  const { calls, names, wrappers } = listing([server([{ name: "a" }]).listed]);
  await names();
  wrappers.push({});
  await names();
  await names();
  expect(calls.count).toBe(2);
});

test("a server added, taken away or moved is seen", async () => {
  const [one, two] = [server([{ name: "a" }]).listed, server([{ name: "b" }]).listed];
  const { agent, names } = listing([one]);
  expect(await names()).toEqual(["a"]);
  agent.mcpServers.push(two);
  expect(await names()).toEqual(["a", "b"]);
  agent.mcpServers.reverse();
  expect(await names()).toEqual(["b", "a"]);
  agent.mcpServers.pop();
  expect(await names()).toEqual(["b"]);
});

test("tools made while a server's list changed are not kept", async () => {
  const one = server([]);
  const { calls, names } = listing([one.listed]);
  calls.during = async () => {
    calls.during = async () => {};
    one.state.list = [{ name: "late" }];
  };
  expect(await names()).toEqual([]);
  expect(await names()).toEqual(["late"]);
});

test("a failed listing is the caller's error and is not kept", async () => {
  const one = server([{ name: "a" }]);
  const { agent, calls, names } = listing([one.listed]);
  calls.during = async () => {
    calls.during = async () => {};
    throw new Error("list failed");
  };
  await expect(names()).rejects.toThrow("list failed");
  expect(await names()).toEqual(["a"]);
  agent.mcpServers.push({
    listTools: async () => {
      throw new Error("server gone");
    },
  } as unknown as MCPServer);
  await expect(names()).rejects.toThrow("server gone");
  agent.mcpServers.pop();
  expect(await names()).toEqual(["a"]);
});

// The search catalog stays with the tools it was made from.

const named = (name: string) =>
  tool({
    name,
    description: name,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: false,
    execute: async () => name,
  }) as unknown as Tool<any>;

function catalogued() {
  const owners = new Map([["records__find", "records"]]);
  const eager = new Set<string>();
  const references = new Map<string, McpToolReference>();
  const runtime = installLazyToolRuntime(
    new Agent({ name: "catalog" }) as never,
    "generic_dispatch",
    new Set(["records"]),
    Promise.resolve(),
    new Set(["records"]),
    new Set(),
    () => new Map(owners),
    false,
    false,
    undefined,
    new Set(["records"]),
    () => new Set(eager),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => new Map(references),
  );
  return {
    runtime,
    owners,
    eager,
    references,
    catalog: () => (runtime as unknown as { catalog: object }).catalog,
  };
}

test("the same tools with the same owners keep their catalog", () => {
  const { runtime, catalog } = catalogued();
  const tools = [named("records__find"), named("other")];
  runtime.refresh(tools);
  const first = catalog();
  runtime.refresh([...tools]);
  expect(catalog()).toBe(first);
  expect(runtime.isDeferredFunctionTool("records__find")).toBe(true);
});

test("a changed array is classified again although the caller changed it in place", () => {
  const { runtime } = catalogued();
  const tools = [named("records__find")];
  runtime.refresh(tools);
  tools.push(named("records__late"));
  runtime.refresh(tools);
  expect(runtime.knownFunctionToolNames()).toEqual(["records__find", "records__late"]);
});

test("another tool, another owner or another first-request list makes a new catalog", () => {
  const { runtime, owners, eager, catalog } = catalogued();
  const tools = [named("records__find")];
  const seen = new Set<object>();
  const refreshed = (next: Tool<any>[]) => {
    runtime.refresh(next);
    seen.add(catalog());
  };
  refreshed(tools);
  refreshed([named("records__find")]);
  expect(seen.size).toBe(2);
  eager.add("records__find");
  refreshed(tools);
  expect(runtime.isDeferredFunctionTool("records__find")).toBe(false);
  eager.clear();
  refreshed(tools);
  expect(runtime.isDeferredFunctionTool("records__find")).toBe(true);
  owners.set("records__more", "records");
  refreshed(tools);
  expect(seen.size).toBe(5);
});

test("a tool that another takes the place of, or gets back, makes a new catalog", () => {
  const { runtime, eager, references, catalog } = catalogued();
  const tools = [named("records__find"), named("records__more")];
  const reference = (unlisted: boolean): McpToolReference => ({
    wireName: "records__find",
    namespace: "records",
    namespaceBase: "records",
    registryId: "records",
    toolName: "find",
    unlisted,
  });
  eager.add("records__find");
  references.set("records__find", reference(false));
  runtime.refresh(tools);
  const listed = catalog();
  expect(runtime.isDeferredFunctionTool("records__find")).toBe(false);
  references.set("records__find", reference(true));
  runtime.refresh(tools);
  expect(catalog()).not.toBe(listed);
  expect(runtime.isDeferredFunctionTool("records__find")).toBe(true);
  const replaced = catalog();
  runtime.refresh(tools);
  expect(catalog()).toBe(replaced);
  references.set("records__find", reference(false));
  runtime.refresh(tools);
  expect(runtime.isDeferredFunctionTool("records__find")).toBe(false);
});
