import type { MCPServer, Tool } from "@openai/agents";

type ListTools = (runContext: unknown) => Promise<Tool<any>[]>;
type Inputs = {
  servers: readonly MCPServer[];
  lists: readonly (readonly unknown[])[];
  wrappers: readonly unknown[];
};

/** Whether both hold the same objects in the same order. */
export function sameEntries(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

/** A server that isn't ready, or won't be this turn, answers with a new empty list each time. */
const sameList = (left: readonly unknown[], right: readonly unknown[]): boolean =>
  left === right || (left.length === 0 && right.length === 0);

const sameInputs = (left: Inputs, right: Inputs): boolean =>
  sameEntries(left.servers, right.servers) &&
  sameEntries(left.wrappers, right.wrappers) &&
  left.lists.every((list, index) => sameList(list, right.lists[index]!));

/**
 * The agent's MCP function tools, kept from one model step to the next. The
 * model SDK lists every server and makes every tool again before each request.
 * Servers freeze their list for the attempt, so as long as each answers with
 * the very array it gave before, the tools made from it are used again. Every
 * wrapper keeps its own copy per tool, so those copies are kept with them.
 *
 * The tools depend on three things, compared before every step: which servers
 * the agent has, each server's list, and the installed wrappers. Whether a
 * call may run (its connection, its policy, an approval, its arguments) is
 * decided by the wrappers and the server when it is called, never here. So a
 * server or tool that is taken away is gone from the next request, and a
 * permission that is taken away stops the next call.
 *
 * Tools made while one of the three changed are used once and not kept.
 */
export function keepToolListing(
  agent: { mcpServers?: readonly MCPServer[] },
  installedWrappers: readonly unknown[],
  list: ListTools,
): ListTools {
  let kept: { inputs: Inputs; tools: Tool<any>[] } | undefined;
  const current = async (): Promise<Inputs> => {
    const servers = [...(agent.mcpServers ?? [])];
    const lists: (readonly unknown[])[] = [];
    for (const server of servers) lists.push(await server.listTools());
    return { servers, lists, wrappers: [...installedWrappers] };
  };
  return async (runContext) => {
    const inputs = await current();
    if (kept && sameInputs(kept.inputs, inputs)) return [...kept.tools];
    kept = undefined;
    const tools = await list(runContext);
    if (sameInputs(inputs, await current())) kept = { inputs, tools: [...tools] };
    return tools;
  };
}
