import type { MCPServer } from "@openai/agents";
import type { AttemptToolDefinition, AttemptToolEnvironment } from "@opengeni/codemode";
import { ToolGatewayToolNotFoundError } from "@opengeni/tool-gateway";
import { type McpAggregateToolListBudget, describeMcpToolListDrops } from "../mcp-network";
import {
  McpResultCustomDataBridge,
  isRecordingAudioToolIdentity,
  withRecordingExcerptAudioForSdk,
} from "../mcp-result-custom-data";
import { modelMcpSourceCallId } from "../tools/tool-invocation";
import { admitGatewayModelArguments } from "./argument-admission";
import type { RuntimeMcpTool } from "./connection-credentials";
import { type ToolCallCatalogIdentity, onlyReadsFromAnnotations } from "./tool-annotations";

/**
 * Model-facing MCP projection for canonical in-process definitions. The
 * definitions themselves are compiled into AttemptToolEnvironment; this class
 * owns no authority and cannot execute until bound to that exact environment.
 */
export class AttemptDefinitionMcpServer implements MCPServer {
  // The SDK cache is process-global and keyed by this stable server name, but
  // definitions are immutable only within one attempt. This server already
  // owns the exact in-memory list, so cross-attempt SDK caching is both
  // unnecessary and capable of exposing a predecessor attempt's catalog.
  readonly cacheToolsList = false;
  private readonly resultCustomDataBridge = new McpResultCustomDataBridge();
  readonly customDataExtractor = this.resultCustomDataBridge.customDataExtractor;
  readonly toolMetaResolver = this.resultCustomDataBridge.toolMetaResolver;
  readonly name = "opengeni-attempt-local-tools";
  private readonly tools: RuntimeMcpTool[];
  private readonly catalogIdentities = new Map<string, ToolCallCatalogIdentity>();
  private readonly readOnlyTools = new Set<string>();
  private readonly disclosures = new Map<string, NonNullable<AttemptToolDefinition["discloses"]>>();
  private environment: AttemptToolEnvironment | null = null;
  private environmentProvider: (() => Promise<AttemptToolEnvironment>) | null = null;
  private closed = false;

  constructor(
    definitions: readonly AttemptToolDefinition[],
    private readonly aggregateToolBudget: McpAggregateToolListBudget,
    private readonly subjectId: string,
    unavailableSink?: Map<string, string>,
  ) {
    const descriptors = definitions.map(
      (definition) =>
        ({
          name: definition.modelName,
          ...(definition.title ? { title: definition.title } : {}),
          ...(definition.description ? { description: definition.description } : {}),
          inputSchema: definition.inputSchema,
          ...(definition.outputSchema ? { outputSchema: definition.outputSchema } : {}),
          ...(definition.annotations ? { annotations: definition.annotations } : {}),
          ...(definition.icons ? { icons: definition.icons } : {}),
        }) as RuntimeMcpTool,
    );
    // These tools register before any connector lists, so a connector can
    // never take one of their names. Limits still trim instead of failing.
    const fitted = this.aggregateToolBudget.admit(this.name, descriptors);
    this.tools = [...fitted.tools];
    const listed = new Set(this.tools.map((tool) => tool.name));
    for (const tool of this.tools)
      if (onlyReadsFromAnnotations(tool)) this.readOnlyTools.add(tool.name);
    for (const definition of definitions) {
      if (!listed.has(definition.modelName) || this.catalogIdentities.has(definition.modelName))
        continue;
      this.catalogIdentities.set(definition.modelName, {
        identity: definition.identity,
        source: definition.source,
      });
      if (definition.discloses) this.disclosures.set(definition.modelName, definition.discloses);
    }
    if (fitted.dropped.length > 0) {
      console.warn("[mcp] built-in tools left out of this turn's tool list", {
        event: "tool_catalog_degraded",
        serverId: this.name,
        keptCount: this.tools.length,
        droppedCount: fitted.dropped.length,
        dropped: fitted.dropped.slice(0, 32),
      });
      unavailableSink?.set(this.name, describeMcpToolListDrops(fitted.dropped));
    }
  }

  /** Canonical identity behind one model-visible name, for analytics only. */
  toolCatalogIdentity(modelName: string): ToolCallCatalogIdentity | undefined {
    return this.catalogIdentities.get(modelName);
  }

  /** The tools a model call of this tool makes available (see AttemptToolDefinition.discloses). */
  callDisclosure(modelName: string): AttemptToolDefinition["discloses"] {
    return this.disclosures.get(modelName);
  }

  /** Whether the listed tool the model calls `modelName` says it only reads. */
  modelToolOnlyReads(modelName: string): boolean {
    return this.readOnlyTools.has(modelName);
  }

  ownsModelTool(toolName: string): boolean {
    return this.catalogIdentities.has(toolName);
  }

  /** The gateway check `callToolResult` runs, without calling the tool. */
  async admitModelArguments(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    if (this.closed) return undefined;
    const expectedIdentity = this.catalogIdentities.get(toolName)?.identity;
    if (expectedIdentity === undefined) return undefined;
    let environment: AttemptToolEnvironment;
    try {
      environment = await this.requiredAttemptToolEnvironment();
    } catch {
      // The call itself reports a missing attempt authority.
      return undefined;
    }
    return admitGatewayModelArguments(environment, {
      modelName: toolName,
      expectedIdentity,
      arguments: args,
    });
  }

  bindAttemptToolEnvironment(environment: AttemptToolEnvironment): void {
    if (this.environment && this.environment !== environment) {
      throw new Error("local model tool server is already bound to another attempt catalog");
    }
    this.environment = environment;
  }

  bindAttemptToolEnvironmentProvider(provider: () => Promise<AttemptToolEnvironment>): void {
    if (this.environmentProvider && this.environmentProvider !== provider) {
      throw new Error("local model tool server already has an attempt catalog provider");
    }
    this.environmentProvider = provider;
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error("local model tool server is closed");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.environment = null;
    this.environmentProvider = null;
    this.aggregateToolBudget.remove(this.name);
  }

  async listTools(): Promise<RuntimeMcpTool[]> {
    if (this.closed) throw new Error("local model tool server is closed");
    return this.tools;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<any> {
    return (await this.callToolResult(toolName, args, meta, options)).content;
  }

  async callToolResult(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<any> {
    if (this.closed) throw new Error("local model tool server is closed");
    const environment = await this.requiredAttemptToolEnvironment();
    const sourceCallId = modelMcpSourceCallId(toolName);
    // Bind the call to the tool this server advertised: if another server's
    // tool won this model name in the catalog, the call is not found.
    // A name this server did not list (or left out this turn) is not found.
    const expectedIdentity = this.catalogIdentities.get(toolName)?.identity;
    if (expectedIdentity === undefined) throw new ToolGatewayToolNotFoundError();
    // The bridge keeps the exact result; the SDK gets recording audio as a
    // file, from the built-in recording tool only.
    return withRecordingExcerptAudioForSdk(
      await this.resultCustomDataBridge.captureResult(args, async (cleanArgs) =>
        environment.callModel({
          modelName: toolName,
          ...(sourceCallId === undefined ? {} : { sourceCallId }),
          expectedIdentity,
          arguments: cleanArgs ?? {},
          subjectId: this.subjectId,
          ...(meta === undefined ? {} : { transportMeta: meta }),
          ...(options?.signal ? { signal: options.signal } : {}),
        }),
      ),
      isRecordingAudioToolIdentity(this.catalogIdentities.get(toolName)),
    );
  }

  private async requiredAttemptToolEnvironment(): Promise<AttemptToolEnvironment> {
    if (this.closed) throw new Error("local model tool server is closed");
    if (this.environmentProvider) {
      const environment = await this.environmentProvider();
      if (this.closed) throw new Error("local model tool server is closed");
      if (this.environment && this.environment !== environment) {
        throw new Error("local model tool server is already bound to another attempt catalog");
      }
      this.environment = environment;
      return environment;
    }
    if (this.environment) return this.environment;
    throw new Error("local model tool server has no exact attempt authority");
  }

  async invalidateToolsCache(): Promise<void> {
    // Attempt catalogs are immutable. A successor attempt gets a new server.
  }
}
