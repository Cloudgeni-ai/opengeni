import type { FunctionTool, Tool } from "@openai/agents";
import type { ApprovalCapableAgent } from "./approval-hooks";
import { keepToolListing } from "./kept-tool-listing";
import { wrapListedTool } from "./on-demand-tool";

type AnyFunctionTool = FunctionTool<any, any, any>;

/**
 * Wraps one MCP function tool: how it runs, is approved or is ordered, never
 * its name, description or schema. Runs when the tool is first needed, which
 * may be at its call, so it reads only what the servers froze when they listed.
 */
export type McpToolWrapper = (tool: AnyFunctionTool) => AnyFunctionTool;

/**
 * Runs once per agent instance, clones included, so state it creates belongs
 * to that instance. What it returns runs for each listing and gives that
 * listing's wrapper. A listing is kept from step to step while no server's list
 * changes (see keepToolListing), so whatever can change during a turn, such as
 * a policy, a connection or an approval, is read when the tool is called.
 */
export type McpToolWrapperSetup = (
  agent: ApprovalCapableAgent,
) => (tools: readonly Tool<any>[]) => McpToolWrapper | Promise<McpToolWrapper>;

type InstalledWrappers = {
  setups: McpToolWrapperSetup[];
  listings: ReturnType<McpToolWrapperSetup>[];
};

const installedWrappers = new WeakMap<object, InstalledWrappers>();

/**
 * Add a wrapper around every MCP function tool of the agent. The first one
 * installed is the innermost. All of them share one override of `getMcpTools`,
 * so a listing leaves one stand-in per tool instead of one copy per wrapper.
 *
 * CLONE SURVIVAL: see approval-hooks. The sandbox runtime resolves tools on a
 * fresh clone that keeps no instance override, so `clone` installs every
 * wrapper again, in the same order.
 */
export function installMcpToolWrapper(
  agent: ApprovalCapableAgent,
  setup: McpToolWrapperSetup,
): void {
  const existing = installedWrappers.get(agent);
  const installed = existing ?? { setups: [], listings: [] };
  installed.setups.push(setup);
  installed.listings.push(setup(agent));
  if (existing) return;
  installedWrappers.set(agent, installed);
  const listMcpTools = agent.getMcpTools.bind(agent);
  agent.getMcpTools = keepToolListing(
    agent,
    installed.listings,
    async (resolutionContext: unknown) => {
      const tools = await listMcpTools(resolutionContext);
      const wrappers: McpToolWrapper[] = [];
      for (const listing of installed.listings) wrappers.push(await listing(tools));
      const wrap: McpToolWrapper = (tool) =>
        wrappers.reduce((wrapped, wrapper) => wrapper(wrapped), tool);
      return tools.map((tool) => (tool.type === "function" ? wrapListedTool(tool, wrap) : tool));
    },
  );
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      for (const installedSetup of installed.setups) installMcpToolWrapper(cloned, installedSetup);
      return cloned;
    };
  }
}
