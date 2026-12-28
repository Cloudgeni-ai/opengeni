import { isIP } from "node:net";

export type TrustedProxyCidr = {
  address: string;
  prefix: number;
  family: "ipv4" | "ipv6";
};

/**
 * Parse `OPENGENI_API_TRUSTED_PROXY_CIDRS`: comma-separated IPv4/IPv6 CIDRs or
 * single addresses. Throws on any malformed entry so a typo can never widen or
 * silently disable the trusted proxy set.
 */
export function trustedProxyCidrEntries(raw: string): TrustedProxyCidr[] {
  const entries: TrustedProxyCidr[] = [];
  for (const entry of raw.split(",")) {
    const value = entry.trim();
    if (!value) continue;
    const slash = value.indexOf("/");
    const address = slash < 0 ? value : value.slice(0, slash);
    const version = isIP(address);
    const family = version === 4 ? "ipv4" : version === 6 ? "ipv6" : null;
    const maxPrefix = family === "ipv4" ? 32 : 128;
    const prefixText = slash < 0 ? String(maxPrefix) : value.slice(slash + 1);
    const prefix = /^\d{1,3}$/u.test(prefixText) ? Number(prefixText) : Number.NaN;
    if (!family || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
      throw new Error(
        `OPENGENI_API_TRUSTED_PROXY_CIDRS entry "${value.slice(0, 64)}" is not an IP address or CIDR range`,
      );
    }
    entries.push({ address, prefix, family });
  }
  return entries;
}

/**
 * Parse `OPENGENI_LOCAL_ALLOWED_ORIGINS`: comma-separated exact browser origins
 * (`http(s)://host[:port]`, no path, query, credentials, or wildcard). Throws on
 * any malformed entry so a typo can never widen or silently disable the local
 * browser boundary.
 */
export function localAllowedOriginEntries(raw: string | undefined): string[] {
  return exactOriginEntries(raw, "OPENGENI_LOCAL_ALLOWED_ORIGINS", "http://127.0.0.1:5173");
}

/** Exact viewer origins, separate from the API's browser/CORS policy. */
export function interactionViewerOriginEntries(raw: string | undefined): string[] {
  return exactOriginEntries(raw, "OPENGENI_INTERACTION_VIEWER_ORIGINS", "https://app.example.com");
}

/**
 * Parse `OPENGENI_LANDING_ORIGINS`: comma-separated exact marketing-site origins
 * allowed to read `GET /v1/auth/display-identity` with cookies. Same strict
 * exact-origin rules as {@link localAllowedOriginEntries}.
 */
export function landingOriginEntries(raw: string | undefined): string[] {
  return exactOriginEntries(raw, "OPENGENI_LANDING_ORIGINS", "https://www.example.com");
}

function exactOriginEntries(raw: string | undefined, variable: string, example: string): string[] {
  const origins: string[] = [];
  for (const entry of (raw ?? "").split(",")) {
    const value = entry.trim();
    if (!value) continue;
    let url: URL | null = null;
    try {
      url = new URL(value);
    } catch {
      url = null;
    }
    if (
      !url ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      url.hostname.includes("*") ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      value.endsWith("?") ||
      value.endsWith("#")
    ) {
      throw new Error(
        `${variable} entry "${value.slice(0, 64)}" is not an exact http(s) origin such as ${example}`,
      );
    }
    origins.push(url.origin);
  }
  return origins;
}

const LOCAL_SANDBOX_API_ROUTES: readonly RegExp[] = [
  // Codemode calls, journal reads, catalog, and the Site/SDK proxy.
  /^\/v1\/workspaces\/[^/]+\/codemode(?:\/|$)/u,
  // First-party MCP, including its /docs and /files servers.
  /^\/v1\/workspaces\/[^/]+\/mcp(?:\/|$)/u,
  // The personal GitHub HTTPS smart-Git broker.
  /^\/v1\/git\/personal\/[A-Za-z0-9_-]{43}\/(?:info\/refs|git-upload-pack|git-receive-pack)$/u,
  // The personal GitHub gateway `gh` uses as the person.
  /^\/v1\/github\/personal\/gateway\/(?:api|uploads|git)(?:\/|$)/u,
];

/**
 * Local development only: whether a normalized API path is one a sandbox calls
 * (Codemode, first-party MCP, the personal Git broker and GitHub gateway). The Linux Docker
 * sandbox route relays only these, and the local API serves only these on the
 * addresses that only sandboxes use (see `apps/api/src/http/local-browser-boundary.ts`).
 */
export function localSandboxApiRouteAllowed(pathname: string): boolean {
  return LOCAL_SANDBOX_API_ROUTES.some((route) => route.test(pathname));
}
