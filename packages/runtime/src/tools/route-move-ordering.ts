import type { ApprovalCapableAgent } from "./approval-hooks";
import { toolCallFamily } from "./tool-families";

/** First-party tools that move this chat to another machine. */
const ROUTE_MOVING_TOOL_FAMILIES: ReadonlySet<string> = new Set(["sandbox_swap", "sandbox_attach"]);

/** First-party tools that move this chat only when a call names a Connected
 * Machine placement (one the chat may not be on); other calls stay parallel. */
const PLACEMENT_MOVING_TOOL_FAMILIES: ReadonlySet<string> = new Set([
  "computer_open",
  "browser_open",
]);

/** Browser tools whose calls act on one tab; the other browser tools (tabs,
 * open, lifecycle and so on) act on the whole BrowserSession. */
const BROWSER_TAB_TOOL_FAMILIES: ReadonlySet<string> = new Set([
  "browser_act",
  "browser_observe",
  "browser_screenshot",
  "browser_read",
]);

function stringArgument(args: unknown, name: string): string | undefined {
  const value =
    args && typeof args === "object" ? (args as Record<string, unknown>)[name] : undefined;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * The ordering keys of one computer or browser call: the ComputerSession it
 * names (`computer:<id>`), or for the browser the BrowserSession and, for a
 * tool that acts on one tab, that tab (`browser:<id>:<tab>`). A call that
 * names no session acts on the chat's current one, which may be any of them,
 * so its key is the bare `computer` or `browser`, ordered with every call of
 * that kind. An open that names no session starts or finds one of its own and
 * has no key, so several opens of one response still run together. Undefined
 * for the other tools, whose calls are never ordered by key.
 */
export function interactionOrderKeys(
  family: string,
): ((toolCall: { arguments: string }) => string[]) | undefined {
  const computer = family.startsWith("computer_");
  if (!computer && !family.startsWith("browser_")) return undefined;
  const opens = PLACEMENT_MOVING_TOOL_FAMILIES.has(family);
  return (toolCall) => {
    let args: unknown;
    try {
      args = JSON.parse(toolCall.arguments);
    } catch {
      args = undefined;
    }
    if (computer) {
      const session = stringArgument(args, "computerSessionId");
      if (session) return [`computer:${session}`];
      return opens ? [] : ["computer"];
    }
    const session = stringArgument(args, "browserSessionId");
    if (!session) return opens ? [] : ["browser"];
    const tab = BROWSER_TAB_TOOL_FAMILIES.has(family)
      ? stringArgument(args, "targetId")
      : undefined;
    return [tab ? `browser:${session}:${tab}` : `browser:${session}`];
  };
}

/** Whether one call's arguments name a Connected Machine placement. */
export function callNamesConnectedMachine(toolCall: { arguments: string }): boolean {
  try {
    const parsed = JSON.parse(toolCall.arguments) as { placement?: { kind?: unknown } } | null;
    return parsed?.placement?.kind === "connected_machine";
  } catch {
    return false;
  }
}

/**
 * Run the tools that move this chat to another machine in model order. A
 * model that writes `sandbox_swap` and then `computer_open` (or any other
 * call) in one response means the later call for the machine it swapped to,
 * but calls of one response otherwise start together: the later call would
 * read the chat's route before the swap committed and act on, or be refused
 * by, the machine the chat was leaving. Earlier calls of the response finish
 * on the old machine first; later ones start after the move. computer_open
 * and browser_open are ordered the same way only for a call that names a
 * Connected Machine placement, the only kind that can move the chat; an open
 * without one stays parallel with the response's other calls. Reinstalled on
 * every clone like the other MCP projections. A `tool_invoke` of a swap is
 * rewritten to the swap's own call before the runner orders the response, so
 * it is ordered the same way. A swap inside a Code Mode program is one step of
 * that program's single call and is not ordered against the response's other
 * calls.
 *
 * Computer and browser calls that use the same ComputerSession, or the same
 * BrowserSession tab, also run in model order among themselves (see
 * interactionOrderKeys). A model that writes an action and then an
 * observation in one response means the state after the action; started
 * together, the read could be served first and show the window as it was, or
 * land between an unfenced action's own fresh read and its dispatch and
 * replace the reading the action was fenced on. Calls on other sessions or
 * tabs, and every other tool, stay parallel with them. Native CUA tools are
 * of the computer_act family, so they are ordered the same way.
 */
export function installRouteMoveOrdering(agent: ApprovalCapableAgent): void {
  const listMcpTools = agent.getMcpTools.bind(agent);
  agent.getMcpTools = async (resolutionContext: unknown) =>
    (await listMcpTools(resolutionContext)).map((tool) => {
      if (tool.type !== "function") return tool;
      const family = toolCallFamily(agent.mcpServers ?? [], [], tool.name) ?? "";
      if (ROUTE_MOVING_TOOL_FAMILIES.has(family)) return { ...tool, exclusiveExecution: true };
      const executionOrderKeys = interactionOrderKeys(family);
      const ordered = executionOrderKeys ? { ...tool, executionOrderKeys } : tool;
      if (PLACEMENT_MOVING_TOOL_FAMILIES.has(family))
        return { ...ordered, exclusiveExecution: callNamesConnectedMachine };
      return ordered;
    });
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installRouteMoveOrdering(cloned);
      return cloned;
    };
  }
}
