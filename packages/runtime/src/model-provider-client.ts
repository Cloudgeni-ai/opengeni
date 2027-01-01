import {
  assertInferenceResidencyForOtherRequest,
  assertInferenceResidencyForRequest,
  inferenceResidencyCacheKey,
  inferenceResidencyRequirement,
  type InferenceResidencyRequirement,
} from "./inference-residency";
import {
  configuredModels,
  deploymentAzureEntraCredential,
  deploymentAzureOpenAIIdentityCredential,
  deploymentAzureOpenAIIdentityAllowsEndpoint,
  isDirectOpenAiApiBaseUrl,
  opperMaxOutputTokens,
  type ResolvedModelProvider,
  type Settings,
} from "@opengeni/config";
import OpenAI from "openai";
import { createHash } from "node:crypto";
import { OPENAI_AGENTS_REQUEST_HEADERS } from "@openai/agents";
import {
  CODEX_RESPONSE_SDK_OUTER_TIMEOUT_MS,
  CODEX_PROVIDER_BASE_URL,
  codexResponsesTransport,
  codexSubscriptionFetch,
  warmCodexResponsesConnection,
  type CodexResponsesTransport,
} from "@opengeni/codex";
import {
  responsesTransport,
  OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
  isResponsesWarmup,
  responsesWarmupResponse,
  withResponsesContinuationAdmission,
  withModelTransportObservation,
  withResponsesWarmup,
} from "@opengeni/network/responses-websocket";
import {
  AzureEntraTokenError,
  sharedAzureEntraAccessTokenSource,
  type AzureEntraAccessTokenSource,
} from "@opengeni/network/azure-entra";
import {
  HTTP2_CONNECTION_LOST_CODES,
  modelEndpointFetch,
  modelProviderFetch,
  withModelProviderConnections,
} from "@opengeni/network";
import {
  COMPATIBLE_MODEL_NO_API_KEY,
  googleServiceAccountKeyOf,
  isVertexAiHost,
  vertexAiEndpointOf,
} from "@opengeni/contracts";
import {
  googleAccessTokenBearerFetch,
  sharedGoogleServiceAccountAccessTokenSource,
  type GoogleAccessTokenSource,
} from "@opengeni/network/google-service-account";
import {
  XAI_RESPONSE_SDK_OUTER_TIMEOUT_MS,
  xaiSubscriptionFetch,
} from "@opengeni/xai-subscription";

import type {
  McpLifecycleOutcome,
  McpLifecyclePhase,
  McpLifecyclePolicy,
  McpServerOrigin,
  McpToolCallOutcome,
  RuntimeMetricsHooks,
} from "./metrics";
import {
  OrganizationGatewayUnavailableError,
  OrganizationOpenRouterUnavailableError,
  OrganizationOpperUnavailableError,
  OrganizationOpenAIUnavailableError,
  OrganizationAzureOpenAIUnavailableError,
  WorkspaceGatewayUnavailableError,
  WorkspaceOpenRouterUnavailableError,
  WorkspaceOpperUnavailableError,
} from "./model-provider-errors";
import {
  azureModelRequestPolicy,
  chatModelRequestPolicy,
  compatibleCacheControlFallbackFetch,
  modelRequestPolicyForProvider,
  withStorelessResponses,
} from "./model-provider-request-policy";
import { isModelCallFetch, vercelGatewayRoutingFetch } from "./model-provider-transport";
import { bedrockChatFetch } from "./bedrock";
import { CursorSubscriptionReloginRequired, cursorSubscriptionFetch } from "./cursor-subscription";
import {
  ANTIGRAVITY_BASE_URL,
  antigravityModelFamilies,
  antigravitySubscriptionFetch,
  antigravityWireFetch,
  isAntigravityClientIdentity,
  AntigravitySubscriptionReloginRequired,
} from "@opengeni/antigravity-subscription";
import {
  ReplayableJsonBody,
  ReplayableJsonOpenAI,
  replayableJsonBodySource,
} from "./replayable-json-body";
import { withCacheableSystemPrompt } from "./responses-system-prompt";
import {
  recordModelTransportDispatched,
  recordModelTransportStarted,
  refuseModelTransport,
} from "./model-preparation-diagnostics";
import { captureProviderRequestBody } from "./model-request-capture";
import { observePromptCacheRequestBody } from "./prompt-cache-fingerprint";
import { streamIdleTimeoutModelFetch } from "./model-stream-idle-timeout";
import { withoutQuotaExhaustedRetries } from "./provider-quota";
import { invalidRequestSignatureOfResponse } from "./provider-invalid-request";
import { classifyProviderAccountRefusalResponse } from "./provider-quota";
import type { ProviderAccountRefusal } from "@opengeni/observability";
import {
  captureClaudeRequestToken,
  prepareClaudeSubscriptionRequest,
  type PreparedClaudeRequest,
} from "./claude-subscription-usage";

let runtimeMetricsHooks: RuntimeMetricsHooks | null = null;

export function configureRuntimeMetricsHooks(hooks: RuntimeMetricsHooks | null | undefined): void {
  runtimeMetricsHooks = hooks ?? null;
}

export function recordRuntimeMcpToolCallMetric(
  outcome: McpToolCallOutcome,
  tool: string,
  startedAt: number,
  origin: McpServerOrigin = "platform",
  group?: Parameters<NonNullable<RuntimeMetricsHooks["onMcpToolCall"]>>[0]["group"],
): void {
  const durationSeconds = Math.max(0, (performance.now() - startedAt) / 1_000);
  try {
    runtimeMetricsHooks?.onMcpToolCall?.({
      outcome,
      tool,
      durationSeconds,
      origin,
      ...(group ? { group } : {}),
    });
  } catch {
    // Metrics emission must never affect an MCP call or rewrite its result.
  }
}

export function recordRuntimeMcpLifecycleMetric(
  phase: McpLifecyclePhase,
  policy: McpLifecyclePolicy,
  outcome: McpLifecycleOutcome,
  startedAt: number,
  origin: McpServerOrigin = "platform",
): void {
  const durationSeconds = Math.max(0, (performance.now() - startedAt) / 1_000);
  try {
    runtimeMetricsHooks?.onMcpLifecycle?.({ phase, policy, outcome, durationSeconds, origin });
  } catch {
    // Metrics emission must never affect MCP connection lifecycle behavior.
  }
}

function azureApiKeyHeaders(apiKey: string, headers?: Record<string, string>) {
  // An explicitly configured bearer credential may be an Entra token. Do not
  // infer its kind from its contents or replace caller-owned authentication.
  if (Object.keys(headers ?? {}).some((name) => name.toLowerCase() === "authorization"))
    return headers;
  // Azure accepts this for HTTP and WebSocket upgrades. Bearer API keys can
  // redirect an upgrade to a URL containing the key instead of accepting it.
  return { Authorization: null, "api-key": apiKey, ...headers };
}

/**
 * Build an OpenAI client from settings for the configured provider. Mirrors the
 * client construction in configureOpenAI so a direct API call (the compaction
 * summarizer) uses the same Azure/OpenAI auth and base URL.
 */
export function buildOpenAIClientFromSettings(
  settings: Settings,
  providerId: string = settings.openaiProvider,
): OpenAI {
  const residency = inferenceResidencyRequirement(settings);
  if (settings.openaiProvider === "azure") {
    const baseURL = settings.azureOpenaiBaseUrl ?? azureDeploymentBaseUrl(settings);
    const identityTokenSource =
      settings.azureOpenaiAuthMode === "managed_identity"
        ? sharedAzureEntraAccessTokenSource({
            source: "managed_identity",
            clientId: settings.azureClientId,
          })
        : settings.azureOpenaiAuthMode === "workload_identity" ||
            settings.azureOpenaiAuthMode === "deployment_identity"
          ? sharedAzureEntraAccessTokenSource(deploymentAzureEntraCredential(settings)!)
          : null;
    const apiKey = settings.azureOpenaiApiKey ?? settings.azureOpenaiAdToken ?? "azure-ad-token";
    return new ReplayableJsonOpenAI(
      {
        apiKey,
        baseURL,
        maxRetries: settings.openaiMaxRetries,
        defaultQuery: azureOpenAIDefaultQuery(settings, baseURL),
        defaultHeaders: settings.azureOpenaiApiKey
          ? azureApiKeyHeaders(settings.azureOpenaiApiKey)
          : settings.azureOpenaiAdToken
            ? { Authorization: `Bearer ${settings.azureOpenaiAdToken}` }
            : undefined,
        fetch: sdkRetryingModelFetch(
          settings.openaiMaxRetries,
          streamIdleTimeoutModelFetch(
            providerId,
            modelStreamIdlePolicy(settings),
            instrumentedModelFetch(
              providerId,
              identityTokenSource
                ? azureEntraBearerFetch(openAIResponsesFetch(settings), identityTokenSource, false)
                : openAIResponsesFetch(settings),
              settings.openaiResponsesWebSocketEnabled,
              residency,
            ),
          ),
        ),
      },
      {
        modelRequestPolicy: (request) =>
          chatModelRequestPolicy(request) ?? azureModelRequestPolicy(request),
      },
    );
  }
  return new ReplayableJsonOpenAI(
    {
      apiKey: settings.openaiApiKey ?? process.env.OPENAI_API_KEY,
      ...(settings.openaiBaseUrl ? { baseURL: settings.openaiBaseUrl } : {}),
      maxRetries: settings.openaiMaxRetries,
      fetch: sdkRetryingModelFetch(
        settings.openaiMaxRetries,
        streamIdleTimeoutModelFetch(
          providerId,
          modelStreamIdlePolicy(settings),
          instrumentedModelFetch(
            providerId,
            openAIResponsesFetch(settings),
            settings.openaiResponsesWebSocketEnabled,
            residency,
          ),
        ),
      ),
    },
    {
      // Storeless only on the OpenAI platform; a compatible server keeps its own
      // `store` contract. The system prompt leads the cached prefix everywhere
      // (see systemPromptRoleForProvider for the role).
      modelRequestPolicy: isDirectOpenAiApiBaseUrl(settings.openaiBaseUrl)
        ? withCacheableSystemPrompt(withStorelessResponses(chatModelRequestPolicy))
        : withCacheableSystemPrompt(chatModelRequestPolicy, "system"),
    },
  );
}

/**
 * Effective generic stream stall bounds: a registry provider override wins
 * over the deployment default. Codex/SuperGrok/Anthropic own their transports.
 */
export function modelStreamIdlePolicy(
  settings: Pick<Settings, "modelStreamIdleTimeoutMs" | "modelStreamProgressTimeoutMs">,
  provider?: Pick<ResolvedModelProvider, "streamIdleTimeoutMs" | "streamProgressTimeoutMs">,
): { idleTimeoutMs: number; progressTimeoutMs: number } {
  return {
    idleTimeoutMs: provider?.streamIdleTimeoutMs ?? settings.modelStreamIdleTimeoutMs,
    progressTimeoutMs: provider?.streamProgressTimeoutMs ?? settings.modelStreamProgressTimeoutMs,
  };
}

/**
 * A client that lets the OpenAI SDK retry 429s must not replay an exhausted
 * provider quota: the refusal cannot clear within the SDK's backoff, and each
 * retry only delays the typed turn failure. Clients with SDK retries disabled
 * need no veto.
 */
function sdkRetryingModelFetch(maxRetries: number, inner: typeof fetch): typeof fetch {
  return maxRetries > 0 ? withoutQuotaExhaustedRetries(inner) : inner;
}

/**
 * One OpenAI client per deployment-scoped provider configuration, built lazily
 * and cached for the process. Workspace-connection providers are deliberately
 * rebuilt per immutable turn settings snapshot so a workspace key never enters
 * a cross-workspace cache. The built-in openai/azure provider reuses
 * buildOpenAIClientFromSettings verbatim (so its Azure AD/api-version/base-URL
 * construction stays byte-for-byte identical to configureOpenAI); a registry
 * provider gets a plain client pointed at its base URL with its resolved key,
 * the shared maxRetries budget, and its declared defaultQuery/defaultHeaders.
 * The cache key includes credential/configuration and Gateway request-policy
 * digests so a live database-catalog update cannot reuse a stale client while
 * unchanged concurrent turns still share one connection pool.
 */
const providerClientCache = new Map<string, OpenAI>();
// One process-wide pool of warm Codex Responses WebSockets, shared by every
// client that serves the subscription so a conversation keeps its connection.
let codexWebSocketTransport: CodexResponsesTransport | undefined;
function sharedCodexWebSocketTransport(): CodexResponsesTransport {
  codexWebSocketTransport ??= codexResponsesTransport((input, init) =>
    modelProviderFetch(input, init),
  );
  return codexWebSocketTransport;
}

// The same pool for the OpenAI API and Azure OpenAI's v1 API. Requests run
// inside withResponsesConversation get one connection per conversation; any
// other request, and any other host, goes over HTTP.
let openaiWebSocketTransport: CodexResponsesTransport | undefined;
function openAIResponsesFetch(settings: Settings): typeof globalThis.fetch {
  if (!settings.openaiResponsesWebSocketEnabled)
    return withModelProviderConnections(globalThis.fetch);
  openaiWebSocketTransport ??= responsesTransport(
    (input, init) => modelProviderFetch(input, init),
    {
      endpoint: OPENAI_RESPONSES_WEBSOCKET_ENDPOINT,
    },
  );
  return openaiWebSocketTransport as unknown as typeof globalThis.fetch;
}

/**
 * The transport for a Claude Messages provider. A subscription presents itself
 * as Claude Code, which offers only HTTP/1.1 and sends no warm-up requests, so
 * it uses the runtime's ordinary fetch. API-key providers share the warm
 * HTTP/2 connections.
 */
export function anthropicMessagesFetch(provider: ResolvedModelProvider): typeof globalThis.fetch {
  return provider.anthropic?.auth === "oauth"
    ? globalThis.fetch
    : withModelProviderConnections(globalThis.fetch);
}

/**
 * The transport for a workspace's own OpenAI-compatible endpoint (see
 * modelEndpointFetch): DNS-pinned, redirect-refusing, public HTTPS only
 * unless the deployment allows private model endpoints, and a localhost
 * endpoint reaches the computer a container runs on.
 */
export function compatibleModelEndpointFetch(settings: Settings): typeof globalThis.fetch {
  return modelEndpointFetch(settings);
}

/**
 * Opens the current Codex conversation's Responses WebSocket in the shared
 * pool ahead of its first model request. Call inside the turn's Codex request
 * context, only when the Codex WebSocket transport is enabled. Never throws.
 */
export async function warmCodexResponsesWebSocket(baseUrl?: string): Promise<void> {
  await warmCodexResponsesConnection(
    sharedCodexWebSocketTransport(),
    baseUrl ?? CODEX_PROVIDER_BASE_URL,
  );
}

/**
 * The headers the model SDK adds to every Responses request (its
 * `Agents/JavaScript <version>` User-Agent). They are part of the socket
 * handshake identity, so a warmed connection must carry the same. Exported by
 * our agents-openai patch and bundled statically: never a runtime lookup.
 */
export function openAIAgentsRequestHeaders(): Record<string, string> | null {
  const headers = OPENAI_AGENTS_REQUEST_HEADERS as Record<string, unknown> | undefined;
  if (!headers || typeof headers["User-Agent"] !== "string") return null;
  return headers as Record<string, string>;
}

export type OpenAIResponsesWarmupSkip =
  | "websocket_disabled"
  | "not_responses_api"
  | "subscription_provider"
  | "sdk_headers_unavailable"
  | "failed";

/**
 * Opens the current conversation's OpenAI or Azure OpenAI Responses WebSocket
 * ahead of its first model request, so the handshake overlaps the rest of turn
 * preparation. The provider's own client builds the request headers (including
 * the credential) exactly as for a model request, and the request stops at the
 * transport: nothing is sent to the provider. Call inside the turn's
 * conversation. Never throws; a route without a WebSocket does nothing.
 * `onSkipped` names why no warm-up was attempted, or that it failed.
 */
export async function warmOpenAIResponsesWebSocket(
  route: { provider: ResolvedModelProvider; client: OpenAI; upstreamModelId: string },
  settings: Settings,
  onSkipped?: (reason: OpenAIResponsesWarmupSkip, error?: unknown) => void,
): Promise<void> {
  const { provider, client, upstreamModelId: model } = route;
  const skip = (reason: OpenAIResponsesWarmupSkip, error?: unknown) => {
    try {
      onSkipped?.(reason, error);
    } catch {
      // Diagnostics never affect the turn.
    }
  };
  if (!settings.openaiResponsesWebSocketEnabled) return skip("websocket_disabled");
  if (provider.api !== "responses") return skip("not_responses_api");
  if (provider.kind === "codex-subscription" || provider.kind === "xai-subscription") {
    return skip("subscription_provider");
  }
  const headers = openAIAgentsRequestHeaders();
  if (!headers) return skip("sdk_headers_unavailable");
  try {
    await withResponsesWarmup(() =>
      client
        .post("/responses", {
          body: { model, input: [], stream: true },
          stream: true,
          maxRetries: 0,
          headers,
        })
        .asResponse(),
    );
  } catch (error) {
    // Only an optimization: the first request opens its own connection.
    skip("failed", error);
  }
}

function canonicalCacheJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input)
          .filter(([, child]) => child !== undefined)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, normalize(child)]),
      );
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

function providerClientCacheKey(
  provider: ResolvedModelProvider,
  settings: Settings,
  gatewayPolicies: ReadonlyMap<string, unknown> | undefined,
  opperOutputLimits?: ReadonlyMap<string, number>,
): string {
  const sortedRecord = (value: Record<string, string> | undefined) =>
    value
      ? Object.fromEntries(
          Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
        )
      : null;
  const apiKeyDigest = provider.apiKey
    ? createHash("sha256").update(provider.apiKey, "utf8").digest("hex")
    : null;
  const digest = createHash("sha256")
    .update(
      canonicalCacheJson({
        provider: {
          id: provider.id,
          kind: provider.kind,
          api: provider.api,
          wireProfile: provider.wireProfile,
          builtin: provider.builtin,
          baseUrl: provider.baseUrl ?? null,
          apiKeyDigest,
          compatibleAuthHeader: provider.compatibleAuthHeader ?? null,
          defaultQuery: sortedRecord(provider.defaultQuery),
          defaultHeaders: sortedRecord(provider.defaultHeaders),
          publicDefaultQueryNames: [...(provider.publicDefaultQueryNames ?? [])].sort(),
          publicDefaultHeaderNames: [...(provider.publicDefaultHeaderNames ?? [])].sort(),
        },
        gatewayPolicies: gatewayPolicies
          ? [...gatewayPolicies.entries()].sort(([left], [right]) => left.localeCompare(right))
          : null,
        ...(opperOutputLimits
          ? {
              opperOutputLimits: [...opperOutputLimits.entries()].sort(([left], [right]) =>
                left.localeCompare(right),
              ),
            }
          : {}),
        openaiMaxRetries: settings.openaiMaxRetries,
        residency: inferenceResidencyCacheKey(inferenceResidencyRequirement(settings)),
        streamIdlePolicy: modelStreamIdlePolicy(settings, provider),
        ...(provider.kind === "codex-subscription"
          ? { codexResponsesWebSocket: settings.codexResponsesWebSocketEnabled }
          : { openaiResponsesWebSocket: settings.openaiResponsesWebSocketEnabled }),
        builtin:
          provider.builtin && settings.openaiProvider === "azure"
            ? {
                azureOpenaiBaseUrl: settings.azureOpenaiBaseUrl ?? null,
                azureOpenaiEndpoint: settings.azureOpenaiEndpoint ?? null,
                azureOpenaiDeployment: settings.azureOpenaiDeployment ?? null,
                azureOpenaiApiVersion: settings.azureOpenaiApiVersion ?? null,
                usesAdToken: Boolean(settings.azureOpenaiAdToken && !settings.azureOpenaiApiKey),
                azureOpenaiAuthMode: settings.azureOpenaiAuthMode,
                azureIdentity: {
                  tenantId: settings.azureTenantId,
                  clientId: settings.azureClientId,
                  federatedTokenFile: settings.azureFederatedTokenFile,
                  authorityHost: settings.azureAuthorityHost,
                  clientSecretDigest: settings.azureClientSecret
                    ? createHash("sha256").update(settings.azureClientSecret).digest("hex")
                    : null,
                },
              }
            : null,
      }),
      "utf8",
    )
    .digest("hex");
  return `${provider.id}:${digest}`;
}

function cacheProviderClient(cacheKey: string, providerId: string, client: OpenAI): void {
  const prefix = `${providerId}:`;
  for (const existingKey of providerClientCache.keys()) {
    if (existingKey !== cacheKey && existingKey.startsWith(prefix)) {
      providerClientCache.delete(existingKey);
    }
  }
  providerClientCache.set(cacheKey, client);
}

const ANONYMOUS_PROVIDER_AUTHENTICATION_HEADERS = new Set([
  "api-key",
  "authorization",
  "cookie",
  "cookie2",
  "openai-organization",
  "openai-project",
  "proxy-authorization",
  "set-cookie",
  "x-api-key",
]);
const ANONYMOUS_PROVIDER_AUTHENTICATION_HEADER_PARTS = new Set([
  "apikey",
  "auth",
  "authorization",
  "bearer",
  "cookie",
  "credential",
  "password",
  "secret",
  "session",
  "signature",
  "token",
]);

function isAnonymousProviderAuthenticationHeader(name: string): boolean {
  const normalized = name.toLowerCase();
  if (ANONYMOUS_PROVIDER_AUTHENTICATION_HEADERS.has(normalized)) {
    return true;
  }
  const parts = normalized.split(/[-_.]/u);
  if (parts.some((part) => ANONYMOUS_PROVIDER_AUTHENTICATION_HEADER_PARTS.has(part))) {
    return true;
  }
  return (
    parts.includes("key") &&
    parts.some((part) => ["access", "api", "auth", "client", "credential", "secret"].includes(part))
  );
}

function withoutAuthenticationHeaders(inner: typeof fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const mergedHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => mergedHeaders.set(name, value));
    const headers = new Headers();
    mergedHeaders.forEach((value, name) => {
      if (!isAnonymousProviderAuthenticationHeader(name)) {
        headers.set(name, value);
      }
    });
    return await inner(input, { ...init, headers });
  }) as typeof fetch;
}

/**
 * Send the key as Azure OpenAI's documented `api-key` header instead of the
 * SDK's bearer, the same authentication the setup check uses, so a verified
 * organization deployment (or an OpenAI-compatible endpoint that takes its
 * key this way) is called exactly as it was checked.
 */
function azureApiKeyHeaderFetch(inner: typeof fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
    const authorization = headers.get("authorization");
    if (authorization && /^bearer /iu.test(authorization)) {
      headers.set("api-key", authorization.slice("bearer ".length));
      headers.delete("authorization");
    }
    return await inner(input, { ...init, headers });
  }) as typeof fetch;
}

/**
 * The cached Microsoft Entra ID token source for an organization Azure OpenAI
 * route that signs in without a key: the organization's own app, or the
 * deployment's identity only while the operator offers it. Null when the
 * route has no usable Entra credential, so it fails closed.
 */
function organizationAzureEntraTokenSource(
  provider: ResolvedModelProvider,
  settings: Settings,
): AzureEntraAccessTokenSource | null {
  const credential = provider.azureEntra;
  if (!credential || provider.kind !== "direct-azure-organization") return null;
  if (credential.source === "client_secret") {
    return sharedAzureEntraAccessTokenSource({
      tenantId: credential.tenantId,
      clientId: credential.clientId,
      clientSecret: credential.clientSecret,
    });
  }
  // The deployment's identity: its Entra app, or the host's managed identity
  // when the operator chose that. Null while it isn't offered.
  // Nor for a resource the operator didn't allow it to serve.
  const identity = deploymentAzureOpenAIIdentityCredential(settings);
  if (!identity || !deploymentAzureOpenAIIdentityAllowsEndpoint(settings, provider.baseUrl))
    return null;
  return sharedAzureEntraAccessTokenSource(identity);
}

/**
 * Sign each Azure OpenAI request (HTTP and the Responses WebSocket upgrade,
 * which takes its handshake headers from this request) with a current Entra
 * bearer token instead of the SDK's placeholder key. Tokens are renewed
 * before they expire; a token Azure still refuses (401) is discarded so the
 * next request signs in again, and the refusal is returned as is (model
 * request bodies are streams, so the request itself is not resent). A
 * credential Entra refuses answers as a 401 with the connection's
 * reconnect guidance, so the SDK neither retries it nor reports a
 * connection failure; a transient token failure still surfaces as one and
 * is retried like any network error.
 */
function azureEntraBearerFetch(
  inner: typeof fetch,
  tokenSource: AzureEntraAccessTokenSource,
  organizationCredential = true,
): typeof fetch {
  const send = async (
    input: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1],
    token: string,
  ) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
    headers.delete("api-key");
    headers.set("authorization", `Bearer ${token}`);
    return await inner(input, { ...init, headers });
  };
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let token: string;
    try {
      token = await tokenSource();
    } catch (error) {
      if (organizationCredential && error instanceof AzureEntraTokenError && !error.retryable)
        return azureEntraRefusedResponse();
      throw error;
    }
    const response = await send(input, init, token);
    if (response.status === 401) tokenSource.discard(token);
    return response;
  }) as typeof fetch;
}

function azureEntraRefusedResponse(): Response {
  return Response.json(
    {
      error: {
        message: new OrganizationAzureOpenAIUnavailableError().message,
        type: "invalid_request_error",
        code: "azure_entra_sign_in_refused",
      },
    },
    { status: 401 },
  );
}

/**
 * The cached Google access token source for a workspace's or organization's
 * OpenAI-compatible endpoint that is Vertex AI, which takes no long-lived
 * key: the endpoint's stored key is a Google service account key file, and
 * only access tokens made from it reach Vertex AI. Null for any other
 * endpoint. A Vertex AI endpoint without a usable service account key fails
 * closed, so the key file itself is never sent as a bearer.
 */
function vertexAiAccessTokenSource(
  provider: ResolvedModelProvider,
): GoogleAccessTokenSource | null {
  if (
    provider.kind !== "direct-compatible-workspace" &&
    provider.kind !== "direct-compatible-organization"
  )
    return null;
  if (!isVertexAiHost(provider.baseUrl)) return null;
  const key = vertexAiEndpointOf(provider.baseUrl)
    ? googleServiceAccountKeyOf(provider.apiKey)
    : null;
  if (!key)
    throw new Error(
      "This Vertex AI connection has no usable service account key. Reconnect it in Models.",
    );
  return sharedGoogleServiceAccountAccessTokenSource(key);
}

/**
 * The fetch that carries a workspace's or organization's OpenAI-compatible
 * endpoint requests over its pinned transport, signed the way the endpoint
 * signs in: a Google access token for Vertex AI (renewed before it expires),
 * the endpoint's own key as the SDK set it (a bearer) or, for an endpoint
 * that takes it so, as an `api-key` header, or no Authorization at all for an
 * endpoint connected without a key (the SDK's no-key marker never reaches the
 * wire).
 */
export function compatibleEndpointFetch(
  provider: ResolvedModelProvider,
  settings: Settings,
  transport: typeof fetch = compatibleModelEndpointFetch(settings),
): typeof fetch {
  const vertexAiTokenSource = vertexAiAccessTokenSource(provider);
  if (vertexAiTokenSource)
    return googleAccessTokenBearerFetch(
      transport,
      vertexAiTokenSource,
      vertexAiSignInRefusedResponse,
    );
  if (provider.apiKey === COMPATIBLE_MODEL_NO_API_KEY)
    return withoutAuthenticationHeaders(transport);
  return provider.compatibleAuthHeader === "api_key_header"
    ? azureApiKeyHeaderFetch(transport)
    : transport;
}

function vertexAiSignInRefusedResponse(): Response {
  return Response.json(
    {
      error: {
        message:
          "Google didn’t accept this Vertex AI connection’s service account key. Reconnect it in Models with a new key.",
        type: "invalid_request_error",
        code: "google_service_account_sign_in_refused",
      },
    },
    { status: 401 },
  );
}

/**
 * An authenticated fetch for a request the OpenAI SDK does not send (the
 * embeddings endpoint) to an organization OpenAI or Azure OpenAI route,
 * signed exactly as its model client signs: the organization's OpenAI key as
 * a bearer, Azure's key as the `api-key` header, or a current Microsoft Entra
 * ID token. A missing or revoked credential fails closed with the same
 * errors as {@link buildProviderClient}; nothing falls back to the
 * deployment's own credentials.
 */
export function organizationDirectProviderFetch(
  provider: ResolvedModelProvider,
  settings: Settings,
  inner: typeof fetch = withModelProviderConnections(globalThis.fetch),
): typeof fetch {
  const withHeaders = (headersToSet: Record<string, string>): typeof fetch =>
    (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(headersToSet)) headers.set(name, value);
      return await inner(input, { ...init, headers });
    }) as typeof fetch;
  if (provider.kind === "direct-openai-organization") {
    if (!provider.apiKey?.trim()) throw new OrganizationOpenAIUnavailableError();
    return withHeaders({ authorization: `Bearer ${provider.apiKey}` });
  }
  if (provider.kind === "direct-azure-organization") {
    if (provider.apiKey?.trim()) return withHeaders({ "api-key": provider.apiKey });
    const tokenSource = organizationAzureEntraTokenSource(provider, settings);
    if (!tokenSource) throw new OrganizationAzureOpenAIUnavailableError();
    return azureEntraBearerFetch(inner, tokenSource);
  }
  throw new Error(`Provider ${provider.id} is not an organization OpenAI or Azure OpenAI route`);
}

export function buildProviderClient(provider: ResolvedModelProvider, settings: Settings): OpenAI {
  const residency = inferenceResidencyRequirement(settings);
  if (provider.kind === "antigravity-subscription") {
    if (
      !settings.antigravitySubscriptionEnabled ||
      provider.baseUrl?.replace(/\/$/u, "") !== ANTIGRAVITY_BASE_URL
    )
      throw new AntigravitySubscriptionReloginRequired();
    const identity = {
      version: settings.antigravityClientVersion ?? "",
      build: settings.antigravityClientBuild ?? "",
    };
    // Per-catalog client: different signed-in accounts may expose different models
    // and levels. An SDK credential is required for construction but is never forwarded.
    const families = new Set(
      configuredModels(settings)
        .filter((model) => model.providerId === provider.id)
        .map((model) => model.upstreamModelId),
    );
    const models = new Map(
      antigravityModelFamilies(settings.antigravitySubscriptionModels)
        .filter((family) => families.has(family.family))
        .map((family) => [family.family, family]),
    );
    if (!isAntigravityClientIdentity(identity)) throw new AntigravitySubscriptionReloginRequired();
    const transport = antigravitySubscriptionFetch({
      models,
      identity,
      source: (body) => replayableJsonBodySource(body)?.source,
      encode: (body) => new ReplayableJsonBody(body).createStream(),
      send: (url, init, admit) =>
        instrumentedModelFetch(
          provider.id,
          (async (input, options) => {
            try {
              await admit();
            } catch (error) {
              refuseModelTransport(error);
            }
            recordModelTransportDispatched(performance.now());
            // The wire client writes the request as the official CLI does and
            // compresses the body after the checks above have read it.
            return antigravityWireFetch(input, options);
          }) as typeof fetch,
          true,
          residency,
        )(url, init),
    });
    return new ReplayableJsonOpenAI(
      {
        apiKey: "antigravity-subscription",
        baseURL: ANTIGRAVITY_BASE_URL,
        organization: null,
        project: null,
        maxRetries: 0,
        fetch: streamIdleTimeoutModelFetch(
          provider.id,
          modelStreamIdlePolicy(settings, provider),
          transport,
        ),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider, undefined, undefined) },
    );
  }
  if (provider.kind === "cursor-subscription") {
    const { localEnginesUrl, localEnginesKey } = settings;
    if (
      !settings.cursorSubscriptionEnabled ||
      !localEnginesUrl ||
      !localEnginesKey ||
      provider.baseUrl !== localEnginesUrl
    )
      throw new CursorSubscriptionReloginRequired("Cursor isn't available right now.");
    return new ReplayableJsonOpenAI(
      {
        // Required for construction. The transport sets both real keys itself.
        apiKey: "cursor-subscription",
        baseURL: localEnginesUrl,
        organization: null,
        project: null,
        maxRetries: 0,
        fetch: streamIdleTimeoutModelFetch(
          provider.id,
          modelStreamIdlePolicy(settings, provider),
          cursorSubscriptionFetch({
            serviceKey: localEnginesKey,
            send: (url, init, admit) =>
              instrumentedModelFetch(
                provider.id,
                (async (input, options) => {
                  try {
                    await admit();
                  } catch (error) {
                    refuseModelTransport(error);
                  }
                  recordModelTransportDispatched(performance.now());
                  return await withModelProviderConnections(globalThis.fetch)(input, options);
                }) as typeof fetch,
                true,
                residency,
              )(url, init),
          }),
        ),
      },
      { modelRequestPolicy: modelRequestPolicyForProvider(provider, undefined, undefined) },
    );
  }
  if (
    (provider.kind === "direct-openai-workspace" ||
      provider.kind === "direct-azure-workspace" ||
      provider.kind === "direct-compatible-workspace") &&
    !provider.apiKey?.trim()
  ) {
    throw new Error("This workspace's model connection key is unavailable");
  }
  // A disconnected organization endpoint fails closed like its other accounts.
  if (provider.kind === "direct-compatible-organization" && !provider.apiKey?.trim()) {
    throw new Error("This organization's model endpoint key is unavailable");
  }
  // A missing or revoked organization connection fails closed; it never
  // falls back to the deployment's own Azure or OpenAI credentials.
  if (provider.kind === "direct-openai-organization" && !provider.apiKey?.trim()) {
    throw new OrganizationOpenAIUnavailableError();
  }
  const vertexAiTokenSource = vertexAiAccessTokenSource(provider);
  const azureEntraTokenSource = organizationAzureEntraTokenSource(provider, settings);
  if (
    provider.kind === "direct-azure-organization" &&
    !provider.apiKey?.trim() &&
    !azureEntraTokenSource
  ) {
    throw new OrganizationAzureOpenAIUnavailableError();
  }
  const workspaceGateway = provider.kind === "vercel-gateway-workspace";
  const scopedCredentialProvider =
    provider.credentialSource?.kind === "workspace_connection" ||
    provider.credentialSource?.kind === "organization_connection";
  const gatewayProvider =
    workspaceGateway ||
    provider.kind === "vercel-gateway-organization" ||
    provider.kind === "vercel-gateway-managed";
  const openRouterProvider =
    provider.kind === "openrouter-managed" ||
    provider.kind === "openrouter-workspace" ||
    provider.kind === "openrouter-organization";
  const opperProvider =
    provider.kind === "opper-managed" ||
    provider.kind === "opper-workspace" ||
    provider.kind === "opper-organization";
  // A workspace's or organization's own OpenAI-compatible server is an
  // arbitrary URL: every request is DNS-pinned to public addresses (unless
  // the deployment allows private network targets) and refuses redirects.
  const compatibleEndpoint =
    provider.kind === "direct-compatible-workspace" ||
    provider.kind === "direct-compatible-organization";
  // Opper reuses the exact-upstream lookup so an unknown slug fails before
  // network I/O; its entries carry no Gateway route policy.
  const gatewayPolicies =
    gatewayProvider || opperProvider
      ? new Map(
          configuredModels(settings)
            .filter((model) => model.providerId === provider.id)
            .map((model) => [model.upstreamModelId, model.requestPolicy] as const),
        )
      : undefined;
  const opperOutputLimits = opperProvider
    ? new Map(
        configuredModels(settings)
          .filter((model) => model.providerId === provider.id)
          .flatMap((model) => {
            const limit = opperMaxOutputTokens(settings, model.upstreamModelId);
            return limit === undefined ? [] : [[model.upstreamModelId, limit] as const];
          }),
      )
    : undefined;
  const cacheKey = providerClientCacheKey(provider, settings, gatewayPolicies, opperOutputLimits);
  const cached = scopedCredentialProvider ? undefined : providerClientCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  if (scopedCredentialProvider && !provider.apiKey && !azureEntraTokenSource) {
    if (provider.api === "anthropic-messages")
      throw new Error(
        "Claude is not connected. Ask someone who manages this connection to connect it in Models.",
      );
    if (provider.kind === "openrouter-organization") {
      throw new OrganizationOpenRouterUnavailableError();
    }
    if (provider.kind === "vercel-gateway-organization") {
      throw new OrganizationGatewayUnavailableError();
    }
    if (provider.kind === "openrouter-workspace") {
      throw new WorkspaceOpenRouterUnavailableError();
    }
    if (provider.kind === "opper-organization") {
      throw new OrganizationOpperUnavailableError();
    }
    if (provider.kind === "opper-workspace") {
      throw new WorkspaceOpperUnavailableError();
    }
    throw new WorkspaceGatewayUnavailableError();
  }
  const anonymousProvider = provider.kind === "anonymous";
  // Gateway, OpenRouter and Opper requests can incur upstream work or charges
  // before a retryable response failure reaches this process. None of these
  // transports has a provider idempotency key tied to our durable call,
  // so never let the SDK replay them blindly.
  const registryMaxRetries =
    gatewayProvider || openRouterProvider || opperProvider || compatibleEndpoint
      ? 0
      : settings.openaiMaxRetries;
  const client = provider.builtin
    ? buildOpenAIClientFromSettings(settings, provider.id)
    : provider.kind === "codex-subscription"
      ? // Codex subscription: the static apiKey is a placeholder — the real per-request
        // bearer + ChatGPT-Account-ID, the /responses->/codex/responses rewrite, and the
        // body normalization are all injected by codexSubscriptionFetch, which reads the
        // per-workspace token from the Codex request context at call time.
        // The provider id is constant ("codex-subscription"), so one cached client serves
        // every workspace without baking a token into it.
        new ReplayableJsonOpenAI(
          {
            apiKey: provider.apiKey ?? "codex-subscription",
            ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
            // Codex transport owns exactly one explicit 401 refresh/retry. Blind
            // SDK retries on network/5xx/partial streams can replay provider work
            // or external tool side effects without a durable checkpoint.
            maxRetries: 0,
            // Codex transport owns finer headers/idle/whole deadlines and emits
            // typed durable evidence. Keep the SDK envelope beyond that budget.
            timeout: CODEX_RESPONSE_SDK_OUTER_TIMEOUT_MS,
            fetch: codexSubscriptionFetch(
              instrumentedModelFetch(
                provider.id,
                settings.codexResponsesWebSocketEnabled
                  ? (sharedCodexWebSocketTransport() as unknown as typeof globalThis.fetch)
                  : withModelProviderConnections(globalThis.fetch),
                settings.codexResponsesWebSocketEnabled,
                residency,
              ),
            ),
          },
          {
            modelRequestPolicy: modelRequestPolicyForProvider(
              provider,
              gatewayPolicies,
              opperOutputLimits,
            ),
          },
        )
      : provider.kind === "xai-subscription"
        ? // SuperGrok subscription uses one workspace-scoped request context.
          // The cached client contains no credential: xaiSubscriptionFetch
          // resolves the exact frozen account token at request time, stamps the
          // Grok CLI proxy headers, and owns the sole definitive 401 refresh.
          new ReplayableJsonOpenAI(
            {
              apiKey: provider.apiKey ?? "supergrok-subscription",
              ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
              // Never let the SDK replay a request that may have reached the
              // provider. The subscription transport retries only a definitive
              // pre-acceptance authentication failure (401).
              maxRetries: 0,
              timeout: XAI_RESPONSE_SDK_OUTER_TIMEOUT_MS,
              fetch: xaiSubscriptionFetch(
                instrumentedModelFetch(
                  provider.id,
                  withModelProviderConnections(globalThis.fetch),
                  false,
                  residency,
                ),
              ),
            },
            {
              modelRequestPolicy: modelRequestPolicyForProvider(
                provider,
                gatewayPolicies,
                opperOutputLimits,
              ),
            },
          )
        : // ResolvedModelProvider.apiKey is already the resolved key (configuredProviders
          // ran resolveProviderApiKey at config time, collapsing apiKey/apiKeyEnv), so it
          // is passed straight through here rather than re-resolved.
          new ReplayableJsonOpenAI(
            {
              ...(anonymousProvider
                ? {
                    // The OpenAI SDK requires a constructor credential. It must
                    // never reach the wire for an explicitly anonymous provider.
                    apiKey: "opengeni-anonymous-provider",
                    adminAPIKey: null,
                    organization: null,
                    project: null,
                  }
                : vertexAiTokenSource
                  ? {
                      // The SDK requires a constructor credential. The stored
                      // key is a service account key file, which is never
                      // sent: every request is signed with a current Google
                      // access token instead.
                      apiKey: "opengeni-google-vertex-ai",
                      organization: null,
                      project: null,
                    }
                  : provider.apiKey
                    ? { apiKey: provider.apiKey }
                    : azureEntraTokenSource
                      ? {
                          // The SDK requires a constructor credential; every
                          // request is re-signed with a current Entra token.
                          apiKey: "opengeni-azure-entra",
                          organization: null,
                          project: null,
                        }
                      : provider.bedrock
                        ? {
                            // The SDK requires a constructor credential. Bedrock
                            // requests go through bedrockFetch or bedrockChatFetch,
                            // which drop it and sign each request with SigV4.
                            apiKey: "opengeni-amazon-bedrock",
                            adminAPIKey: null,
                            organization: null,
                            project: null,
                          }
                        : {}),
              ...(provider.baseUrl ? { baseURL: provider.baseUrl } : {}),
              maxRetries: registryMaxRetries,
              ...(provider.defaultQuery ? { defaultQuery: provider.defaultQuery } : {}),
              defaultHeaders:
                provider.wireProfile === "azure-openai" && provider.apiKey
                  ? azureApiKeyHeaders(provider.apiKey, provider.defaultHeaders)
                  : provider.defaultHeaders,
              fetch: sdkRetryingModelFetch(
                registryMaxRetries,
                streamIdleTimeoutModelFetch(
                  provider.id,
                  modelStreamIdlePolicy(settings, provider),
                  // Amazon Bedrock Chat Completions: SigV4 with the AWS identity.
                  provider.bedrock && provider.api === "chat"
                    ? instrumentedModelFetch(
                        provider.id,
                        bedrockChatFetch(provider, withModelProviderConnections(globalThis.fetch)),
                        false,
                        residency,
                      )
                    : // A Bedrock Messages client's placeholder credential must
                      // never be sent: its requests go through bedrockFetch, and
                      // anything that reaches this client unsigned carries none.
                      anonymousProvider || provider.bedrock
                      ? withoutAuthenticationHeaders(
                          instrumentedModelFetch(
                            provider.id,
                            withModelProviderConnections(globalThis.fetch),
                            false,
                            residency,
                          ),
                        )
                      : gatewayProvider
                        ? vercelGatewayRoutingFetch(
                            provider.kind as "vercel-gateway-managed" | "vercel-gateway-workspace",
                            instrumentedModelFetch(
                              provider.id,
                              withModelProviderConnections(globalThis.fetch),
                              false,
                              residency,
                            ),
                            gatewayPolicies,
                          )
                        : provider.kind === "direct-azure-organization"
                          ? instrumentedModelFetch(
                              provider.id,
                              azureEntraTokenSource
                                ? azureEntraBearerFetch(
                                    openAIResponsesFetch(settings),
                                    azureEntraTokenSource,
                                  )
                                : azureApiKeyHeaderFetch(openAIResponsesFetch(settings)),
                              settings.openaiResponsesWebSocketEnabled,
                              residency,
                            )
                          : compatibleEndpoint
                            ? instrumentedModelFetch(
                                provider.id,
                                compatibleCacheControlFallbackFetch(
                                  provider.id,
                                  compatibleEndpointFetch(provider, settings),
                                ),
                                false,
                                residency,
                              )
                            : instrumentedModelFetch(
                                provider.id,
                                openAIResponsesFetch(settings),
                                settings.openaiResponsesWebSocketEnabled,
                                residency,
                              ),
                ),
              ),
            },
            {
              modelRequestPolicy: modelRequestPolicyForProvider(
                provider,
                gatewayPolicies,
                opperOutputLimits,
              ),
            },
          );
  if (!scopedCredentialProvider) {
    cacheProviderClient(cacheKey, provider.id, client);
  }
  return client;
}

export function instrumentedModelFetch(
  provider: string,
  inner: typeof fetch,
  transportReportsDispatch = false,
  /** The EU requirement of the settings this client was built from. */
  residency: InferenceResidencyRequirement | null = null,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (isResponsesWarmup()) {
      // Connection warm-up (warmOpenAIResponsesWebSocket): only a persistent
      // transport below may open its socket; no request leaves this process,
      // so there is no dispatch to checkpoint, audit or admit.
      if (!transportReportsDispatch || !isModelCallFetch(input)) return responsesWarmupResponse();
      try {
        init = await assertInferenceResidencyForRequest(provider, input, init, residency);
      } catch {
        return responsesWarmupResponse();
      }
      return await inner(input, init);
    }
    if (!isModelCallFetch(input)) {
      // Under EU-only inference, other provider endpoints that carry content
      // (images, audio, files) are refused here; reads such as model lists pass.
      try {
        assertInferenceResidencyForOtherRequest(provider, input, init, residency);
      } catch (error) {
        refuseModelTransport(error);
      }
      return await inner(input, init);
    }
    // EU-only inference: refuse a non-EU route before anything is sent. The
    // refusal is final: the SDK must neither retry it nor wrap it.
    try {
      init = await assertInferenceResidencyForRequest(provider, input, init, residency);
    } catch (error) {
      refuseModelTransport(error);
    }
    const prepared = await prepareClaudeSubscriptionRequest(provider, input, init);
    init = prepared.init;
    // The attempt-local observer durably checkpoints provider dispatch before
    // this process can place request bytes on the network.
    await recordModelTransportStarted();
    const capture = captureProviderRequestBody(provider, input, init);
    // Both inspections parse the whole body, so they wait until the request is
    // on its way; one that never left is inspected when it fails.
    const requestBody = init?.body;
    let inspected = false;
    const inspectRequest = () => {
      if (inspected) return;
      inspected = true;
      observePromptCacheRequestBody(requestBody);
      setImmediate(() => void capture.inspect());
    };
    const started = performance.now();
    // Errors thrown by the physical fetch itself. Only these can be the
    // endpoint being unreachable; a failed dispatch checkpoint (our own
    // database), custody admission or cancellation never is. A socket
    // transport runs the continuation checkpoint from inside the fetch, so
    // the checkpoint's own failures are excluded separately.
    const endpointFailures = new Set<unknown>();
    const checkpointFailures = new Set<unknown>();
    const physicalFetch = async (requestInit: RequestInit | undefined): Promise<Response> => {
      try {
        const response = inner(input, requestInit);
        inspectRequest();
        return await response;
      } catch (error) {
        endpointFailures.add(error);
        throw error;
      }
    };
    // A request whose bearer a subscription core leased is admitted by its
    // custody as the last awaited step before the fetch, then settled from
    // its outcome; any other request passes straight through.
    const send = async (current: PreparedClaudeRequest, requestInit: RequestInit | undefined) => {
      const requestToken = captureClaudeRequestToken(input, requestInit);
      await current.admit();
      let response: Response;
      try {
        response = await withResponsesContinuationAdmission(
          async (replacementSignal) => {
            try {
              replacementSignal.throwIfAborted();
              requestInit?.signal?.throwIfAborted();
              // OpenAI/Azure have no subscription custody lane, but every physical
              // continuation retry still crosses the ordinary dispatch checkpoint.
              await recordModelTransportStarted();
              replacementSignal.throwIfAborted();
              requestInit?.signal?.throwIfAborted();
              if (!transportReportsDispatch) recordModelTransportDispatched(performance.now());
            } catch (error) {
              checkpointFailures.add(error);
              throw error;
            }
          },
          () => {
            // No awaited admission remains between this notification and fetch
            // entry. Dispatch-triggered preparation must not run ahead of the
            // credential custody check above.
            if (transportReportsDispatch) {
              return withModelTransportObservation(
                () => recordModelTransportDispatched(performance.now()),
                () => physicalFetch(requestInit),
              );
            }
            recordModelTransportDispatched(performance.now());
            return physicalFetch(requestInit);
          },
        );
      } catch (error) {
        await current.failed();
        throw error;
      }
      try {
        current.observe(response, requestToken);
        return await current.responded(response);
      } catch (error) {
        // A response the custody could not take is never left open.
        await response.body?.cancel().catch(() => undefined);
        throw error;
      }
    };
    try {
      let response = await send(prepared, capture.init);
      // A leased bearer refused as unauthorized is renewed (at most once per
      // request; the custody decides whether the retry may run) and the same
      // request sent again when its body can be sent again.
      if (response.status === 401 && prepared.renew && replayableRequest(input, capture.init)) {
        const refused = response;
        const renewed = await prepared.renew().catch(async (error: unknown) => {
          await refused.body?.cancel().catch(() => undefined);
          throw error;
        });
        // Without a renewal the refusal the provider sent is surfaced as is.
        if (renewed) {
          await refused.body?.cancel().catch(() => undefined);
          response = await send(renewed, {
            ...capture.init,
            ...(renewed.init?.headers ? { headers: renewed.init.headers } : {}),
          });
        }
      }
      if (response.status === 400 || response.status === 404) {
        // Only the provider's body tells an account refusal (an OpenRouter
        // account limited to its own keys, a Claude account out of credits)
        // from our own bad request or path. Read a bounded clone off-path;
        // the call never waits for it. A 400 that is an account refusal is
        // not an invalid request either.
        recordModelCallMetricAfterAccountRefusalCheck(
          provider,
          response,
          started,
          response.status === 400 ? invalidRequestMetricRecorder(provider, response) : undefined,
        );
      } else {
        recordModelCallMetric(
          provider,
          response.ok ? "completed" : "failed",
          started,
          response.status,
        );
      }
      return response;
    } catch (error) {
      inspectRequest();
      capture.cancel();
      recordModelCallMetric(
        provider,
        "failed",
        started,
        undefined,
        undefined,
        modelEndpointTransportFailureOf(error, endpointFailures, checkpointFailures),
      );
      throw error;
    }
  }) as typeof fetch;
}

/**
 * The endpoint-transport mark of a failed model call: only for an error the
 * physical fetch threw (or wraps one) that is not our own dispatch
 * checkpoint's failure, and that names an unreachable endpoint.
 */
export function modelEndpointTransportFailureOf(
  error: unknown,
  physicalFetchFailures: ReadonlySet<unknown>,
  checkpointFailures: ReadonlySet<unknown>,
): true | undefined {
  return errorChainIncludes(error, physicalFetchFailures) &&
    !errorChainIncludes(error, checkpointFailures)
    ? isModelEndpointTransportFailure(error)
    : undefined;
}

/** Whether `error`, or an error it wraps, is one of `errors`. */
function errorChainIncludes(error: unknown, errors: ReadonlySet<unknown>): boolean {
  if (errors.size === 0) return false;
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth += 1) {
    if (errors.has(current)) return true;
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/**
 * Connection, name-not-found, TLS and socket failures (Node, undici and Bun
 * spellings). A temporary resolver failure (`EAI_AGAIN`) is our own DNS.
 */
const ENDPOINT_TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "EPIPE",
  "ConnectionRefused",
  "ConnectionClosed",
  "ConnectionReset",
  "FailedToOpenSocket",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  ...HTTP2_CONNECTION_LOST_CODES,
]);
const ENDPOINT_TRANSPORT_ERROR_CODE_PREFIXES = ["ERR_TLS_", "ERR_SSL_", "CERT_"];
const ENDPOINT_TRANSPORT_ERROR_NAMES = new Set([
  "TimeoutError",
  "RequestDeadlineError",
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
  "SocketError",
  // A localhost model URL that nothing answered, in the container or on its computer.
  "LocalhostRerouteUnreachableError",
]);
/** The endpoint's own hostname does not resolve to a usable public address.
 * A failed lookup (`dns_failed`) can be our resolver, so it stays platform. */
const ENDPOINT_DESTINATION_REASONS = new Set([
  "dns_not_found",
  "dns_empty",
  "invalid_dns_answer",
  "private_or_special_use",
]);

/**
 * Whether a failed model request never got an HTTP answer because its
 * endpoint could not be reached: connection refused/reset, DNS, TLS or a
 * timeout. Our own refusals before the request leaves (residency, admission,
 * cancellation) carry none of these marks. Walks a short `cause` chain because
 * fetch wraps socket errors in `TypeError("fetch failed")`.
 */
export function isModelEndpointTransportFailure(error: unknown): true | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    const { name, code, reason, cause } = current as {
      name?: unknown;
      code?: unknown;
      reason?: unknown;
      cause?: unknown;
    };
    if (typeof name === "string" && ENDPOINT_TRANSPORT_ERROR_NAMES.has(name)) return true;
    if (
      name === "DestinationPolicyError" &&
      typeof reason === "string" &&
      ENDPOINT_DESTINATION_REASONS.has(reason)
    )
      return true;
    if (
      typeof code === "string" &&
      (ENDPOINT_TRANSPORT_ERROR_CODES.has(code) ||
        ENDPOINT_TRANSPORT_ERROR_CODE_PREFIXES.some((prefix) => code.startsWith(prefix)))
    )
      return true;
    current = cause;
  }
  return undefined;
}

/** Whether a request can be sent a second time unchanged (its body is not a consumed stream). */
function replayableRequest(input: Parameters<typeof fetch>[0], init: RequestInit | undefined) {
  if (input instanceof Request && input.body !== null) return false;
  const body = init?.body;
  return (
    body === undefined ||
    body === null ||
    typeof body === "string" ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof URLSearchParams
  );
}

function recordModelCallMetric(
  provider: string,
  outcome: "completed" | "failed",
  started: number,
  httpStatus?: number,
  providerAccountRefusal?: ProviderAccountRefusal,
  transportFailure?: true,
): void {
  recordModelCallMetricWithDuration(
    provider,
    outcome,
    Math.max(0, (performance.now() - started) / 1000),
    httpStatus,
    providerAccountRefusal,
    transportFailure,
  );
}

function recordModelCallMetricWithDuration(
  provider: string,
  outcome: "completed" | "failed",
  durationSeconds: number,
  httpStatus?: number,
  providerAccountRefusal?: ProviderAccountRefusal,
  transportFailure?: true,
): void {
  try {
    runtimeMetricsHooks?.onModelCall?.({
      provider,
      outcome,
      durationSeconds,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(providerAccountRefusal ? { providerAccountRefusal } : {}),
      ...(transportFailure ? { transportFailure } : {}),
    });
  } catch {
    // Metrics emission must never affect a model call.
  }
}

/**
 * Record a failed 400 or 404 call once its bounded body clone has been classified.
 * The duration is the response time, not the classification time, and a
 * failed classification still records the call (unclassified). `unrefused`
 * runs only when the response was not an account refusal.
 */
function recordModelCallMetricAfterAccountRefusalCheck(
  provider: string,
  response: Response,
  started: number,
  unrefused?: () => void,
): void {
  const durationSeconds = Math.max(0, (performance.now() - started) / 1000);
  let classification: Promise<ProviderAccountRefusal | null>;
  try {
    classification = classifyProviderAccountRefusalResponse(response);
  } catch {
    classification = Promise.resolve(null);
  }
  void classification
    .catch(() => null)
    .then((refusal) => {
      recordModelCallMetricWithDuration(
        provider,
        "failed",
        durationSeconds,
        response.status,
        refusal ?? undefined,
      );
      if (!refusal) unrefused?.();
    });
}

/**
 * Count a provider's 400 by the request path it names. The body is read from
 * a clone taken now, before the response is returned, and the call never
 * waits for it. The returned recorder emits the count; it is not called for
 * a 400 that was the customer's provider account refusing (out of credits).
 */
function invalidRequestMetricRecorder(provider: string, response: Response): () => void {
  const hook = runtimeMetricsHooks?.onModelInvalidRequest;
  if (!hook) return () => undefined;
  const signature = invalidRequestSignatureOfResponse(response).catch(() => null);
  return () =>
    void signature.then((value) => {
      if (!value) return;
      try {
        hook({ provider, ...value });
      } catch {
        // Metrics emission must never affect a model call.
      }
    });
}

function azureDeploymentBaseUrl(settings: Settings): string {
  const endpoint = settings.azureOpenaiEndpoint?.replace(/\/+$/, "");
  if (!endpoint || !settings.azureOpenaiDeployment) {
    throw new Error("Azure OpenAI endpoint/deployment settings are incomplete");
  }
  return `${endpoint}/openai/deployments/${settings.azureOpenaiDeployment}`;
}

export function azureOpenAIDefaultQuery(
  settings: Pick<Settings, "azureOpenaiApiVersion">,
  baseURL: string,
): Record<string, string> | undefined {
  if (!settings.azureOpenaiApiVersion) return undefined;
  const normalized = baseURL.replace(/\/+$/, "").toLowerCase();
  if (normalized.endsWith("/openai/v1")) {
    return undefined;
  }
  return { "api-version": settings.azureOpenaiApiVersion };
}
