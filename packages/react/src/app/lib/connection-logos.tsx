import { isReviewedCatalogSource } from "@opengeni/contracts/personal-integration-setup";
import type { CapabilityCatalogItem } from "../types";
import { capabilityOwnLogoSource } from "../components/capabilities/capability-logo-source";
import { capabilitySiteIcon } from "../../capability-logo-fallback";
import { bundledServiceLogoForDomain } from "../../connection-service-presentation";
import {
  connectorDomainIndex,
  normalizeConnectorDomain,
} from "../../timeline/connector-logo-index";

/** The catalog fields a connection's logo is found by. */
export type ConnectionLogoEntry = Pick<CapabilityCatalogItem, "id" | "logoAssetPath"> &
  Partial<
    Pick<
      CapabilityCatalogItem,
      | "source"
      | "metadata"
      | "mcpUrl"
      | "endpointUrl"
      | "providerDomain"
      | "connectionRef"
      | "runtime"
    >
  >;

/**
 * One way to find a connection's logo, for every place that shows one (the
 * Connectors picker, a chat's own connections, tool steps, sign-in cards,
 * agents' Can use, automation sources): its catalog entry's own logo, else a
 * logo filed under its provider's domain, else the service's site icon. Null
 * only when there is none, so callers fall back to a monogram.
 */
export type ConnectionLogos<T extends ConnectionLogoEntry = CapabilityCatalogItem> = {
  /** A catalog entry's logo; `domain` is its connection's provider domain, a further way to find one. */
  forItem(item: T | undefined, domain?: string | null): string | null;
  /**
   * The logo of the connector a server id names (its entry's
   * `runtime.mcpServerId`, or the capability id), found further by `domain`
   * (default: the entry's own provider domain); else by `domain` alone.
   */
  forServer(serverId: string | null | undefined, domain?: string | null): string | null;
  /** By a connection's or server's domain alone, as tool steps and sign-in cards name it. */
  forDomain(domain: string | null | undefined): string | null;
};

function lookup<V>(index: ReadonlyMap<string, V>, domain: string): V | undefined {
  return index.get(normalizeConnectorDomain(domain));
}

export function connectionLogos<T extends ConnectionLogoEntry = CapabilityCatalogItem>(
  items: readonly T[],
  assetUrl: (path: string | null) => string | null,
): ConnectionLogos<T> {
  const own = (item: T) => capabilityOwnLogoSource(item, assetUrl);
  // Built on first use: most surfaces resolve by entry and never need them.
  let filedLogos: ReadonlyMap<string, string> | null = null;
  let entriesByDomain: ReadonlyMap<string, T> | null = null;
  let entriesByServer: ReadonlyMap<string, T> | null = null;
  const filed = (domain: string): string | null => {
    // Only a reviewed entry's own logo speaks for the domains it is known by;
    // a server someone added by hand keeps its logo to itself, so it can't
    // dress up another service's steps. Stored assets come from the catalog.
    filedLogos ??= connectorDomainIndex(items, (item) =>
      isReviewedCatalogSource(item.source) ? own(item) : assetUrl(item.logoAssetPath),
    );
    return lookup(filedLogos, domain) ?? bundledServiceLogoForDomain(domain);
  };
  const forItem = (item: T | undefined, domain?: string | null) =>
    (item ? own(item) : null) ??
    (domain ? filed(domain) : null) ??
    // Last, the service's own site icon.
    (item ? capabilitySiteIcon(item) : null);
  const forDomain = (domain: string | null | undefined): string | null => {
    if (!domain) return null;
    const logo = filed(domain);
    if (logo) return logo;
    entriesByDomain ??= connectorDomainIndex(items, (item) => item);
    const item = lookup(entriesByDomain, domain);
    return item ? capabilitySiteIcon(item) : null;
  };
  return {
    forItem,
    forDomain,
    forServer(serverId, domain) {
      if (serverId) {
        if (!entriesByServer) {
          const byServer = new Map<string, T>();
          for (const item of items) {
            const id = item.runtime?.mcpServerId;
            if (id && !byServer.has(id)) byServer.set(id, item);
          }
          for (const item of items) if (!byServer.has(item.id)) byServer.set(item.id, item);
          entriesByServer = byServer;
        }
        const item = entriesByServer.get(serverId);
        if (item)
          return forItem(
            item,
            domain ?? item.connectionRef?.providerDomain ?? item.providerDomain ?? null,
          );
      }
      return forDomain(domain);
    },
  };
}
