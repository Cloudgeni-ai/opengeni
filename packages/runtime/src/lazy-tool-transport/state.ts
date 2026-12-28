import type { Model, Tool } from "@openai/agents";
import type { LazyToolTransport } from "../lazy-tool-transport";
import type { McpToolReference } from "../mcp-model-tool-name";
import type { ToolSelector } from "../tool-discovery-decision";
import type { ToolMeaningRanker } from "../tool-discovery-meaning";
import { ToolCatalog } from "./catalog";
import type { ConnectableIntegrationLookup } from "./connectable-integrations";
import type { ConnectedToolAccount } from "./connected-accounts";
import { isUnlistedDeferredToolName } from "./constants";
import type { ConnectCardRequest, DiscoveryCardSink } from "./discovery-card";
import { isFunctionTool } from "./markers";

/** What one attempt knows about its tools: the current catalog, whether preparation has finished, and what earlier searches already loaded. @internal */
export abstract class LazyToolState {
  readonly wrappedAgents = new WeakSet<object>();
  readonly wrappedModels = new WeakMap<Model, Model>();
  /** The current authorized tool set; replaced whole by {@link refresh}. */
  protected catalog = new ToolCatalog([], new Map(), new Set());
  /**
   * The disclosure hook of a tool whose model call makes other tools
   * available (AttemptToolDefinition.discloses, such as a Skill read loading
   * the tools the Skill declares). Set by the agent builder.
   */
  callDisclosure?: (
    toolName: string,
  ) => ((args: Record<string, unknown>) => Promise<readonly string[]>) | undefined;
  /** Function tools the current response's native tool search returned, by name. */
  protected readonly issuedTools = new Map<string, Tool>();
  protected readonly originalToolLoaders = new WeakMap<
    object,
    (runContext: unknown) => Promise<Tool[]>
  >();
  protected preparationSettled = false;
  /** The deferred preparation's rejection, once it rejected. */
  protected preparationFailure: { error: unknown } | null = null;
  /** A response's function calls were dispatched while preparation was still pending. */
  protected dispatchedBeforePreparation = false;
  protected preparedToolsLoaded = false;
  protected activeAgent: object | null = null;
  protected activeRunContext: unknown;
  readonly controlTools: Tool[];
  protected routerWasExposed: boolean;
  /** `list_models` and `privacy_facts` are searchable rather than in every request. */
  protected readonly rarelyUsedToolsSearchable: boolean;
  protected readonly repositorySkillReaderSearchable: boolean;
  /** Whether a search this turn already named the person's connected accounts. */
  protected connectedAccountsNamed = false;
  /** Tools whose missing access a result has said this turn. */
  protected readonly missingAccessNamed = new Set<string>();
  /**
   * This turn's search memory: tools earlier searches loaded, and tools they
   * showed as alternatives. A repeated search tells the selector what it
   * already loaded and shows alternatives the agent has not seen yet.
   */
  protected readonly loadedThisTurn = new Set<string>();
  protected readonly shownThisTurn = new Set<string>();
  /** Tools a new session's opening context is for (see openingToolLoad). */
  protected openingToolNames: readonly string[] = [];
  protected openingToolLoadConsidered = false;

  constructor(
    readonly transport: LazyToolTransport,
    protected readonly mcpServerIds: ReadonlySet<string>,
    protected readonly toolPreparationReady?: Promise<void>,
    protected readonly deferredMcpServerIds: ReadonlySet<string> = mcpServerIds,
    protected readonly preparationIndependentToolNames: ReadonlySet<string> = new Set(),
    protected readonly modelMcpServerIds: () => ReadonlyMap<string, string> = () => new Map(),
    protected readonly conditionalRouter = false,
    routerInHistory = false,
    protected readonly startToolPreparation?: () => void,
    protected readonly pendingMcpServerIds: ReadonlySet<string> = deferredMcpServerIds,
    /**
     * Exact model names a prepared deferred server keeps on the first request
     * (its harness control tools and the session's ToolRef.eager list).
     */
    protected readonly firstRequestMcpToolNames: () => ReadonlySet<string> = () => new Set(),
    protected readonly decisionModel?: ToolSelector,
    /** Best-effort MCP servers whose tools are missing this attempt, and why. */
    private readonly unavailableMcpServers: () => ReadonlyMap<string, string> = () => new Map(),
    /** Catalog integrations a search names that the person could connect. */
    protected readonly connectableLookup?: ConnectableIntegrationLookup,
    /** The connected account each tool reaches, by model tool name. */
    protected readonly connectedAccounts?: () => ReadonlyMap<string, ConnectedToolAccount>,
    /** Ranks tools by meaning alongside keywords; absent means keywords alone. */
    protected readonly meaningRanker?: ToolMeaningRanker,
    /**
     * Each MCP tool's server, namespace and name as its server publishes it,
     * by model tool name: what a reference name (`server.tool`) resolves by.
     */
    protected readonly mcpToolReferences: () => ReadonlyMap<string, McpToolReference> = () =>
      new Map(),
    /**
     * False when the host proved nothing this attempt attaches is deferred: a
     * pending preparation then exposes no router on its own. Tools that turn
     * out searchable once prepared still expose it.
     */
    protected readonly pendingPreparationDefers = true,
    /**
     * Shows the Connect card of an integration a search clearly names;
     * absent means searches only name it.
     */
    protected readonly connectCardRequest?: ConnectCardRequest,
    /**
     * The session's frozen first-request tools revision lets `list_models`
     * and `privacy_facts` be found through search. They are, only while the
     * host expects the router for other tools (pendingPreparationDefers), so
     * they never bring the router on their own. False keeps them in every
     * request, as before.
     */
    searchableRarelyUsedTools = false,
    /**
     * The session's frozen first-request tools revision puts
     * `tool_result_read` in every request (revision 2 and later), so the note
     * on a cut result names a call the model can make at once. False keeps it
     * searchable, as earlier sessions' tool lists never carried it.
     */
    protected readonly toolResultReaderListed = false,
    /**
     * `repository_skill_read` is found through search instead of being in
     * every request: the chat's prompt epoch began without it (its first
     * repository came mid-chat), so listing it would change the tool list.
     * Only while the host expects the router for other tools, like the
     * rarely used tools, so it never brings the router on its own.
     */
    repositorySkillReaderSearchable = false,
  ) {
    this.routerWasExposed = routerInHistory;
    this.rarelyUsedToolsSearchable = searchableRarelyUsedTools && pendingPreparationDefers;
    this.repositorySkillReaderSearchable =
      repositorySkillReaderSearchable && pendingPreparationDefers;
    this.controlTools =
      transport !== "generic_dispatch"
        ? [this.buildNativeSearchTool(), this.buildListTool()]
        : [
            this.buildGenericSearchTool(),
            this.buildGenericInvokeTool(),
            this.buildListTool(),
            this.buildNativeSearchTool(true),
          ];
    if (toolPreparationReady) {
      void toolPreparationReady.then(
        () => {
          this.preparationSettled = true;
        },
        (error: unknown) => {
          // The exact failure is rethrown at the model-response/tool boundary,
          // and at the next model request after calls dispatched without it.
          this.preparationFailure = { error };
        },
      );
    } else {
      this.preparationSettled = true;
    }
  }

  hasPendingPreparation(): boolean {
    return !this.preparationSettled;
  }

  protected discoveryCardSink: DiscoveryCardSink | undefined;

  /** Catalog lookup failures already recorded for the current sink. */
  protected recordedLookupFailures = new Set<string>();

  /**
   * The tools search ranks, with the copies a connector's other accounts have
   * after the rest. Identical tools of several accounts tie in ranking and the
   * first listed wins, so a tie goes to the connector's default account
   * whatever order its accounts' servers were listed in.
   */
  protected searchableTools(
    tools: readonly Tool[],
    catalog: ToolCatalog = this.catalog,
    unlisted: "exclude" | "include" = "exclude",
  ): Tool[] {
    const searchable = tools.filter(
      (tool) =>
        isFunctionTool(tool) &&
        catalog.searchableToolNames.has(tool.name) &&
        (unlisted === "include" || !isUnlistedDeferredToolName(tool.name)),
    );
    const accounts = this.connectedAccounts?.();
    if (!accounts?.size) return searchable;
    const notDefault = (tool: Tool) =>
      isFunctionTool(tool) && accounts.get(tool.name)?.isDefault === false;
    return [...searchable.filter((tool) => !notDefault(tool)), ...searchable.filter(notDefault)];
  }

  /**
   * Integrations selected for this turn whose tools could not be loaded, so a
   * search that finds nothing is not read as "this integration has no such
   * tool". Absent when every server loaded; read live, never recomputed for
   * an earlier result.
   */
  protected unavailableSources(): { unavailableSources?: { server: string; reason: string }[] } {
    const unavailable = [...this.unavailableMcpServers()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, 20)
      .map(([server, reason]) => ({ server, reason }));
    return unavailable.length ? { unavailableSources: unavailable } : {};
  }

  /** Function tools every request carries: search never loads them. */
  protected visibleTools(catalog: ToolCatalog): Tool[] {
    return catalog.tools.filter(
      (tool) =>
        isFunctionTool(tool) &&
        !catalog.searchableToolNames.has(tool.name) &&
        !this.controlTools.includes(tool),
    );
  }

  protected readonly hintedTools = new WeakMap<object, Tool>();
  protected abstract buildGenericSearchTool(): Tool;
  protected abstract buildNativeSearchTool(executionOnly?: boolean): Tool;
  protected abstract buildGenericInvokeTool(): Tool;
  protected abstract buildListTool(): Tool;
}
