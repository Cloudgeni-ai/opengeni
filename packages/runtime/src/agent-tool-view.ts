import type { Tool } from "@openai/agents";
import { isUnbuiltTool, wrappedStandIn } from "./tools/on-demand-tool";

type ToolDecorator = (tool: Tool<any>) => Tool<any>;

const decoratorsByAgent = new WeakMap<object, ToolDecorator[]>();
const viewedTools = new WeakSet<object>();
/** Per agent: the view of a stand-in nobody had needed yet, so it stays one object. */
const onDemandViews = new WeakMap<object, WeakMap<object, Tool<any>>>();

/**
 * Record one of the agent's tool wrappers (repeat guard, result store,
 * finished-command delivery, setup notices) in the order it wraps
 * `getAllTools`. Each wrapper caches its output per input tool, so
 * `agentToolView` of a tool returns the very object `getAllTools` hands the
 * runner for it.
 */
export function registerAgentToolDecorator(agent: object, decorate: ToolDecorator): void {
  const decorators = decoratorsByAgent.get(agent);
  if (decorators) decorators.push(decorate);
  else decoratorsByAgent.set(agent, [decorate]);
}

/**
 * The tool as the agent runs it: wrapped by every registered decorator, in
 * order. Tools bound outside `getAllTools` (tool search results, a remembered
 * deferred name) use this so they run like listed tools and so one tool has
 * one object within a step. A tool this already returned passes through.
 */
export function agentToolView<T extends Tool<any>>(agent: object, tool: T): T {
  if (viewedTools.has(tool)) return tool;
  const decorators = decoratorsByAgent.get(agent) ?? [];
  const known = onDemandViews.get(agent)?.get(tool);
  if (known) return known as T;
  let viewed: Tool<any> = tool;
  if (tool.type === "function" && decorators.length > 0 && isUnbuiltTool(tool)) {
    viewed = wrappedStandIn(
      tool,
      (inner) => decorators.reduce<Tool<any>>((next, decorate) => decorate(next), inner) as never,
    );
    const views = onDemandViews.get(agent) ?? new WeakMap<object, Tool<any>>();
    onDemandViews.set(agent, views);
    views.set(tool, viewed);
  } else {
    for (const decorate of decorators) viewed = decorate(viewed);
  }
  viewedTools.add(viewed);
  return viewed as T;
}

/** A missing-tool resolver whose tools run like the agent's listed tools. */
export function agentToolViewResolver<
  R extends ((input: any) => Promise<Tool<any> | null | undefined>) | undefined,
>(agent: object, resolve: R): R {
  if (!resolve) return resolve;
  const wrapped = async (input: unknown) => {
    const tool = await resolve(input);
    return tool ? agentToolView(agent, tool) : tool;
  };
  return wrapped as R;
}
