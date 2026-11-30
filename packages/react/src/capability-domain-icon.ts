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

/**
 * Hosts shared by many unrelated tenants: the domain's own icon is the host's
 * brand, not the service's, so only the tenant's full host is used there.
 */
const SHARED_HOST_SUFFIXES = [
  "amazonaws.com",
  "appspot.com",
  "azurecontainerapps.io",
  "azurewebsites.net",
  "cloudfront.net",
  "deno.dev",
  "firebaseapp.com",
  "fly.dev",
  "github.io",
  "glitch.me",
  "herokuapp.com",
  "modal.run",
  "netlify.app",
  "ngrok-free.app",
  "ngrok.app",
  "ngrok.io",
  "onrender.com",
  "pages.dev",
  "railway.app",
  "replit.app",
  "run.app",
  "supabase.co",
  "trycloudflare.com",
  "vercel.app",
  "web.app",
  "workers.dev",
] as const;

/** Second-level labels of country registries ("co.uk", "com.au"). */
const COUNTRY_SECOND_LEVELS = new Set([
  "ac",
  "co",
  "com",
  "edu",
  "gov",
  "ltd",
  "mil",
  "net",
  "ne",
  "or",
  "org",
  "plc",
]);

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
  const shared = SHARED_HOST_SUFFIXES.find(
    (suffix) => name === suffix || name.endsWith(`.${suffix}`),
  );
  if (shared) return name === shared ? null : name;
  const keep =
    labels.length >= 3 && top.length === 2 && COUNTRY_SECOND_LEVELS.has(labels.at(-2)!) ? 3 : 2;
  const site = labels.slice(-keep).join(".");
  return RESERVED_EXAMPLE_DOMAINS.has(site) ? null : site;
}

/**
 * The service's site icon for a catalog row, by its provider domain or else
 * the host of its server address. Null when no public site is known.
 */
export function capabilityDomainIcon(item: {
  providerDomain?: string | null | undefined;
  mcpUrl?: string | null | undefined;
  endpointUrl?: string | null | undefined;
}): string | null {
  const host = hostOf(item.providerDomain) ?? hostOf(item.mcpUrl) ?? hostOf(item.endpointUrl);
  const site = host ? serviceIconSite(host) : null;
  return site ? `https://${site}/favicon.ico` : null;
}
