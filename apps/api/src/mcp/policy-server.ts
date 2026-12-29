import * as z4 from "zod/v4";
import type { RegisteredTool, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AnySchema,
  type ZodRawShapeCompat,
  normalizeObjectSchema,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  type AccessGrant,
  FIRST_PARTY_MCP_TOOL_NAMES,
  FIRST_PARTY_TOOL_AUTHORIZATION,
  type FirstPartyMcpToolName,
  type FirstPartyToolAuthorization,
  firstPartyMcpToolAliasTarget,
} from "@opengeni/contracts";
import {
  dispatchWithSessionAuthorizationReadReuse,
  hasPermission,
  toolPermissionWithheldFromTurnPerson,
} from "@opengeni/core";
import { assertDescribedToolInput } from "./contract-input";
import { FirstPartyMcpServer, type FirstPartyServerSink } from "./database-tool-failure";
import { turnPersonToolRefusal } from "./tool-refusal";

const FIRST_PARTY_MCP_TOOL_NAME_SET = new Set<string>(FIRST_PARTY_MCP_TOOL_NAMES);

// Tool names whose input passed `assertDescribedToolInput` in this process.
// The check is about code structure, which cannot change while the process
// runs, so converting every input to JSON Schema per request only re-proves it.
const DESCRIBED_TOOL_INPUTS = new Set<string>();

export class PolicyMcpServer extends FirstPartyMcpServer {
  private registeredToolCount = 0;

  constructor(
    private readonly grant: AccessGrant,
    private readonly sessionId: string | null,
    private readonly selectedTools: ReadonlySet<FirstPartyMcpToolName> | null,
    private readonly appActions: { startedByPerson: boolean; fullAccess: boolean } | null = null,
    failureLog?: FirstPartyServerSink,
    /** A ready-made agent's guided setup chat: it lists `setupChatRequired` tools. */
    private readonly setupChat = false,
  ) {
    super({ name: "opengeni", version: "1.0.0" }, failureLog, grant.workspaceId, (name) =>
      FIRST_PARTY_MCP_TOOL_NAME_SET.has(name)
        ? turnPersonToolRefusal(
            grant,
            toolPermissionWithheldFromTurnPerson(grant, name as FirstPartyMcpToolName),
          )
        : null,
    );
    // Hidden aliases (FIRST_PARTY_MCP_TOOL_ALIASES): a call by a tool's former
    // name runs the registered tool under its current name. Lookups by name
    // resolve the alias; listing enumerates only registered names, so
    // tools/list never shows one. `_registeredTools` is the MCP SDK's private
    // table: apps/api/test/first-party-tool-aliases.test.ts fails if an SDK
    // upgrade changes it.
    const tools = this as unknown as { _registeredTools: Record<string, RegisteredTool> };
    tools._registeredTools = new Proxy(tools._registeredTools, {
      get(target, property, receiver) {
        if (typeof property === "string" && !Object.hasOwn(target, property)) {
          const current = firstPartyMcpToolAliasTarget(property);
          if (current !== undefined && Object.hasOwn(target, current)) return target[current];
        }
        return Reflect.get(target, property, receiver);
      },
    });
  }

  /**
   * Whether a selection-governed tool is both selected and authorized for this
   * grant. App-action tools act as a person, so a child selection can never
   * carry them.
   */
  holdsSelectableTool(toolName: FirstPartyMcpToolName): boolean {
    const policy: FirstPartyToolAuthorization = FIRST_PARTY_TOOL_AUTHORIZATION[toolName];
    if (policy.personSessionRequired || policy.setupChatRequired || policy.workspaceTasksRequired)
      return false;
    return this.holdsAuthorizedTool(toolName);
  }

  private holdsAuthorizedTool(toolName: FirstPartyMcpToolName): boolean {
    const policy: FirstPartyToolAuthorization = FIRST_PARTY_TOOL_AUTHORIZATION[toolName];
    const authorized =
      (policy.allOf?.every((permission) => hasPermission(this.grant.permissions, permission)) ??
        true) &&
      (policy.anyOf?.some((permission) => hasPermission(this.grant.permissions, permission)) ??
        true);
    return authorized && (this.selectedTools === null || this.selectedTools.has(toolName));
  }

  override registerTool<
    OutputArgs extends ZodRawShapeCompat | AnySchema,
    InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    cb: ToolCallback<InputArgs>,
  ): RegisteredTool {
    const catalogued = FIRST_PARTY_MCP_TOOL_NAME_SET.has(name);
    let admitted = false;
    if (catalogued) {
      const toolName = name as FirstPartyMcpToolName;
      const policy: FirstPartyToolAuthorization = FIRST_PARTY_TOOL_AUTHORIZATION[toolName];
      if (policy.personSessionRequired) {
        // The tools act as a person, not with the agent's own permissions:
        // listed in a session a person started when selected, or whenever the
        // session has full access.
        admitted =
          this.sessionId !== null &&
          this.appActions !== null &&
          (this.appActions.fullAccess ||
            (this.appActions.startedByPerson && this.selectedTools?.has(toolName) === true));
      } else if (policy.setupChatRequired) {
        // Part of the setup chat whatever its selection; no other chat lists it.
        admitted = this.sessionId !== null && this.setupChat;
      } else {
        admitted =
          (!policy.sessionRequired || this.sessionId !== null) &&
          this.holdsAuthorizedTool(toolName);
      }
    }
    if (!admitted) {
      return {
        ...(config.title ? { title: config.title } : {}),
        ...(config.description ? { description: config.description } : {}),
        ...(config.annotations ? { annotations: config.annotations } : {}),
        ...(config._meta ? { _meta: config._meta } : {}),
        handler: cb as RegisteredTool["handler"],
        enabled: false,
        enable() {},
        disable() {},
        update() {},
        remove() {},
      };
    }
    if (config.inputSchema && !DESCRIBED_TOOL_INPUTS.has(name)) {
      const schema =
        normalizeObjectSchema(config.inputSchema) ??
        (Object.keys(config.inputSchema).length === 0 ? z4.object({}) : undefined);
      if (!schema) throw new Error(`${name}: MCP input must be an object schema`);
      assertDescribedToolInput(
        z4.toJSONSchema(schema as z4.ZodType, { io: "input", target: "draft-7" }),
        name,
      );
      DESCRIBED_TOOL_INPUTS.add(name);
    }
    this.registeredToolCount += 1;
    const handler = cb as (...args: unknown[]) => unknown;
    return super.registerTool(
      name,
      config,
      (async (...args: unknown[]) =>
        await dispatchWithSessionAuthorizationReadReuse(() =>
          handler(...args),
        )) as ToolCallback<InputArgs>,
    );
  }

  ensureToolsListHandler(): void {
    if (this.registeredToolCount > 0) return;
    super
      .registerTool(
        "__opengeni_empty_first_party_surface__",
        {
          description: "Internal disabled placeholder for an empty first-party surface.",
          inputSchema: z4.object({}),
        },
        async () => ({
          content: [{ type: "text" as const, text: '{"unavailable":true}' }],
        }),
      )
      .disable();
  }
}
