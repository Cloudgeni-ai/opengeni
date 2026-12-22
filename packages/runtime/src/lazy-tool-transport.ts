import {
  type Model,
  type ModelRequest,
  type ModelResponse,
  type SerializedTool,
  type Tool,
  Usage,
} from "@openai/agents";
import { isRecord } from "@opengeni/contracts/values";
import {
  isArgumentSchemaFailure,
  showsMisroutedCall,
  withAppendedSentence,
} from "./argument-schema-failure";
import { toolsWithExactName } from "./codex-tool-search";
import type { ConnectableIntegrationLookup } from "./lazy-tool-transport/connectable-integrations";
import type { ConnectedToolAccount } from "./lazy-tool-transport/connected-accounts";
import {
  DISPATCH_MARKER_KEY,
  INTERNAL_REGISTRATION_TOOL_MARKER_KEY,
  LOADED_TOOL_CALL_HINT,
  OPENING_TOOL_LOAD_CALL_ID,
  OPENING_TOOL_LOAD_MARKER_KEY,
  TOOL_SEARCH_NAME,
} from "./lazy-tool-transport/constants";
import type { ConnectCardRequest } from "./lazy-tool-transport/discovery-card";
import { LazyToolListing } from "./lazy-tool-transport/listing";
import { type CloneCapableAgent, isFunctionTool } from "./lazy-tool-transport/markers";
import { LazyToolModel, holdsOpeningToolLoad, startsTurn } from "./lazy-tool-transport/model";
import type { McpToolReference } from "./mcp-model-tool-name";
import type { ToolSelector } from "./tool-discovery-decision";
import type { ToolMeaningRanker } from "./tool-discovery-meaning";

export {
  type ConnectableIntegration,
  type ConnectableIntegrationLookup,
  connectableIntegrationsNamedIn,
  connectableIntegrationNotice,
  connectableIntegrationsFromCatalogResult,
  catalogConnectableIntegrationLookup,
} from "./lazy-tool-transport/connectable-integrations";
export * from "./lazy-tool-transport/connected-accounts";
export {
  isUnlistedDeferredToolName,
  TOOL_SEARCH_NAME,
  REPOSITORY_SKILL_READ_TOOL_NAME,
  isAlwaysVisibleBaseToolName,
  PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES,
  isOpeningToolLoadResponse,
  LOADED_TOOL_CALL_HINT,
} from "./lazy-tool-transport/constants";
export * from "./lazy-tool-transport/discovery-card";
export {
  restoreGenericDispatchHistory,
  restoreGenericDispatchHistoryItem,
  isInternalGenericDispatchRegistrationItem,
  restoreGenericDispatchHistoryItems,
  restoreDirectDeferredCallArgumentTypes,
  transformGenericDispatchResponse,
} from "./lazy-tool-transport/dispatch-history";
export { expandInteractionFamilyDisclosures } from "./lazy-tool-transport/family-disclosures";
export { LazyToolModelProvider } from "./lazy-tool-transport/model";

/** Provider-contained progressive-disclosure strategy for one resolved turn. */
export type LazyToolTransport = "codex_native" | "openai_native" | "generic_dispatch";

/** Shared live registry populated from the exact tool snapshot prepared by Runner. */
export class LazyToolRuntime extends LazyToolListing {
  /** Record a response whose function calls dispatch without the preparation fence. */
  noteResponseDispatch(response: { output: ModelResponse["output"] }): void {
    if (
      !this.preparationSettled &&
      response.output.some((item) => isRecord(item) && item.type === "function_call")
    ) {
      this.dispatchedBeforePreparation = true;
    }
  }

  /**
   * A call that needs no prepared tool (a sandbox command, say) dispatches
   * while the remote tool lists are still loading. If that preparation then
   * failed, the turn fails with its exact error at the next model request,
   * as it did when every call joined the preparation.
   */
  throwIfPreparationFailedAfterEarlyDispatch(): void {
    if (this.dispatchedBeforePreparation && this.preparationFailure) {
      throw this.preparationFailure.error;
    }
  }

  async prepareConditionalRouter(): Promise<void> {
    // Router visibility already accounts for authorized pending server IDs.
    // Joining their catalog here would put background MCP setup back on the
    // first-request path for configured agents. Tool demand still joins the
    // exact preparation fence; settled empty catalogs keep the router hidden.
    if (this.conditionalRouter && !this.hasPendingPreparation()) await this.ensurePrepared();
  }

  visibleControlTools(): Tool[] {
    // Pending servers are genuinely deferred, even before tools/list completes.
    this.routerWasExposed ||=
      !this.conditionalRouter ||
      this.catalog.searchableToolNames.size > 0 ||
      (this.pendingPreparationDefers &&
        this.hasPendingPreparation() &&
        this.pendingMcpServerIds.size > 0);
    return this.routerWasExposed ? this.controlTools : [];
  }

  async resolveAuthorizedFunctionTool(name: string): Promise<Tool | null> {
    await this.ensurePrepared();
    const direct = this.resolveFunctionTool(name);
    if (direct && isFunctionTool(direct)) return direct;
    const separator = name.lastIndexOf(".");
    if (separator > 0) {
      const suffix = name.slice(separator + 1);
      const bySuffix = this.resolveFunctionTool(suffix);
      if (bySuffix && isFunctionTool(bySuffix)) return bySuffix;
    }
    return null;
  }

  noteToolResolution(agent: object, runContext: unknown): void {
    this.activeAgent = agent;
    this.activeRunContext = runContext;
  }

  /** A new model response starts: earlier search results no longer bind calls. */
  beginModelResponse(): void {
    this.issuedTools.clear();
  }

  /**
   * The object this response's tool search already handed the runner for the
   * tool's name, when it differs from the one a call resolved to. The runner
   * stops the turn when one name maps to two objects in a step; both come from
   * the same authorized catalog, so the search result is kept and the name
   * is logged.
   */
  issuedToolFor<T extends Tool>(tool: T): T {
    if (!isFunctionTool(tool)) return tool;
    const issued = this.issuedTools.get(tool.name);
    if (!issued || issued === tool) return tool;
    console.warn("[tool-search] a call and a tool search resolved one tool to two objects", {
      event: "tool_search_identity_conflict",
      toolName: tool.name.slice(0, 256),
    });
    return issued as T;
  }

  shouldHideSerializedTool(tool: SerializedTool): boolean {
    if (tool.type === "function") return this.catalog.searchableToolNames.has(tool.name);
    return (
      tool.type === "hosted_tool" &&
      tool.providerData?.type === "tool_search" &&
      tool.providerData[INTERNAL_REGISTRATION_TOOL_MARKER_KEY] === true
    );
  }

  configuredExecutionTools(tools: Tool[]): Tool[] {
    if (!this.toolPreparationReady) return tools;
    // Required/eager tools stay on the Agent list. Deferred tools stay off
    // getAllTools so the first-request schema stays cache-prefix stable; a
    // remembered raw name binds through resolveMissingFunctionTool instead.
    return tools.filter((tool) => {
      if (!isFunctionTool(tool)) return true;
      return !this.catalog.searchableToolNames.has(tool.name);
    });
  }

  /** True for a tool disclosed through search rather than sent on every request. */
  isDeferredFunctionTool(name: string): boolean {
    return this.catalog.searchableToolNames.has(name);
  }

  inspectSearchableTools(): ReadonlyArray<{
    name: string;
    description: string;
    parameters: unknown;
    strict?: boolean;
  }> {
    const tools: Array<{
      name: string;
      description: string;
      parameters: unknown;
      strict?: boolean;
    }> = [];
    for (const name of [...this.catalog.searchableToolNames].sort()) {
      const tool = this.catalog.functionTools.get(name);
      if (!tool || !isFunctionTool(tool)) continue;
      tools.push({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
      });
    }
    return tools;
  }

  requiresPreparationForFunctionCall(name: string): boolean {
    // Deferred preparation is one attempt-wide authority boundary, not only a
    // schema-discovery dependency. Keep the stable always-visible base tool
    // schemas on the first request, but make every ordinary function call join
    // the exact shared promise before Runner can dispatch it. The only
    // exceptions are exact attempt-local names supplied by the host, such as
    // the sandbox tools (PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES). A
    // Codemode client such a command starts waits at the API for the attempt
    // catalog, and a preparation that failed meanwhile fails the turn at its
    // next model request (throwIfPreparationFailedAfterEarlyDispatch).
    return (
      !this.preparationIndependentToolNames.has(name) &&
      this.toolPreparationReady !== undefined &&
      !this.preparationSettled
    );
  }

  /**
   * Tools the turn's opening context is for, such as the tool that reaches the
   * open document a new chat is bound to. They load as if the model's first
   * step had searched for them by name (see openingToolLoad).
   */
  loadAtOpening(names: readonly string[]): void {
    this.openingToolNames = [...new Set(names)];
  }

  /**
   * The first model step of a turn that names opening tools is a tool_search
   * by those names, answered here without a provider call. The ordinary search
   * path then loads them, so the first provider request carries the search and
   * its result after the person's message, and the model can call the tools
   * directly. Instructions and the tool block stay byte-identical to every
   * other chat. Considered once, only when the request starts the turn (no
   * generated items after the last user message) and offers tool_search.
   * Names that are unknown, unauthorized or already in the request are
   * ignored; with none left this is null and the step goes to the provider.
   */
  hasOpeningToolLoad(): boolean {
    return !this.openingToolLoadConsidered && this.openingToolNames.length > 0;
  }

  async openingToolLoad(request: ModelRequest): Promise<ModelResponse | null> {
    if (!this.hasOpeningToolLoad()) return null;
    this.openingToolLoadConsidered = true;
    // A later attempt of the same turn (say, resumed with a newly delivered
    // update after the person's message) replays the stored load; loading
    // again would rewrite history that was already sent.
    if (!startsTurn(request.input) || holdsOpeningToolLoad(request.input)) return null;
    const offersSearch = request.tools.some((tool) =>
      this.transport === "generic_dispatch"
        ? tool.type === "function" && tool.name === TOOL_SEARCH_NAME
        : tool.type === "hosted_tool" && tool.providerData?.type === "tool_search",
    );
    if (!offersSearch) return null;
    request.signal?.throwIfAborted();
    await this.ensurePrepared();
    const pool = this.searchableTools(this.catalog.tools).filter(
      (tool): tool is Tool & { name: string } => isFunctionTool(tool),
    );
    const offered = new Set(
      request.tools.flatMap((tool) => (tool.type === "function" ? [tool.name] : [])),
    );
    const resolve = this.referenceResolver();
    const names = [
      ...new Set(
        this.openingToolNames.flatMap(
          (name) => resolve(name) ?? toolsWithExactName(pool, name).map((tool) => tool.name),
        ),
      ),
    ].filter((name) => !offered.has(name));
    if (names.length === 0) return null;
    const args = { query: "", names };
    const call =
      this.transport === "generic_dispatch"
        ? {
            type: "function_call",
            callId: OPENING_TOOL_LOAD_CALL_ID,
            name: TOOL_SEARCH_NAME,
            arguments: JSON.stringify(args),
            status: "completed",
          }
        : {
            type: "tool_search_call",
            call_id: OPENING_TOOL_LOAD_CALL_ID,
            execution: "client",
            status: "completed",
            arguments: args,
          };
    return {
      usage: new Usage(),
      output: [call] as ModelResponse["output"],
      providerData: { [OPENING_TOOL_LOAD_MARKER_KEY]: true },
    };
  }

  wrapModel(model: Model): Model {
    const existing = this.wrappedModels.get(model);
    if (existing) return existing;
    const wrapped = new LazyToolModel(model, this);
    this.wrappedModels.set(model, wrapped);
    this.wrappedModels.set(wrapped, wrapped);
    return wrapped;
  }

  /**
   * A listed function tool whose argument-schema failure, on a tool_invoke
   * route with searchable tools, ends with LOADED_TOOL_CALL_HINT when the
   * arguments show the call was meant for another tool (showsMisroutedCall).
   * The tool runs and validates as before; only that failure's text changes.
   * Its name, description and schema are its own, so the request's tool block
   * stays byte-identical. A call that tool_invoke dispatched keeps its result
   * unchanged. An input guardrail's schema rejection (`request_human_input`,
   * which the SDK returns without invoking the tool) gets the same hint.
   * Stable per tool.
   */
  withLoadedToolCallHint(tool: Tool): Tool {
    if (
      this.transport !== "generic_dispatch" ||
      tool.type !== "function" ||
      this.isDeferredFunctionTool(tool.name)
    )
      return tool;
    const existing = this.hintedTools.get(tool);
    if (existing) return existing;
    const invoke = tool.invoke.bind(tool);
    const misrouted = (input: unknown, providerData: unknown) =>
      this.catalog.searchableToolNames.size > 0 &&
      !this.isDeferredFunctionTool(tool.name) &&
      !(isRecord(providerData) && DISPATCH_MARKER_KEY in providerData) &&
      showsMisroutedCall(input, tool.parameters, this.searchableToolParameters());
    const inputGuardrails = (
      tool as { inputGuardrails?: Array<{ run: (args: any) => Promise<unknown> }> }
    ).inputGuardrails;
    const next = {
      ...tool,
      ...(inputGuardrails?.length
        ? {
            inputGuardrails: inputGuardrails.map((guardrail) => ({
              ...guardrail,
              run: async (args: any) => {
                const output = await guardrail.run(args);
                const behavior = isRecord(output) ? output.behavior : undefined;
                if (
                  !isRecord(behavior) ||
                  behavior.type !== "rejectContent" ||
                  typeof behavior.message !== "string" ||
                  !isArgumentSchemaFailure(behavior.message) ||
                  !misrouted(args?.toolCall?.arguments, args?.toolCall?.providerData)
                )
                  return output;
                return {
                  ...(output as object),
                  behavior: {
                    ...behavior,
                    message: withAppendedSentence(behavior.message, LOADED_TOOL_CALL_HINT),
                  },
                };
              },
            })),
          }
        : {}),
      invoke: async (...args: Parameters<typeof invoke>) => {
        const output = await invoke(...args);
        if (
          !isArgumentSchemaFailure(output) ||
          !misrouted(args[1], args[2]?.toolCall?.providerData)
        )
          return output;
        return withAppendedSentence(output, LOADED_TOOL_CALL_HINT) as typeof output;
      },
    } as Tool;
    this.hintedTools.set(tool, next);
    this.hintedTools.set(next, next);
    return next;
  }

  private *searchableToolParameters(): Iterable<unknown> {
    for (const name of this.catalog.searchableToolNames) {
      const tool = this.catalog.functionTools.get(name);
      if (tool && isFunctionTool(tool)) yield tool.parameters;
    }
  }
}

/** Bind a remembered raw name from the current authorized catalog, or null. */
export function createResolveMissingFunctionTool(runtime: LazyToolRuntime) {
  return async ({ name, toolCall }: { name: string; toolCall?: unknown }) => {
    const names = [name];
    if (isRecord(toolCall) && typeof toolCall.name === "string" && toolCall.name !== name) {
      names.push(toolCall.name);
    }
    for (const candidate of names) {
      const tool = await runtime.resolveAuthorizedFunctionTool(candidate);
      if (tool && isFunctionTool(tool)) return tool;
    }
    return null;
  };
}

const lazyToolRuntimeByAgent = new WeakMap<object, LazyToolRuntime>();

export function lazyToolRuntimeForAgent(agent: object): LazyToolRuntime | undefined {
  return lazyToolRuntimeByAgent.get(agent);
}

/**
 * Install provider-contained progressive disclosure on an agent.
 * Deferred schemas stay off the first-request tool block. A remembered raw
 * name binds through resolveMissingFunctionTool after the catalog is ready.
 * Classification is origin, not transport: the always-visible base set, eager
 * MCP tools, and the first-party harness control tools (goal lifecycle,
 * command polling, wait_for_input) stay in the first request when listed;
 * everything else is searchable.
 * Native routes retain hosted client search; other routes use stable ordinary
 * search/list/invoke controls. Neither path grows the top-level tool block.
 */
export function installLazyToolRuntime(
  agent: CloneCapableAgent,
  transport: LazyToolTransport,
  mcpServerIds: ReadonlySet<string>,
  toolPreparationReady?: Promise<void>,
  deferredMcpServerIds: ReadonlySet<string> = mcpServerIds,
  preparationIndependentToolNames: ReadonlySet<string> = new Set(),
  modelMcpServerIds?: () => ReadonlyMap<string, string>,
  conditionalRouter = false,
  routerInHistory = false,
  startToolPreparation?: () => void,
  pendingMcpServerIds: ReadonlySet<string> = deferredMcpServerIds,
  firstRequestMcpToolNames?: () => ReadonlySet<string>,
  decisionModel?: ToolSelector,
  unavailableMcpServers?: () => ReadonlyMap<string, string>,
  connectableLookup?: ConnectableIntegrationLookup,
  connectedAccounts?: () => ReadonlyMap<string, ConnectedToolAccount>,
  meaningRanker?: ToolMeaningRanker,
  mcpToolReferences?: () => ReadonlyMap<string, McpToolReference>,
  pendingPreparationDefers = true,
  connectCardRequest?: ConnectCardRequest,
  searchableRarelyUsedTools = false,
  toolResultReaderListed = false,
  repositorySkillReaderSearchable = false,
): LazyToolRuntime {
  const runtime = new LazyToolRuntime(
    transport,
    mcpServerIds,
    toolPreparationReady,
    deferredMcpServerIds,
    preparationIndependentToolNames,
    modelMcpServerIds,
    conditionalRouter,
    routerInHistory,
    startToolPreparation,
    pendingMcpServerIds,
    firstRequestMcpToolNames,
    decisionModel,
    unavailableMcpServers,
    connectableLookup,
    connectedAccounts,
    meaningRanker,
    mcpToolReferences,
    pendingPreparationDefers,
    connectCardRequest,
    searchableRarelyUsedTools,
    toolResultReaderListed,
    repositorySkillReaderSearchable,
  );
  installLazyToolRuntimeOnAgent(agent, runtime);
  return runtime;
}

function installLazyToolRuntimeOnAgent(agent: CloneCapableAgent, runtime: LazyToolRuntime): void {
  if (runtime.wrappedAgents.has(agent)) return;
  runtime.wrappedAgents.add(agent);
  lazyToolRuntimeByAgent.set(agent, runtime);

  if (
    agent.model &&
    typeof agent.model === "object" &&
    typeof agent.model.getResponse === "function" &&
    typeof agent.model.getStreamedResponse === "function"
  ) {
    agent.model = runtime.wrapModel(agent.model);
  }

  const originalGetAllTools = agent.getAllTools.bind(agent);
  runtime.registerOriginalToolLoader(agent, originalGetAllTools);
  agent.getAllTools = (async (runContext: unknown) => {
    runtime.noteToolResolution(agent, runContext);
    await runtime.prepareConditionalRouter();
    if (runtime.hasPendingPreparation()) {
      // Deferred MCP projections return an empty list until their shared
      // preparation fence settles, while required/eager MCP and ordinary agent
      // tools resolve normally through the policy-wrapped SDK path.
      const tools = await originalGetAllTools(runContext);
      runtime.refresh(tools);
      return [
        ...tools.map((tool) => runtime.withLoadedToolCallHint(tool)),
        ...runtime.visibleControlTools(),
      ];
    }
    const tools = await originalGetAllTools(runContext);
    runtime.refresh(tools);
    return [
      ...runtime
        .configuredExecutionTools(tools)
        .map((tool) => runtime.withLoadedToolCallHint(tool)),
      ...runtime.visibleControlTools(),
    ];
  }) as typeof agent.getAllTools;

  const originalClone = agent.clone?.bind(agent);
  if (originalClone) {
    agent.clone = ((config: unknown) => {
      const cloned = originalClone(config);
      installLazyToolRuntimeOnAgent(cloned, runtime);
      return cloned;
    }) as NonNullable<CloneCapableAgent["clone"]>;
  }
}
