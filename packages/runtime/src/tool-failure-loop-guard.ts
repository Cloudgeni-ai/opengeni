/**
 * Ends a turn whose tool calls keep failing.
 *
 * A model can get stuck calling a tool that fails every time, for example
 * when a provider rewrites its tool calls into arguments for another schema:
 * one production turn made 371 failing calls to one tool. The model never
 * recovers on its own, and every call resends the whole conversation. This
 * guard counts failed tool calls since the last successful one and, at a
 * limit, ends the turn at the next tool boundary with a plain notice the
 * harness writes (see `toolFailureStopMessage`); the model gets no further
 * request in that turn, so it cannot answer over the notice.
 *
 * Any successful tool call resets every count, so retries that succeed,
 * polling and ordinary exploration never reach a limit. Only a structural
 * failure counts: an error result the runtime or an MCP server marked as one,
 * the SDK's thrown-tool error, rejected arguments, the repeat guard's notice, a
 * `tool_invoke` that ran nothing, or a call to a tool that does not exist. A
 * shell command that exits non-zero, a read of a failed command and an approval
 * refusal are results, not failures.
 *
 * Each agent instance is one turn's attempt; its clones share the counts.
 */
import type { Tool } from "@openai/agents";
import { registerAgentToolDecorator } from "./agent-tool-view";
import { MCP_ERROR_RESULT_MARKER } from "./mcp-result-custom-data";
import { REPEATED_CALL_NOTICE } from "./repeated-tool-call-guard";

/**
 * Failed calls of one tool since the last successful tool call that end the
 * turn. Above REPEATED_CALL_LIMIT, so an identical repeated call first gets
 * the repeat guard's notice and a chance to change course.
 */
export const SAME_TOOL_FAILURE_LIMIT = 10;

/** Failed tool calls in a row, across all tools, that end the turn. */
export const CONSECUTIVE_TOOL_FAILURE_LIMIT = 20;

/** Why a turn was stopped: the limit reached and the tool whose failure reached it. */
export type ToolFailureStop = {
  rule: "same_tool" | "consecutive";
  toolName: string;
  failures: number;
};

export type ToolFailureLoopGuard = {
  consecutive: number;
  byTool: Map<string, number>;
  stopped: ToolFailureStop | null;
  onStop: (stop: ToolFailureStop) => void;
};

export function createToolFailureLoopGuard(
  onStop: (stop: ToolFailureStop) => void,
): ToolFailureLoopGuard {
  return { consecutive: 0, byTool: new Map(), stopped: null, onStop };
}

const SDK_TOOL_ERROR_PREFIX = "An error occurred while running the tool.";
const TOOL_INVOKE_NAME = "tool_invoke";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (isRecord(value) && value.type === "text" && typeof value.text === "string") return value.text;
  return null;
}

/** Whether a tool's result is a failure (see the module comment). */
export function isFailedToolResult(toolName: string, output: unknown): boolean {
  if (isRecord(output) && output.isError === true) return true;
  // An MCP error result as the model sees it: its first block marks it.
  const first = Array.isArray(output) ? output[0] : output;
  if (textOf(first) === MCP_ERROR_RESULT_MARKER) return true;
  if (typeof output !== "string") return false;
  if (output.startsWith(SDK_TOOL_ERROR_PREFIX)) return true;
  if (output === REPEATED_CALL_NOTICE) return true;
  if (output.startsWith(`The ${toolName} tool was not called because its arguments do not match`)) {
    return true;
  }
  if (toolName === TOOL_INVOKE_NAME && output.startsWith('{"ok":false')) {
    try {
      return (JSON.parse(output) as { ok?: unknown }).ok === false;
    } catch {
      return false;
    }
  }
  return false;
}

/** The tool a failed call is counted for: `tool_invoke` counts the tool it named. */
function countedToolName(toolName: string, input: unknown): string {
  if (toolName !== TOOL_INVOKE_NAME) return toolName;
  let args: unknown = input;
  if (typeof input === "string") {
    try {
      args = JSON.parse(input);
    } catch {
      return toolName;
    }
  }
  return isRecord(args) && typeof args.name === "string" && args.name ? args.name : toolName;
}

/** Record one tool result, and stop the turn when it reaches a limit. */
export function recordToolResult(
  guard: ToolFailureLoopGuard,
  toolName: string,
  failed: boolean,
): void {
  if (!failed) {
    guard.consecutive = 0;
    guard.byTool.clear();
    return;
  }
  guard.consecutive += 1;
  const sameTool = (guard.byTool.get(toolName) ?? 0) + 1;
  guard.byTool.set(toolName, sameTool);
  if (guard.stopped) return;
  const stop: ToolFailureStop | null =
    sameTool >= SAME_TOOL_FAILURE_LIMIT
      ? { rule: "same_tool", toolName, failures: sameTool }
      : guard.consecutive >= CONSECUTIVE_TOOL_FAILURE_LIMIT
        ? { rule: "consecutive", toolName, failures: guard.consecutive }
        : null;
  if (!stop) return;
  guard.stopped = stop;
  guard.onStop(stop);
}

const guardedTools = new WeakMap<ToolFailureLoopGuard, WeakMap<object, Tool<any>>>();

/** The same function tool, with its result recorded by the guard. Stable per tool. */
export function failureGuardedTool<T extends Tool<any>>(tool: T, guard: ToolFailureLoopGuard): T {
  if (tool.type !== "function") return tool;
  let cache = guardedTools.get(guard);
  if (!cache) {
    cache = new WeakMap();
    guardedTools.set(guard, cache);
  }
  const existing = cache.get(tool);
  if (existing) return existing as T;
  const invoke = tool.invoke.bind(tool);
  const next = {
    ...tool,
    invoke: async (...args: Parameters<typeof invoke>) => {
      const output = await invoke(...args);
      recordToolResult(
        guard,
        countedToolName(tool.name, args[1]),
        isFailedToolResult(tool.name, output),
      );
      return output;
    },
  } as T;
  cache.set(tool, next);
  cache.set(next, next);
  return next;
}

type GuardedAgent = {
  getAllTools: (runContext: any) => Promise<Tool<any>[]>;
  clone?: (config: any) => GuardedAgent;
};

const agentGuards = new WeakMap<object, ToolFailureLoopGuard>();

/** The guard installed on an agent, if any (for calls to tools that don't exist). */
export function toolFailureLoopGuardFor(agent: object): ToolFailureLoopGuard | undefined {
  return agentGuards.get(agent);
}

/**
 * Count the agent's failed function-tool calls. Installed right after the
 * repeat guard, so it sees that guard's notice as the call's result.
 */
export function installToolFailureLoopGuard(
  agent: GuardedAgent,
  guard: ToolFailureLoopGuard,
): void {
  if (agentGuards.has(agent)) return;
  agentGuards.set(agent, guard);
  registerAgentToolDecorator(agent, (tool) => failureGuardedTool(tool, guard));
  const getAllTools = agent.getAllTools.bind(agent);
  agent.getAllTools = async (runContext: unknown) =>
    (await getAllTools(runContext)).map((tool) => failureGuardedTool(tool, guard));
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installToolFailureLoopGuard(cloned, guard);
      return cloned;
    };
  }
}

/** A tool name in plain words: `opengeni__sandbox_file_publish` is "sandbox file publish". */
export function plainToolName(toolName: string): string {
  const separator = toolName.lastIndexOf("__");
  const leaf = separator >= 0 ? toolName.slice(separator + 2) : toolName;
  const words = leaf.replace(/[_-]+/gu, " ").trim();
  return words || toolName;
}

/**
 * The notice a stopped turn ends with, shown to the person as the turn's final
 * reply. `suggestAnotherModel` adds the hint for a model the workspace brings
 * itself (its own key or provider), where the provider is the likely cause.
 */
export function toolFailureStopMessage(
  stop: ToolFailureStop,
  options: { suggestAnotherModel?: boolean } = {},
): string {
  const tool = plainToolName(stop.toolName);
  const what =
    stop.rule === "same_tool"
      ? `Opengeni stopped this turn because the model kept calling the ${tool} tool and all ${stop.failures} calls failed.`
      : `Opengeni stopped this turn because the model's last ${stop.failures} tool calls all failed. The last one called the ${tool} tool.`;
  return options.suggestAnotherModel ? `${what} Try another model for this chat.` : what;
}
