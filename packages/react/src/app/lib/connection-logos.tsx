import { isReviewedCatalogSource } from "@opengeni/contracts/personal-integration-setup";
import type { CapabilityCatalogItem } from "../types";
import { capabilityOwnLogoSource } from "../components/capabilities/capability-logo-source";
import { capabilitySiteIcon } from "../../capability-logo-fallback";
import { sharedServerHost } from "../../shared-server-host";
import { bundledServiceLogoForDomain } from "../../connection-service-presentation";
import {
  connectorDomainIndex,
  normalizeConnectorDomain,
  type ConnectorLogoSource,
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

/**
 * Whether a row's own logo may stand for its provider's domain: built in,
 * configured by the operator, or a registry row we curated. An uncurated
 * registry row's logo is an image on someone else's site, and a hand-added
 * server's is whatever its author set.
 */
function speaksForDomain(item: ConnectionLogoEntry): boolean {
  if (item.source === "built_in" || item.source === "configured") return true;
  if (item.source !== "registry") return false;
  const curation = item.metadata?.curation;
  return (
    typeof curation === "object" &&
    curation !== null &&
    (curation as { curated?: unknown }).curated === true
  );
}

/**
 * The domains a row is filed under. A hand-added server is known only by its
 * own address: the provider domain it claims can't make it another service.
 */
type Filed<T> = ConnectorLogoSource & { entry: T };
function filedUnder<T extends ConnectionLogoEntry>(item: T): Filed<T> {
  return isReviewedCatalogSource(item.source)
    ? { ...item, entry: item }
    : {
        mcpUrl: item.mcpUrl,
        endpointUrl: item.endpointUrl,
        logoAssetPath: item.logoAssetPath,
        entry: item,
      };
}

export function connectionLogos<T extends ConnectionLogoEntry = CapabilityCatalogItem>(
  items: readonly T[],
  assetUrl: (path: string | null) => string | null,
): ConnectionLogos<T> {
  const own = (item: T) => capabilityOwnLogoSource(item, assetUrl);
  // Built on first use: most surfaces resolve by entry and never need them.
  let filedItems: readonly Filed<T>[] | null = null;
  let filedLogos: ReadonlyMap<string, string> | null = null;
  let entriesByDomain: ReadonlyMap<string, T> | null = null;
  let entriesByServer: ReadonlyMap<string, T> | null = null;
  const filedRows = () => (filedItems ??= items.map(filedUnder));
  const filed = (domain: string): string | null => {
    // Only a curated or operator row's own logo speaks for its domains; any
    // other row offers only the logo asset the catalog stored for it.
    filedLogos ??= connectorDomainIndex(filedRows(), ({ entry }) =>
      speaksForDomain(entry) ? own(entry) : assetUrl(entry.logoAssetPath),
    );
    return lookup(filedLogos, domain) ?? bundledServiceLogoForDomain(domain);
  };
  const firstFiled = (domains: readonly (string | null | undefined)[]) => {
    for (const domain of domains) {
      const logo = domain ? filed(domain) : null;
      if (logo) return logo;
    }
    return null;
  };
  const resolveItem = (item: T, domains: readonly (string | null | undefined)[]) =>
    own(item) ??
    firstFiled(domains) ??
    // Last, the service's own site icon.
    capabilitySiteIcon(item);
  // A hand-added server is found by its own address only, never by a domain
  // it names, so it can't borrow another service's logo.
  const domainsOf = (item: T, domains: readonly (string | null | undefined)[]) =>
    isReviewedCatalogSource(item.source)
      ? domains
      : [urlHost(item.mcpUrl), urlHost(item.endpointUrl)].filter(
          (host) => host !== null && !sharedServerHost(host),
        );
  const forItem = (item: T | undefined, domain?: string | null) =>
    item ? resolveItem(item, domainsOf(item, [domain])) : domain ? filed(domain) : null;
  const forDomain = (domain: string | null | undefined): string | null => {
    if (!domain) return null;
    const logo = filed(domain);
    if (logo) return logo;
    // A site icon only for a domain that is a service's own site, never a
    // shared gateway host where one vendor's icon would label every server.
    if (!capabilitySiteIcon({ id: "", mcpUrl: `https://${normalizeConnectorDomain(domain)}/` }))
      return null;
    entriesByDomain ??= connectorDomainIndex(filedRows(), ({ entry }) => entry);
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
          return resolveItem(
            item,
            domainsOf(item, [domain, item.connectionRef?.providerDomain, item.providerDomain]),
          );
      }
      return forDomain(domain);
    },
  };
}

function urlHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}
