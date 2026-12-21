import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { parseIntegrationsOauthClientsJson, type Settings } from "@opengeni/config";
import { SaveCustomApiOAuthAppRequest } from "@opengeni/contracts";
import {
  CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT,
  decryptEnvironmentValue,
  formEncodedBasicAuthorization,
  type StoredCustomApiOAuthApp,
} from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { HTTPException } from "hono/http-exception";

import {
  customApiCredentialBundle,
  customApiOAuthAppSaveInput,
  customApiOAuthAppView,
  customApiProviderDomain,
  idTokenIdentity,
} from "../src/integrations/custom-api-oauth";
import { mcpResourceParameterSupported } from "../src/integrations/oauth-client";
import { DEFAULT_OAUTH_PROFILE } from "../src/integrations/oauth-profiles";

const KEY = randomBytes(32).toString("base64");

function production(overrides: Partial<Settings> = {}): Settings {
  return {
    ...(testSettings({ environmentsEncryptionKey: KEY }) as Settings),
    environment: "production",
    integrationsAllowPrivateNetworkTargets: false,
    integrationsPrivateNetworkAllowedHosts: [],
    ...overrides,
  } as Settings;
}

function payload(overrides: Record<string, unknown> = {}) {
  return SaveCustomApiOAuthAppRequest.parse({
    authorizationUrl: "https://login.example.com/authorize",
    tokenUrl: "https://login.example.com/token",
    clientId: "client",
    clientSecret: "secret-value",
    tokenEndpointAuthMethod: "client_secret_post",
    scopes: ["api://x/read"],
    sendResourceParameter: false,
    ...overrides,
  });
}

function save(settings: Settings, overrides: Record<string, unknown> = {}, existing = null) {
  return customApiOAuthAppSaveInput(settings, {
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    subjectId: "user:admin",
    providerDomain: "api.example.com",
    payload: payload(overrides),
    existing,
  });
}

function status(run: () => unknown): number | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof HTTPException ? error.status : -1;
  }
}

describe("custom API sign-in settings validation", () => {
  test("encrypts the client secret and never puts it in the public view", () => {
    const input = save(production());
    expect(input.clientSecretEncrypted).toBeString();
    expect(input.clientSecretEncrypted).not.toContain("secret-value");
    expect(decryptEnvironmentValue(Buffer.from(KEY, "base64"), input.clientSecretEncrypted!)).toBe(
      "secret-value",
    );
    const stored: StoredCustomApiOAuthApp = {
      ...input,
      clientSecretEncrypted: input.clientSecretEncrypted!,
      version: 1,
      createdBySubjectId: "user:admin",
      updatedBySubjectId: "user:admin",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const view = customApiOAuthAppView(stored, "https://opengeni.example/callback");
    expect(JSON.stringify(view)).not.toContain(input.clientSecretEncrypted!);
    expect(view.hasClientSecret).toBe(true);
  });

  test("refuses private, loopback and plain-http token endpoints unless the deployment allows them", () => {
    for (const tokenUrl of [
      "https://10.0.0.5/token",
      "https://127.0.0.1/token",
      "https://[::1]/token",
      "https://localhost/token",
      "https://idp.internal/token",
      "https://intranet/token",
      "http://login.example.com/token",
    ]) {
      expect(
        status(() => save(production(), { tokenUrl })),
        tokenUrl,
      ).toBe(422);
    }
    // Allowed deployment-wide, or for one approved host.
    expect(
      status(() =>
        save(production({ integrationsAllowPrivateNetworkTargets: true }), {
          tokenUrl: "https://10.0.0.5/token",
        }),
      ),
    ).toBeNull();
    expect(
      status(() =>
        save(production({ integrationsPrivateNetworkAllowedHosts: ["idp.internal"] }), {
          tokenUrl: "https://idp.internal/token",
        }),
      ),
    ).toBeNull();
    // The authorization page opens in the person's browser, but still over https.
    expect(
      status(() => save(production(), { authorizationUrl: "http://login.example.com/authorize" })),
    ).toBe(422);
  });

  test("requires a secret for a confidential client and keeps the stored one only for the same client", () => {
    const { clientSecret: _secret, ...withoutSecret } = payload();
    const base = {
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      subjectId: "user:admin",
      providerDomain: "api.example.com",
    };
    expect(
      status(() =>
        customApiOAuthAppSaveInput(production(), {
          ...base,
          payload: SaveCustomApiOAuthAppRequest.parse(withoutSecret),
          existing: null,
        }),
      ),
    ).toBe(422);
    const existing = {
      clientId: "client",
      clientSecretEncrypted: "stored-ciphertext",
    } as StoredCustomApiOAuthApp;
    const kept = customApiOAuthAppSaveInput(production(), {
      ...base,
      payload: SaveCustomApiOAuthAppRequest.parse({ ...withoutSecret, expectedVersion: 1 }),
      existing,
    });
    expect(kept.clientSecretEncrypted).toBeUndefined();
    expect(
      status(() =>
        customApiOAuthAppSaveInput(production(), {
          ...base,
          payload: SaveCustomApiOAuthAppRequest.parse({
            ...withoutSecret,
            clientId: "other",
            expectedVersion: 1,
          }),
          existing,
        }),
      ),
    ).toBe(422);
    // A public client stores no secret.
    const publicClient = customApiOAuthAppSaveInput(production(), {
      ...base,
      payload: SaveCustomApiOAuthAppRequest.parse({
        ...withoutSecret,
        tokenEndpointAuthMethod: "none",
      }),
      existing,
    });
    expect(publicClient.clientSecretEncrypted).toBeNull();
    expect(
      SaveCustomApiOAuthAppRequest.safeParse({ ...payload(), tokenEndpointAuthMethod: "none" })
        .success,
    ).toBe(false);
  });

  test("keys apps by the API host name and keeps built-in connectors' domains", () => {
    expect(customApiProviderDomain(" API.Example.com. ")).toBe("api.example.com");
    for (const domain of [
      "graph.microsoft.com",
      "slack.com",
      "https://api.example.com",
      "10.0.0.5",
    ])
      expect(
        status(() => customApiProviderDomain(domain)),
        domain,
      ).toBe(422);
    expect(status(() => save(production(), { scopes: ["two words"] }))).toBe(422);
  });
});

describe("RFC 8707 resource parameter", () => {
  test("a custom API credential records whether refresh sends it, and never the client secret", () => {
    const token = { accessToken: "a", tokenType: "Bearer", expiresAt: null, scopes: [] };
    const app = {
      tokenUrl: "https://login.example.com/token",
      clientId: "client",
      scopes: ["api://x/read", "offline_access"],
      sendResourceParameter: false,
      resource: null,
    };
    const bundle = customApiCredentialBundle(app, token, "r");
    expect(bundle).toMatchObject({
      resource_parameter_supported: false,
      client_id: "client",
      refresh_scope: "api://x/read offline_access",
    });
    // Refresh reads the app's current secret (oauth_client custom_api_app).
    expect(bundle).not.toHaveProperty("client_secret");
    // Only the binding names the token endpoint; the credential's is not a
    // URL, so a release that reads no binding never tries a refresh without
    // the app's secret.
    expect(bundle.token_endpoint).toBe(CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT);
    expect(bundle).not.toHaveProperty("resource");
    expect(
      customApiCredentialBundle(
        { ...app, sendResourceParameter: true, resource: "https://api.example.com/" },
        token,
        "r",
      ),
    ).toMatchObject({ resource: "https://api.example.com/", resource_parameter_supported: true });
  });

  test("HTTP Basic client authentication form-encodes each part first (RFC 6749 2.3.1)", () => {
    const header = formEncodedBasicAuthorization("id:1+x", "p%s s/=");
    expect(Buffer.from(header.slice("Basic ".length), "base64").toString("utf8")).toBe(
      "id%3A1%2Bx:p%25s+s%2F%3D",
    );
    expect(formEncodedBasicAuthorization("plain", "secret")).toBe(
      `Basic ${Buffer.from("plain:secret").toString("base64")}`,
    );
  });

  test("an operator-registered MCP client may turn it off; the default is unchanged", () => {
    const configured = parseIntegrationsOauthClientsJson(
      JSON.stringify({
        "https://login.microsoftonline.com/tenant/v2.0": {
          clientId: "entra-client",
          sendResourceParameter: false,
        },
        "https://idp.example.com": { clientId: "other-client" },
      }),
    );
    expect(configured["https://login.microsoftonline.com/tenant/v2.0"]?.sendResourceParameter).toBe(
      false,
    );
    expect(configured["https://idp.example.com"]?.sendResourceParameter).toBeUndefined();
    const mode = "rfc9728_protected_resource" as const;
    expect(DEFAULT_OAUTH_PROFILE.sendResourceParameter).toBe(true);
    expect(mcpResourceParameterSupported(mode, DEFAULT_OAUTH_PROFILE, { method: "dcr" })).toBe(
      true,
    );
    expect(mcpResourceParameterSupported(mode, DEFAULT_OAUTH_PROFILE, { method: "operator" })).toBe(
      true,
    );
    expect(
      mcpResourceParameterSupported(mode, DEFAULT_OAUTH_PROFILE, {
        method: "operator",
        sendResourceParameter: false,
      }),
    ).toBe(false);
    // A profile that never sends it is not turned on by a client.
    expect(
      mcpResourceParameterSupported(
        mode,
        { sendResourceParameter: false },
        { method: "operator", sendResourceParameter: true },
      ),
    ).toBe(false);
    expect(
      mcpResourceParameterSupported("provider_oauth_metadata", DEFAULT_OAUTH_PROFILE, {
        method: "dcr",
      }),
    ).toBe(false);
  });
});

describe("ID token identity", () => {
  test("labels the account from an ID token and keys it by tenant and object ID", () => {
    const claims = {
      iss: "https://login.microsoftonline.com/t/v2.0",
      tid: "t",
      oid: "o",
      sub: "s",
      preferred_username: "p@example.com",
    };
    const idToken = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
    expect(idTokenIdentity(idToken)).toEqual({
      principalId: "t:o",
      email: "p@example.com",
      displayName: null,
      label: "p@example.com",
    });
    expect(idTokenIdentity("not-a-jwt")).toBeNull();
    expect(
      idTokenIdentity(`e30.${Buffer.from(JSON.stringify({ sub: "x" })).toString("base64url")}.s`),
    ).toBeNull();
  });
});
