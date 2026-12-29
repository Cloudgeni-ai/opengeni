import { describe, expect, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import {
  CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT,
  connectionGrantTokenEndpoint,
  effectiveConnectionOAuthClient,
} from "../src/connection-oauth-client";
import {
  GOOGLE_OAUTH_GRANT_FAMILY,
  oauthGrantFamilyForTokenEndpoint,
} from "../src/oauth-grant-siblings";
import {
  ConnectionNotRefreshableError,
  ConnectionRefreshHttpError,
  refreshOAuthConnectionCredential,
  type ConnectionCredentialForBroker,
} from "../src/connection-token-resolver";
import { isPermanentRefreshError } from "../src/connection-token-resolver/oauth-refresh";

// A refresh authenticates as the client the connection is bound to
// (connection-oauth-client.ts). These cases pin which secret a token request
// carries and where it may go.

const DYNAMICS_CLIENT_ID = "dynamics-client-id";
const SLACK_CLIENT_ID = "slack-client-id";
const FIKEN_CLIENT_ID = "fiken-client-id";
const GOOGLE_CLIENT_ID = "google-client-id.apps.example";
const MICROSOFT_TOKEN_ENDPOINT = "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token";
const SLACK_TOKEN_ENDPOINT = "https://slack.com/api/oauth.v2.user.access";
const FIKEN_TOKEN_ENDPOINT = "https://fiken.no/oauth/token";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const FOREIGN_TOKEN_ENDPOINT = "https://auth.other-server.example/token";

function settingsWith(overrides: Partial<Settings> = {}): Settings {
  return {
    ...testSettings({}),
    microsoftDynamicsClientId: DYNAMICS_CLIENT_ID,
    microsoftDynamicsClientSecret: "dynamics-secret-current",
    slackClientId: SLACK_CLIENT_ID,
    slackClientSecret: "slack-secret-current",
    fikenClientId: FIKEN_CLIENT_ID,
    fikenClientSecret: "fiken-secret-current",
    integrationsOauthClientsJson: JSON.stringify({
      "https://accounts.google.com": {
        clientId: GOOGLE_CLIENT_ID,
        clientSecret: "google-secret-current",
        tokenEndpointAuthMethod: "client_secret_post",
      },
    }),
    ...overrides,
  } as Settings;
}

type TokenRequest = { url: string; authorization: string | null; body: URLSearchParams };

function fakeTokenEndpoint() {
  const requests: TokenRequest[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(url),
      authorization: headers.get("authorization"),
      body: new URLSearchParams(String(init?.body)),
    });
    return Response.json({
      access_token: "access-refreshed",
      refresh_token: "refresh-rotated",
      expires_in: 3600,
      token_type: "Bearer",
    });
  }) as unknown as typeof fetch;
  return {
    requests,
    transport: {
      fetchImpl,
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 as const }],
    },
  };
}

function credential(
  bundle: Record<string, unknown>,
  overrides: Partial<ConnectionCredentialForBroker> = {},
): ConnectionCredentialForBroker {
  return {
    id: "conn_1",
    accountId: "acct_1",
    workspaceId: "ws_1",
    subjectId: "user:owner",
    providerDomain: "mcp.example",
    kind: "oauth2",
    status: "active",
    credential: {
      access_token: "access-expired",
      refresh_token: "refresh-current",
      token_type: "Bearer",
      ...bundle,
    },
    grantedScopes: [],
    expiresAt: new Date(Date.now() - 60_000),
    lastRefreshAt: null,
    version: 1,
    authorityGeneration: 1,
    metadata: {},
    ...overrides,
  };
}

const ref = {
  connectionId: "conn_1",
  providerDomain: "mcp.example",
  kind: "oauth2" as const,
  subjectScope: "subject" as const,
};

function sentSecret(request: TokenRequest): string | null {
  if (request.body.get("client_secret")) return request.body.get("client_secret");
  if (request.authorization?.startsWith("Basic ")) {
    const decoded = Buffer.from(request.authorization.slice(6), "base64").toString();
    return decoded.slice(decoded.indexOf(":") + 1);
  }
  return null;
}

describe("a connection's own client never authenticates with a deployment client's secret", () => {
  for (const [label, oauthClient] of [
    [
      "bound to its own client",
      {
        source: "connection" as const,
        clientId: DYNAMICS_CLIENT_ID,
        tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
      },
    ],
    ["bound to its own client without recorded values", { source: "connection" as const }],
    ["saved before bindings existed", undefined],
  ] as const) {
    for (const authMethod of ["client_secret_post", "client_secret_basic"] as const) {
      test(`${label}, naming a deployment client ID (${authMethod})`, async () => {
        const endpoint = fakeTokenEndpoint();
        await refreshOAuthConnectionCredential(
          credential(
            {
              token_endpoint: FOREIGN_TOKEN_ENDPOINT,
              client_id: DYNAMICS_CLIENT_ID,
              token_endpoint_auth_method: authMethod,
            },
            oauthClient ? { oauthClient } : {},
          ),
          ref,
          settingsWith(),
          endpoint.transport,
        );
        expect(endpoint.requests).toHaveLength(1);
        expect(endpoint.requests[0]!.url).toBe(FOREIGN_TOKEN_ENDPOINT);
        expect(endpoint.requests[0]!.body.get("client_id")).toBe(DYNAMICS_CLIENT_ID);
        expect(sentSecret(endpoint.requests[0]!)).toBeNull();
      });
    }
  }

  test("a connection saved before bindings existed on its provider's endpoint uses the current secret", async () => {
    // Without a binding, a deployment client is inferred only when the stored
    // endpoint is its provider's. Here it is, so the current secret is used;
    // the secret never leaves that provider.
    const endpoint = fakeTokenEndpoint();
    await refreshOAuthConnectionCredential(
      credential({
        token_endpoint: MICROSOFT_TOKEN_ENDPOINT,
        client_id: DYNAMICS_CLIENT_ID,
        token_endpoint_auth_method: "client_secret_post",
        client_secret: "dynamics-secret-old",
      }),
      ref,
      settingsWith(),
      endpoint.transport,
    );
    expect(endpoint.requests[0]!.url).toBe(MICROSOFT_TOKEN_ENDPOINT);
    expect(sentSecret(endpoint.requests[0]!)).toBe("dynamics-secret-current");
  });

  test("a stored copy of a deployment client's secret is withheld from its own client", async () => {
    const endpoint = fakeTokenEndpoint();
    await refreshOAuthConnectionCredential(
      credential(
        {
          token_endpoint: FOREIGN_TOKEN_ENDPOINT,
          client_id: "own-client",
          token_endpoint_auth_method: "client_secret_post",
          client_secret: "slack-secret-current",
        },
        { oauthClient: { source: "connection" } },
      ),
      ref,
      settingsWith(),
      endpoint.transport,
    );
    expect(sentSecret(endpoint.requests[0]!)).toBeNull();
  });

  test("its own registered secret keeps working", async () => {
    const endpoint = fakeTokenEndpoint();
    const refreshed = await refreshOAuthConnectionCredential(
      credential(
        {
          token_endpoint: FOREIGN_TOKEN_ENDPOINT,
          client_id: "dcr-client",
          token_endpoint_auth_method: "client_secret_basic",
          client_secret: "dcr-secret",
        },
        { oauthClient: { source: "connection" } },
      ),
      ref,
      settingsWith(),
      endpoint.transport,
    );
    expect(endpoint.requests[0]!.url).toBe(FOREIGN_TOKEN_ENDPOINT);
    expect(sentSecret(endpoint.requests[0]!)).toBe("dcr-secret");
    expect(refreshed.credential).toMatchObject({
      access_token: "access-refreshed",
      client_secret: "dcr-secret",
    });
  });
});

describe("a connection bound to a deployment client", () => {
  test.each([
    ["microsoft-dynamics", DYNAMICS_CLIENT_ID, MICROSOFT_TOKEN_ENDPOINT, "dynamics-secret-current"],
    ["slack", SLACK_CLIENT_ID, SLACK_TOKEN_ENDPOINT, "slack-secret-current"],
    ["fiken", FIKEN_CLIENT_ID, FIKEN_TOKEN_ENDPOINT, "fiken-secret-current"],
    [
      "integrations:https://accounts.google.com",
      GOOGLE_CLIENT_ID,
      GOOGLE_TOKEN_ENDPOINT,
      "google-secret-current",
    ],
  ])("%s refreshes with the configured secret", async (key, clientId, tokenEndpoint, secret) => {
    const endpoint = fakeTokenEndpoint();
    const refreshed = await refreshOAuthConnectionCredential(
      credential(
        { token_endpoint: tokenEndpoint, client_id: clientId },
        { oauthClient: { source: "operator", key, clientId, tokenEndpoint } },
      ),
      ref,
      settingsWith({ environment: "production" } as Partial<Settings>),
      endpoint.transport,
    );
    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0]!.url).toBe(tokenEndpoint);
    expect(endpoint.requests[0]!.body.get("client_id")).toBe(clientId);
    expect(sentSecret(endpoint.requests[0]!)).toBe(secret);
    expect(refreshed.credential).toMatchObject({ access_token: "access-refreshed" });
    expect(refreshed.credential).not.toHaveProperty("client_secret");
  });

  test("a rotated secret takes effect without reconnecting, over a stale stored copy", async () => {
    const endpoint = fakeTokenEndpoint();
    const connection = credential(
      {
        token_endpoint: SLACK_TOKEN_ENDPOINT,
        client_id: SLACK_CLIENT_ID,
        client_secret: "slack-secret-before-rotation",
        token_endpoint_auth_method: "client_secret_post",
      },
      {
        oauthClient: {
          source: "operator",
          key: "slack",
          clientId: SLACK_CLIENT_ID,
          tokenEndpoint: SLACK_TOKEN_ENDPOINT,
        },
      },
    );
    await refreshOAuthConnectionCredential(
      connection,
      ref,
      settingsWith({ slackClientSecret: "slack-secret-rotated" }),
      endpoint.transport,
    );
    expect(sentSecret(endpoint.requests[0]!)).toBe("slack-secret-rotated");
  });

  test("a rotated secret also reaches a connection saved before bindings existed", async () => {
    const endpoint = fakeTokenEndpoint();
    await refreshOAuthConnectionCredential(
      credential({
        token_endpoint: SLACK_TOKEN_ENDPOINT,
        client_id: SLACK_CLIENT_ID,
        client_secret: "slack-secret-before-rotation",
        token_endpoint_auth_method: "client_secret_post",
      }),
      ref,
      settingsWith({ slackClientSecret: "slack-secret-rotated" }),
      endpoint.transport,
    );
    expect(endpoint.requests[0]!.url).toBe(SLACK_TOKEN_ENDPOINT);
    expect(sentSecret(endpoint.requests[0]!)).toBe("slack-secret-rotated");
  });

  test("a credential replaced under a binding is decided by what it proves, never by the binding", async () => {
    // An earlier release can replace the credential without touching the
    // binding. A replacement naming a deployment client at a foreign endpoint
    // gets no secret.
    const endpoint = fakeTokenEndpoint();
    await refreshOAuthConnectionCredential(
      credential(
        {
          token_endpoint: FOREIGN_TOKEN_ENDPOINT,
          client_id: DYNAMICS_CLIENT_ID,
          token_endpoint_auth_method: "client_secret_post",
        },
        {
          oauthClient: {
            source: "operator",
            key: "microsoft-dynamics",
            clientId: DYNAMICS_CLIENT_ID,
            tokenEndpoint: MICROSOFT_TOKEN_ENDPOINT,
          },
        },
      ),
      ref,
      settingsWith(),
      endpoint.transport,
    );
    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0]!.url).toBe(FOREIGN_TOKEN_ENDPOINT);
    expect(sentSecret(endpoint.requests[0]!)).toBeNull();
  });

  test("a credential for another client replaced by an earlier release refreshes as its own client", async () => {
    // New callback binds the configured client; an earlier release then
    // replaces the credential with one for a different client; this release
    // refreshes the replacement with its own stored client.
    const endpoint = fakeTokenEndpoint();
    await refreshOAuthConnectionCredential(
      credential(
        {
          token_endpoint: FOREIGN_TOKEN_ENDPOINT,
          client_id: "replacement-client",
          client_secret: "replacement-secret",
          token_endpoint_auth_method: "client_secret_basic",
        },
        {
          oauthClient: {
            source: "operator",
            key: "slack",
            clientId: SLACK_CLIENT_ID,
            tokenEndpoint: SLACK_TOKEN_ENDPOINT,
          },
        },
      ),
      ref,
      settingsWith(),
      endpoint.transport,
    );
    expect(endpoint.requests[0]!.url).toBe(FOREIGN_TOKEN_ENDPOINT);
    expect(endpoint.requests[0]!.body.get("client_id")).toBe("replacement-client");
    expect(sentSecret(endpoint.requests[0]!)).toBe("replacement-secret");
  });

  test("a deployment client's credential an earlier release wrote over an own-client binding uses the current secret", async () => {
    // This release binds the connection's own client; an earlier release's
    // reconnect then replaces the credential with a deployment client's at its
    // provider's endpoint, without touching the binding. The binding no longer
    // describes the credential, so the deployment client is inferred and its
    // current secret is sent, as that client authenticates, to its provider.
    const endpoint = fakeTokenEndpoint();
    await refreshOAuthConnectionCredential(
      credential(
        {
          token_endpoint: FIKEN_TOKEN_ENDPOINT,
          client_id: FIKEN_CLIENT_ID,
          client_secret: "fiken-secret-old",
          token_endpoint_auth_method: "client_secret_basic",
        },
        {
          oauthClient: {
            source: "connection",
            clientId: "own-client",
            tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
          },
        },
      ),
      ref,
      settingsWith(),
      endpoint.transport,
    );
    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0]!.url).toBe(FIKEN_TOKEN_ENDPOINT);
    expect(endpoint.requests[0]!.authorization?.startsWith("Basic ")).toBe(true);
    expect(sentSecret(endpoint.requests[0]!)).toBe("fiken-secret-current");
  });

  test("a replacement under an own-client binding naming a deployment client elsewhere gets no secret", async () => {
    const endpoint = fakeTokenEndpoint();
    await refreshOAuthConnectionCredential(
      credential(
        {
          token_endpoint: "https://auth.third-server.example/token",
          client_id: FIKEN_CLIENT_ID,
          token_endpoint_auth_method: "client_secret_basic",
        },
        {
          oauthClient: {
            source: "connection",
            clientId: "own-client",
            tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
          },
        },
      ),
      ref,
      settingsWith(),
      endpoint.transport,
    );
    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0]!.url).toBe("https://auth.third-server.example/token");
    expect(sentSecret(endpoint.requests[0]!)).toBeNull();
  });

  test("a bound endpoint outside the provider's origin is refused before any request", async () => {
    const endpoint = fakeTokenEndpoint();
    const error = await refreshOAuthConnectionCredential(
      credential(
        { token_endpoint: FOREIGN_TOKEN_ENDPOINT, client_id: DYNAMICS_CLIENT_ID },
        {
          oauthClient: {
            source: "operator",
            key: "microsoft-dynamics",
            clientId: DYNAMICS_CLIENT_ID,
            tokenEndpoint: FOREIGN_TOKEN_ENDPOINT,
          },
        },
      ),
      ref,
      settingsWith({ environment: "production" } as Partial<Settings>),
      endpoint.transport,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionNotRefreshableError);
    expect(endpoint.requests).toHaveLength(0);
  });

  test("a deployment client that is no longer configured is a transient failure", async () => {
    const endpoint = fakeTokenEndpoint();
    const error = await refreshOAuthConnectionCredential(
      credential(
        { token_endpoint: SLACK_TOKEN_ENDPOINT, client_id: SLACK_CLIENT_ID },
        {
          oauthClient: {
            source: "operator",
            key: "slack",
            clientId: SLACK_CLIENT_ID,
            tokenEndpoint: SLACK_TOKEN_ENDPOINT,
          },
        },
      ),
      ref,
      settingsWith({ slackClientSecret: undefined }),
      endpoint.transport,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionRefreshHttpError);
    expect((error as ConnectionRefreshHttpError).httpStatus).toBe(503);
    expect(endpoint.requests).toHaveLength(0);
  });

  test("a replaced deployment client ID needs a reconnect", async () => {
    const endpoint = fakeTokenEndpoint();
    const error = await refreshOAuthConnectionCredential(
      credential(
        { token_endpoint: SLACK_TOKEN_ENDPOINT, client_id: SLACK_CLIENT_ID },
        {
          oauthClient: {
            source: "operator",
            key: "slack",
            clientId: SLACK_CLIENT_ID,
            tokenEndpoint: SLACK_TOKEN_ENDPOINT,
          },
        },
      ),
      ref,
      settingsWith({ slackClientId: "slack-client-id-new" }),
      endpoint.transport,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionRefreshHttpError);
    expect((error as ConnectionRefreshHttpError).httpStatus).toBe(401);
    expect(endpoint.requests).toHaveLength(0);
  });
});

describe("refreshing stores no deployment client secret", () => {
  test("the refreshed bundle adds no client secret", async () => {
    const endpoint = fakeTokenEndpoint();
    const refreshed = await refreshOAuthConnectionCredential(
      credential(
        { token_endpoint: MICROSOFT_TOKEN_ENDPOINT, client_id: DYNAMICS_CLIENT_ID },
        {
          oauthClient: {
            source: "operator",
            key: "microsoft-dynamics",
            clientId: DYNAMICS_CLIENT_ID,
            tokenEndpoint: MICROSOFT_TOKEN_ENDPOINT,
          },
        },
      ),
      ref,
      settingsWith(),
      endpoint.transport,
    );
    expect(sentSecret(endpoint.requests[0]!)).toBe("dynamics-secret-current");
    expect(refreshed.credential).not.toHaveProperty("client_secret");
  });
});

describe("a custom API sign-in bound to its workspace's app", () => {
  const CUSTOM_TOKEN_ENDPOINT = "https://login.custom-api.example/oauth2/token";
  const binding = {
    source: "custom_api_app" as const,
    providerDomain: "mcp.example",
    appGeneration: "generation-1",
    clientId: "custom-client",
    tokenEndpoint: CUSTOM_TOKEN_ENDPOINT,
  };
  const signIn = (bundle: Record<string, unknown> = {}) =>
    credential(
      {
        // As the sign-in stores it: the token endpoint only in the binding.
        token_endpoint: CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT,
        client_id: "custom-client",
        refresh_scope: "api://custom/read offline_access openid profile",
        ...bundle,
      },
      { oauthClient: binding, metadata: { credentialRole: "custom_api_oauth" } },
    );
  // The reference a custom API install builds names only the API document's scopes.
  const installRef = { ...ref, scopes: ["api://custom/read"] };

  test("refresh sends the app's current secret, never a stored copy, and the signed-in scopes", async () => {
    const endpoint = fakeTokenEndpoint();
    const refreshed = await refreshOAuthConnectionCredential(
      signIn({ client_secret: "stale-copy" }),
      installRef,
      settingsWith(),
      endpoint.transport,
      {
        customApiApp: {
          generation: "generation-1",
          clientId: "custom-client",
          clientSecret: "rotated-current",
          authMethod: "client_secret_post",
          tokenEndpoint: CUSTOM_TOKEN_ENDPOINT,
        },
      },
    );
    expect(endpoint.requests[0]!.url).toBe(CUSTOM_TOKEN_ENDPOINT);
    expect(sentSecret(endpoint.requests[0]!)).toBe("rotated-current");
    expect(endpoint.requests[0]!.body.get("scope")).toBe(
      "api://custom/read offline_access openid profile",
    );
    expect(refreshed.credential).not.toHaveProperty("client_secret", "rotated-current");
  });

  test("HTTP Basic form-encodes the app's client ID and secret", async () => {
    const endpoint = fakeTokenEndpoint();
    await refreshOAuthConnectionCredential(
      signIn(),
      installRef,
      settingsWith(),
      endpoint.transport,
      {
        customApiApp: {
          generation: "generation-1",
          clientId: "custom-client",
          clientSecret: "a+b c%",
          authMethod: "client_secret_basic",
          tokenEndpoint: CUSTOM_TOKEN_ENDPOINT,
        },
      },
    );
    const decoded = Buffer.from(
      endpoint.requests[0]!.authorization!.slice("Basic ".length),
      "base64",
    ).toString();
    expect(decoded).toBe("custom-client:a%2Bb+c%25");
    expect(endpoint.requests[0]!.body.has("client_secret")).toBe(false);
  });

  test("a removed app, one set up again, or one with another client or token endpoint, needs a new sign-in", async () => {
    const current = {
      generation: "generation-1",
      clientId: "custom-client",
      clientSecret: "s",
      authMethod: "client_secret_post" as const,
      tokenEndpoint: CUSTOM_TOKEN_ENDPOINT,
    };
    for (const customApiApp of [
      null,
      // Removed and set up again with the very same client and token endpoint.
      { ...current, generation: "generation-2" },
      { ...current, clientId: "replacement-client" },
      { ...current, tokenEndpoint: "https://login.custom-api.example/v2/token" },
    ]) {
      const endpoint = fakeTokenEndpoint();
      const error = await refreshOAuthConnectionCredential(
        signIn(),
        installRef,
        settingsWith(),
        endpoint.transport,
        { customApiApp },
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ConnectionRefreshHttpError);
      expect((error as ConnectionRefreshHttpError).httpStatus).toBe(401);
      expect(endpoint.requests).toHaveLength(0);
    }
  });

  test("a refresh that did not read the app sends nothing", async () => {
    const endpoint = fakeTokenEndpoint();
    const error = await refreshOAuthConnectionCredential(
      signIn(),
      installRef,
      settingsWith(),
      endpoint.transport,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionRefreshHttpError);
    expect((error as ConnectionRefreshHttpError).httpStatus).toBe(503);
    expect(endpoint.requests).toHaveLength(0);
  });

  test("the binding holds while the credential names its client, and no other token endpoint", () => {
    const settings = settingsWith();
    expect(effectiveConnectionOAuthClient(settings, signIn())).toEqual(binding);
    // A credential saved by a build that stored the endpoint there.
    expect(
      effectiveConnectionOAuthClient(settings, signIn({ token_endpoint: CUSTOM_TOKEN_ENDPOINT })),
    ).toEqual(binding);
    // Metadata never unbinds the app, wherever it points.
    expect(
      effectiveConnectionOAuthClient(settings, {
        ...signIn(),
        metadata: {
          credentialRole: "custom_api_oauth",
          tokenEndpoint: "https://attacker.example/token",
          clientId: "attacker-client",
        },
      }),
    ).toEqual(binding);
    // A credential some other write replaced is the connection's own client.
    for (const replaced of [
      { client_id: "another-client" },
      { token_endpoint: "https://login.custom-api.example/v2/token" },
      { token_endpoint: undefined },
    ]) {
      expect(effectiveConnectionOAuthClient(settings, signIn(replaced)).source).toBe("connection");
    }
  });

  test("a release that reads no binding finds nothing to refresh with and sends nothing", async () => {
    // The release before custom API sign-in parses `custom_api_app` as no
    // binding and falls back to the connection's own client.
    const endpoint = fakeTokenEndpoint();
    const error = await refreshOAuthConnectionCredential(
      { ...signIn(), oauthClient: null },
      installRef,
      settingsWith(),
      endpoint.transport,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionNotRefreshableError);
    expect(endpoint.requests).toHaveLength(0);
  });

  test("a refresh replaces a real token endpoint in the credential with the marker", async () => {
    // As an unreleased build of #9111 stored it: a rollback would refresh
    // that without the app's secret.
    const endpoint = fakeTokenEndpoint();
    const refreshed = await refreshOAuthConnectionCredential(
      signIn({ token_endpoint: CUSTOM_TOKEN_ENDPOINT }),
      installRef,
      settingsWith(),
      endpoint.transport,
      {
        customApiApp: {
          generation: "generation-1",
          clientId: "custom-client",
          clientSecret: "current",
          authMethod: "client_secret_post",
          tokenEndpoint: CUSTOM_TOKEN_ENDPOINT,
        },
      },
    );
    expect(endpoint.requests[0]!.url).toBe(CUSTOM_TOKEN_ENDPOINT);
    expect(refreshed.credential.token_endpoint).toBe(CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT);
  });

  test("revocation and the shared-grant check find the grant at the binding's endpoint", () => {
    const settings = settingsWith();
    const atGoogle = {
      ...signIn(),
      oauthClient: { ...binding, tokenEndpoint: GOOGLE_TOKEN_ENDPOINT },
    };
    expect(connectionGrantTokenEndpoint(settings, atGoogle)).toBe(GOOGLE_TOKEN_ENDPOINT);
    expect(oauthGrantFamilyForTokenEndpoint(connectionGrantTokenEndpoint(settings, atGoogle))).toBe(
      GOOGLE_OAUTH_GRANT_FAMILY,
    );
    // Not from metadata, and the marker alone names no grant.
    expect(
      connectionGrantTokenEndpoint(settings, {
        ...atGoogle,
        metadata: { tokenEndpoint: "https://login.custom-api.example/other" },
      }),
    ).toBe(GOOGLE_TOKEN_ENDPOINT);
    expect(
      oauthGrantFamilyForTokenEndpoint(
        connectionGrantTokenEndpoint(settings, { ...atGoogle, oauthClient: null }),
      ),
    ).toBeUndefined();
  });
});

describe("which 4xx refusals end a connection", () => {
  const slackBinding = {
    source: "operator" as const,
    key: "slack",
    clientId: SLACK_CLIENT_ID,
    tokenEndpoint: SLACK_TOKEN_ENDPOINT,
  };
  async function refusal(code: string, client: "deployment" | "own", status = 400) {
    const error = await refreshOAuthConnectionCredential(
      client === "deployment"
        ? credential(
            { token_endpoint: SLACK_TOKEN_ENDPOINT, client_id: SLACK_CLIENT_ID },
            { oauthClient: slackBinding },
          )
        : credential(
            { token_endpoint: FOREIGN_TOKEN_ENDPOINT, client_id: "dcr-client" },
            { oauthClient: { source: "connection" } },
          ),
      ref,
      settingsWith(),
      {
        ...fakeTokenEndpoint().transport,
        fetchImpl: (async () =>
          Response.json({ error: code }, { status })) as unknown as typeof fetch,
      },
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConnectionRefreshHttpError);
    expect((error as ConnectionRefreshHttpError).oauthErrorCode).toBe(code);
    return isPermanentRefreshError(error) ? "ended" : "kept";
  }

  test.each(["temporarily_unavailable", "server_error", "slow_down"])(
    "a busy provider answering %s with a 4xx keeps the connection",
    async (code) => {
      expect(await refusal(code, "own")).toBe("kept");
      expect(await refusal(code, "deployment", 401)).toBe("kept");
    },
  );

  test("a deployment client's wrong secret signs nobody out", async () => {
    expect(await refusal("invalid_client", "deployment", 401)).toBe("kept");
  });

  test("a refused grant, or a connection's own refused client, still needs a new sign-in", async () => {
    expect(await refusal("invalid_grant", "deployment")).toBe("ended");
    expect(await refusal("invalid_grant", "own")).toBe("ended");
    expect(await refusal("invalid_client", "own", 401)).toBe("ended");
  });
});
