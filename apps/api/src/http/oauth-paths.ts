export const ACCESS_PREFIX = "ogmcp_at_";

export const WORKSPACE_MCP_PATH = /^\/v1\/workspaces\/([0-9a-f-]{36})\/mcp(?:\/(docs|files))?$/u;

/** One organization MCP server for everyone; the sign-in chooses the organization. */
export const ORGANIZATION_MCP_PATH = "/v1/mcp";

export function mcpOAuthBearerToken(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  const token = authorization?.match(/^Bearer +(\S+)$/iu)?.[1];
  if (!token) return null;
  return token.startsWith(ACCESS_PREFIX) ? token : null;
}

export function isMcpOAuthResourcePath(pathname: string): boolean {
  return WORKSPACE_MCP_PATH.test(pathname) || pathname === ORGANIZATION_MCP_PATH;
}

export function isMcpOAuthPublicProtocolPath(pathname: string): boolean {
  return (
    pathname === "/.well-known/oauth-authorization-server" ||
    pathname.startsWith("/.well-known/oauth-authorization-server/") ||
    pathname.startsWith("/.well-known/oauth-protected-resource/") ||
    pathname === "/oauth/register" ||
    pathname === "/oauth/authorize" ||
    pathname === "/oauth/token"
  );
}

export const ORGANIZATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The organization's issuer paths, all public: they describe a public key. */
export function isOrganizationIdentityIssuerPublicPath(pathname: string): boolean {
  const match =
    pathname.match(
      /^\/v1\/organizations\/([^/]+)\/identity\/(?:\.well-known\/(?:openid-configuration|oauth-authorization-server)|jwks\.json)$/u,
    ) ??
    pathname.match(
      /^\/\.well-known\/oauth-authorization-server\/v1\/organizations\/([^/]+)\/identity$/u,
    );
  return !!match && ORGANIZATION_ID.test(match[1]!.toLowerCase());
}
