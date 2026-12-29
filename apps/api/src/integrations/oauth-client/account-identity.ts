import type { Settings } from "@opengeni/config";
import type { ConnectionMetadata } from "@opengeni/contracts";
import { isRecord } from "@opengeni/contracts/values";
import {
  type McpStreamableHttpClient,
  legacyMcpClientError,
  listOwnConnectionMetadata,
  mcpClientSentCredentials,
  withMcpStreamableHttpClient,
} from "@opengeni/core";
import {
  type Database,
  buildConnectionTokenResolver,
  getConnectionMetadata,
  listConnectionsMetadata,
  normalizeBearerScheme,
  transitionConnectionState,
} from "@opengeni/db";
import { OAUTH_MAX_RESPONSE_BYTES, readResponseJsonBounded } from "@opengeni/network";
import type { Observability } from "@opengeni/observability";
import { type JSONWebKeySet, createLocalJWKSet, jwtVerify } from "jose";
import type { decideOAuthAccountConnection } from "../oauth-account-identity";
import { reverifyLoginsBlockingNewAccount } from "../oauth-account-reverify";
import {
  type AccountIdentityContext,
  type AccountIdentityVerifier,
  GOOGLE_ID_TOKEN_ISSUERS,
  GOOGLE_JWKS_URL,
  GOOGLE_TOKENINFO_URL,
  type OAuthProviderProfile,
  accountIdentityVerifierFor,
  builtInOAuthProfileFor,
  googleSubjectFromClaims,
  stableAccountSubjectKeyFor,
} from "../oauth-profiles";
import {
  type OAuthCallbackDeadline,
  OAuthCallbackStageError,
  runCallbackDatabaseStage,
} from "./callback-deadline";
import { oauthEndpointUrl } from "./endpoints";
import { grantedScopes } from "./scopes";
import {
  cancelResponseBody,
  fetchOAuth,
  fetchOAuthMetadata,
  oauthPublicErrorFields,
} from "./start-deadline";
import {
  type AuthorizationServerMetadata,
  type OAuthStatePayload,
  type TokenResponse,
  stringArray,
  uniqueStrings,
} from "./types";

function logOAuthVerificationWarning(
  observability: Observability | undefined,
  error: OAuthCallbackStageError,
  _state: OAuthStatePayload,
): void {
  observability?.warn(
    "MCP OAuth tools/list verification failed after token exchange",
    oauthPublicErrorFields(error.cause),
  );
}

async function verifyMcpToolsList(
  settings: Settings,
  resource: string,
  token: TokenResponse,
  signal: AbortSignal,
  verification?: OAuthProviderProfile["remoteToolVerification"],
  identity?: AccountIdentityVerifier,
  identityBudgetMs: () => number = () => 0,
): Promise<{
  tools: Array<{ name: string; description?: string }>;
  identityCheck?: AccountIdentityCheck;
}> {
  const { tools, identityCheck } = await withMcpStreamableHttpClient(
    {
      url: resource,
      clientName: "opengeni-integration-verify",
      clientVersion: "0.1.0",
      timeoutMs: 10_000,
      requestInit: {
        headers: {
          authorization: `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
        },
      },
      fetch: (url, init) =>
        fetchOAuth(url.toString(), settings, {
          ...init,
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }),
    },
    async (client) => {
      const toolsResult = await client
        .listTools(undefined, { timeout: 10_000, maxTotalTimeout: 10_000 })
        .catch((error: unknown) => {
          throw legacyMcpClientError(error);
        });
      if (verification) {
        if (!toolsResult.tools.some((tool) => tool.name === verification.toolName))
          throw new Error("Required connector verification tool is unavailable");
        const result = await client.callTool(
          { name: verification.toolName, arguments: verification.arguments },
          { timeout: 10_000, maxTotalTimeout: 10_000 },
        );
        if (result.isError) throw new Error("Authenticated connector verification failed");
        // Discard file metadata. Setup retains only the successful proof and tool descriptors.
      }
      // Identity only labels and de-duplicates accounts: a failure leaves it unknown.
      const toolIdentity =
        identity?.kind === "mcp_tool"
          ? await accountIdentityWithRetry(
              (budgetMs) =>
                mcpToolAccountIdentity(
                  client,
                  identity,
                  toolsResult.tools.map((tool) => tool.name),
                  budgetMs,
                  signal,
                  { tokenResponse: token.raw },
                ),
              identityBudgetMs,
              signal,
            )
          : undefined;
      // The connection keeps these, and people in its workspace can read them.
      const listed = toolsResult.tools.map((tool) => ({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
      }));
      return {
        tools: (await mcpClientSentCredentials(client)?.redactTools(listed)) ?? listed,
        identityCheck: toolIdentity,
      };
    },
  );
  return { tools, ...(identityCheck ? { identityCheck } : {}) };
}

/** A verified identity, or the reason it stayed unknown (logged, never fatal). */
type AccountIdentityCheck =
  | { identity: Record<string, string>; failure?: never }
  | { identity?: never; failure: string };

/** Keep time for persisting the connection: identity never consumes the callback deadline. */
const IDENTITY_MAX_MS = 5_000;

const IDENTITY_RESERVE_MS = 5_000;

/** Identity failures that a second read can fix: a slow or briefly failing service. */
function transientIdentityFailure(failure: string): boolean {
  return (
    failure === "timeout" ||
    failure === "request_failed" ||
    failure === "tool_error" ||
    failure === "http_429" ||
    /^http_5\d\d$/u.test(failure)
  );
}

/**
 * Reads an account's identity, and once more when the first read failed in a
 * way a second can fix. An account saved without its identity can't be told
 * apart from the next one connected, so one slow answer shouldn't decide that.
 * Each read gets what `budgetMs` allows when it starts, which keeps the
 * callback's reserve; nothing is retried after the request was aborted.
 * Exported for tests.
 */
export async function accountIdentityWithRetry(
  read: (budgetMs: number) => Promise<AccountIdentityCheck>,
  budgetMs: () => number,
  signal: AbortSignal,
): Promise<AccountIdentityCheck> {
  const first = await read(budgetMs());
  if (!first.failure || !transientIdentityFailure(first.failure) || signal.aborted) return first;
  const remaining = budgetMs();
  if (remaining <= 0) return first;
  const second = await read(remaining);
  return second.failure ? first : second;
}

/** Exported for tests. */
export async function mcpToolAccountIdentity(
  client: McpStreamableHttpClient,
  identity: Extract<AccountIdentityVerifier, { kind: "mcp_tool" }>,
  listedTools: readonly string[],
  budgetMs: number,
  signal: AbortSignal,
  context: AccountIdentityContext = { tokenResponse: {} },
): Promise<AccountIdentityCheck> {
  if (identity.calls.some((call) => !call.optional && !listedTools.includes(call.toolName)))
    return { failure: "tool_missing" };
  if (budgetMs <= 0) return { failure: "budget_exhausted" };
  // One budget covers every call; an optional call that cannot run adds nothing.
  const deadline = Date.now() + budgetMs;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]);
  const payloads: Record<string, unknown>[] = [];
  // Why an optional call added nothing, reported if identity then stays unknown.
  let optionalFailure: string | undefined;
  for (const call of identity.calls) {
    const remainingMs = deadline - Date.now();
    if (!listedTools.includes(call.toolName) || remainingMs <= 0) {
      if (!call.optional) return { failure: "budget_exhausted" };
      optionalFailure ??= remainingMs <= 0 ? "budget_exhausted" : "tool_missing";
      payloads.push({});
      continue;
    }
    try {
      const result = await client.callTool(
        { name: call.toolName, arguments: call.arguments },
        { timeout: remainingMs, maxTotalTimeout: remainingMs, signal: budget },
      );
      if (result.isError && !call.optional) return { failure: "tool_error" };
      if (result.isError) optionalFailure ??= "tool_error";
      payloads.push(result.isError ? {} : mcpToolResultObject(result));
    } catch (error) {
      if (!call.optional) return { failure: identityFailureReason(error) };
      optionalFailure ??= identityFailureReason(error);
      payloads.push({});
    }
  }
  try {
    return { identity: identity.validateIdentity(payloads, context) };
  } catch (error) {
    // A required call answered, so its payload is what failed; only when every call is
    // optional (Notion) does the optional failure explain the missing identity.
    const allOptional = identity.calls.every((call) => call.optional);
    return {
      failure: (allOptional ? optionalFailure : undefined) ?? identityFailureReason(error),
    };
  }
}

function identityFailureReason(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
    return "timeout";
  if (error instanceof Error && /verification failed/u.test(error.message))
    return "invalid_identity";
  // jose reports a rejected signature, issuer, audience or expiry with ERR_J* codes.
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string" && code.startsWith("ERR_J")) return "invalid_identity";
  return "request_failed";
}

/** A tool result's object payload: structured content, else a JSON text block. */
function mcpToolResultObject(result: {
  structuredContent?: unknown;
  content?: unknown;
}): Record<string, unknown> {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const blocks = Array.isArray(result.content) ? result.content : [];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(block.text);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Not JSON; try the next block.
    }
  }
  return {};
}

/**
 * The stable account ID of a sign-in whose account was just verified, for the
 * services that have one (see stableAccountSubjectKeyFor): from the ID token
 * Google returns for "openid", verified with Google's published keys, else
 * from Google's token info for the new access token. Either is accepted only
 * for our own client. Bounded; any failure leaves it unknown, and the verified
 * email still identifies the account as it did before. Exported for tests.
 */
export async function stableAccountIdentity(
  observability: Observability | undefined,
  settings: Settings,
  state: Pick<OAuthStatePayload, "mcpUrl">,
  token: Pick<TokenResponse, "accessToken" | "raw">,
  clientId: string,
  deadline: Pick<OAuthCallbackDeadline, "signal" | "remainingMs">,
): Promise<Record<string, string>> {
  const subjectKey = stableAccountSubjectKeyFor(state.mcpUrl);
  const budgetMs = Math.min(IDENTITY_MAX_MS, deadline.remainingMs() - IDENTITY_RESERVE_MS);
  if (!subjectKey || budgetMs <= 0) return {};
  const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(budgetMs)]);
  const readJson = async (url: string, init: RequestInit, label: string) => {
    const response = await fetchOAuth(url, settings, { ...init, signal });
    if (!response.ok) {
      await cancelResponseBody(response);
      throw new Error(`${label} returned HTTP ${response.status}`);
    }
    const payload = await readResponseJsonBounded<Record<string, unknown>>(
      response,
      OAUTH_MAX_RESPONSE_BYTES,
      label,
      { signal },
    );
    return isRecord(payload) ? payload : {};
  };
  const idToken = token.raw.id_token;
  try {
    if (typeof idToken === "string" && idToken) {
      try {
        const jwks = await readJson(
          GOOGLE_JWKS_URL,
          { method: "GET", headers: { accept: "application/json" } },
          "Google signing keys",
        );
        const keys = jwks as unknown as JSONWebKeySet;
        const { payload } = await jwtVerify(idToken, createLocalJWKSet(keys), {
          issuer: GOOGLE_ID_TOKEN_ISSUERS,
          audience: clientId,
          algorithms: ID_TOKEN_ALGORITHMS,
        });
        return { [subjectKey]: googleSubjectFromClaims(payload, clientId) };
      } catch (error) {
        // An ID token that can't be checked proves nothing; Google's token
        // info for the access token from the same exchange still can.
        observability?.warn("MCP OAuth ID token unverified; reading Google token info", {
          reason: identityFailureReason(error),
        });
      }
    }
    // POSTed so the token never appears in a URL.
    const info = await readJson(
      GOOGLE_TOKENINFO_URL,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ access_token: token.accessToken }).toString(),
      },
      "Google token info",
    );
    return { [subjectKey]: googleSubjectFromClaims(info, clientId) };
  } catch (error) {
    observability?.warn("MCP OAuth stable account identity stayed unknown", {
      reason: identityFailureReason(error),
    });
    return {};
  }
}

/** Reviewed authenticated REST identity read; any failure leaves identity unknown. */
async function verifyHttpAccountIdentity(
  settings: Settings,
  identity: Extract<AccountIdentityVerifier, { kind: "http" }>,
  authorization: string,
  context: AccountIdentityContext,
  budgetMs: number,
  outer: AbortSignal,
): Promise<AccountIdentityCheck> {
  if (budgetMs <= 0) return { failure: "budget_exhausted" };
  const signal = AbortSignal.any([outer, AbortSignal.timeout(budgetMs)]);
  try {
    const response = await fetchOAuth(identity.url, settings, {
      method: "GET",
      signal,
      headers: { authorization },
    });
    if (!response.ok) {
      await cancelResponseBody(response);
      return { failure: `http_${response.status}` };
    }
    const payload = await readResponseJsonBounded<Record<string, unknown>>(
      response,
      OAUTH_MAX_RESPONSE_BYTES,
      "Connector account verification",
      { signal },
    );
    return { identity: identity.validateIdentity([payload], context) };
  } catch (error) {
    return { failure: identityFailureReason(error) };
  }
}

/**
 * The account a stored login belongs to, read with its own stored credentials
 * through the service's reviewed identity verifier, as a new sign-in's account
 * is read. Undefined when the service has no verifier, the credentials can't
 * be used, or the read fails; never throws for an unusable login.
 */
async function storedLoginAccountIdentity(
  db: Database,
  settings: Settings,
  login: ConnectionMetadata,
  budgetMs: () => number,
  outer: AbortSignal,
): Promise<{ identity: Record<string, string> | undefined; version: number } | undefined> {
  const mcpUrl = login.metadata.mcpUrl;
  if (typeof mcpUrl !== "string" || !mcpUrl) return undefined;
  const identity = accountIdentityVerifierFor(mcpUrl);
  if (!identity) return undefined;
  const startBudget = budgetMs();
  if (startBudget <= 0) return undefined;
  const signal = AbortSignal.any([outer, AbortSignal.timeout(startBudget)]);
  const abandoned = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  abandoned.catch(() => {});
  const resolved = await Promise.race([
    buildConnectionTokenResolver(
      db,
      settings,
    )({
      workspaceId: login.workspaceId,
      ...(login.subjectId ? { subjectId: login.subjectId } : {}),
      serverId: `account-identity:${login.id}`,
      toolName: "tools/list",
      connectionRef: {
        providerDomain: login.providerDomain,
        kind: "oauth2",
        connectionId: login.id,
        subjectScope: login.subjectId ? "subject" : "workspace",
      },
      destinationUrl: mcpUrl,
    }),
    abandoned,
  ]);
  if (resolved.status !== "ok") return undefined;
  const authorization = Object.entries(resolved.headers).find(
    ([name]) => name.toLowerCase() === "authorization",
  )?.[1];
  if (!authorization) return undefined;
  // The row as it stands with the credentials just resolved (after any token
  // refresh): the account is recorded only while the row is still this one.
  const checked = await getConnectionMetadata(db, login.workspaceId, login.id, login.subjectId);
  if (!checked || checked.status !== "active") return undefined;
  const context: AccountIdentityContext = { tokenResponse: {} };
  const check =
    identity.kind === "http"
      ? await accountIdentityWithRetry(
          (ms) => verifyHttpAccountIdentity(settings, identity, authorization, context, ms, signal),
          budgetMs,
          signal,
        )
      : await withMcpStreamableHttpClient(
          {
            url: mcpUrl,
            clientName: "opengeni-integration-verify",
            clientVersion: "0.1.0",
            timeoutMs: startBudget,
            requestInit: { headers: { authorization } },
            fetch: (url, init) =>
              fetchOAuth(url.toString(), settings, {
                ...init,
                signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
              }),
          },
          async (client) => {
            const listed = await client.listTools(undefined, {
              timeout: startBudget,
              maxTotalTimeout: startBudget,
              signal,
            });
            return await accountIdentityWithRetry(
              (ms) =>
                mcpToolAccountIdentity(
                  client,
                  identity,
                  listed.tools.map((tool) => tool.name),
                  ms,
                  signal,
                  context,
                ),
              budgetMs,
              signal,
            );
          },
        );
  return { identity: check.identity, version: checked.version };
}

/**
 * Before a new, verified account is decided, check again the person's earlier
 * logins of this service that were never confirmed, which would otherwise make
 * it read as account_reconnect_required (see oauth-account-reverify.ts). Best
 * effort: any failure leaves the stored logins, and so today's decision, as
 * they were.
 */
export async function reverifyLoginsBeforeDecision(
  observability: Observability | undefined,
  db: Database,
  settings: Settings,
  state: OAuthStatePayload,
  deadline: OAuthCallbackDeadline,
  decision: Omit<Parameters<typeof decideOAuthAccountConnection>[0], "accounts">,
): Promise<void> {
  try {
    const accounts = await runCallbackDatabaseStage(deadline, "reverify", db, async (scopedDb) => {
      const byId = new Map<string, ConnectionMetadata>(
        (await listConnectionsMetadata(scopedDb, state.workspaceId, state.subjectId)).map(
          (connection) => [connection.id, connection] as const,
        ),
      );
      for (const connection of await listOwnConnectionMetadata(scopedDb, {
        accountId: state.accountId,
        workspaceId: state.workspaceId,
        subjectId: state.subjectId,
        reach: "anywhere",
        includeInactive: true,
      }))
        byId.set(connection.id, connection);
      return [...byId.values()];
    });
    const identityBudgetMs = () =>
      Math.min(IDENTITY_MAX_MS, deadline.remainingMs() - IDENTITY_RESERVE_MS);
    const checkedVersions = new Map<string, number>();
    const confirmed = await reverifyLoginsBlockingNewAccount({
      decision: { ...decision, accounts },
      verify: async (login) => {
        const checked = await storedLoginAccountIdentity(
          db,
          settings,
          login,
          identityBudgetMs,
          deadline.signal,
        );
        if (checked) checkedVersions.set(login.id, checked.version);
        return checked?.identity;
      },
      save: async (login, identity) => {
        // Record the account only on the row version whose credentials were
        // checked, so a reconnect to another account meanwhile is never
        // labelled with the earlier account.
        const current = await getConnectionMetadata(
          db,
          login.workspaceId,
          login.id,
          login.subjectId,
        );
        if (!current || current.status !== "active") return false;
        if (current.version !== checkedVersions.get(login.id)) return false;
        return !!(await transitionConnectionState(db, {
          workspaceId: current.workspaceId,
          connectionId: current.id,
          visibleToSubjectId: current.subjectId,
          expectedVersion: current.version,
          metadata: { ...current.metadata, ...identity },
        }));
      },
      onFailure: (_login, error) =>
        observability?.warn("MCP OAuth earlier login stayed unconfirmed", {
          reason: identityFailureReason(error),
        }),
    });
    if (confirmed)
      observability?.info("MCP OAuth confirmed earlier logins before adding an account", {
        confirmed,
      });
  } catch (error) {
    observability?.warn("MCP OAuth earlier logins were not checked again", {
      reason: identityFailureReason(error),
    });
  }
}

/** OpenID Connect endpoints from authorization server metadata, when they pass
 * the same endpoint checks as every other OAuth URL. */
function advertisedOidcEndpoints(
  metadata: Record<string, unknown>,
  settings: Settings,
): { oidcUserinfoEndpoint?: string; oidcJwksUri?: string } {
  const endpoint = (value: unknown, label: string) => {
    if (typeof value !== "string" || !value) return undefined;
    try {
      return oauthEndpointUrl(value, settings, label);
    } catch {
      return undefined;
    }
  };
  const userinfo = endpoint(metadata.userinfo_endpoint, "OpenID Connect userinfo endpoint");
  const jwks = endpoint(metadata.jwks_uri, "OpenID Connect JWKS");
  return {
    ...(userinfo ? { oidcUserinfoEndpoint: userinfo } : {}),
    ...(jwks ? { oidcJwksUri: jwks } : {}),
  };
}

/** A profile or reviewed verifier already identifies this connection's account. */
export function profileIdentifiesAccounts(
  profile: OAuthProviderProfile | null | undefined,
  mcpUrl: string,
): boolean {
  return Boolean(
    profile?.accountIdentityMetadataKeys ||
    profile?.localToolVerification ||
    accountIdentityVerifierFor(mcpUrl),
  );
}

const OIDC_DISCOVERY_MAX_MS = 3_000;

/**
 * The OpenID Connect scopes and endpoints an authorization server advertises:
 * "openid" (plus "email" when listed) and its userinfo endpoint or signing keys.
 * Some servers publish the keys only in their OpenID configuration, which is
 * read once, bounded, and only when it names the same issuer. Never fatal.
 * Exported for tests.
 */
export async function advertisedOidc(
  as: AuthorizationServerMetadata,
  settings: Settings,
  outer: AbortSignal,
): Promise<{
  scopes: string[];
  endpoints: { oidcUserinfoEndpoint?: string; oidcJwksUri?: string };
} | null> {
  const supported = stringArray(as.raw.scopes_supported);
  if (!supported.includes("openid")) return null;
  let endpoints = advertisedOidcEndpoints(as.raw, settings);
  if (!endpoints.oidcUserinfoEndpoint && !endpoints.oidcJwksUri) {
    const signal = AbortSignal.any([outer, AbortSignal.timeout(OIDC_DISCOVERY_MAX_MS)]);
    const issuer = new URL(as.issuer);
    const path = issuer.pathname.replace(/\/+$/u, "");
    for (const url of uniqueStrings([
      `${as.issuer.replace(/\/+$/u, "")}/.well-known/openid-configuration`,
      `${issuer.origin}/.well-known/openid-configuration${path}`,
    ])) {
      try {
        const fetched = await fetchOAuthMetadata(url, settings, signal);
        if (fetched.status !== "present" || fetched.document.issuer !== as.issuer) continue;
        endpoints = advertisedOidcEndpoints(fetched.document, settings);
        break;
      } catch {
        if (signal.aborted) break;
      }
    }
  }
  if (!endpoints.oidcUserinfoEndpoint && !endpoints.oidcJwksUri) return null;
  return {
    scopes: ["openid", ...(supported.includes("email") ? ["email"] : [])],
    endpoints,
  };
}

/**
 * Whether this sign-in can identify its account through OpenID Connect: no
 * profile or reviewed verifier identifies it, the server advertised userinfo or
 * signing keys, and "openid" was requested or granted (a server may leave it
 * out of the scopes it reports). Exported for tests.
 */
export function oidcIdentityEligible(
  state: Pick<
    OAuthStatePayload,
    "mcpUrl" | "oidcUserinfoEndpoint" | "oidcJwksUri" | "authorizeScopes"
  >,
  profile: OAuthProviderProfile | null | undefined,
  scopes: readonly string[],
): boolean {
  if (profileIdentifiesAccounts(profile, state.mcpUrl)) return false;
  return (
    (scopes.includes("openid") || state.authorizeScopes.includes("openid")) &&
    Boolean(state.oidcUserinfoEndpoint || state.oidcJwksUri)
  );
}

const TENANT_ISSUER_PLACEHOLDER = "{tenantid}";

/** An issuer with its `{tenantid}` template restored after URL normalization encoded it. */
export function tenantIssuerTemplate(issuer: string): string {
  return issuer.replace(/%7Btenantid%7D/giu, TENANT_ISSUER_PLACEHOLDER);
}

const ID_TOKEN_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
];

/** The stable subject plus display claims; never anything else from the token. */
function oidcClaimsIdentity(claims: Record<string, unknown>): Record<string, string> {
  const sub = claims.sub;
  if (typeof sub !== "string" || !sub.trim() || sub.length > 255)
    throw new Error("OpenID Connect account verification failed");
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const email = text(claims.email);
  const name = text(claims.name) ?? text(claims.preferred_username);
  return {
    oidcSubject: sub,
    ...(email ? { oidcEmail: email } : {}),
    ...(name ? { oidcName: name } : {}),
  };
}

/** An id_token signed by the issuer's advertised keys, for this client, unexpired. */
async function verifiedIdTokenIdentity(
  settings: Settings,
  state: Pick<OAuthStatePayload, "issuer" | "clientId" | "oidcJwksUri" | "oidcNonce">,
  idToken: string,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  const response = await fetchOAuth(state.oidcJwksUri!, settings, {
    method: "GET",
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new Error(`OpenID Connect keys returned HTTP ${response.status}`);
  }
  const jwks = await readResponseJsonBounded<JSONWebKeySet>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "OpenID Connect keys",
    { signal },
  );
  const issuer = tenantIssuerTemplate(state.issuer).replace(/\/+$/u, "");
  // A multi-tenant issuer (Microsoft Entra ID's `{tenantid}` template) is
  // checked after the signature, against the token's own tenant.
  const tenantTemplate = issuer.includes(TENANT_ISSUER_PLACEHOLDER);
  const { payload } = await jwtVerify(idToken, createLocalJWKSet(jwks), {
    ...(tenantTemplate ? {} : { issuer: [issuer, `${issuer}/`] }),
    audience: state.clientId,
    algorithms: ID_TOKEN_ALGORITHMS,
  });
  if (tenantTemplate) {
    const tenant = typeof payload.tid === "string" ? payload.tid : "";
    const expected = issuer.replace(TENANT_ISSUER_PLACEHOLDER, tenant);
    if (!/^[0-9a-f-]{36}$/iu.test(tenant) || payload.iss?.replace(/\/+$/u, "") !== expected)
      throw new Error("OpenID Connect account verification failed");
  }
  // A nonce we sent must come back, so an id_token from another sign-in can't be replayed.
  if (state.oidcNonce && payload.nonce !== state.oidcNonce)
    throw new Error("OpenID Connect account verification failed");
  return oidcClaimsIdentity(payload as Record<string, unknown>);
}

/**
 * Generic OpenID Connect account identity: a verified id_token from the token
 * response, else the advertised userinfo endpoint read with the new access
 * token. Bounded like every identity read; any failure leaves it unknown.
 * Exported for tests.
 */
export async function oidcAccountIdentity(
  settings: Settings,
  state: Pick<
    OAuthStatePayload,
    "issuer" | "clientId" | "oidcUserinfoEndpoint" | "oidcJwksUri" | "oidcNonce"
  >,
  token: Pick<TokenResponse, "accessToken" | "tokenType" | "raw">,
  budgetMs: number,
  outer: AbortSignal,
): Promise<AccountIdentityCheck> {
  if (budgetMs <= 0) return { failure: "budget_exhausted" };
  const signal = AbortSignal.any([outer, AbortSignal.timeout(budgetMs)]);
  let failure = "oidc_unavailable";
  const idToken = token.raw.id_token;
  if (typeof idToken === "string" && idToken && state.oidcJwksUri) {
    try {
      return { identity: await verifiedIdTokenIdentity(settings, state, idToken, signal) };
    } catch (error) {
      failure = `id_token_${identityFailureReason(error)}`;
    }
  }
  if (!state.oidcUserinfoEndpoint) return { failure };
  try {
    const response = await fetchOAuth(state.oidcUserinfoEndpoint, settings, {
      method: "GET",
      signal,
      headers: {
        accept: "application/json",
        authorization: `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
      },
    });
    if (!response.ok) {
      await cancelResponseBody(response);
      return { failure: `userinfo_http_${response.status}` };
    }
    const claims = await readResponseJsonBounded<Record<string, unknown>>(
      response,
      OAUTH_MAX_RESPONSE_BYTES,
      "OpenID Connect userinfo",
      { signal },
    );
    return { identity: oidcClaimsIdentity(isRecord(claims) ? claims : {}) };
  } catch (error) {
    return { failure: `userinfo_${identityFailureReason(error)}` };
  }
}

export async function verifyMcpToolsListNonFatal(
  observability: Observability | undefined,
  settings: Settings,
  state: OAuthStatePayload,
  token: TokenResponse,
  deadline: OAuthCallbackDeadline,
  scopes: readonly string[],
): Promise<{
  metadata:
    | { status: "ok"; checkedAt: string; toolCount: number }
    | { status: "failed"; checkedAt: string; reason: string };
  tools?: Array<{ name: string; description?: string }>;
  providerIdentity?: Record<string, string>;
  /** Set when this sign-in used generic OpenID Connect identity, even if it failed. */
  identityMethod?: "oidc";
  connectionStatus?: "needs_reauth";
}> {
  let grantRejected = false;
  const oidc = oidcIdentityEligible(state, builtInOAuthProfileFor(state), scopes);
  try {
    const profile = builtInOAuthProfileFor(state);
    const local = profile?.localToolVerification;
    let providerIdentity: Record<string, string> | undefined;
    const tools = await deadline.run("tools_list", async (signal) => {
      if (!local || state.mcpUrl !== profile?.requireExactMcpUrl?.url) {
        const identity = local ? undefined : accountIdentityVerifierFor(state.mcpUrl);
        const identityBudgetMs = () =>
          Math.min(IDENTITY_MAX_MS, deadline.remainingMs() - IDENTITY_RESERVE_MS);
        const verified = await verifyMcpToolsList(
          settings,
          state.mcpUrl,
          token,
          signal,
          profile?.remoteToolVerification,
          identity,
          identityBudgetMs,
        );
        const identityCheck =
          identity?.kind === "http"
            ? await accountIdentityWithRetry(
                (budgetMs) =>
                  verifyHttpAccountIdentity(
                    settings,
                    identity,
                    `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
                    { tokenResponse: token.raw },
                    budgetMs,
                    signal,
                  ),
                identityBudgetMs,
                signal,
              )
            : oidc
              ? await oidcAccountIdentity(settings, state, token, identityBudgetMs(), signal)
              : verified.identityCheck;
        providerIdentity = identityCheck?.identity;
        if (identityCheck?.failure)
          observability?.warn("MCP OAuth account identity stayed unknown", {
            reason: identityCheck.failure,
          });
        return verified.tools;
      }
      const response = await fetchOAuth(local.url, settings, {
        method: local.method ?? "POST",
        signal,
        headers: {
          authorization: `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
        },
      });
      if (!response.ok) {
        await cancelResponseBody(response);
        throw new Error("Connector token verification failed");
      }
      const payload = await readResponseJsonBounded<Record<string, unknown>>(
        response,
        OAUTH_MAX_RESPONSE_BYTES,
        "Connector token verification",
        { signal },
      );
      grantRejected = local.isRejectedGrant?.(payload) ?? false;
      providerIdentity = local.validateIdentity(payload);
      const verifiedTools = local.toolsForScopes(
        grantedScopes(token.scopeText, state.authorizeScopes, profile),
        settings,
      );
      if (local.required && verifiedTools.length === 0)
        throw new Error("Connector verification did not report an authorized tool scope");
      return verifiedTools;
    });
    return {
      metadata: {
        status: "ok",
        checkedAt: new Date().toISOString(),
        toolCount: tools.length,
      },
      tools,
      ...(providerIdentity ? { providerIdentity } : {}),
      ...(oidc ? { identityMethod: "oidc" as const } : {}),
    };
  } catch (error) {
    const staged =
      error instanceof OAuthCallbackStageError
        ? error
        : new OAuthCallbackStageError("tools_list", "tools_list_failed", error);
    if (staged.reason === "timeout" && deadline.signal.aborted) {
      throw staged;
    }
    const profile = builtInOAuthProfileFor(state);
    if (profile?.localToolVerification?.required || profile?.remoteToolVerification) throw staged;
    logOAuthVerificationWarning(observability, staged, state);
    // OpenID Connect identity comes from the token response or the authorization
    // server, so a failed tools check doesn't stop it from naming the account.
    let providerIdentity: Record<string, string> | undefined;
    if (oidc && !deadline.signal.aborted) {
      const identityCheck = await oidcAccountIdentity(
        settings,
        state,
        token,
        Math.min(IDENTITY_MAX_MS, deadline.remainingMs() - IDENTITY_RESERVE_MS),
        deadline.signal,
      );
      providerIdentity = identityCheck.identity;
      if (identityCheck.failure)
        observability?.warn("MCP OAuth account identity stayed unknown", {
          reason: identityCheck.failure,
        });
    }
    return {
      metadata: {
        status: "failed",
        checkedAt: new Date().toISOString(),
        reason: staged.reason,
      },
      ...(providerIdentity ? { providerIdentity } : {}),
      ...(oidc ? { identityMethod: "oidc" as const } : {}),
      ...(grantRejected ? { connectionStatus: "needs_reauth" as const } : {}),
    };
  }
}
