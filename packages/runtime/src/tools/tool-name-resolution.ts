import {
  type Agent,
  type FunctionTool,
  type MCPServer,
  type ResolveMissingFunctionTool,
  RunContext,
  tool as agentTool,
} from "@openai/agents";
import { agentToolViewResolver } from "../agent-tool-view";
import { createResolveMissingFunctionTool, lazyToolRuntimeForAgent } from "../lazy-tool-transport";
import { restoreDirectDeferredCallArgumentTypes } from "../lazy-tool-transport/dispatch-history";
import { firstPartyAliasModelToolName, isFormerMcpToolName } from "../mcp-model-tool-name";
import { AttemptDefinitionMcpServer } from "../mcp/attempt-definition-server";
import { PrefixedMcpServer } from "../mcp/prefixed-mcp-server";
import { DeferredPreparedMcpServer } from "../mcp/server-lifecycle";
import type { ToolCallCatalogIdentity } from "../mcp/tool-annotations";

/** Catalog sources Opengeni itself serves (mirrors `toolFamilyForCatalogIdentity`). */
const FIRST_PARTY_CATALOG_SOURCES: ReadonlySet<ToolCallCatalogIdentity["source"]> = new Set([
  "opengeni",
  "files",
  "docs",
  "interaction",
]);

type BareToolNameEntry = { modelName: string; bareName: string; firstParty: boolean };

/** The bare catalog name behind each model-visible tool one server lists. */
async function bareToolNameEntries(server: MCPServer): Promise<BareToolNameEntry[]> {
  const tools = await server.listTools();
  if (server instanceof PrefixedMcpServer) {
    const firstParty = server.isFirstPartyCatalog();
    return tools.map((tool) => ({
      modelName: tool.name,
      bareName: server.unprefixedToolName(tool.name),
      firstParty,
    }));
  }
  if (server instanceof DeferredPreparedMcpServer) {
    const entries: BareToolNameEntry[] = [];
    for (const tool of tools) {
      entries.push({
        modelName: tool.name,
        bareName: await server.unprefixedToolName(tool.name),
        firstParty: server.isFirstPartyCatalog(),
      });
    }
    return entries;
  }
  if (server instanceof AttemptDefinitionMcpServer) {
    return tools.map((tool) => {
      const identity = server.toolCatalogIdentity(tool.name);
      return {
        modelName: tool.name,
        bareName: identity?.identity.toolName ?? tool.name,
        firstParty: identity !== undefined && FIRST_PARTY_CATALOG_SOURCES.has(identity.source),
      };
    });
  }
  // Unknown server shapes never own an alias, but still count as a collision.
  return tools.map((tool) => {
    const separator = tool.name.lastIndexOf("__");
    return {
      modelName: tool.name,
      bareName: separator >= 0 ? tool.name.slice(separator + 2) : tool.name,
      firstParty: false,
    };
  });
}

/**
 * Claude sometimes calls a first-party tool by the bare name the agent
 * instructions use (`command_wait` for `opengeni__command_wait`) and only
 * reaches the tool after a "not found" round trip. Bind such a call when
 * exactly one listed MCP tool, across every server, has that bare catalog
 * name and a verified first-party server serves it. Any other server listing
 * the same bare name leaves the call unresolved. The call is renamed to the
 * canonical model-facing name before dispatch, so history, events, display,
 * and approvals all see the tool that actually runs. Instructions stay
 * provider-neutral and prompt-cache stable.
 */
async function resolveBareFirstPartyToolCall(
  agent: Agent<any, any>,
  input: { name: string; toolCall?: unknown },
  resolveCurrent: ReturnType<typeof createResolveMissingFunctionTool> | null,
) {
  const call = input.toolCall;
  if (
    !call ||
    typeof call !== "object" ||
    (call as { type?: unknown }).type !== "function_call" ||
    (call as { name?: unknown }).name !== input.name ||
    (call as { namespace?: unknown }).namespace !== undefined ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(input.name) ||
    input.name.includes("__")
  ) {
    return null;
  }
  const matches: BareToolNameEntry[] = [];
  try {
    for (const server of agent.mcpServers) {
      for (const entry of await bareToolNameEntries(server)) {
        if (entry.bareName === input.name) matches.push(entry);
      }
    }
  } catch {
    // Uniqueness cannot be proven without every catalog; keep the not-found result.
    return null;
  }
  const [match] = matches;
  if (matches.length !== 1 || !match?.firstParty || match.modelName === input.name) return null;
  // With progressive disclosure the lazy runtime's authorized pool is the only
  // source; otherwise the agent's own (policy-wrapped) MCP tool list is.
  const listed = resolveCurrent
    ? undefined
    : (await agent.getMcpTools(new RunContext())).find(
        (candidate) => candidate.type === "function" && candidate.name === match.modelName,
      );
  const tool = resolveCurrent
    ? await resolveCurrent({ name: match.modelName })
    : listed?.type === "function"
      ? listed
      : null;
  if (!tool || tool.name !== match.modelName) return null;
  const record = call as Record<string, unknown>;
  record.name = match.modelName;
  // An exact-name call to a search-disclosed tool gets its string-encoded
  // values restored when the response arrives, before this resolver runs.
  // Apply the same restoration now that the call carries the real name.
  const runtime = lazyToolRuntimeForAgent(agent);
  if (runtime) {
    const restored = restoreDirectDeferredCallArgumentTypes(record, runtime);
    if (restored !== record) record.arguments = restored.arguments;
  }
  return tool;
}

/**
 * A call to a first-party tool by its hidden alias (a former name kept so
 * saved references keep working, e.g. `site_data_query` or
 * `opengeni__site_data_query` for `app_data_query`) runs the current tool.
 * Like a bare-name call, the call is renamed to the current model name before
 * dispatch, so history, events, display and approvals show the tool that runs.
 * With `keepName` (a stored call bound under its original name) the tool is
 * returned under the alias instead.
 */
async function resolveFirstPartyAliasToolCall(
  agent: Agent<any, any>,
  input: { name: string; toolCall?: unknown },
  resolveCurrent: ReturnType<typeof createResolveMissingFunctionTool> | null,
  keepName: boolean,
) {
  const modelName = firstPartyAliasModelToolName(input.name);
  if (modelName === undefined) return null;
  const tool = resolveCurrent
    ? await resolveCurrent({ name: modelName })
    : (await agent.getMcpTools(new RunContext())).find(
        (candidate) => candidate.type === "function" && candidate.name === modelName,
      );
  if (!tool || tool.type !== "function" || tool.name !== modelName) return null;
  if (keepName) return { ...tool, name: input.name };
  const call = input.toolCall;
  if (
    call &&
    typeof call === "object" &&
    (call as { type?: unknown }).type === "function_call" &&
    (call as { name?: unknown }).name === input.name
  ) {
    const record = call as Record<string, unknown>;
    record.name = modelName;
    delete record.namespace;
    const runtime = lazyToolRuntimeForAgent(agent);
    if (runtime) {
      const restored = restoreDirectDeferredCallArgumentTypes(record, runtime);
      if (restored !== record) record.arguments = restored.arguments;
    }
  }
  return tool;
}

/**
 * Two servers offering one model name must never fail the run. The first
 * owner keeps the name; the later tool is unavailable this attempt.
 */
export function warnMcpModelNameCollision(
  modelName: string,
  keptOwner: string,
  skippedOwner: string,
) {
  console.warn("[mcp] two tools share one model name; keeping the first", {
    event: "tool_catalog_degraded",
    code: "duplicate_model_name",
    modelName: modelName.slice(0, 256),
    keptOwner: keptOwner.slice(0, 256),
    skippedOwner: skippedOwner.slice(0, 256),
  });
}

/**
 * The current model name of the listed tool whose former name
 * (isFormerMcpToolName) is `name`, or undefined when no listed tool, or more
 * than one, had it. Only an exact tool in the current authorized catalog
 * qualifies: never one recovered from history, labels, URLs or another account.
 */
async function currentNameOfFormerMcpTool(
  agent: Agent<any, any>,
  name: string,
): Promise<string | undefined> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) return undefined;
  let current: string | undefined;
  for (const server of agent.mcpServers) {
    if (!(server instanceof PrefixedMcpServer || server instanceof DeferredPreparedMcpServer))
      continue;
    for (const descriptor of await server.listTools()) {
      if (descriptor.name === name) return undefined;
      const rawName = await server.unprefixedToolName(descriptor.name);
      if (!isFormerMcpToolName(server.registryId, rawName, name)) continue;
      if (current !== undefined && current !== descriptor.name) {
        // One former name, two tools: resolve to neither rather than guess.
        warnMcpModelNameCollision(name, current, descriptor.name);
        return undefined;
      }
      current = descriptor.name;
    }
  }
  return current;
}

/**
 * The current model name of the tool a stored call names by a former name (one
 * that awaited approval when tools were renamed): the same tool, on the same
 * account. Undefined when the name is no listed tool's former name.
 */
export async function currentNameOfStoredToolCall(
  agent: Agent<any, any>,
  name: string,
): Promise<string | undefined> {
  return firstPartyAliasModelToolName(name) ?? (await currentNameOfFormerMcpTool(agent, name));
}

/**
 * The result of calling a tool by its former name: which name to call now.
 * Nothing runs; the model calls the tool again by its current name.
 */
function renamedToolNotice(formerName: string, currentName: string) {
  return agentTool({
    name: formerName,
    description: `Former name of ${currentName}.`,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: true },
    strict: false,
    execute: async () =>
      `Nothing ran: ${formerName} is this tool's former name. Call it as ${currentName}.`,
  });
}

/**
 * The runner's missing-tool resolver. A bound tool runs like the agent's
 * listed tools (agentToolView: repeat guard, result store, finished-command
 * and setup-notice delivery). When this response's tool search already
 * returned the tool, the call binds that same object, since the runner stops
 * the turn when one tool name maps to two objects.
 */
export function missingToolResolverForAgent(
  agent: Agent<any, any>,
  formerNames: "bind" | "explain" = "explain",
): ResolveMissingFunctionTool {
  const lazyRuntime = lazyToolRuntimeForAgent(agent);
  const resolve = agentToolViewResolver(agent, mcpToolResolverForAgent(agent, formerNames));
  return async (input: { name: string; toolCall?: unknown }) => {
    const tool = await resolve(input);
    return tool && lazyRuntime ? lazyRuntime.issuedToolFor(tool) : tool;
  };
}

/**
 * Resolves a call to a name the agent does not list: a remembered deferred
 * tool, a first-party tool by its bare name, or a tool's former name. A call
 * stored under a former name (one awaiting approval when tools were renamed)
 * binds to the same tool when `formerNames` is "bind"; a new call by a former
 * name runs nothing and returns the current name ("explain").
 */
function mcpToolResolverForAgent(
  agent: Agent<any, any>,
  formerNames: "bind" | "explain" = "explain",
) {
  const lazyRuntime = lazyToolRuntimeForAgent(agent);
  const resolveCurrent = lazyRuntime ? createResolveMissingFunctionTool(lazyRuntime) : null;
  return async (input: { name: string; toolCall?: unknown }) => {
    const current = await resolveCurrent?.(input);
    if (current) return current;
    const bare = await resolveBareFirstPartyToolCall(agent, input, resolveCurrent);
    if (bare) return bare;
    try {
      const alias = await resolveFirstPartyAliasToolCall(
        agent,
        input,
        resolveCurrent,
        formerNames === "bind",
      );
      if (alias) return alias as FunctionTool<any, any, any>;
    } catch {
      // The current tool cannot be listed; keep the not-found result.
    }
    let renamed: string | undefined;
    try {
      renamed = await currentNameOfFormerMcpTool(agent, input.name);
    } catch {
      // Without every catalog the former name cannot be proven; keep not-found.
      return null;
    }
    if (renamed === undefined) return null;
    if (formerNames === "explain") {
      return renamedToolNotice(input.name, renamed) as unknown as FunctionTool<any, any, any>;
    }
    const tool = resolveCurrent
      ? await resolveCurrent({ name: renamed })
      : (await agent.getMcpTools(new RunContext())).find(
          (candidate) => candidate.type === "function" && candidate.name === renamed,
        );
    return tool?.type === "function" ? { ...tool, name: input.name } : null;
  };
}
