/**
 * The tools a guided setup can pick from: every connection this workspace
 * offers (connected or not), one per provider, with its real logo and
 * whether it is connected for the viewer. A ready-made agent's own
 * suggestions come first, with what it does with each.
 */
import { useEffect, useMemo, useState } from "react";
import type { AgentTemplate, SetupReadiness } from "@opengeni/contracts";

import { useAppContext } from "../../app-context";
import { connectionLogos } from "../../lib/connection-logos";
import { githubConnectedOf } from "../../lib/github-connect";
import type { CapabilityCatalogItem } from "../../types";
import { FIRST_PARTY_CAPABILITY_LOGOS } from "../capabilities/capability-logo-source";
import type { AgentSetupTool } from "./agent-setup-model";

const GITHUB = "github.com";

function domainOf(item: CapabilityCatalogItem): string | null {
  const domain = item.connectionRef?.providerDomain ?? item.providerDomain ?? null;
  return domain ? domain.trim().toLowerCase() : null;
}

/**
 * One tool per provider domain: an MCP connection from the catalog (the
 * connected one when there are several), GitHub through Opengeni's own
 * connection, and a template's suggestions the catalog doesn't list.
 */
export function agentSetupToolOptions(input: {
  catalog: readonly CapabilityCatalogItem[];
  assetUrl: (path: string | null) => string | null;
  githubConnected: boolean | null;
  template?: Pick<AgentTemplate, "setup"> | null | undefined;
  readiness?: SetupReadiness | null | undefined;
}): AgentSetupTool[] {
  const logos = connectionLogos(input.catalog, input.assetUrl);
  const byKey = new Map<string, AgentSetupTool>();
  for (const item of input.catalog) {
    if (item.kind !== "mcp" || item.stale) continue;
    const key = domainOf(item);
    if (!key || key === GITHUB) continue;
    const known = byKey.get(key);
    if (known?.connected) continue;
    byKey.set(key, {
      key,
      name: known && !item.enabled ? known.name : item.name,
      logo: logos.forItem(item, key) ?? known?.logo ?? null,
      why: null,
      connected: item.enabled,
    });
  }
  byKey.set(GITHUB, {
    key: GITHUB,
    name: "GitHub",
    logo: FIRST_PARTY_CAPABILITY_LOGOS["api:github-app"] ?? logos.forDomain(GITHUB),
    why: null,
    connected: input.githubConnected === true,
  });
  const suggested = input.template?.setup?.connections ?? [];
  for (const connection of suggested) {
    const key = connection.provider.trim().toLowerCase();
    const state = input.readiness?.connections.find((entry) => entry.provider === key);
    const known = byKey.get(key);
    byKey.set(key, {
      key,
      name: known?.name ?? connection.name,
      logo: known?.logo ?? logos.forDomain(key),
      why: connection.why || null,
      connected: state ? state.connected : (known?.connected ?? false),
    });
  }
  // Its own suggestions first, in its order; then the rest by name.
  const first = suggested.map((connection) => connection.provider.trim().toLowerCase());
  return [...byKey.values()].sort((a, b) => {
    const ai = first.indexOf(a.key);
    const bi = first.indexOf(b.key);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    return a.name.localeCompare(b.name);
  });
}

/** The tools for a setup, once the catalog (and a template's readiness) is read; null until then. */
export function useAgentSetupTools(
  workspaceId: string,
  template: AgentTemplate | null,
): AgentSetupTool[] | null {
  const context = useAppContext();
  const { client } = context;
  const templateKey = template?.key ?? null;
  // Its readiness says what's connected for this person, GitHub included.
  const [readiness, setReadiness] = useState<{
    key: string;
    value: SetupReadiness | null;
  } | null>(null);
  useEffect(() => {
    if (!templateKey) return;
    let live = true;
    client.getAgentTemplateReadiness(workspaceId, templateKey).then(
      (value) => live && setReadiness({ key: templateKey, value }),
      () => live && setReadiness({ key: templateKey, value: null }),
    );
    return () => {
      live = false;
    };
  }, [client, templateKey, workspaceId]);
  const readinessRead = !templateKey || readiness?.key === templateKey;
  const catalog = context.workspaceCapabilityCatalog;
  const githubConnected = githubConnectedOf(context.githubStatus?.status);
  return useMemo(() => {
    if (!context.workspaceMcpCatalogReady || !readinessRead) return null;
    return agentSetupToolOptions({
      catalog,
      assetUrl: (path) => client.catalogAssetUrl(path),
      githubConnected,
      template,
      readiness: readiness?.key === templateKey ? readiness.value : null,
    });
  }, [
    catalog,
    client,
    context.workspaceMcpCatalogReady,
    githubConnected,
    readiness,
    readinessRead,
    template,
    templateKey,
  ]);
}
