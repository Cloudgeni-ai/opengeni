import { z } from "zod";
import * as primitives from "../primitives";
import { CUA_DESKTOP_TOOLS } from "../cua-desktop-tools";
import { defineSchema } from "../define-schema";
import type { FirstPartyMcpToolName } from "../tools/first-party-tools";
import type { SessionToolPolicy, ToolRef } from "../tools/tool-refs";
import {
  AGENT_CAPABILITY_IDS,
  AgentCapabilityId,
  ResolvedAgentCapabilities,
  agentCapabilityEnabled,
} from "./capabilities";
import { AgentConfigError, type ResolvedAgentConfig } from "./config";
import { capabilityFilteredOut } from "./resolution";
import {
  AGENT_BUILTIN_MCP_SERVER_CAPABILITIES,
  AGENT_FUNCTION_TOOL_CAPABILITIES,
  type AgentFirstPartyToolOwner,
  type AgentFunctionToolName,
  type AgentMediaAttachment,
  type AgentToolCapability,
  type AgentToolEnvironment,
  FIRST_PARTY_MCP_TOOL_CAPABILITIES,
  isDerivedAgentToolOwner,
  resolveAgentMediaToolSurface,
  resolveAgentToolFamilies,
} from "./tool-capabilities";

/**
 * Narrow a creator's first-party selection (its exact legacy value) to the
 * enabled capabilities. `"all"` returns `baseline` unchanged. `explicit`, when
 * the request listed `firstPartyMcpTools` itself, must not name a tool of a
 * capability the configuration turns off.
 */
export function agentConfigFirstPartyMcpTools(
  config: ResolvedAgentConfig,
  baseline: readonly FirstPartyMcpToolName[],
  explicit?: readonly FirstPartyMcpToolName[],
): FirstPartyMcpToolName[] {
  for (const tool of explicit ?? []) {
    const owner: AgentFirstPartyToolOwner = FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool];
    if (!isDerivedAgentToolOwner(owner) && capabilityFilteredOut(config, owner)) {
      throw new AgentConfigError(
        "agent_config_conflict",
        `firstPartyMcpTools lists ${tool}, but agent capability ${owner} is off`,
        owner,
      );
    }
  }
  return baseline.filter((tool) => {
    const owner: AgentFirstPartyToolOwner = FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool];
    return isDerivedAgentToolOwner(owner) || !capabilityFilteredOut(config, owner);
  });
}

/**
 * First-party tools a capability change adds on top of the current selection:
 * the default-selection tools of every capability that `next` enables and
 * `previous` did not. Unchanged capabilities keep their exact current tools.
 */
export function agentConfigAddedFirstPartyMcpTools(
  previous: ResolvedAgentCapabilities,
  next: ResolvedAgentConfig,
  defaults: readonly FirstPartyMcpToolName[],
): FirstPartyMcpToolName[] {
  return defaults.filter((tool) => {
    const owner: AgentFirstPartyToolOwner = FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool];
    return (
      !isDerivedAgentToolOwner(owner) &&
      !agentCapabilityEnabled(previous, owner) &&
      agentCapabilityEnabled(next.capabilities, owner)
    );
  });
}

export type AgentConfigToolRefsInput = {
  config: ResolvedAgentConfig;
  tools: readonly ToolRef[];
  toolPolicy: SessionToolPolicy;
  /** Product servers: attached to this session or named explicitly by the request. */
  productServerIds: ReadonlySet<string>;
  /** Server ids the request's explicit `tools` named (strict conflict check). */
  explicitServerIds?: ReadonlySet<string>;
};

/**
 * Apply `workspaceFiles`, `knowledge` (the `docs` server) and
 * `workspaceConnectors` to the stored tool refs and policy. A workspace-default
 * policy keeps tracking defaults with `files`/`docs` excluded when their
 * capability is off; with connectors off it becomes an explicit policy holding
 * only product refs (plus enabled built-ins), so no workspace default connector
 * ever reaches the session. `"all"` returns the input unchanged.
 */
export function agentConfigToolRefs(input: AgentConfigToolRefsInput): {
  tools: ToolRef[];
  toolPolicy: SessionToolPolicy;
} {
  const { config } = input;
  const filesOff = capabilityFilteredOut(config, "workspaceFiles");
  const docsOff = capabilityFilteredOut(config, "knowledge");
  const connectorsOff = capabilityFilteredOut(config, "workspaceConnectors");
  for (const id of input.explicitServerIds ?? []) {
    const owner: AgentCapabilityId | null =
      id === "files" ? "workspaceFiles" : id === "docs" ? "knowledge" : null;
    if (owner && capabilityFilteredOut(config, owner)) {
      throw new AgentConfigError(
        "agent_config_conflict",
        `tools lists the ${id} server, but agent capability ${owner} is off`,
        owner,
      );
    }
  }
  const builtinOff = (id: string) => (id === "files" && filesOff) || (id === "docs" && docsOff);
  const isWorkspaceConnector = (id: string) =>
    id !== "opengeni" && id !== "files" && id !== "docs" && !input.productServerIds.has(id);
  let tools = input.tools
    .filter((tool) => !builtinOff(tool.id))
    .map((tool) =>
      config.from === "none" && input.productServerIds.has(tool.id) && tool.eager === undefined
        ? { ...tool, eager: true }
        : tool,
    );
  let toolPolicy: SessionToolPolicy = { ...input.toolPolicy };
  if (connectorsOff) {
    tools = tools.filter((tool) => !isWorkspaceConnector(tool.id));
    if (toolPolicy.mode === "workspace_default") {
      toolPolicy = { mode: "explicit", inheritedFromSessionId: toolPolicy.inheritedFromSessionId };
    }
  } else if (toolPolicy.mode === "workspace_default" && (filesOff || docsOff)) {
    const excluded = new Set(toolPolicy.excludedMcpServerIds ?? []);
    if (filesOff) excluded.add("files");
    if (docsOff) excluded.add("docs");
    toolPolicy = { ...toolPolicy, excludedMcpServerIds: [...excluded].sort() };
  }
  if (
    tools.length === input.tools.length &&
    tools.every((tool, index) => tool === input.tools[index]) &&
    JSON.stringify(toolPolicy) === JSON.stringify(input.toolPolicy)
  ) {
    return { tools: [...input.tools], toolPolicy: input.toolPolicy };
  }
  return { tools, toolPolicy };
}

export type AgentEffectiveToolEntry = {
  name: string;
  capability: AgentCapabilityId | "runtime" | "sandbox" | "product";
  source: "first_party" | "runtime" | "hosted" | "sandbox" | "mcp";
  visibility?: "upfront" | "search";
};

export type AgentEffectiveMcpServerEntry = {
  id: string;
  capability: AgentCapabilityId | "runtime" | "product";
  toolsKnown: boolean;
};

export const AgentEffectiveTools = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilities: ResolvedAgentCapabilities,
      unavailable: z.array(AgentCapabilityId),
      /** False means media adapters await exact turn/credential attachment; tools does not guess them. */
      mediaToolsKnown: primitives.optionalBoolean,
      tools: z
        .array(
          z
            .object({
              name: z.string().min(1).max(512),
              capability: z.union([
                AgentCapabilityId,
                z.literal("runtime"),
                z.literal("sandbox"),
                z.literal("product"),
              ]),
              source: z.enum(["first_party", "runtime", "hosted", "sandbox", "mcp"]),
              visibility: z.enum(["upfront", "search"]).optional(),
            })
            .strict(),
        )
        .max(512),
      mcpServers: z
        .array(
          z
            .object({
              id: z.string().min(1).max(200),
              capability: z.union([AgentCapabilityId, z.literal("runtime"), z.literal("product")]),
              toolsKnown: primitives.boolean,
            })
            .strict(),
        )
        .max(256),
    })
    .strict(),
);

export type AgentEffectiveTools = z.infer<typeof AgentEffectiveTools>;

/**
 * Project known model tools through the same turn-time gates. External MCP
 * schemas are never guessed: their server stays toolsKnown:false until listed.
 */
export function projectAgentEffectiveTools(input: {
  config: ResolvedAgentConfig;
  firstPartyMcpTools: readonly FirstPartyMcpToolName[];
  mcpServerIds: readonly string[];
  /** Servers attached to the session itself; other non-built-in ids are workspace connectors. */
  productServerIds: ReadonlySet<string>;
  environment?: AgentToolEnvironment;
  runtimeToolNames?: readonly AgentFunctionToolName[];
  hostedToolNames?: readonly AgentFunctionToolName[];
  sandboxToolNames?: readonly AgentFunctionToolName[];
  routerToolNames?: readonly AgentFunctionToolName[];
  /** Raw first-party names; other entries use model-facing names. */
  upfrontToolNames?: ReadonlySet<string>;
  firstPartyModelNames?: ReadonlyMap<FirstPartyMcpToolName, string>;
  /** Native tools are attached only after selection and control-authority checks. */
  nativeComputerTools?: boolean;
  mediaAttachment?: AgentMediaAttachment | undefined;
}): AgentEffectiveTools {
  const { capabilities } = input.config;
  const media = resolveAgentMediaToolSurface(input.config, input.mediaAttachment);
  const mediaNames = new Set<string>([...media.hosted, ...media.runtime]);
  const families = resolveAgentToolFamilies(input.config, {
    ...input.environment,
    media: media.toolsKnown ? mediaNames.size > 0 : undefined,
    productServerIds: input.productServerIds,
  });
  const tools: AgentEffectiveToolEntry[] = input.firstPartyMcpTools
    .filter(families.allowsFirstPartyTool)
    .map((tool) => ({
      name: input.firstPartyModelNames?.get(tool) ?? `opengeni__${tool}`,
      capability: FIRST_PARTY_MCP_TOOL_CAPABILITIES[tool],
      source: "first_party",
      visibility: input.upfrontToolNames?.has(tool) ? "upfront" : "search",
    }));
  if (input.nativeComputerTools) {
    for (const tool of CUA_DESKTOP_TOOLS) {
      const name = `interaction__cua_${tool.name}`;
      if (!families.allowsFunctionTool(name)) continue;
      tools.push({
        name,
        capability: "browser",
        source: "first_party",
        visibility: input.upfrontToolNames?.has(name) ? "upfront" : "search",
      });
    }
  }
  const functionTool = (name: AgentFunctionToolName, source: AgentEffectiveToolEntry["source"]) => {
    const owner = AGENT_FUNCTION_TOOL_CAPABILITIES[name];
    if (owner === "media" && !mediaNames.has(name)) return;
    if (!families.allowsFunctionTool(name)) return;
    if (tools.some((tool) => tool.name === name)) return;
    tools.push({
      name,
      capability: owner,
      source,
      visibility:
        input.upfrontToolNames?.has(name) || source === "sandbox" || source === "hosted"
          ? "upfront"
          : "search",
    });
  };
  for (const name of input.hostedToolNames ?? []) functionTool(name, "hosted");
  for (const name of input.runtimeToolNames ?? []) functionTool(name, "runtime");
  for (const name of media.hosted) functionTool(name, "hosted");
  for (const name of media.runtime) functionTool(name, "runtime");
  for (const name of input.sandboxToolNames ?? []) functionTool(name, "sandbox");
  if (families.router)
    for (const name of input.routerToolNames ?? []) functionTool(name, "runtime");
  const builtin = AGENT_BUILTIN_MCP_SERVER_CAPABILITIES as Record<string, AgentToolCapability>;
  const mcpServers: AgentEffectiveMcpServerEntry[] = [...new Set(input.mcpServerIds)]
    .filter(families.allowsMcpServer)
    .sort()
    .map((id) => ({
      id,
      capability:
        builtin[id] ?? (input.productServerIds.has(id) ? "product" : "workspaceConnectors"),
      toolsKnown: id === "opengeni",
    }));
  return {
    capabilities: {
      ...capabilities,
      webSearch: families.webSearch,
      humanInput: families.humanInput,
      notifications: families.notifications,
      media: families.media,
    },
    mediaToolsKnown: media.toolsKnown,
    unavailable: [
      ...new Set([
        ...input.config.unavailable,
        ...AGENT_CAPABILITY_IDS.filter(
          (id) =>
            agentCapabilityEnabled(capabilities, id) &&
            (input.environment?.unavailable?.includes(id) ||
              (id === "webSearch" && !families.webSearch) ||
              (id === "humanInput" && !families.humanInput) ||
              (id === "notifications" && !families.notifications) ||
              (id === "media" && !families.media)),
        ),
      ]),
    ],
    tools,
    mcpServers,
  };
}
