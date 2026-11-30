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
  const shared = sharedHostingDomain(name);
  if (shared) return name === shared ? null : name;
  const site = registrableHostDomain(name);
  if (!site) return null;
  return RESERVED_EXAMPLE_DOMAINS.has(site) ? null : site;
}

/**
 * The service's site icon for a catalog row: the first of its addresses that
 * names a public site. A reviewed row (registry or built in) is known by its
 * provider domain first; any other row by its server's real address, so a
 * hand-added server can't borrow another brand's icon through the domain it
 * claims. Null when no public site is known.
 */
export function capabilityDomainIcon(item: {
  source?: string | null | undefined;
  providerDomain?: string | null | undefined;
  mcpUrl?: string | null | undefined;
  endpointUrl?: string | null | undefined;
}): string | null {
  const reviewed =
    item.source === undefined || item.source === "registry" || item.source === "built_in";
  const server = [item.mcpUrl, item.endpointUrl].filter(Boolean);
  const candidates = reviewed
    ? [item.providerDomain, ...server]
    : server.length > 0
      ? server
      : [item.providerDomain];
  for (const value of candidates) {
    const host = hostOf(value);
    const site = host ? serviceIconSite(host) : null;
    if (site) return `https://${site}/favicon.ico`;
  }
  return null;
}
