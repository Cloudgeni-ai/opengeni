import type { AttemptToolScope } from "@opengeni/codemode";
import type { Settings } from "@opengeni/config";
import { type ToolRef, normalizeCredentialProviderMcpUrl } from "@opengeni/contracts";
import { BUILT_IN_MCP_BRIDGE_ADAPTERS } from "../mcp/connector-bridges";
import { isCodexAppsMcpServer, isFirstPartyMcpServer } from "../mcp/server-identity";
import type { LocalMcpServerRegistration, PrepareToolsOptions } from "./prepare-tools-options";

export function localMcpServerRegistry(
  registrations: readonly LocalMcpServerRegistration[],
  settingsRegistry: ReadonlyMap<string, Settings["mcpServers"][number]>,
): ReadonlyMap<string, LocalMcpServerRegistration> {
  // No count limit here: a host registers a server for every tool it offers,
  // and only the selection that fits the turn (fitMcpServerSelection) is built.
  const registry = new Map<string, LocalMcpServerRegistration>();
  for (const registration of registrations) {
    if (!settingsRegistry.has(registration.id)) {
      throw new Error(`Local MCP server id is not registered in settings: ${registration.id}`);
    }
    if (registry.has(registration.id)) {
      throw new Error(`Duplicate local MCP server id: ${registration.id}`);
    }
    if (
      registration.resolvedConnectionId !== undefined &&
      registration.resolvedConnectionId.length === 0
    ) {
      throw new Error(`Local MCP server ${registration.id} has an empty connection identity`);
    }
    registry.set(registration.id, registration);
  }
  return registry;
}

export function attemptToolScope(options: PrepareToolsOptions): AttemptToolScope | null {
  if (
    !options.accountId ||
    !options.workspaceId ||
    !options.sessionId ||
    !options.turnId ||
    !options.attemptId ||
    options.executionGeneration === undefined
  ) {
    return null;
  }
  return {
    accountId: options.accountId,
    workspaceId: options.workspaceId,
    sessionId: options.sessionId,
    turnId: options.turnId,
    attemptId: options.attemptId,
    executionGeneration: options.executionGeneration,
  };
}

/** Narrow trusted attachments to exact selected remote routes, never ID aliases. */
export function selectedSessionRemoteMcpTargets(
  settings: Settings,
  attachments: readonly { id: string; url: string }[],
  tools: readonly ToolRef[],
  localServers: readonly Pick<LocalMcpServerRegistration, "id">[] = [],
): { id: string; url: string }[] {
  return attachments.flatMap((target) => {
    const url = normalizedCredentialTargetUrl(target.url);
    if (
      !url ||
      !tools.some((tool) => tool.kind === "mcp" && tool.id === target.id) ||
      localServers.some((server) => server.id === target.id)
    ) {
      return [];
    }
    const configs = settings.mcpServers.filter(
      (config) => config.id === target.id && normalizedCredentialTargetUrl(config.url) === url,
    );
    if (configs.length !== 1) return [];
    const config = configs[0]!;
    if (
      config.connectionRef ||
      isFirstPartyMcpServer(settings, config) ||
      isCodexAppsMcpServer(config) ||
      BUILT_IN_MCP_BRIDGE_ADAPTERS.some((adapter) =>
        adapter.matches({
          url: config.url,
          ...(config.connectionRef ? { connectionRef: config.connectionRef } : {}),
        }),
      )
    ) {
      return [];
    }
    if (
      attachments.filter((candidate) => normalizedCredentialTargetUrl(candidate.url) === url)
        .length !== 1
    ) {
      return [];
    }
    return [{ id: target.id, url }];
  });
}

export function normalizedCredentialTargetUrl(value: string): string | null {
  try {
    return normalizeCredentialProviderMcpUrl(value);
  } catch {
    return null;
  }
}
