/**
 * Which public site owns a host name. Shared by the integration catalog
 * (vendor words, duplicate detection) and the product UI (a service's site
 * icon), so both read shared hosting and registrable domains the same way.
 */

import {
  NANGO_CONNECT_PATH,
  nangoToolsIntegrationKeyFromMcpUrl,
  nativeNangoIntegrationForMcpUrl,
} from "./nango";

// Common two-label public suffixes. Without a full public-suffix list this
// keeps hosts such as api.example.co.uk on example.co.uk rather than co.uk.
const TWO_LABEL_PUBLIC_SUFFIXES = new Set([
  "ac.uk",
  "co.uk",
  "gov.uk",
  "org.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.nz",
  "co.jp",
  "co.kr",
  "co.in",
  "co.za",
  "com.br",
  "com.cn",
  "com.mx",
  "com.sg",
  "com.tr",
]);

/** The registrable domain of a host name (api.example.co.uk -> example.co.uk), or null. */
export function registrableHostDomain(hostname: string): string | null {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.includes(":") || /^\d+(\.\d+){3}$/.test(host)) return null;
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".") || null;
  const lastTwo = labels.slice(-2).join(".");
  return TWO_LABEL_PUBLIC_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

/**
 * Domains that host many unrelated tenants' servers. Their word ("vercel",
 * "googleapis") says nothing about which vendor it is, and their icon is the
 * host's brand, not the tenant's.
 */
export const SHARED_HOSTING_DOMAINS: ReadonlySet<string> = new Set([
  "amazonaws.com",
  "app.github.dev",
  "appspot.com",
  "awsapprunner.com",
  "azure-api.net",
  "azurecontainerapps.io",
  "azurewebsites.net",
  "cloudapp.azure.com",
  "cloudfront.net",
  "cloudfunctions.net",
  "core.windows.net",
  "deno.dev",
  "devtunnels.ms",
  "firebaseapp.com",
  "fly.dev",
  "github.io",
  "githubusercontent.com",
  "glitch.me",
  "googleapis.com",
  "hf.space",
  "herokuapp.com",
  "modal.run",
  "netlify.app",
  "ngrok-free.app",
  "ngrok-free.dev",
  "ngrok.app",
  "ngrok.io",
  "on.aws",
  "onrender.com",
  "pages.dev",
  "railway.app",
  "replit.app",
  "run.app",
  "supabase.co",
  "trafficmanager.net",
  "trycloudflare.com",
  "vercel.app",
  "web.app",
  "workers.dev",
]);

/** The shared hosting domain a host sits on (itself or a subdomain of it), or null. */
export function sharedHostingDomain(hostname: string): string | null {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  for (const domain of SHARED_HOSTING_DOMAINS) {
    if (host === domain || host.endsWith(`.${domain}`)) return domain;
  }
  return null;
}

/** The site a host belongs to, for telling two hosts' owners apart. */
function hostOwner(host: string): string {
  if (sharedHostingDomain(host)) return host;
  // Country suffixes such as com.ar hold unrelated sites, like co.uk does.
  const countrySite =
    /[^.]+\.(?:(?:ac|co|com|edu|gov|net|org)\.[a-z]{2}|(?:go|ne|or)\.(?:jp|kr)|me\.uk)$/.exec(host);
  return countrySite?.[0] ?? registrableHostDomain(host) ?? host;
}

/**
 * The host a server's sign-in page is on, when that is another site than the
 * server's own; null when both belong together or an address can't be read.
 * Many services sign in on a separate site, so this is something to show, not
 * a reason to refuse.
 */
export function otherSignInHost(serverUrl: string, signInUrl: string): string | null {
  let server: string;
  let signIn: string;
  let signInPath: string;
  try {
    server = new URL(serverUrl).hostname.replace(/\.$/, "");
    const address = new URL(signInUrl);
    signIn = address.hostname.replace(/\.$/, "");
    signInPath = address.pathname;
  } catch {
    return null;
  }
  if (!server || !signIn || hostOwner(server) === hostOwner(signIn)) return null;
  // Google's own APIs sign in at its account page.
  if (signIn === "accounts.google.com" && server.endsWith(".googleapis.com")) return null;
  // A connector served through Nango starts at Opengeni's own address. Only
  // these fixed servers can be, so no other server can use the path to go unnamed.
  if (
    signInPath.endsWith(NANGO_CONNECT_PATH) &&
    (nativeNangoIntegrationForMcpUrl(serverUrl) || nangoToolsIntegrationKeyFromMcpUrl(serverUrl))
  )
    return null;
  return signIn;
}
