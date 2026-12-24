import type { Tool } from "@openai/agents";
import { TOOL_RESULT_READ_TOOL_NAME, isRarelyUsedRuntimeToolName } from "@opengeni/contracts";
import { agentToolView } from "../agent-tool-view";
import {
  isHarnessControlMcpFunctionTool,
  isInteractionEntryFunctionTool,
  isSearchableMcpFunctionTool,
} from "../codex-tool-search";
import {
  isFormerMcpToolName,
  looseToolName,
  mcpToolReferenceMatches,
} from "../mcp-model-tool-name";
import { ToolCatalog } from "./catalog";
import {
  ALWAYS_VISIBLE_BASE_TOOL_NAMES,
  REPOSITORY_SKILL_READ_TOOL_NAME,
  TOOL_INVOKE_NAME,
  TOOL_LIST_NAME,
  TOOL_SEARCH_NAME,
} from "./constants";
import { sameEntries } from "../tools/kept-tool-listing";
import { isFunctionTool } from "./markers";
import { LazyToolState } from "./state";

/** Prepares the current catalog and finds a tool in it by name. @internal */
export abstract class LazyToolPreparation extends LazyToolState {
  startPreparation(): void {
    this.startToolPreparation?.();
  }

  async ensurePrepared(): Promise<void> {
    this.startPreparation();
    await this.toolPreparationReady;
    this.preparationSettled = true;
    if (!this.preparedToolsLoaded && this.activeAgent) {
      const loader = this.originalToolLoaders.get(this.activeAgent);
      if (!loader) {
        throw new Error("Lazy tool search lost the agent's exact tool loader");
      }
      const loaded = await loader(this.activeRunContext);
      this.refresh(loaded);
      this.preparedToolsLoaded = true;
    }
  }

  registerOriginalToolLoader(
    agent: object,
    loader: (runContext: unknown) => Promise<Tool[]>,
  ): void {
    this.originalToolLoaders.set(agent, loader);
  }

  async preparedToolsForAgent(
    agent: object,
    runContext: unknown,
    availableTools: readonly Tool[],
  ): Promise<Tool[]> {
    await this.ensurePrepared();
    const loader = this.originalToolLoaders.get(agent);
    if (!loader) {
      throw new Error("Lazy tool search lost the agent's exact tool loader");
    }
    const preparedTools = await loader(runContext);
    this.refresh(preparedTools);
    this.preparedToolsLoaded = true;
    const availableFunctionsByName = new Map(
      availableTools.filter(isFunctionTool).map((tool) => [tool.name, tool] as const),
    );
    // Preserve the exact configured object already held by Runner, adding only
    // tools that did not exist when the first request began. Returning a newly
    // materialized duplicate for an existing routing key is correctly rejected
    // by the SDK as an authority/identity collision.
    // A new tool is the agent's own view of it (agentToolView): the object
    // getAllTools would list and the missing-tool resolver binds, so it runs
    // with the agent's tool wrappers and a call to it in the same response
    // resolves to this same object.
    return preparedTools.map((tool) => {
      if (!isFunctionTool(tool)) return tool;
      const issued = availableFunctionsByName.get(tool.name) ?? agentToolView(agent, tool);
      this.issuedTools.set(tool.name, issued);
      return issued;
    });
  }

  /** What the current catalog was classified from. */
  private classified:
    | {
        tools: readonly Tool[];
        modelServerIds: ReadonlyMap<string, string>;
        firstRequestMcpToolNames: ReadonlySet<string>;
        replacedToolNames: ReadonlySet<string>;
      }
    | undefined;

  /**
   * Classifies the agent's tools into the catalog that search, listing and
   * dispatch answer from. The same tools with the same owners give the same
   * catalog, so it stays, together with the search index built from it.
   */
  refresh(tools: Tool[]): void {
    const modelServerIds = this.modelMcpServerIds();
    const firstRequestMcpToolNames = this.firstRequestMcpToolNames();
    // Tools another took the place of: off every request and out of search,
    // whatever the chat's eager list says, but still run by name.
    const replacedToolNames = new Set<string>();
    for (const [name, { unlisted }] of this.mcpToolReferences())
      if (unlisted) replacedToolNames.add(name);
    const before = this.classified;
    if (
      before &&
      sameEntries(before.tools, tools) &&
      sameEntries([...before.modelServerIds].flat(), [...modelServerIds].flat()) &&
      sameEntries([...before.firstRequestMcpToolNames], [...firstRequestMcpToolNames]) &&
      sameEntries([...before.replacedToolNames], [...replacedToolNames])
    )
      return;
    for (const tool of tools) {
      if (
        isFunctionTool(tool) &&
        (tool.name === TOOL_SEARCH_NAME ||
          tool.name === TOOL_LIST_NAME ||
          (this.transport === "generic_dispatch" && tool.name === TOOL_INVOKE_NAME))
      ) {
        throw new Error(
          `Tool name ${JSON.stringify(tool.name)} is reserved by progressive tool disclosure`,
        );
      }
    }
    const functionTools = new Map<string, Tool>();
    const searchableToolNames = new Set<string>();
    const repositorySkillReaderSearchable = this.repositorySkillReaderSearchable;
    for (const tool of tools) {
      if (!isFunctionTool(tool)) continue;
      functionTools.set(tool.name, tool);
      if (replacedToolNames.has(tool.name)) {
        tool.deferLoading = false;
        searchableToolNames.add(tool.name);
        continue;
      }
      if (
        ALWAYS_VISIBLE_BASE_TOOL_NAMES.has(tool.name) &&
        !(repositorySkillReaderSearchable && tool.name === REPOSITORY_SKILL_READ_TOOL_NAME)
      )
        continue;
      if (!this.rarelyUsedToolsSearchable && isRarelyUsedRuntimeToolName(tool.name)) continue;
      if (this.toolResultReaderListed && tool.name === TOOL_RESULT_READ_TOOL_NAME) continue;
      if (this.preparationIndependentToolNames.has(tool.name)) continue;
      // Exact first-party harness control tools (goal lifecycle, command
      // polling, wait_for_input) stay visible on every transport when the
      // authorized opengeni server listed them; its other tools stay deferred.
      if (isHarnessControlMcpFunctionTool(tool, this.mcpServerIds, modelServerIds)) continue;
      // The session's exact eager tool list (ToolRef.eager as names): those
      // tools of an authorized prepared server stay in the first request; the
      // server's other tools stay searchable.
      if (
        firstRequestMcpToolNames.has(tool.name) &&
        isSearchableMcpFunctionTool(tool, this.mcpServerIds, modelServerIds)
      )
        continue;
      // Each interaction family's entry tool (browser_open, computer_open)
      // stays visible so a browser or computer task starts without a search
      // round trip; calling it discloses the rest of the family.
      if (isInteractionEntryFunctionTool(tool, this.mcpServerIds, modelServerIds)) continue;
      // Origin, not transport: deferred MCP plus every non-MCP function tool
      // outside the base set. ToolRef.eager still decides the MCP arm.
      const lazy =
        isSearchableMcpFunctionTool(tool, this.deferredMcpServerIds, modelServerIds) ||
        !isSearchableMcpFunctionTool(tool, this.mcpServerIds, modelServerIds);
      if (lazy) {
        // After the preparation fence, deferred tools stay off the Agent
        // list. Search teaches names; a remembered raw name binds later
        // through resolveMissingFunctionTool. Do not use the SDK's
        // deferLoading gate — installLazyToolRuntime clears it. Browser and
        // Computer tools other than their entry tools, and image/video
        // schemas, hide behind search on every transport; the base set stays
        // in the first request.
        tool.deferLoading = false;
        searchableToolNames.add(tool.name);
      }
    }
    // A new catalog object, never the old one changed in place: a search
    // already running keeps answering from the catalog it started with.
    this.catalog = new ToolCatalog(tools, functionTools, searchableToolNames, replacedToolNames);
    this.classified = {
      tools: [...tools],
      modelServerIds,
      firstRequestMcpToolNames,
      replacedToolNames,
    };
  }

  resolveFunctionTool(name: string): Tool | undefined {
    return this.catalog.functionTools.get(name);
  }

  /** Model names of every authorized function tool, deferred ones included. */
  knownFunctionToolNames(): string[] {
    return [...this.catalog.functionTools.keys()];
  }

  /**
   * Resolves a reference name (mcpToolReferenceMatches) to the model names of
   * the searchable MCP tools it refers to: `server.tool`, `server__tool` or
   * the published tool name, whatever the tool's model name is. A server
   * shared by several accounts refers to each account's tool; a plain tool
   * name several servers publish is left to toolsWithExactName, which loads
   * one and names the others. Undefined for a model name itself and for a
   * name no tool answers to.
   */
  protected referenceResolver(
    catalog: ToolCatalog = this.catalog,
  ): (name: string) => string[] | undefined {
    const pool = new Set(
      this.searchableTools(catalog.tools, catalog)
        .filter(isFunctionTool)
        .map((tool) => tool.name),
    );
    const references = [...this.mcpToolReferences()]
      .filter(([model]) => pool.has(model))
      .map(([, reference]) => reference);
    return (name) => {
      if (!name || pool.has(name)) return undefined;
      const matches = references.filter((reference) => mcpToolReferenceMatches(reference, name));
      if (matches.length === 0) return undefined;
      const plain = matches.every(
        (reference) => looseToolName(name) === looseToolName(reference.toolName),
      );
      return plain && matches.length > 1 ? undefined : matches.map((match) => match.wireName);
    };
  }

  /**
   * The model name of the authorized MCP tool whose former name
   * (isFormerMcpToolName) is `name`, when exactly one had it.
   */
  currentNameOfFormerTool(name: string): string | undefined {
    if (this.catalog.functionTools.has(name)) return undefined;
    const matches = [...this.mcpToolReferences().values()].filter(
      (reference) =>
        reference.wireName !== name &&
        this.catalog.functionTools.has(reference.wireName) &&
        isFormerMcpToolName(reference.registryId, reference.toolName, name),
    );
    return matches.length === 1 ? matches[0]!.wireName : undefined;
  }
}
