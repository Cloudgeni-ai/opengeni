/*
 * Which logo belongs to a connector domain. Tool steps and sign-in cards name
 * their connector by the domain of the connection or MCP server they used
 * (Linear's is mcp.linear.app), while the catalog files the logo under the
 * provider's own domain (linear.app). Indexing every domain a catalog entry is
 * known by lets any of them find the logo. Framework-neutral, so web, native
 * and embedded surfaces resolve logos the same way.
 */

import { sharedServerHost } from "../capability-logo-fallback";

/** The catalog fields that name a connector's domains and logo. */
export type ConnectorLogoSource = {
  providerDomain?: string | null | undefined;
  mcpUrl?: string | null | undefined;
  /** A workspace's own MCP server keeps its address here instead of `mcpUrl`. */
  endpointUrl?: string | null | undefined;
  connectionRef?: { providerDomain?: string | null | undefined } | null | undefined;
  logoAssetPath?: string | null | undefined;
};

/** "WWW.Linear.app " → "linear.app". */
export function normalizeConnectorDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
}

function urlHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/**
 * Every domain each catalog entry is known by, mapped to a value derived from
 * the entry (entries without one are skipped). The provider's own domain is
 * claimed first across the whole catalog, so another entry's server host
 * never takes over a provider's value.
 */
export function connectorDomainIndex<T extends ConnectorLogoSource, V>(
  catalog: readonly T[],
  valueOf: (item: T) => V | null | undefined,
): ReadonlyMap<string, V> {
  const values = new Map<string, V>();
  const entries = catalog.flatMap((item) => {
    const value = valueOf(item);
    return value == null ? [] : [{ item, value }];
  });
  const claim = (domain: string | null | undefined, value: V) => {
    if (!domain) return;
    const key = normalizeConnectorDomain(domain);
    if (key && !values.has(key)) values.set(key, value);
  };
  // A host many services share (an MCP gateway) names none of them.
  const server = (url: string | null | undefined) => {
    const host = urlHost(url);
    return host && !sharedServerHost(host) ? host : null;
  };
  for (const { item, value } of entries) claim(item.providerDomain, value);
  for (const { item, value } of entries) {
    claim(item.connectionRef?.providerDomain, value);
    claim(server(item.mcpUrl), value);
  }
  for (const { item, value } of entries) claim(server(item.endpointUrl), value);
  return values;
}

/**
 * Every domain each catalog entry is known by, mapped to its stored logo
 * asset's URL (see `connectorDomainIndex`).
 */
export function connectorLogoIndex(
  catalog: readonly ConnectorLogoSource[],
  logoUrl: (logoAssetPath: string | null | undefined) => string | null | undefined,
): ReadonlyMap<string, string> {
  return connectorDomainIndex(catalog, (item) => logoUrl(item.logoAssetPath) || null);
}

/** The logo for a connector domain from an index built by `connectorLogoIndex`. */
export function connectorLogo(
  index: ReadonlyMap<string, string>,
  domain: string | null | undefined,
): string | null {
  return domain ? (index.get(normalizeConnectorDomain(domain)) ?? null) : null;
}
