import { type Tool, tool as agentTool, toolSearchTool } from "@openai/agents";
import { isRecord } from "@opengeni/contracts/values";
import {
  interactionEntryCompanions,
  isInteractionEntryToolName,
  parseSearchArgs,
  searchToolPool,
} from "../codex-tool-search";
import {
  firstPartyAliasModelToolName,
  mcpToolReferenceAliases,
  wireNamePart,
} from "../mcp-model-tool-name";
import { toolDescriptor, toolGroup, toolGroups } from "../tool-discovery-catalog";
import { modelVisibleToolDefinition, unavailableToolResult } from "./catalog";
import { connectableIntegrationNotice, listingFilterText } from "./connectable-integrations";
import {
  INTERNAL_REGISTRATION_TOOL_MARKER_KEY,
  INVOKE_DESCRIPTION,
  INVOKE_PARAMETERS,
  NATIVE_SEARCH_DESCRIPTION,
  SEARCH_DESCRIPTION,
  SEARCH_MARKER_KEY,
  SEARCH_PARAMETERS,
  TOOL_INVOKE_NAME,
  TOOL_LIST_NAME,
  TOOL_SEARCH_NAME,
} from "./constants";
import { connectCardField } from "./discovery-card";
import { type GenericSearchMarker, isFunctionTool, parseJsonObject } from "./markers";
import { LazyToolRanking } from "./ranking";

/** The tools an agent searches, lists and invokes others with. @internal */
export class LazyToolListing extends LazyToolRanking {
  /**
   * Model-visible schemas a call discloses: an entry tool's companions, or
   * the tools a call's own disclosure hook names (see callDisclosure),
   * loaded as a names search loads them. [] for any other call.
   */
  async familyDisclosure(
    toolName: string,
    rawArguments?: unknown,
  ): Promise<Record<string, unknown>[]> {
    if (isInteractionEntryToolName(toolName)) {
      return interactionEntryCompanions(toolName, this.searchableTools(this.catalog.tools))
        .map((tool) => modelVisibleToolDefinition(tool))
        .filter((definition): definition is Record<string, unknown> => definition !== null);
    }
    const discloses = this.callDisclosure?.(toolName);
    if (!discloses) return [];
    const args =
      typeof rawArguments === "string"
        ? parseJsonObject(rawArguments)
        : isRecord(rawArguments)
          ? rawArguments
          : null;
    if (!args) return [];
    // A disclosure only adds tools: if it cannot be read, the call runs
    // without one.
    const names = await discloses(args).catch(() => [] as readonly string[]);
    if (names.length === 0) return [];
    await this.ensurePrepared();
    const resolve = this.referenceResolver();
    return this.searchDisclosure({
      query: "",
      names: [...new Set(names.flatMap((name) => resolve(name) ?? [name]))],
    });
  }

  protected buildListTool(): Tool {
    return agentTool({
      name: TOOL_LIST_NAME,
      description:
        "Browse currently authorized deferred tools without ranking. Use view:'groups' for a compact directory with counts and examples, then group with an exact returned key to browse its tools. Default view:'tools' returns names and description previews, not schemas. Follow nextCursor until null with the same view and filters. namePrefix is an optional literal tool-name filter. Use tool_search with chosen exact names to load schemas. An empty page grants no new access and is not proof of capability absence.",
      // The SDK's non-strict schema type requires additionalProperties: true,
      // although a closed object with optional fields is valid non-strict JSON Schema.
      // Keep the wire contract closed, as with search/invoke below.
      parameters: {
        type: "object",
        properties: {
          view: {
            type: "string",
            enum: ["tools", "groups"],
            description:
              "Default tools; groups lists the available tool groups without loading schemas.",
          },
          group: {
            type: "string",
            description:
              "Exact group key returned by view:'groups'; filters only this authorized catalog.",
          },
          cursor: {
            type: "string",
            maxLength: 512,
            description:
              "Exact nextCursor from the previous page with the same view, group and namePrefix.",
          },
          namePrefix: {
            type: "string",
            maxLength: 512,
            description:
              "Optional literal tool-name prefix, not an authorization or connection identifier.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 40,
            description: "Maximum descriptors (default 20).",
          },
        },
        required: [],
        additionalProperties: false,
      } as never,
      strict: false,
      execute: async (input: unknown, _context: unknown, details) =>
        await this.withListingConnectCard(
          await this.listToolsOutput(input),
          input,
          details?.signal,
        ),
    }) as unknown as Tool;
  }

  /**
   * A first listing page that a name filter left empty, when the filter names
   * an integration the person has not installed but can connect: the listing
   * names it, as a search would, and shows its Connect card when it names
   * that one integration. A listing without such a filter is unchanged.
   */
  private async withListingConnectCard(
    output: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<string> {
    const args = isRecord(input) ? input : {};
    if (args.cursor !== undefined) return output;
    const filter = listingFilterText(
      typeof args.namePrefix === "string" ? args.namePrefix : "",
      typeof args.group === "string" ? args.group : "",
    );
    if (!filter) return output;
    const listed = JSON.parse(output) as Record<string, unknown>;
    if (listed.total !== 0) return output;
    const pool = this.searchableTools(this.catalog.tools).filter(isFunctionTool);
    const connectable = await this.connectableIntegrations(
      filter,
      this.integrationOwners(pool.map((tool) => tool.name)),
      { literal: true },
      signal,
    );
    const card = await this.discoveryCard(connectable, "tool_list", filter, signal);
    if (!connectable.named.length) return output;
    const field = connectCardField(connectable.clearlyNamed, card ?? null);
    return JSON.stringify({
      ...listed,
      notConnected: connectableIntegrationNotice(connectable.named, card ?? null),
      ...(field ? { connectCard: field } : {}),
    });
  }

  /** One tool_list page as its JSON output. */
  private async listToolsOutput(input: unknown): Promise<string> {
    await this.ensurePrepared();
    const args = isRecord(input) ? input : {};
    const prefix = typeof args.namePrefix === "string" ? args.namePrefix : "";
    const group = typeof args.group === "string" ? args.group : undefined;
    const references = this.mcpToolReferences();
    // Groups are keyed by each MCP tool's readable server namespace.
    const serverIds = new Map(
      [...this.modelMcpServerIds()].map(([name, serverId]) => [
        name,
        references.get(name)?.namespace ?? serverId,
      ]),
    );
    const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(40, Math.floor(args.limit)))
        : 20;
    const authorizedTools = [...new Set(this.searchableTools(this.catalog.tools))]
      .filter(isFunctionTool)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    // A prefix also matches the name after the server separator and the
    // name a server publishes (`projects.` or `projects_`), and a server
    // with its separator (`slack.` or `slack__`) matches that server's tools.
    const shortPrefix = prefix.includes("__") ? null : prefix.replace(/[^A-Za-z0-9_-]/g, "_");
    const serverPrefix = /^(.+?)(?:\.|__)$/.exec(prefix)?.[1];
    const hasPrefix = (name: string) => {
      if (name.startsWith(prefix)) return true;
      const reference = references.get(name);
      if (
        serverPrefix !== undefined &&
        reference &&
        [reference.namespace, reference.namespaceBase, reference.registryId].includes(serverPrefix)
      ) {
        return true;
      }
      if (shortPrefix === null) return false;
      const own = name.includes("__") ? name.slice(name.lastIndexOf("__") + 2) : name;
      if (
        own.startsWith(shortPrefix) ||
        (reference !== undefined && wireNamePart(reference.toolName).startsWith(shortPrefix))
      ) {
        return true;
      }
      // A tool's hidden alias (its former name) finds the current tool.
      return (
        reference !== undefined &&
        mcpToolReferenceAliases(reference).some((alias) => alias.startsWith(shortPrefix))
      );
    };
    const inGroup = (tool: Tool & { name: string }) =>
      group === undefined || toolGroup(tool.name, serverIds) === group;
    const tools = authorizedTools.filter((tool) => hasPrefix(tool.name) && inGroup(tool));
    if (args.view === "groups") {
      const groups = toolGroups(tools, serverIds);
      const cursorIndex =
        cursor === undefined ? -1 : groups.findIndex((entry) => entry.group === cursor);
      if (cursor !== undefined && cursorIndex === -1)
        return JSON.stringify({
          error: "invalid_cursor",
          message: "Restart listing without a cursor in the current authorized catalog.",
        });
      const page: typeof groups = [];
      let index = cursorIndex + 1;
      for (; index < groups.length && page.length < limit; index++) {
        const entry = groups[index]!;
        if (
          Buffer.byteLength(
            JSON.stringify({
              groups: [...page, entry],
              total: groups.length,
              nextCursor: entry.group,
            }),
          ) >
          16 * 1024
        ) {
          if (!page.length)
            return JSON.stringify({
              error: "descriptor_too_large",
              message: "A tool group exceeds the listing budget.",
            });
          break;
        }
        page.push(entry);
      }
      return JSON.stringify({
        groups: page,
        total: groups.length,
        nextCursor: index < groups.length ? page.at(-1)!.group : null,
        ...(cursor === undefined ? this.unavailableSources() : {}),
      });
    }
    const cursorIndex = cursor === undefined ? -1 : tools.findIndex((tool) => tool.name === cursor);
    if (cursor !== undefined && cursorIndex === -1) {
      return JSON.stringify({
        error: "invalid_cursor",
        message: "Restart listing without a cursor in the current authorized catalog.",
      });
    }
    const descriptors: { name: string; description: string }[] = [];
    let index = cursorIndex + 1;
    for (; index < tools.length && descriptors.length < limit; index++) {
      const tool = tools[index]!;
      const descriptor = toolDescriptor(tool);
      const candidate = {
        tools: [...descriptors, descriptor],
        total: tools.length,
        nextCursor: tool.name,
      };
      if (Buffer.byteLength(JSON.stringify(candidate)) > 16 * 1024) {
        if (descriptors.length === 0) {
          return JSON.stringify({
            error: "descriptor_too_large",
            message: "A tool name exceeds the listing budget.",
          });
        }
        break;
      }
      descriptors.push(descriptor);
    }
    const result = {
      tools: descriptors,
      total: tools.length,
      nextCursor: index < tools.length ? descriptors.at(-1)!.name : null,
      ...(cursor === undefined ? this.unavailableSources() : {}),
    };
    if (!prefix || tools.length > 0 || group !== undefined) return JSON.stringify(result);

    // Preserve literal-prefix pagination. Recovery hints are descriptors
    // from the same authorized deferred pool, never schemas or new grants.
    const recovery = {
      ...result,
      message:
        "No tool names match this literal prefix. This does not establish capability absence. Load any suggested exact names with tool_search, or retry tool_list without namePrefix to browse the authorized catalog.",
      suggestions: [] as { name: string; description: string }[],
    };
    for (const candidate of authorizedTools) {
      if (!candidate.name.includes(prefix)) continue;
      const suggestion = {
        name: candidate.name,
        description: Array.from(candidate.description).slice(0, 160).join(""),
      };
      const next = { ...recovery, suggestions: [...recovery.suggestions, suggestion] };
      if (Buffer.byteLength(JSON.stringify(next)) > 16 * 1024) continue;
      recovery.suggestions.push(suggestion);
      if (recovery.suggestions.length >= Math.min(limit, 8)) break;
    }
    return JSON.stringify(recovery);
  }

  protected buildGenericSearchTool(): Tool {
    return agentTool({
      name: TOOL_SEARCH_NAME,
      description: SEARCH_DESCRIPTION,
      parameters: SEARCH_PARAMETERS as never,
      strict: false,
      execute: async (input: unknown, _context: unknown, details) => {
        await this.ensurePrepared();
        const marker = details?.toolCall?.providerData?.[SEARCH_MARKER_KEY] as
          | GenericSearchMarker
          | undefined;
        return marker?.output ?? (await this.prepareSearch(input, details?.signal)).output;
      },
    }) as unknown as Tool;
  }

  /** Preserve hosted client search and native function loading on native routes. */
  protected buildNativeSearchTool(executionOnly = false): Tool {
    const search = toolSearchTool({
      execution: "client",
      description: NATIVE_SEARCH_DESCRIPTION,
      parameters: SEARCH_PARAMETERS as never,
      execute: (async (args: {
        agent?: object;
        availableTools?: Tool[];
        runContext?: unknown;
        toolCall?: { arguments?: unknown; providerData?: Record<string, unknown> };
      }) => {
        const tools = args.agent
          ? await this.preparedToolsForAgent(args.agent, args.runContext, args.availableTools ?? [])
          : (args.availableTools ?? []);
        const pool = this.searchableTools(
          tools,
          this.catalog,
          parseSearchArgs(args.toolCall?.arguments).names === undefined ? "exclude" : "include",
        );
        const marker = args.toolCall?.providerData?.[SEARCH_MARKER_KEY] as
          | GenericSearchMarker
          | undefined;
        if (marker?.version === 2 && marker.tools) {
          // Selection ran once at the model-response boundary with the owning
          // request's cancellation signal. Revalidate identities here and let
          // the SDK serialize the native output from original executable tools.
          const selected = new Set(marker.tools.map((entry) => entry.name));
          return marker.tools.flatMap((entry) => {
            const found = pool.find((tool) => isFunctionTool(tool) && tool.name === entry.name);
            return found && selected.delete(entry.name) ? [found] : [];
          });
        }
        // An interrupted pre-upgrade native call has no frozen selection. Finish
        // it through the original executor contract, never rerun completed history.
        return searchToolPool(pool, args.toolCall?.arguments);
      }) as never,
    }) as Tool;
    if (executionOnly && search.type === "hosted_tool")
      search.providerData = {
        ...search.providerData,
        [INTERNAL_REGISTRATION_TOOL_MARKER_KEY]: true,
      };
    return search;
  }

  protected buildGenericInvokeTool(): Tool {
    return agentTool({
      name: TOOL_INVOKE_NAME,
      description: INVOKE_DESCRIPTION,
      parameters: INVOKE_PARAMETERS as never,
      strict: false,
      // A valid call is rewritten to the real tool name before Runner sees it.
      // Reaching this executor therefore means the requested tool is absent or
      // the dispatcher arguments were malformed; never bypass approval/guardrails
      // by invoking a real tool from inside this control tool.
      execute: (input: unknown) =>
        unavailableToolResult(
          input,
          (name) => this.currentNameOfFormerTool(name),
          (name) => this.dispatchTarget(name) !== undefined,
        ),
    }) as unknown as Tool;
  }

  /**
   * The function tool a tool_invoke call naming `name` runs: an authorized
   * tool by its name or a first-party tool by its former name. Never a
   * control tool.
   */
  dispatchTarget(name: string): { name: string; tool: Tool } | undefined {
    if (name === TOOL_INVOKE_NAME || name === TOOL_SEARCH_NAME || name === TOOL_LIST_NAME)
      return undefined;
    const direct = this.resolveFunctionTool(name);
    if (direct) return { name, tool: direct };
    const alias = firstPartyAliasModelToolName(name);
    const aliased = alias ? this.resolveFunctionTool(alias) : undefined;
    return alias && aliased ? { name: alias, tool: aliased } : undefined;
  }
}
