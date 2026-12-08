import type { ChatSession as Session, UpdateSessionToolPolicyRequest } from "@opengeni/sdk";
import type { CapabilityCatalogItem, ConnectionMetadata } from "../types";
import type { McpServerOption } from "./session-tools";
import { connectionHealth, connectionRepair } from "./capabilities";
import { capabilityOwnLogoSource } from "../components/capabilities/capability-logo-source";
import { capabilitySiteIcon } from "../../capability-logo-fallback";
import { connectorLogo, connectorLogoIndex } from "../../timeline/connector-logo-index";

/**
 * A connection's logo, the one the Connectors picker shows: its catalog
 * entry's own logo, else any entry filed under its provider's domain, else
 * its site icon. Null when there is none, so callers fall back to a monogram.
 */
export function connectionLogoResolver(
  items: readonly CapabilityCatalogItem[],
  assetUrl: (path: string | null) => string | null,
): (item: CapabilityCatalogItem | undefined, domain?: string | null) => string | null {
  let domains: ReadonlyMap<string, string> | null = null;
  return (item, domain) => {
    const own = item ? capabilityOwnLogoSource(item, assetUrl) : null;
    if (own) return own;
    if (domain) {
      domains ??= connectorLogoIndex(items, (path) => assetUrl(path ?? null));
      const filed = connectorLogo(domains, domain);
      if (filed) return filed;
    }
    // Last, the service's own site icon.
    return item ? capabilitySiteIcon(item) : null;
  };
}

/**
 * Each server's real logo from the workspace catalog: its own logo, else the
 * catalog entry it comes from (by capability id, then by MCP server id), else
 * any entry filed under its provider's domain. Servers with none are left out,
 * so callers fall back to a monogram or glyph.
 */
export function connectorLogoSources(
  servers: readonly McpServerOption[],
  items: readonly CapabilityCatalogItem[],
  assetUrl: (path: string | null) => string | null,
): Map<string, string> {
  const byId = new Map(items.map((item) => [item.id, item]));
  const byServerId = new Map<string, CapabilityCatalogItem>();
  for (const item of items) {
    const id = item.runtime?.mcpServerId;
    if (id && !byServerId.has(id)) byServerId.set(id, item);
  }
  const resolve = connectionLogoResolver(items, assetUrl);
  const logos = new Map<string, string>();
  for (const server of servers) {
    const item =
      (server.capabilityId ? byId.get(server.capabilityId) : undefined) ??
      byServerId.get(server.id);
    const logo = server.logoSrc || resolve(item, server.providerDomain);
    if (logo) logos.set(server.id, logo);
  }
  return logos;
}

/** Catalog identity, never a display-name match, joins selection to connection health. */
export function composerConnectorOptions(
  servers: readonly McpServerOption[],
  items: readonly CapabilityCatalogItem[],
  connections: ConnectionMetadata[] | null,
  assetUrl: (path: string | null) => string | null,
): McpServerOption[] {
  const byId = new Map(servers.map((server) => [server.id, server]));
  const logo = connectionLogoResolver(items, assetUrl);
  for (const item of items) {
    const id = item.runtime.mcpServerId;
    if (item.kind !== "mcp" || !item.enabled || !id) continue;
    const health = connectionHealth(item, connections ?? [], connections !== null);
    const repair = connectionRepair(health);
    const state =
      health.state === "attention"
        ? repair === "reconnect" && health.reason === "signed_out"
          ? "reconnect"
          : repair === "connect" || repair === "turn_on_here"
            ? item.connectionRef?.subjectScope === "subject"
              ? "connect"
              : "unavailable"
            : "unavailable"
        : health.state === "unverified"
          ? "unknown"
          : !item.runtime.available || item.lifecycle.readiness === "unavailable"
            ? "unavailable"
            : "ready";
    const connection =
      health.state === "connected" || health.state === "attention" ? health.connection : null;
    byId.set(id, {
      id,
      name: item.name,
      logoSrc: logo(item, item.providerDomain),
      connectionStatus: state,
      ...(connection
        ? { detail: connection.subjectId ? "Personal account" : "Workspace connection" }
        : {}),
    });
  }
  return [...byId.values()];
}

/** Only actual toggle changes alter exclusions; unavailable connections retain their choice. */
export function changedConnectorExclusions(
  previous: Iterable<string>,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): string[] {
  const next = new Set(previous);
  for (const id of before) if (!after.has(id)) next.add(id);
  for (const id of after) if (!before.has(id)) next.delete(id);
  return [...next].sort();
}

/** Reproject live defaults without turning a reconnect into a new user selection. */
export function defaultConnectorSelection(
  defaultIds: Iterable<string>,
  excludedIds: Iterable<string>,
): Set<string> {
  const excluded = new Set(excludedIds);
  return new Set([...defaultIds].filter((id) => !excluded.has(id)));
}

/** A newly enabled connector outside defaults is an explicit session override. */
export function addsConnectorOutsideDefaults(
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
  defaultIds: Iterable<string>,
): boolean {
  const defaults = new Set(defaultIds);
  return [...after].some((id) => !before.has(id) && !defaults.has(id));
}

/** Connector switches change only connectors, preserving hidden refs and builtin choices. */
export function connectorSelectionUpdate(
  session: Pick<Session, "tools" | "toolPolicy" | "toolPolicyVersion" | "firstPartyMcpTools">,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
  workspaceDefaultIds: Iterable<string>,
): UpdateSessionToolPolicyRequest {
  if (
    session.toolPolicy.mode === "workspace_default" &&
    !addsConnectorOutsideDefaults(before, after, workspaceDefaultIds)
  ) {
    return {
      mode: "workspace_default",
      excludedMcpServerIds: changedConnectorExclusions(
        session.toolPolicy.excludedMcpServerIds ?? [],
        before,
        after,
      ),
      expectedVersion: session.toolPolicyVersion,
    };
  }
  const removed = new Set([...before].filter((id) => !after.has(id)));
  const excluded = new Set(
    session.toolPolicy.mode === "workspace_default" ? session.toolPolicy.excludedMcpServerIds : [],
  );
  const tools = session.tools.filter(
    (tool) =>
      tool.id !== "opengeni" &&
      !removed.has(tool.id) &&
      (!excluded.has(tool.id) || after.has(tool.id)),
  );
  const persistedIds = new Set(tools.map((tool) => tool.id));
  for (const id of after) {
    if (!persistedIds.has(id)) tools.push({ kind: "mcp", id });
  }
  return {
    mode: "explicit",
    tools,
    firstPartyMcpTools: [...session.firstPartyMcpTools],
    expectedVersion: session.toolPolicyVersion,
  };
}

export function sessionConnectorPolicyIsCustomized(session: Pick<Session, "toolPolicy">): boolean {
  return (
    session.toolPolicy.mode === "explicit" ||
    (session.toolPolicy.excludedMcpServerIds?.length ?? 0) > 0
  );
}

export function followWorkspaceConnectorPolicy(
  session: Pick<Session, "toolPolicyVersion">,
): UpdateSessionToolPolicyRequest {
  // Omit exclusions: supplying the field is a connector-only edit and 409s
  // while the session is still explicit. Omission fully adopts workspace defaults.
  return {
    mode: "workspace_default",
    expectedVersion: session.toolPolicyVersion,
  };
}

export function newSessionConnectorCustomizeState(input: {
  toolsProvided: boolean;
  tools: ReadonlyArray<{ id: string }>;
  excludedMcpServerIds?: readonly string[] | null | undefined;
}): { customizing: boolean; explicit: boolean } {
  const exclusions = input.excludedMcpServerIds ?? [];
  return {
    customizing: input.toolsProvided || exclusions.length > 0,
    explicit:
      input.toolsProvided && (input.tools.length > 0 || input.excludedMcpServerIds === undefined),
  };
}
