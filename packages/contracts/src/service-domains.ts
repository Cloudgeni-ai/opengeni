/**
 * Which public site owns a host name. Shared by the integration catalog
 * (vendor words, duplicate detection) and the product UI (a service's site
 * icon), so both read shared hosting and registrable domains the same way.
 */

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
