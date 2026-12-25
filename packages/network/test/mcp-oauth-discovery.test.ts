import { describe, expect, test } from "bun:test";
import {
  authorizationServerMetadataCandidates,
  bearerTokenRefused,
  McpOAuthDiscoveryError,
  parseMcpOAuthChallenge,
  protectedResourceMetadataCandidates,
  resolveMcpOAuthDiscovery,
  type McpOAuthMetadataFetchResult,
} from "../src/mcp-oauth-discovery";

const resourceUrl = "https://mcp.example.test/v1/mcp";

function metadataFetcher(
  documents: Record<string, Record<string, unknown> | 404>,
): (input: { url: string }) => Promise<McpOAuthMetadataFetchResult> {
  return async ({ url }) => {
    const document = documents[url] ?? 404;
    return document === 404
      ? { status: "absent", url, httpStatus: 404 }
      : { status: "present", url, document };
  };
}

function validateEndpoint(rawUrl: string): string {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:") throw new Error("OAuth endpoint must use https");
  return url.toString();
}

function canonicalizeResource(rawResource: string): string {
  const url = new URL(rawResource);
  url.hash = "";
  return url.toString();
}

const modernPrmUrl = "https://mcp.example.test/.well-known/oauth-protected-resource/v1/mcp";
const modernAsMetadataUrl =
  "https://auth.example.test/.well-known/oauth-authorization-server/tenant";
const modernAs = {
  issuer: "https://auth.example.test/tenant",
  authorization_endpoint: "https://auth.example.test/authorize",
  token_endpoint: "https://auth.example.test/token",
  registration_endpoint: "https://auth.example.test/register",
  code_challenge_methods_supported: ["S256"],
};

describe("MCP OAuth discovery", () => {
  test("tries standard authorization-server discovery paths in protocol order", () => {
    expect(authorizationServerMetadataCandidates("https://auth.example.test/tenant")).toEqual([
      "https://auth.example.test/.well-known/oauth-authorization-server/tenant",
      "https://auth.example.test/.well-known/openid-configuration/tenant",
      "https://auth.example.test/tenant/.well-known/openid-configuration",
    ]);
    expect(authorizationServerMetadataCandidates("https://auth.example.test")).toEqual([
      "https://auth.example.test/.well-known/oauth-authorization-server",
      "https://auth.example.test/.well-known/openid-configuration",
    ]);
  });

  test("reaches OpenID metadata without probing protected guessed OAuth suffixes", async () => {
    const requested: string[] = [];
    const openidUrl = "https://auth.example.test/.well-known/openid-configuration/tenant";
    await resolveMcpOAuthDiscovery({
      resourceUrl,
      challenge: { scheme: "bearer", scope: [] },
      validateEndpoint,
      canonicalizeResource,
      fetchMetadata: async ({ url }) => {
        requested.push(url);
        if (url === modernPrmUrl) {
          return {
            status: "present",
            url,
            document: {
              resource: resourceUrl,
              authorization_servers: [modernAs.issuer],
            },
          };
        }
        if (url === modernAsMetadataUrl) return { status: "absent", url, httpStatus: 404 };
        if (url === openidUrl) return { status: "present", url, document: modernAs };
        throw new Error("HTTP 401 at non-metadata route");
      },
    });
    expect(requested).toEqual([modernPrmUrl, modernAsMetadataUrl, openidUrl]);
  });

  test("falls back to appended OpenID metadata only after standard predecessors are absent", async () => {
    const requested: string[] = [];
    const inserted = "https://auth.example.test/.well-known/openid-configuration/tenant";
    const appended = "https://auth.example.test/tenant/.well-known/openid-configuration";
    await resolveMcpOAuthDiscovery({
      resourceUrl,
      challenge: { scheme: "bearer", scope: [] },
      validateEndpoint,
      canonicalizeResource,
      fetchMetadata: async ({ url }) => {
        requested.push(url);
        if (url === modernPrmUrl)
          return {
            status: "present",
            url,
            document: {
              resource: resourceUrl,
              authorization_servers: [modernAs.issuer],
            },
          };
        if (url === appended) return { status: "present", url, document: modernAs };
        return { status: "absent", url, httpStatus: 404 };
      },
    });
    expect(requested).toEqual([modernPrmUrl, modernAsMetadataUrl, inserted, appended]);
  });

  test("does not skip a failed standard authorization-server metadata endpoint", async () => {
    const requested: string[] = [];
    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: { scheme: "bearer", scope: [] },
        validateEndpoint,
        canonicalizeResource,
        fetchMetadata: async ({ url }) => {
          requested.push(url);
          if (url === modernPrmUrl)
            return {
              status: "present",
              url,
              document: {
                resource: resourceUrl,
                authorization_servers: [modernAs.issuer],
              },
            };
          throw new Error("HTTP 401 standard metadata denied");
        },
      }),
    ).rejects.toThrow("HTTP 401 standard metadata denied");
    expect(requested).toEqual([modernPrmUrl, modernAsMetadataUrl]);
  });

  test("does not downgrade an authorization failure at advertised or standard metadata", async () => {
    for (const advertised of [undefined, `${resourceUrl}/.well-known/oauth-protected-resource`]) {
      const requested: string[] = [];
      await expect(
        resolveMcpOAuthDiscovery({
          resourceUrl,
          challenge: {
            scheme: "bearer",
            scope: [],
            ...(advertised ? { resourceMetadata: advertised } : {}),
          },
          fetchMetadata: async ({ url }) => {
            requested.push(url);
            throw new Error("HTTP 401 metadata denied");
          },
          validateEndpoint,
          canonicalizeResource,
        }),
      ).rejects.toThrow("HTTP 401 metadata denied");
      expect(requested).toEqual([advertised ?? modernPrmUrl]);
    }
  });
  test("uses prefix and root PRM locations, preserving explicit advertised URLs", () => {
    expect(protectedResourceMetadataCandidates(resourceUrl)).toEqual([
      modernPrmUrl,
      "https://mcp.example.test/.well-known/oauth-protected-resource",
    ]);
    expect(protectedResourceMetadataCandidates("https://mcp.example.test/")).toEqual([
      "https://mcp.example.test/.well-known/oauth-protected-resource",
    ]);
    expect(
      protectedResourceMetadataCandidates("https://mcp.example.test/v1/mcp/?tenant=a%2Fb"),
    ).toEqual([
      "https://mcp.example.test/.well-known/oauth-protected-resource/v1/mcp/?tenant=a%2Fb",
      "https://mcp.example.test/.well-known/oauth-protected-resource",
    ]);
    expect(protectedResourceMetadataCandidates("https://mcp.example.test//v1/mcp/")[0]).toBe(
      "https://mcp.example.test/.well-known/oauth-protected-resource//v1/mcp/",
    );
    const advertised = `${resourceUrl}/.well-known/oauth-protected-resource`;
    expect(protectedResourceMetadataCandidates(resourceUrl, advertised)[0]).toBe(advertised);
  });

  test("uses slash-preserving modern metadata without falling back to legacy", async () => {
    const slashResource = `${resourceUrl}/`;
    const slashMetadata = `${modernPrmUrl}/`;
    const result = await resolveMcpOAuthDiscovery({
      resourceUrl: slashResource,
      challenge: { scheme: "bearer", scope: [] },
      fetchMetadata: metadataFetcher({
        [slashMetadata]: {
          resource: slashResource,
          authorization_servers: [modernAs.issuer],
        },
        [modernAsMetadataUrl]: modernAs,
      }),
      validateEndpoint,
      canonicalizeResource,
    });
    expect(result.mode).toBe("rfc9728_protected_resource");
    expect(result.provenance.protectedResourceMetadataUrl).toBe(slashMetadata);
  });

  test("legacy discovery does not probe a protected resource catch-all as metadata", async () => {
    const requested: string[] = [];
    const legacyMetadataUrl = "https://mcp.example.test/.well-known/oauth-authorization-server";
    const fetchMetadata = metadataFetcher({
      [legacyMetadataUrl]: {
        ...modernAs,
        issuer: "https://mcp.example.test",
      },
    });
    const result = await resolveMcpOAuthDiscovery({
      resourceUrl,
      challenge: parseMcpOAuthChallenge('Bearer error="invalid_token"'),
      fetchMetadata: async ({ url }) => {
        requested.push(url);
        if (url.startsWith(`${resourceUrl}/`)) throw new Error("HTTP 401 protected API route");
        return fetchMetadata({ url });
      },
      validateEndpoint,
      canonicalizeResource,
    });
    expect(result.mode).toBe("legacy_2025_03_26_metadata");
    expect(requested).toEqual([
      modernPrmUrl,
      "https://mcp.example.test/.well-known/oauth-protected-resource",
      legacyMetadataUrl,
    ]);
  });

  test("parses parameterless challenges and stops before the next auth scheme", () => {
    expect(parseMcpOAuthChallenge('Bearer, Basic scope="must-not-leak"')).toEqual({
      scheme: "bearer",
      scope: [],
    });
    expect(
      parseMcpOAuthChallenge(
        'Basic realm="mcp", OAuth scope="documents:read", Basic scope="must-not-leak"',
      ),
    ).toEqual({ scheme: "oauth", scope: ["documents:read"] });
    expect(parseMcpOAuthChallenge('Basic realm="x, Bearer, y"')).toEqual({
      scheme: null,
      scope: [],
    });
    expect(parseMcpOAuthChallenge('Basic realm="x, OAuth scope=realm-value", Bearer')).toEqual({
      scheme: "bearer",
      scope: [],
    });
    expect(
      parseMcpOAuthChallenge('Bearer error="unterminated, Basic realm=x, scope=must-not-leak'),
    ).toEqual({ scheme: null, scope: [] });
    expect(
      parseMcpOAuthChallenge(
        `Bearer, OAuth resource_metadata="${modernPrmUrl}", scope="documents:read"`,
      ),
    ).toEqual({
      scheme: "oauth",
      resourceMetadata: modernPrmUrl,
      scope: ["documents:read"],
    });
    expect(parseMcpOAuthChallenge('Bearer, OAuth resource_metadata=""')).toEqual({
      scheme: "oauth",
      resourceMetadata: "",
      scope: [],
    });
    for (const header of ["Bearer,", ", Bearer", "Bearer,,Basic"]) {
      expect(parseMcpOAuthChallenge(header)).toEqual({ scheme: "bearer", scope: [] });
    }
    for (const header of ["Bearer resource_metadata=", "Bearer, resource_metadata="]) {
      expect(parseMcpOAuthChallenge(header)).toEqual({
        scheme: "bearer",
        resourceMetadata: "",
        scope: [],
      });
    }
  });

  test("prefers RFC 9728 protected resource metadata and binds provenance", async () => {
    const result = await resolveMcpOAuthDiscovery({
      resourceUrl,
      challenge: parseMcpOAuthChallenge(
        `Bearer resource_metadata="${modernPrmUrl}", scope="documents:read"`,
      ),
      fetchMetadata: metadataFetcher({
        [modernPrmUrl]: {
          resource: "urn:example:mcp",
          authorization_servers: ["https://auth.example.test/tenant"],
          scopes_supported: ["documents:read"],
        },
        [modernAsMetadataUrl]: modernAs,
      }),
      validateEndpoint,
      canonicalizeResource: (value) =>
        value.startsWith("urn:") ? value : canonicalizeResource(value),
    });

    expect(result.mode).toBe("rfc9728_protected_resource");
    expect(result.classification).toBe("oauth_rfc9728");
    expect(result.resource).toBe("urn:example:mcp");
    expect(result.provenance).toMatchObject({
      protectedResourceMetadataUrl: modernPrmUrl,
      authorizationServerMetadataUrl: modernAsMetadataUrl,
    });
    expect(result.provenance.metadataSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("uses same-origin legacy RFC 8414 metadata only after every PRM candidate is absent", async () => {
    const legacyMetadataUrl = "https://mcp.example.test/.well-known/oauth-authorization-server";
    const result = await resolveMcpOAuthDiscovery({
      resourceUrl,
      challenge: parseMcpOAuthChallenge('Bearer error="invalid_token", scope="documents:read"'),
      fetchMetadata: metadataFetcher({
        [legacyMetadataUrl]: {
          issuer: "https://mcp.example.test",
          authorization_endpoint: "https://mcp.example.test/authorize",
          token_endpoint: "https://mcp.example.test/token",
          registration_endpoint: "https://mcp.example.test/register",
          code_challenge_methods_supported: ["S256"],
        },
      }),
      validateEndpoint,
      canonicalizeResource,
    });

    expect(result.mode).toBe("legacy_2025_03_26_metadata");
    expect(result.classification).toBe("oauth_legacy_same_origin_metadata");
    expect(result.resource).toBe(resourceUrl);
    expect(result.protectedResourceMetadata.raw).toEqual({
      resource: resourceUrl,
      authorization_servers: ["https://mcp.example.test/"],
      scopes_supported: ["documents:read"],
    });
    expect(result.provenance.protectedResourceMetadataUrl).toBeNull();
  });

  test("never downgrades an advertised but missing PRM document", async () => {
    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: parseMcpOAuthChallenge(`Bearer resource_metadata="${modernPrmUrl}"`),
        fetchMetadata: metadataFetcher({
          "https://mcp.example.test/.well-known/oauth-authorization-server": {
            issuer: "https://mcp.example.test",
            authorization_endpoint: "https://mcp.example.test/authorize",
            token_endpoint: "https://mcp.example.test/token",
            code_challenge_methods_supported: ["S256"],
          },
        }),
        validateEndpoint,
        canonicalizeResource,
      }),
    ).rejects.toMatchObject({
      classification: "oauth_discovery_broken",
      stage: "protected_resource_metadata",
    });

    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: parseMcpOAuthChallenge('Bearer resource_metadata=""'),
        fetchMetadata: metadataFetcher({
          "https://mcp.example.test/.well-known/oauth-authorization-server": {
            issuer: "https://mcp.example.test",
            authorization_endpoint: "https://mcp.example.test/authorize",
            token_endpoint: "https://mcp.example.test/token",
            code_challenge_methods_supported: ["S256"],
          },
        }),
        validateEndpoint,
        canonicalizeResource,
      }),
    ).rejects.toMatchObject({
      classification: "oauth_discovery_broken",
      stage: "protected_resource_metadata",
    });

    for (const header of ["Bearer resource_metadata=", "Bearer, resource_metadata="]) {
      await expect(
        resolveMcpOAuthDiscovery({
          resourceUrl,
          challenge: parseMcpOAuthChallenge(header),
          fetchMetadata: metadataFetcher({
            "https://mcp.example.test/.well-known/oauth-authorization-server": {
              issuer: "https://mcp.example.test",
              authorization_endpoint: "https://mcp.example.test/authorize",
              token_endpoint: "https://mcp.example.test/token",
              code_challenge_methods_supported: ["S256"],
            },
          }),
          validateEndpoint,
          canonicalizeResource,
        }),
      ).rejects.toMatchObject({
        classification: "oauth_discovery_broken",
        stage: "protected_resource_metadata",
      });
    }
  });

  test("treats malformed PRM as broken instead of trying legacy discovery", async () => {
    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: parseMcpOAuthChallenge("Bearer"),
        fetchMetadata: metadataFetcher({
          [modernPrmUrl]: { scopes_supported: ["documents:read"] },
        }),
        validateEndpoint,
        canonicalizeResource,
      }),
    ).rejects.toBeInstanceOf(McpOAuthDiscoveryError);
  });

  test("classifies absent legacy metadata as unverified default endpoints", async () => {
    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: parseMcpOAuthChallenge("Bearer"),
        fetchMetadata: metadataFetcher({}),
        validateEndpoint,
        canonicalizeResource,
      }),
    ).rejects.toMatchObject({
      classification: "oauth_legacy_default_endpoints_unverified",
      stage: "authorization_server_metadata",
    });
  });

  test("requires a profile for cross-origin legacy issuers and rejects issuer mismatches", async () => {
    const legacyMetadataUrl = "https://mcp.example.test/.well-known/oauth-authorization-server";
    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: parseMcpOAuthChallenge("Bearer"),
        fetchMetadata: metadataFetcher({
          [legacyMetadataUrl]: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            code_challenge_methods_supported: ["S256"],
          },
        }),
        validateEndpoint,
        canonicalizeResource,
      }),
    ).rejects.toMatchObject({ classification: "oauth_requires_profile" });

    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: parseMcpOAuthChallenge("Bearer"),
        fetchMetadata: metadataFetcher({
          [legacyMetadataUrl]: {
            issuer: "https://mcp.example.test/other-issuer",
            authorization_endpoint: "https://mcp.example.test/authorize",
            token_endpoint: "https://mcp.example.test/token",
            code_challenge_methods_supported: ["S256"],
          },
        }),
        validateEndpoint,
        canonicalizeResource,
      }),
    ).rejects.toMatchObject({ classification: "oauth_discovery_broken" });
  });

  test("rejects unsafe endpoints and missing S256", async () => {
    const legacyMetadataUrl = "https://mcp.example.test/.well-known/oauth-authorization-server";
    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: parseMcpOAuthChallenge("Bearer"),
        fetchMetadata: metadataFetcher({
          [legacyMetadataUrl]: {
            issuer: "https://mcp.example.test",
            authorization_endpoint: "http://mcp.example.test/authorize",
            token_endpoint: "https://mcp.example.test/token",
            code_challenge_methods_supported: ["S256"],
          },
        }),
        validateEndpoint,
        canonicalizeResource,
      }),
    ).rejects.toMatchObject({ classification: "oauth_discovery_broken" });

    await expect(
      resolveMcpOAuthDiscovery({
        resourceUrl,
        challenge: parseMcpOAuthChallenge("Bearer"),
        fetchMetadata: metadataFetcher({
          [legacyMetadataUrl]: {
            issuer: "https://mcp.example.test",
            authorization_endpoint: "https://mcp.example.test/authorize",
            token_endpoint: "https://mcp.example.test/token",
            code_challenge_methods_supported: ["plain"],
          },
        }),
        validateEndpoint,
        canonicalizeResource,
      }),
    ).rejects.toMatchObject({ classification: "oauth_discovery_broken" });
  });
});

test("only a Bearer invalid_token challenge on a 401 is a clear token refusal", () => {
  const refused = (status: number, header?: string) =>
    bearerTokenRefused(
      new Response(null, { status, headers: header ? { "www-authenticate": header } : {} }),
    );
  expect(refused(401, 'Bearer realm="https://accounts.google.com/", error="invalid_token"')).toBe(
    true,
  );
  expect(refused(401, "bearer error=invalid_token")).toBe(true);
  for (const header of [
    undefined,
    "Bearer",
    'Bearer realm="api"',
    'Bearer error="insufficient_scope"',
    'Bearer error_description="error=\\"invalid_token\\", error=invalid_token"',
    'Basic realm="api", error="invalid_token"',
  ])
    expect(refused(401, header)).toBe(false);
  expect(refused(403, 'Bearer error="invalid_token"')).toBe(false);
});
