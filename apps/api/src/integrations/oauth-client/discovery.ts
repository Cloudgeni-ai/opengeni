import type { Settings } from "@opengeni/config";
import {
  type McpOAuthChallenge,
  McpOAuthDiscoveryError,
  type McpOAuthDiscoveryMode,
  type McpProtectedResourceMetadata,
  isLocalTestEnvironment,
  parseMcpOAuthChallenge,
  resolveMcpOAuthDiscovery,
} from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import { assertGoogleConnectorSetupEnabled } from "../google-connector-availability";
import {
  type OAuthProviderProfile,
  type PinnableAuthorizationServer,
  assertAuthorizationServerNotReserved,
  assertAuthorizationServerPins,
  builtInOAuthProfileByKey,
} from "../oauth-profiles";
import { canonicalOAuthResource, oauthEndpointUrl } from "./endpoints";
import {
  OAuthMetadataUpstreamError,
  OAuthStartDeadline,
  OAuthStartStageError,
  fetchOAuth,
  fetchOAuthMetadata,
} from "./start-deadline";
import { type AuthorizationServerMetadata, normalizedIssuerKey, requiredString } from "./types";
import { uniqueStrings, uniqueStringList, stableJson } from "@opengeni/contracts/values";
import { cancelResponse } from "../../http-responses";

type WwwAuthenticateChallenge = McpOAuthChallenge;

type ProtectedResourceMetadata = McpProtectedResourceMetadata;

export function assertGoogleMcpSetupEnabled(
  settings: Settings,
  profile: OAuthProviderProfile,
): void {
  if (
    profile.key === "official-gmail" ||
    profile.key === "official-drive" ||
    profile.key === "official-google-calendar"
  ) {
    assertGoogleConnectorSetupEnabled(settings);
  }
  if (profile.key === "official-drive" && !settings.googleDriveMcpEnabled) {
    throw new HTTPException(503, {
      message:
        "Google Drive MCP is unavailable until this deployment has completed Google's preview and OAuth setup.",
    });
  }
  if (profile.key === "official-google-calendar" && !settings.googleCalendarEnabled) {
    throw new HTTPException(503, {
      message:
        "Google Calendar is unavailable until this deployment adds the Calendar scopes to its Google OAuth app.",
    });
  }
}

/**
 * Post-discovery fences, in an order that preserves the historical error
 * surface: the profile's provider identity, then its authorization-server
 * origin pins, then the reserved-server guard for everything else.
 */
export function assertDiscoveredAuthorizationServer(
  settings: Settings,
  as: PinnableAuthorizationServer,
  profile: OAuthProviderProfile,
  providerDomain: string,
): void {
  if (
    profile.postDiscoveryProviderDomain &&
    providerDomain !== profile.postDiscoveryProviderDomain.domain
  ) {
    throw new HTTPException(422, { message: profile.postDiscoveryProviderDomain.message });
  }
  if (
    profile.authorizationServer &&
    !(profile.authorizationServer.skipInLocalTest && isLocalTestEnvironment(settings.environment))
  ) {
    assertAuthorizationServerPins(as, profile.authorizationServer);
  }
  assertAuthorizationServerNotReserved(as, profile);
}

/** The hosted-Slack profile's origin pins, kept exported for its tests. */
export function assertSlackAuthorizationServer(as: AuthorizationServerMetadata): void {
  const pins = builtInOAuthProfileByKey("hosted-slack-mcp").authorizationServer;
  if (pins) {
    assertAuthorizationServerPins(as, pins);
  }
}

/** The official-Gmail profile's origin pins, kept exported for its tests. */
export function assertGoogleAuthorizationServer(as: AuthorizationServerMetadata): void {
  const pins = builtInOAuthProfileByKey("official-gmail").authorizationServer;
  if (pins) {
    assertAuthorizationServerPins(as, pins);
  }
}

/** Inspect without credentials, registration, or running tools. */
export async function inspectMcpAuthentication(
  resource: string,
  settings: Settings,
): Promise<{
  kind: "oauth2" | "none" | "unknown";
  message?: string;
}> {
  const deadline = new OAuthStartDeadline(12_000);
  try {
    const response = await deadline.run("mcp_challenge", (signal) =>
      fetchOAuth(resource, settings, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "auth-discovery",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "Opengeni", version: "1.0" },
          },
        }),
        signal,
      }),
    );
    const challenge = parseMcpOAuthChallenge(response.headers.get("www-authenticate"));
    let initialized = false;
    if (response.ok) {
      initialized = await deadline.run("mcp_challenge", async () => {
        const reader = response.body?.getReader();
        if (!reader) return false;
        const decoder = new TextDecoder();
        let text = "";
        let bytes = 0;
        const sse = response.headers.get("content-type")?.includes("text/event-stream");
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) return false;
            bytes += chunk.value.byteLength;
            if (bytes > 262144) return false;
            text += decoder.decode(chunk.value, { stream: true });
            const messages = sse
              ? text
                  .split(/\r?\n/)
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => line.slice(5).trim())
              : [text];
            for (const message of messages) {
              try {
                const value = JSON.parse(message);
                if (
                  value.id === "auth-discovery" &&
                  typeof value.result?.protocolVersion === "string" &&
                  value.result?.serverInfo &&
                  value.result?.capabilities
                )
                  return true;
              } catch {
                /* Wait for a complete JSON message. */
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      });
    } else {
      await cancelResponse(response);
    }
    let metadataRead = false;
    let metadataAbsent = true;
    try {
      await resolveMcpOAuthDiscovery({
        resourceUrl: resource,
        challenge,
        fetchMetadata: async ({ kind, url }) => {
          try {
            const result = await deadline.run(
              kind === "protected_resource"
                ? "protected_resource_metadata"
                : "authorization_server_metadata",
              (signal) => fetchOAuthMetadata(url, settings, signal),
            );
            metadataRead = true;
            if (result.status !== "absent") metadataAbsent = false;
            return result;
          } catch (error) {
            metadataAbsent = false;
            throw error;
          }
        },
        validateEndpoint: (url, label) => oauthEndpointUrl(url, settings, label),
        canonicalizeResource: canonicalOAuthResource,
      });
      return { kind: "oauth2" };
    } catch (failure) {
      // Public initialization does not exclude optional or tool-level OAuth.
      // Only explicit absence of metadata permits the unauthenticated path.
      if (
        initialized &&
        !challenge.scheme &&
        !challenge.resourceMetadata &&
        metadataRead &&
        metadataAbsent
      )
        return { kind: "none" };
      return {
        kind: "unknown",
        message: mcpAuthInspectionFailureMessage(failure),
      };
    }
  } catch (failure) {
    return {
      kind: "unknown",
      message: mcpAuthInspectionFailureMessage(failure),
    };
  } finally {
    deadline.dispose();
  }
}

function mcpAuthInspectionFailureMessage(failure: unknown): string {
  if (failure instanceof OAuthStartStageError) {
    if (failure.reason === "timeout") {
      return "Checking how to sign in timed out. Try again.";
    }
    if (failure.cause instanceof OAuthMetadataUpstreamError) {
      return `The provider returned HTTP ${failure.cause.upstreamStatus} while checking how to sign in. Retry or check the provider's setup instructions.`;
    }
  }
  return "Could not determine how to sign in. Retry or check the provider's setup instructions.";
}

export async function discoverMcpOAuth(
  resource: string,
  settings: Settings,
  deadline: OAuthStartDeadline,
  knownChallenge?: WwwAuthenticateChallenge,
): Promise<{
  challenge: WwwAuthenticateChallenge;
  prm: ProtectedResourceMetadata;
  as: AuthorizationServerMetadata;
  mode: McpOAuthDiscoveryMode;
  resource: string;
  provenance: {
    protectedResourceMetadataUrl: string | null;
    authorizationServerMetadataUrl: string;
    metadataSha256: string;
  };
}> {
  const challenge =
    knownChallenge ??
    (await deadline.run("mcp_challenge", (signal) =>
      probeMcpChallenge(resource, settings, signal),
    ));
  try {
    const discovery = await resolveMcpOAuthDiscovery({
      resourceUrl: resource,
      challenge,
      fetchMetadata: ({ kind, url }) =>
        deadline.run(
          kind === "protected_resource"
            ? "protected_resource_metadata"
            : "authorization_server_metadata",
          (signal) => fetchOAuthMetadata(url, settings, signal),
        ),
      validateEndpoint: (rawUrl, label) => oauthEndpointUrl(rawUrl, settings, label),
      canonicalizeResource: canonicalOAuthResource,
    });
    return {
      challenge: discovery.challenge,
      prm: discovery.protectedResourceMetadata,
      as: discovery.authorizationServerMetadata,
      mode: discovery.mode,
      resource: discovery.resource,
      provenance: discovery.provenance,
    };
  } catch (error) {
    if (error instanceof OAuthStartStageError) throw error;
    if (error instanceof McpOAuthDiscoveryError) {
      throw new OAuthStartStageError(
        error.stage,
        error.classification,
        new HTTPException(422, { message: error.message }),
      );
    }
    throw error;
  }
}

/** Exact built-in API bridge discovery never contacts its historical MCP identity. */
export async function discoverProviderOAuth(
  resource: string,
  settings: Settings,
  deadline: OAuthStartDeadline,
  profile: OAuthProviderProfile,
) {
  const pinned = profile.providerOAuthDiscovery;
  if (!pinned || resource !== profile.requireExactMcpUrl?.url)
    throw new HTTPException(422, { message: "invalid provider OAuth resource" });
  const fetched = await deadline.run("authorization_server_metadata", (signal) =>
    fetchOAuthMetadata(pinned.metadataUrl, settings, signal),
  );
  if (fetched.status !== "present")
    throw new HTTPException(422, { message: "provider OAuth metadata is unavailable" });
  const raw = fetched.document;
  const issuer = normalizedIssuerKey(
    oauthEndpointUrl(requiredString(raw.issuer, "OAuth issuer"), settings, "OAuth issuer"),
  );
  if (issuer !== pinned.issuer)
    throw new HTTPException(422, { message: "provider OAuth issuer did not match its profile" });
  const as: AuthorizationServerMetadata = {
    issuer,
    authorizationServer: pinned.issuer,
    authorizationEndpoint: oauthEndpointUrl(
      requiredString(raw.authorization_endpoint, "OAuth authorization endpoint"),
      settings,
      "OAuth authorization endpoint",
    ),
    tokenEndpoint: oauthEndpointUrl(
      requiredString(raw.token_endpoint, "OAuth token endpoint"),
      settings,
      "OAuth token endpoint",
    ),
    clientIdMetadataDocumentSupported: false,
    tokenEndpointAuthMethodsSupported: uniqueStringList(raw.token_endpoint_auth_methods_supported),
    codeChallengeMethodsSupported: uniqueStringList(raw.code_challenge_methods_supported),
    raw,
    metadataUrl: fetched.url,
  };
  if (!as.codeChallengeMethodsSupported.includes("S256"))
    throw new HTTPException(422, { message: "provider OAuth requires PKCE S256" });
  return {
    challenge: { scheme: null, scope: [] } as WwwAuthenticateChallenge,
    prm: {
      resource,
      authorizationServers: [pinned.issuer],
      scopesSupported: [...(profile.requestedScopes ?? [])],
      raw: {},
      metadataUrl: "",
    } as ProtectedResourceMetadata,
    as,
    mode: "provider_oauth_metadata" as const,
    resource,
    provenance: {
      protectedResourceMetadataUrl: null,
      authorizationServerMetadataUrl: fetched.url,
      metadataSha256: createHash("sha256")
        .update(stableJson({ profile: profile.key, resource, metadataUrl: fetched.url, raw }))
        .digest("hex"),
    },
  };
}

/**
 * Discovery for a profile with one fixed authorization server serving many
 * per-customer resources (Microsoft Entra ID for Microsoft Dynamics). The
 * authorization server and the delegated scopes come only from the profile:
 * one grant serves the provider's REST API as well as its MCP server, so the
 * scopes a resource advertises for MCP alone are not used.
 */
export async function discoverFixedAuthorizationServerOAuth(
  resource: string,
  settings: Settings,
  deadline: OAuthStartDeadline,
  profile: OAuthProviderProfile,
) {
  const fixed = profile.fixedAuthorizationServer;
  if (!fixed || !profile.match.mcpUrl?.(resource))
    throw new HTTPException(422, { message: "invalid provider OAuth resource" });
  const scopes = uniqueStrings([...fixed.defaultScopes(resource)]);
  const fetched = await deadline.run("authorization_server_metadata", (signal) =>
    fetchOAuthMetadata(fixed.metadataUrl, settings, signal),
  );
  if (fetched.status !== "present")
    throw new HTTPException(422, { message: "provider OAuth metadata is unavailable" });
  const raw = fetched.document;
  if (raw.issuer !== fixed.issuer)
    throw new HTTPException(422, { message: "provider OAuth issuer did not match its profile" });
  const as: AuthorizationServerMetadata = {
    issuer: fixed.issuer,
    authorizationServer: fixed.issuer,
    authorizationEndpoint: oauthEndpointUrl(
      requiredString(raw.authorization_endpoint, "OAuth authorization endpoint"),
      settings,
      "OAuth authorization endpoint",
    ),
    tokenEndpoint: oauthEndpointUrl(
      requiredString(raw.token_endpoint, "OAuth token endpoint"),
      settings,
      "OAuth token endpoint",
    ),
    clientIdMetadataDocumentSupported: false,
    tokenEndpointAuthMethodsSupported: uniqueStringList(raw.token_endpoint_auth_methods_supported),
    codeChallengeMethodsSupported: uniqueStrings([
      ...uniqueStringList(raw.code_challenge_methods_supported),
      "S256",
    ]),
    raw,
    metadataUrl: fetched.url,
  };
  return {
    challenge: { scheme: null, scope: [] } as WwwAuthenticateChallenge,
    prm: {
      resource,
      authorizationServers: [fixed.issuer],
      scopesSupported: scopes,
      raw: {},
      metadataUrl: "",
    } as ProtectedResourceMetadata,
    as,
    mode: "provider_oauth_metadata" as const,
    resource,
    // The profile's scopes are bound through the metadata digest; this mode
    // records only the profile's own authorization-server metadata URL.
    provenance: {
      protectedResourceMetadataUrl: null,
      authorizationServerMetadataUrl: fetched.url,
      metadataSha256: createHash("sha256")
        .update(
          stableJson({
            profile: profile.key,
            resource,
            scopes,
            metadataUrl: fetched.url,
            raw,
          }),
        )
        .digest("hex"),
    },
  };
}

async function probeMcpChallenge(
  resource: string,
  settings: Settings,
  signal: AbortSignal,
): Promise<WwwAuthenticateChallenge> {
  const response = await fetchOAuth(resource, settings, {
    method: "GET",
    headers: { accept: "application/json" },
    signal,
  });
  try {
    if (response.status !== 401) {
      return { scheme: null, scope: [] };
    }
    return parseMcpOAuthChallenge(response.headers.get("www-authenticate"));
  } finally {
    await cancelResponse(response);
  }
}
