/**
 * A host step that runs right after one of the agent's tools returns, and may
 * replace the result the model reads. The worker uses it to make a repository
 * a person approved attaching usable in the same turn: it clones the
 * repository into the live sandbox and says so in the attach result.
 *
 * It changes the tool result only, never the tools list, the instructions or
 * earlier input, so the cached prompt prefix stays the same.
 */
import { registerAgentToolDecorator } from "./agent-tool-view";
import type { Tool } from "@openai/agents";

export type ToolResultFollowUpCall = {
  /** The tool's model-visible name. */
  toolName: string;
  /** The call's arguments as the model sent them (usually a JSON string). */
  input: unknown;
  /** The tool's own result. */
  output: unknown;
};

/** The result the model reads: `call.output` unchanged, or a replacement. */
export type ToolResultFollowUp = (call: ToolResultFollowUpCall) => Promise<unknown>;

const followingTools = new WeakMap<ToolResultFollowUp, WeakMap<object, Tool<any>>>();

/** The same function tool, its result passed through `followUp`. Stable per tool. */
export function followedUpTool<T extends Tool<any>>(tool: T, followUp: ToolResultFollowUp): T {
  if (tool.type !== "function") return tool;
  let cache = followingTools.get(followUp);
  if (!cache) {
    cache = new WeakMap();
    followingTools.set(followUp, cache);
  }
  const existing = cache.get(tool);
  if (existing) return existing as T;
  const invoke = tool.invoke.bind(tool);
  const next = {
    ...tool,
    invoke: async (...args: Parameters<typeof invoke>) => {
      const output = await invoke(...args);
      return (await followUp({ toolName: tool.name, input: args[1], output })) as Awaited<
        ReturnType<typeof invoke>
      >;
    },
  } as T;
  cache.set(tool, next);
  cache.set(next, next);
  return next;
}

type FollowedAgent = {
  getAllTools: (runContext: any) => Promise<Tool<any>[]>;
  clone?: (config: any) => FollowedAgent;
};

const agentFollowUps = new WeakMap<object, ToolResultFollowUp>();

/**
 * The tool with the agent's installed follow-up, or the tool unchanged. For
 * calls run outside `getAllTools`, such as an approved call resumed from the
 * open suffix, so they get the same result as a call run in the turn.
 */
export function agentToolResultFollowingTool<T extends Tool<any>>(agent: object, tool: T): T {
  const followUp = agentFollowUps.get(agent);
  return followUp ? followedUpTool(tool, followUp) : tool;
}

/**
 * Pass every function tool result of the agent (listed, found by tool search
 * or run through tool_invoke) through `followUp`. Clones get it too.
 */
export function installToolResultFollowUp(
  agent: FollowedAgent,
  followUp: ToolResultFollowUp,
): void {
  if (agentFollowUps.has(agent)) return;
  agentFollowUps.set(agent, followUp);
  registerAgentToolDecorator(agent, (tool) => followedUpTool(tool, followUp));
  const getAllTools = agent.getAllTools.bind(agent);
  agent.getAllTools = async (runContext: unknown) =>
    (await getAllTools(runContext)).map((tool) => followedUpTool(tool, followUp));
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installToolResultFollowUp(cloned, followUp);
      return cloned;
    };
  }
}
