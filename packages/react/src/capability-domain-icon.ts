/*
 * The site icon of the service behind a connection, for rows the catalog has
 * no logo for: a server someone added by hand (ElevenLabs' hosted MCP), or a
 * registry row whose upstream logo was a generated letter. The icon is the
 * service's own `/favicon.ico` on its registrable domain (api.elevenlabs.io →
 * elevenlabs.io). Pages that configure content hosting load it through the
 * image proxy, which fetches only public HTTPS addresses and serves only
 * sniffed, inert image bytes; a missing or broken icon falls back to the
 * monogram. Framework-neutral so every surface derives it the same way.
 */

import { isReviewedCatalogSource } from "@opengeni/contracts/personal-integration-setup";
import { registrableHostDomain, sharedHostingDomain } from "@opengeni/contracts/service-domains";

/** Names that never belong to a public service (RFC 2606, RFC 6761, private use). */
const NON_PUBLIC_TOP_LEVELS = new Set([
  "arpa",
  "corp",
  "example",
  "home",
  "internal",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localdomain",
  "localhost",
  "test",
]);
const RESERVED_EXAMPLE_DOMAINS = new Set(["example.com", "example.net", "example.org"]);

/**
 * Second-level labels under country codes ("co.il", "com.ar"): a domain that
 * ends there is a registry, never the service, so the service is one label up.
 */
const COUNTRY_SECOND_LEVELS = new Set([
  "ac",
  "co",
  "com",
  "edu",
  "go",
  "gov",
  "ne",
  "net",
  "or",
  "org",
]);

/**
 * Gateways that serve many vendors' MCP servers under one host, told apart
 * only by path: their icon is the gateway's, never the vendor's.
 */
const MCP_GATEWAY_DOMAINS = new Set(["composio.dev", "pipedream.net", "smithery.ai"]);

/**
 * Platform hosts that serve many people's content or scripts under one name,
 * told apart only by path (Apps Script, object storage, raw files): their
 * icon is the platform's, never the tenant's.
 */
const PATH_TENANT_HOSTS = new Set([
  "gist.githubusercontent.com",
  "raw.githubusercontent.com",
  "s3.amazonaws.com",
  "script.google.com",
  "script.googleusercontent.com",
  "storage.googleapis.com",
]);

function pathTenantHost(name: string): boolean {
  return PATH_TENANT_HOSTS.has(name) || /^s3[.-][a-z0-9-]+\.amazonaws\.com$/u.test(name);
}

const HOST_NAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

function hostOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    return url.protocol === "https:" || url.protocol === "http:" ? url.hostname : null;
  } catch {
    return null;
  }
}

/**
 * Whether a server host is shared by many unrelated services, told apart only
 * by path (an MCP gateway, a path-tenant platform, a bare shared-hosting
 * domain), so the host alone never names one service or its logo.
 */
export function sharedServerHost(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/\.$/u, "");
  if (pathTenantHost(name)) return true;
  const shared = sharedHostingDomain(name);
  if (shared) return name === shared;
  const site = registrableHostDomain(name);
  return site !== null && MCP_GATEWAY_DOMAINS.has(site);
}

/**
 * The public site that owns a host: its registrable domain, or the full host
 * on shared hosting. Null for IP addresses, single labels and private or
 * reserved names, which never get a remote icon.
 */
export function serviceIconSite(host: string): string | null {
  const name = host.trim().toLowerCase().replace(/\.$/u, "");
  if (!HOST_NAME.test(name)) return null;
  const labels = name.split(".");
  const top = labels.at(-1)!;
  if (/^\d+$/u.test(top) || NON_PUBLIC_TOP_LEVELS.has(top)) return null;
  if (pathTenantHost(name)) return null;
  const shared = sharedHostingDomain(name);
  if (shared) return name === shared ? null : name;
  let site = registrableHostDomain(name);
  if (!site) return null;
  const [first, second] = site.split(".");
  if (second?.length === 2 && COUNTRY_SECOND_LEVELS.has(first!)) {
    if (labels.length < 3) return null;
    site = labels.slice(-3).join(".");
  }
  if (MCP_GATEWAY_DOMAINS.has(site)) return null;
  return RESERVED_EXAMPLE_DOMAINS.has(site) ? null : site;
}

/**
 * The service's site icon for a catalog row: the first of its addresses that
 * names a public site. A reviewed row is known by its provider domain first;
 * any other row only by its server's real address, so a hand-added server
 * can't borrow another brand's icon through the domain it claims. Null when
 * no public site is known.
 */
export function capabilityDomainIcon(item: {
  source?: string | null | undefined;
  providerDomain?: string | null | undefined;
  mcpUrl?: string | null | undefined;
  endpointUrl?: string | null | undefined;
}): string | null {
  const server = [item.mcpUrl, item.endpointUrl];
  const candidates = isReviewedCatalogSource(item.source)
    ? [item.providerDomain, ...server]
    : server;
  for (const value of candidates) {
    const host = hostOf(value);
    const site = host ? serviceIconSite(host) : null;
    if (site) return `https://${site}/favicon.ico`;
  }
  return null;
}
