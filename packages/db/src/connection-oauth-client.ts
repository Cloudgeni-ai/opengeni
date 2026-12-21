import { timingSafeEqual } from "node:crypto";
import { parseIntegrationsOauthClientsJson, type Settings } from "@opengeni/config";

/**
 * The OAuth client a connection refreshes with (docs/remote-mcp-credentials.md,
 * "Which client a refresh uses"). Stored in `connections.oauth_client`, which
 * only the server's own connect flows write.
 *
 * - `operator`: a client this deployment registered and configures in its
 *   settings. The connection names it by key, and every refresh reads the
 *   current secret from settings (never a stored copy), so rotating it needs
 *   no reconnect.
 *   The token endpoint is the one the connect flow used, and a refresh posts
 *   the secret only there.
 * - `connection`: the connection's own client (dynamic registration, client ID
 *   metadata document, a client the person entered, or a credential saved
 *   directly). Its client ID, secret and token endpoint are the ones stored
 *   with it; it never receives a deployment client's secret.
 *   The binding records the client ID and token endpoint the credential had
 *   when it was bound.
 * - `custom_api_app`: the custom API sign-in app a workspace administrator
 *   configures for the connection's provider domain (`custom_api_oauth_apps`,
 *   docs/capabilities.md, "Custom API sign-in"). Like `operator`, no secret is
 *   stored with the connection: every refresh reads the app's current secret,
 *   so rotating it needs no reconnect, and refresh fails closed (the person
 *   signs in again) once the app is removed or names a different client ID or
 *   token endpoint than the one the sign-in used.
 *
 * Either binding holds only while it still describes the stored credential: a
 * release from before `oauth_client` can replace the credential without
 * touching it.
 *
 * A row without a value predates this column: `inferOperatorOAuthClient`
 * decides it, and the backfill stores the result.
 */
export type ConnectionOAuthClient =
  | OperatorConnectionOAuthClient
  | OwnConnectionOAuthClient
  | CustomApiAppConnectionOAuthClient;

export type OperatorConnectionOAuthClient = {
  source: "operator";
  key: string;
  clientId: string;
  tokenEndpoint: string;
};

/** The connection's own client, with the client ID and token endpoint stored when bound. */
export type OwnConnectionOAuthClient = {
  source: "connection";
  clientId?: string;
  tokenEndpoint?: string;
};

/**
 * The workspace's custom API sign-in app for `providerDomain` (the
 * connection's own provider domain and workspace), with the app generation,
 * client ID and token endpoint the sign-in used. A refresh needs all three to
 * still describe the live app.
 *
 * The token endpoint lives only here. The credential's `token_endpoint` holds
 * `CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT` instead, which is not a URL: a
 * release that predates this binding reads none, falls back to the
 * connection's own client, and stops at that value before any request
 * (`customApiCredentialBundle` in the API).
 */
export type CustomApiAppConnectionOAuthClient = {
  source: "custom_api_app";
  providerDomain: string;
  appGeneration: string;
  clientId: string;
  tokenEndpoint: string;
};

/**
 * What a custom API sign-in stores as its credential's `token_endpoint`. It is
 * not a URL, so a release that reads no `custom_api_app` binding (a rollback,
 * an older worker during a rolling deploy, a self-hosted API updated before
 * its worker) refuses to refresh with it before sending anything, and leaves
 * the Connection active: it never sends the refresh token without the app's
 * secret (which the server refuses as invalid_client, ending the Connection),
 * and, because a stored value wins over metadata, never to a `tokenEndpoint`
 * written into the Connection's metadata. It is not https, so no configured
 * client is inferred from it, and no shared-grant family matches it.
 */
export const CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT = "opengeni:custom-api-app";

/** A binding to the workspace's custom API sign-in app for this provider domain. */
export function customApiAppConnectionOAuthClient(input: {
  providerDomain: string;
  appGeneration: string;
  clientId: string;
  tokenEndpoint: string;
}): CustomApiAppConnectionOAuthClient {
  return {
    source: "custom_api_app",
    providerDomain: input.providerDomain,
    appGeneration: input.appGeneration,
    clientId: input.clientId,
    tokenEndpoint: input.tokenEndpoint,
  };
}

/** Whether two custom API sign-in bindings name the same app generation and client. */
export function sameCustomApiAppClient(
  a: ConnectionOAuthClient | null | undefined,
  b: CustomApiAppConnectionOAuthClient,
): boolean {
  return (
    a?.source === "custom_api_app" &&
    a.providerDomain === b.providerDomain &&
    a.appGeneration === b.appGeneration &&
    a.clientId === b.clientId &&
    a.tokenEndpoint === b.tokenEndpoint
  );
}

/**
 * HTTP Basic client authentication as RFC 6749 section 2.3.1 defines it: the
 * client ID and secret are each `application/x-www-form-urlencoded` first,
 * so an ID or secret holding `:`, `+`, `%` or spaces reaches the server intact.
 */
export function formEncodedBasicAuthorization(clientId: string, clientSecret: string): string {
  const encode = (value: string) => new URLSearchParams([["", value]]).toString().slice(1);
  return `Basic ${Buffer.from(`${encode(clientId)}:${encode(clientSecret)}`).toString("base64")}`;
}

export type OAuthTokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

/** A client the deployment configures, as a refresh may use it now. */
export type OperatorOAuthClient = {
  key: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod;
  /**
   * Origins its token endpoint belongs to, when the provider fixes them. Absent
   * for clients configured per authorization server, whose endpoint only the
   * connect flow's discovery knows.
   */
  tokenEndpointOrigins?: readonly string[];
};

export const OPERATOR_OAUTH_CLIENT_KEYS = {
  slack: "slack",
  microsoftDynamics: "microsoft-dynamics",
  fiken: "fiken",
  githubPersonal: "github-personal",
} as const;

const INTEGRATIONS_CLIENT_KEY_PREFIX = "integrations:";

/** Key of a client from OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON, by its configured key. */
export function integrationsOperatorOAuthClientKey(configKey: string): string {
  return `${INTEGRATIONS_CLIENT_KEY_PREFIX}${configKey}`;
}

// Token endpoint origins of well-known authorization servers that operators
// configure in OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON, keyed by issuer origin.
const KNOWN_ISSUER_TOKEN_ENDPOINT_ORIGINS: Readonly<Record<string, readonly string[]>> = {
  "https://accounts.google.com": ["https://oauth2.googleapis.com"],
  "https://login.microsoftonline.com": ["https://login.microsoftonline.com"],
};

function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function configuredIntegrationsClients(settings: Settings) {
  try {
    return parseIntegrationsOauthClientsJson(settings.integrationsOauthClientsJson);
  } catch {
    return {};
  }
}

/** Every client the deployment configures, deployment-managed ones first. */
export function operatorOAuthClients(settings: Settings): OperatorOAuthClient[] {
  const clients: OperatorOAuthClient[] = [];
  const add = (
    key: string,
    clientId: string | undefined,
    clientSecret: string | undefined,
    tokenEndpointAuthMethod: OAuthTokenEndpointAuthMethod,
    tokenEndpointOrigins: readonly string[],
  ) => {
    const id = trimmed(clientId);
    const secret = trimmed(clientSecret);
    if (!id || !secret) return;
    clients.push({
      key,
      clientId: id,
      clientSecret: secret,
      tokenEndpointAuthMethod,
      tokenEndpointOrigins,
    });
  };
  add(
    OPERATOR_OAUTH_CLIENT_KEYS.slack,
    settings.slackClientId,
    settings.slackClientSecret,
    "client_secret_post",
    ["https://slack.com"],
  );
  add(
    OPERATOR_OAUTH_CLIENT_KEYS.microsoftDynamics,
    settings.microsoftDynamicsClientId,
    settings.microsoftDynamicsClientSecret,
    "client_secret_post",
    ["https://login.microsoftonline.com"],
  );
  add(
    OPERATOR_OAUTH_CLIENT_KEYS.fiken,
    settings.fikenClientId,
    settings.fikenClientSecret,
    "client_secret_basic",
    ["https://fiken.no"],
  );
  add(
    OPERATOR_OAUTH_CLIENT_KEYS.githubPersonal,
    settings.githubPersonalOauthClientId,
    settings.githubPersonalOauthClientSecret,
    "client_secret_post",
    ["https://github.com"],
  );
  for (const [configKey, entry] of Object.entries(configuredIntegrationsClients(settings))) {
    const clientId = trimmed(entry.clientId);
    if (!clientId) continue;
    const clientSecret = trimmed(entry.clientSecret);
    const issuerOrigin = originOf(configKey.replace(/\/+$/, ""));
    const tokenEndpointOrigins = issuerOrigin
      ? KNOWN_ISSUER_TOKEN_ENDPOINT_ORIGINS[issuerOrigin]
      : undefined;
    clients.push({
      key: integrationsOperatorOAuthClientKey(configKey),
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      tokenEndpointAuthMethod:
        entry.tokenEndpointAuthMethod === "none" && clientSecret
          ? "client_secret_post"
          : entry.tokenEndpointAuthMethod,
      ...(tokenEndpointOrigins ? { tokenEndpointOrigins } : {}),
    });
  }
  return clients;
}

/** The configured client a connection names, as it is configured now. */
export function operatorOAuthClient(settings: Settings, key: string): OperatorOAuthClient | null {
  const clients = operatorOAuthClients(settings);
  const exact = clients.find((client) => client.key === key);
  if (exact) return exact;
  // A configured issuer key may gain or lose a trailing slash.
  if (!key.startsWith(INTEGRATIONS_CLIENT_KEY_PREFIX)) return null;
  const normalized = key.replace(/\/+$/, "");
  return (
    clients.find(
      (client) =>
        client.key.startsWith(INTEGRATIONS_CLIENT_KEY_PREFIX) &&
        client.key.replace(/\/+$/, "") === normalized,
    ) ?? null
  );
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function sameSecret(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseConnectionOAuthClient(value: unknown): ConnectionOAuthClient | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.source === "connection") {
    return ownConnectionOAuthClient({
      clientId: stringValue(record.clientId),
      tokenEndpoint: stringValue(record.tokenEndpoint),
    });
  }
  if (record.source === "custom_api_app") {
    const providerDomain = stringValue(record.providerDomain);
    const clientId = stringValue(record.clientId);
    const tokenEndpoint = stringValue(record.tokenEndpoint);
    // A binding without a generation still names the app, and matches no
    // live one, so its refresh fails closed instead of falling back to the
    // connection's own client.
    return providerDomain && clientId && tokenEndpoint
      ? customApiAppConnectionOAuthClient({
          providerDomain,
          appGeneration: stringValue(record.appGeneration) ?? "",
          clientId,
          tokenEndpoint,
        })
      : null;
  }
  if (record.source !== "operator") return null;
  const key = stringValue(record.key);
  const clientId = stringValue(record.clientId);
  const tokenEndpoint = stringValue(record.tokenEndpoint);
  return key && clientId && tokenEndpoint
    ? { source: "operator", key, clientId, tokenEndpoint }
    : null;
}

/** The client values a stored credential bundle (or its metadata) names. */
export type StoredOAuthClientValues = {
  clientId?: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: string;
  tokenEndpoint?: string;
};

/** A binding to the connection's own client, for the given stored values. */
export function ownConnectionOAuthClient(
  stored: { clientId?: string | undefined; tokenEndpoint?: string | undefined } = {},
): OwnConnectionOAuthClient {
  return {
    source: "connection",
    ...(stored.clientId ? { clientId: stored.clientId } : {}),
    ...(stored.tokenEndpoint ? { tokenEndpoint: stored.tokenEndpoint } : {}),
  };
}

export function storedOAuthClientValues(
  credential: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
): StoredOAuthClientValues {
  const clientId =
    stringValue(credential.client_id) ??
    stringValue(metadata.clientId) ??
    stringValue(metadata.client_id);
  const clientSecret = stringValue(credential.client_secret);
  const tokenEndpointAuthMethod = stringValue(credential.token_endpoint_auth_method);
  const tokenEndpoint =
    stringValue(credential.token_endpoint) ??
    stringValue(metadata.tokenEndpoint) ??
    stringValue(metadata.token_endpoint);
  return {
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
  };
}

/**
 * The configured client a connection saved before `oauth_client` existed was
 * authorized with, or null when nothing proves one. Equal client IDs prove
 * nothing: an authorization server can hand out any client ID. A client whose
 * provider fixes its token endpoint is proven by the stored endpoint lying
 * there, so its secret can only reach that provider. Any other client is
 * proven by the stored copy of its current secret, which only its own connect
 * flow wrote.
 */
export function inferOperatorOAuthClient(
  settings: Settings,
  stored: StoredOAuthClientValues,
): OperatorConnectionOAuthClient | null {
  const { clientId, clientSecret, tokenEndpoint } = stored;
  if (!clientId || !tokenEndpoint) return null;
  const endpointOrigin = originOf(tokenEndpoint);
  if (!endpointOrigin || !tokenEndpoint.startsWith("https://")) return null;
  for (const client of operatorOAuthClients(settings)) {
    if (client.clientId !== clientId) continue;
    const proven = client.tokenEndpointOrigins
      ? client.tokenEndpointOrigins.includes(endpointOrigin)
      : Boolean(
          client.clientSecret && clientSecret && sameSecret(client.clientSecret, clientSecret),
        );
    if (proven) return { source: "operator", key: client.key, clientId, tokenEndpoint };
  }
  return null;
}

/**
 * Whether a value stored with a connection is a configured client's ID or
 * secret. A connection that is not bound to that client must never send it.
 */
export function isOperatorOAuthClientMaterial(
  settings: Settings,
  stored: Pick<StoredOAuthClientValues, "clientId" | "clientSecret">,
): boolean {
  return operatorOAuthClients(settings).some(
    (client) =>
      (stored.clientId !== undefined && client.clientId === stored.clientId) ||
      (stored.clientSecret !== undefined &&
        client.clientSecret !== undefined &&
        sameSecret(client.clientSecret, stored.clientSecret)),
  );
}

/**
 * Whether a binding to a configured client still describes the stored
 * credential. It tolerates a credential that omits its client ID or token
 * endpoint (they live in metadata or the binding).
 */
export function operatorBindingMatchesCredential(
  binding: OperatorConnectionOAuthClient,
  stored: Pick<StoredOAuthClientValues, "clientId" | "tokenEndpoint">,
): boolean {
  return (
    (stored.clientId === undefined || stored.clientId === binding.clientId) &&
    (stored.tokenEndpoint === undefined || stored.tokenEndpoint === binding.tokenEndpoint)
  );
}

/**
 * Whether a binding still describes the stored credential. A release from
 * before `oauth_client` can replace the credential without touching the
 * binding; the replaced credential is then decided like a row saved before
 * bindings existed.
 *
 * A binding to the connection's own client must equal the stored client ID
 * and token endpoint exactly, including both being absent. A binding to a
 * custom API sign-in app must equal the stored client ID, which the sign-in
 * always writes (so, unlike an operator binding, a missing one is a replaced
 * credential). Its stored token endpoint is
 * `CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT`, or the binding's own, which
 * only unreleased builds of main between #9111 and the marker wrote (their
 * next refresh replaces it with the marker). A credential with none is a
 * replaced one: a release that reads no binding would take its token
 * endpoint from metadata.
 */
export function bindingMatchesCredential(
  binding: ConnectionOAuthClient,
  stored: Pick<StoredOAuthClientValues, "clientId" | "tokenEndpoint">,
): boolean {
  if (binding.source === "operator") return operatorBindingMatchesCredential(binding, stored);
  if (binding.source === "custom_api_app") {
    return (
      stored.clientId === binding.clientId &&
      (stored.tokenEndpoint === CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT ||
        stored.tokenEndpoint === binding.tokenEndpoint)
    );
  }
  return stored.clientId === binding.clientId && stored.tokenEndpoint === binding.tokenEndpoint;
}

/**
 * The client a refresh authenticates with: the stored binding while it
 * describes the stored credential, otherwise (a row saved before bindings
 * existed, or a credential an earlier release replaced) the one
 * `inferOperatorOAuthClient` proves, or else the connection's own client.
 *
 * A custom API sign-in app binding is matched against the credential alone:
 * metadata is not the sign-in's to vouch for (a release from before custom
 * API sign-in lets a member edit it), so a `tokenEndpoint` there can never
 * unbind the app and send the refresh token somewhere else.
 */
export function effectiveConnectionOAuthClient(
  settings: Settings,
  input: {
    oauthClient?: ConnectionOAuthClient | null | undefined;
    credential: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  },
): ConnectionOAuthClient {
  const stored = storedOAuthClientValues(input.credential, input.metadata);
  if (
    input.oauthClient &&
    bindingMatchesCredential(
      input.oauthClient,
      input.oauthClient.source === "custom_api_app"
        ? storedOAuthClientValues(input.credential)
        : stored,
    )
  ) {
    return input.oauthClient;
  }
  return inferOperatorOAuthClient(settings, stored) ?? ownConnectionOAuthClient(stored);
}

/**
 * The token endpoint a connection's grant is at: where its refresh goes
 * (`effectiveConnectionOAuthClient`). Disconnect revocation and the shared
 * grant check read it here, never from the credential directly: a custom API
 * sign-in's credential names `CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT`, and
 * only its binding holds the real endpoint.
 */
export function connectionGrantTokenEndpoint(
  settings: Settings,
  input: {
    oauthClient?: ConnectionOAuthClient | null | undefined;
    credential: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  },
): string | undefined {
  return effectiveConnectionOAuthClient(settings, input).tokenEndpoint;
}
