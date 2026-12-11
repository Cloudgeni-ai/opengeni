/*
 * Hosts that many unrelated services share, told apart only by path: an MCP
 * gateway, a path-tenant platform, a bare shared-hosting domain. Such a host
 * never names one service, its logo or its site icon. Framework-neutral and
 * dependency-light so the timeline model and native app can use it.
 */

import { registrableHostDomain, sharedHostingDomain } from "@opengeni/contracts/service-domains";

/**
 * Gateways that serve many vendors' MCP servers under one host, told apart
 * only by path: their icon is the gateway's, never the vendor's.
 */
export const MCP_GATEWAY_DOMAINS: ReadonlySet<string> = new Set([
  "composio.dev",
  "pipedream.net",
  "smithery.ai",
]);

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

export function pathTenantHost(name: string): boolean {
  return PATH_TENANT_HOSTS.has(name) || /^s3[.-][a-z0-9-]+\.amazonaws\.com$/u.test(name);
}

/** Whether a server host is shared by many unrelated services (see above). */
export function sharedServerHost(host: string): boolean {
  const name = host.trim().toLowerCase().replace(/\.$/u, "");
  if (pathTenantHost(name)) return true;
  const shared = sharedHostingDomain(name);
  if (shared) return name === shared;
  const site = registrableHostDomain(name);
  return site !== null && MCP_GATEWAY_DOMAINS.has(site);
}
