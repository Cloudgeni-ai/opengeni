import {
  deploymentAzureOpenAIIdentityCredential,
  deploymentAzureOpenAIIdentityAllowsEndpoint,
  isVertexAiGeminiRoute,
  vertexAiGeminiReasoning,
  type AzureEntraProviderCredential,
  type Settings,
} from "@opengeni/config";
import {
  compatibleModelAuthorizationHeaders,
  compatibleModelReasoningFromListing,
  compatibleModelRequestUrl,
  type CompatibleModelAuthHeader,
  COMPATIBLE_MODEL_NO_API_KEY,
  DirectModelProviderMetadata,
  directModelBaseUrl,
  googleServiceAccountKeyOf,
  isVertexAiHost,
  vertexAiEndpointOf,
  type CompatibleModelReasoning,
} from "@opengeni/contracts";
import {
  DestinationPolicyError,
  isNonPublicAddress,
  LocalhostRerouteUnreachableError,
  modelEndpointPrivateNetworkAllowed,
  type OutboundNetworkSettings,
} from "@opengeni/network";
import {
  AzureEntraTokenError,
  createAzureEntraAccessTokenSource,
} from "@opengeni/network/azure-entra";
import {
  createGoogleServiceAccountAccessTokenSource,
  GoogleServiceAccountTokenError,
} from "@opengeni/network/google-service-account";
import { HTTPException } from "hono/http-exception";
import { isIP } from "node:net";

/**
 * Shown when a cloud deployment refuses a localhost or private base URL:
 * Opengeni's servers make the call, so such an address can't reach the
 * person's own computer.
 */
export const COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL =
  "Opengeni’s servers call this URL, so localhost and private addresses mean our network, not yours. Use a public HTTPS URL, for example through a tunnel.";
const COMPATIBLE_MODEL_PUBLIC_HTTPS_REFUSAL =
  "Enter your API’s public HTTPS base URL, like https://api.example.com/v1.";

/**
 * Why this deployment refuses an OpenAI-compatible endpoint's base URL, or
 * null when it accepts it. Where private model endpoints are allowed (the
 * local deployment profiles, or the operator's setting on a self-hosted
 * deployment; see modelEndpointPrivateNetworkAllowed), http and private, LAN
 * and localhost addresses are accepted;
 * everywhere else only a public HTTPS hostname is (an operator-approved
 * private host only relaxes the DNS-answer check at call time).
 * Requests are still DNS-pinned by the same setting at call time, so a
 * public name that resolves to a private address is refused there.
 */
export function compatibleModelBaseUrlRefusal(
  baseUrl: string,
  settings: OutboundNetworkSettings,
): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return COMPATIBLE_MODEL_PUBLIC_HTTPS_REFUSAL;
  }
  if (modelEndpointPrivateNetworkAllowed(settings)) return null;
  const hostname = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  // An IP address is never accepted here: a public one is asked for by name.
  if (isIP(hostname) !== 0)
    return isNonPublicAddress(hostname)
      ? COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL
      : COMPATIBLE_MODEL_PUBLIC_HTTPS_REFUSAL;
  if (!hostname.includes(".") || /\.(?:localhost|local|internal)$/.test(hostname))
    return COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL;
  if (url.protocol !== "https:" || /^[\d.]+$/.test(hostname))
    return COMPATIBLE_MODEL_PUBLIC_HTTPS_REFUSAL;
  return null;
}

/**
 * Shown when Opengeni runs in a container and nothing answered a localhost
 * URL, neither in the container nor on the computer it runs on: the model
 * server isn't running, or listens only on that computer's own localhost.
 */
function compatibleModelLocalhostUnreachable(error: LocalhostRerouteUnreachableError): string {
  if (!error.hostFound)
    return `Opengeni runs in a container, where localhost is the container itself, and it can’t find your computer at ${error.host}. Add extra_hosts: ["${error.host}:host-gateway"] to Opengeni’s containers, or use your computer’s LAN address, then try again.`;
  return `Opengeni runs in a container and reaches localhost on your computer at ${error.host}, but nothing answered on port ${error.port}. Check that the model server is running and listens on all addresses, not only localhost (for Ollama, set OLLAMA_HOST=0.0.0.0), then try again.`;
}

/** Refuse, with a 422 the person can act on, a base URL this deployment doesn't accept. */
export function assertCompatibleModelBaseUrlAllowed(
  baseUrl: string,
  settings: OutboundNetworkSettings,
): void {
  const refusal = compatibleModelBaseUrlRefusal(baseUrl, settings);
  if (refusal) throw new HTTPException(422, { message: refusal });
}

const VERTEX_AI_BASE_URL_REFUSAL =
  "Enter the Vertex AI base URL as https://aiplatform.googleapis.com/v1/projects/PROJECT/locations/global/endpoints/openapi, or with your region in the host and path.";
const VERTEX_AI_KEY_REFUSAL =
  "Vertex AI signs in as a Google service account. Paste the whole JSON key file Google Cloud downloaded for it.";

/**
 * Why an OpenAI-compatible endpoint's credential doesn't fit its base URL, or
 * null when it does. Vertex AI takes no long-lived key: its endpoint is
 * signed in to as a Google service account, whose key file is stored as the
 * endpoint's key and only ever exchanged with Google for access tokens. So a
 * Vertex AI base URL needs a service account key, and a service account key
 * is accepted for nothing else (it would be sent to that server as a bearer).
 */
export function compatibleModelCredentialRefusal(baseUrl: string, apiKey: string): string | null {
  const serviceAccount = googleServiceAccountKeyOf(apiKey) !== null;
  if (vertexAiEndpointOf(baseUrl)) return serviceAccount ? null : VERTEX_AI_KEY_REFUSAL;
  if (isVertexAiHost(baseUrl)) return VERTEX_AI_BASE_URL_REFUSAL;
  return serviceAccount
    ? "A Google service account key only signs in to Vertex AI. Use a Vertex AI base URL, or this endpoint’s own API key."
    : null;
}

/** Refuse, with a 422 the person can act on, a credential that doesn't fit the base URL. */
export function assertCompatibleModelCredentialAllowed(baseUrl: string, apiKey: string): void {
  const refusal = compatibleModelCredentialRefusal(baseUrl, apiKey);
  if (refusal) throw new HTTPException(422, { message: refusal });
}

/**
 * Sign in to Google once with a Vertex AI endpoint's service account key, for
 * a setup check. Errors are safe to show; Google's own description is never
 * reflected.
 */
async function vertexAiSetupToken(apiKey: string, fetchImpl: typeof fetch): Promise<string> {
  const key = googleServiceAccountKeyOf(apiKey);
  if (!key) throw new HTTPException(422, { message: VERTEX_AI_KEY_REFUSAL });
  try {
    return await createGoogleServiceAccountAccessTokenSource(key, {
      fetch: (url, init) => fetchImpl(url, init),
    })();
  } catch (error) {
    if (error instanceof GoogleServiceAccountTokenError && error.reason === "invalid_key")
      throw new HTTPException(422, {
        message:
          "We couldn’t read this service account key. Paste the whole JSON key file, unchanged.",
      });
    if (error instanceof GoogleServiceAccountTokenError && error.reason === "rejected")
      throw new HTTPException(422, {
        message:
          "Google didn’t accept this service account key. It may have been deleted or disabled. Create a new key for the service account and try again.",
      });
    throw new HTTPException(502, {
      message: "We couldn’t reach Google’s sign-in service. Try again shortly.",
    });
  }
}

/**
 * The header a request to an OpenAI-compatible endpoint carries during
 * setup: a Google access token for Vertex AI, the endpoint's key for any
 * other server (a bearer, or an `api-key` header when the endpoint takes it
 * so), or none for an endpoint connected without a key.
 */
async function compatibleModelSetupAuthorization(
  baseUrl: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  authHeader?: CompatibleModelAuthHeader,
): Promise<Record<string, string>> {
  if (!vertexAiEndpointOf(baseUrl)) return compatibleModelAuthorizationHeaders(apiKey, authHeader);
  return {
    authorization: `Bearer ${await vertexAiSetupToken(apiKey, fetchImpl)}`,
  };
}

/**
 * How a setup check signs in: a provider key, or (Azure OpenAI only) a
 * Microsoft Entra ID access token.
 */
export type DirectModelAccessCredential = string | { bearerToken: string };

/** A `/models` listing larger than this is not read for reasoning levels. */
const MODEL_LISTING_MAX_BYTES = 8 * 1024 * 1024;

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.ok || !response.body) return null;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MODEL_LISTING_MAX_BYTES) {
    await response.body.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MODEL_LISTING_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Read the reasoning levels an OpenAI-compatible endpoint publishes for one
 * model: its `/models/{id}` entry, or else that entry in its `/models`
 * listing (see compatibleModelReasoningFromListing). Best effort: null when
 * the endpoint publishes none or cannot be read, never an error. Use the same
 * DNS-pinned, redirect-refusing fetch as every other request to it. An
 * endpoint without a key (`COMPATIBLE_MODEL_NO_API_KEY`) is read without an
 * Authorization header.
 */
export async function discoverCompatibleModelReasoning(
  input: {
    baseUrl: string;
    model: string;
    /** How the endpoint takes its key; omitted means a bearer. */
    authHeader?: CompatibleModelAuthHeader | undefined;
    /** The endpoint's `api-version` query parameter, if it has one. */
    apiVersion?: string | null | undefined;
  },
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CompatibleModelReasoning | null> {
  // Vertex AI publishes no reasoning levels in a model listing, and its
  // service account key is never sent as a bearer. Its Gemini models start
  // with the levels all of them take.
  if (isVertexAiHost(input.baseUrl))
    return isVertexAiGeminiRoute({ baseUrl: input.baseUrl, upstreamModelId: input.model })
      ? vertexAiGeminiReasoning()
      : null;
  const read = async (path: string): Promise<unknown> => {
    try {
      const response = await fetchImpl(
        compatibleModelRequestUrl(input.baseUrl, path, input.apiVersion),
        {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(10_000),
          headers: {
            accept: "application/json",
            ...compatibleModelAuthorizationHeaders(apiKey, input.authHeader),
          },
        },
      );
      return await boundedJson(response);
    } catch {
      return null;
    }
  };
  const isEntry = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  const single = await read(`/models/${input.model}`);
  if (isEntry(single) && (single.id === undefined || single.id === input.model)) {
    const reasoning = compatibleModelReasoningFromListing(single);
    if (reasoning) return reasoning;
  }
  const listing = await read("/models");
  const entries = isEntry(listing) && Array.isArray(listing.data) ? listing.data : [];
  return compatibleModelReasoningFromListing(
    entries.find((entry) => isEntry(entry) && entry.id === input.model),
  );
}

/**
 * Verify the customer's exact route without persisting their key or test
 * response. Returns only the model id the provider reported serving (Azure
 * OpenAI reports a deployment's base model), never the rest of its answer.
 * An OpenAI or Azure OpenAI `embedding` model is checked with a one-word
 * embeddings request instead of a Responses call. An OpenAI-compatible
 * endpoint without a key (`COMPATIBLE_MODEL_NO_API_KEY`) is checked without
 * an Authorization header.
 */
export async function verifyDirectModelAccess(
  input: DirectModelProviderMetadata,
  credential: DirectModelAccessCredential,
  fetchImpl: typeof fetch = fetch,
  kind: "chat" | "embedding" = "chat",
): Promise<{ reportedModel: string | null }> {
  const config = DirectModelProviderMetadata.parse(input);
  const baseUrl = directModelBaseUrl(config);
  const bearer = typeof credential === "string" ? null : credential.bearerToken;
  if (bearer !== null && config.provider !== "azure_openai")
    throw new Error("only Azure OpenAI is checked with a Microsoft Entra ID token");
  const compatible = config.provider === "openai_compatible";
  if (kind === "embedding" && compatible)
    throw new Error("only OpenAI and Azure OpenAI models are checked as embedding models");
  const embedding = kind === "embedding";
  const chat = compatible && (config.api ?? "chat") === "chat";
  const vertex = compatible && vertexAiEndpointOf(baseUrl) !== null;
  if (compatible) assertCompatibleModelCredentialAllowed(baseUrl, credential as string);
  const compatibleAuthorization = compatible
    ? await compatibleModelSetupAuthorization(
        baseUrl,
        credential as string,
        fetchImpl,
        config.authHeader,
      )
    : {};
  const operation = `/${embedding ? "embeddings" : chat ? "chat/completions" : "responses"}`;
  let response: Response;
  try {
    response = await fetchImpl(
      compatible
        ? compatibleModelRequestUrl(baseUrl, operation, config.apiVersion)
        : `${baseUrl}${operation}`,
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: {
          "content-type": "application/json",
          ...(bearer !== null
            ? { authorization: `Bearer ${bearer}` }
            : config.provider === "azure_openai"
              ? { "api-key": credential as string }
              : compatible
                ? compatibleAuthorization
                : { authorization: `Bearer ${credential as string}` }),
        },
        body: JSON.stringify(
          embedding
            ? { model: config.model, input: "OK" }
            : chat
              ? {
                  model: config.model,
                  messages: [{ role: "user", content: "Reply OK." }],
                  max_tokens: 32,
                  stream: false,
                }
              : compatible
                ? { model: config.model, input: "Reply OK.", max_output_tokens: 32 }
                : { model: config.model, input: "Reply OK.", max_output_tokens: 32, store: false },
        ),
      },
    );
  } catch (error) {
    // 422, not 502: the API shows every 502 as a generic outage, and this is
    // about the person's own endpoint or key, which they can act on.
    throw new HTTPException(422, {
      message: compatible
        ? error instanceof LocalhostRerouteUnreachableError
          ? compatibleModelLocalhostUnreachable(error)
          : error instanceof DestinationPolicyError && error.reason === "private_or_special_use"
            ? COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL
            : error instanceof DestinationPolicyError && error.reason === "https_required"
              ? COMPATIBLE_MODEL_PUBLIC_HTTPS_REFUSAL
              : "We couldn’t reach your endpoint. Check the base URL and that the server is running, then try again."
        : "We couldn’t reach your model provider. Check the endpoint and try again.",
    });
  }
  // Never reflect provider responses: they can include credentials or request details.
  if (response.status === 401 || response.status === 403) {
    throw new HTTPException(422, {
      message:
        bearer !== null
          ? "Azure didn’t let this identity use the resource. Give it the Cognitive Services OpenAI User role on the Azure OpenAI resource, then try again."
          : vertex
            ? "Google didn’t let this service account use Vertex AI. Give it the Vertex AI User role on the project and check that the Vertex AI API is enabled there, then try again."
            : compatible && credential === COMPATIBLE_MODEL_NO_API_KEY
              ? "Your endpoint asks for an API key. Enter the key it gave you."
              : "Your provider didn’t accept this API key. Check the key and its permissions.",
    });
  }
  if (response.status === 404 || response.status === 400) {
    throw new HTTPException(422, {
      message:
        config.provider === "azure_openai"
          ? "Azure couldn’t use this deployment. Check the endpoint and deployment name."
          : vertex
            ? "Vertex AI couldn’t use this model. Check the project, the region and the model ID. Google’s models are named with their publisher, like google/gemini-3.8-flash."
            : compatible
              ? "Your endpoint couldn’t use this model. Check the base URL (it often ends in /v1) and use a model ID exactly as your provider lists it."
              : "OpenAI couldn’t use this model. Check the model name and your account’s access.",
    });
  }
  if (response.status === 429) {
    throw new HTTPException(422, {
      message:
        "Your provider’s quota or rate limit blocked the check. Check your provider billing or try again shortly.",
    });
  }
  const body = response.ok ? await response.json().catch(() => null) : null;
  const answered = embedding
    ? Array.isArray(body?.data) && Array.isArray(body.data[0]?.embedding)
    : chat
      ? Array.isArray(body?.choices)
      : ["completed", "incomplete"].includes(body?.status) ||
        (compatible && Array.isArray(body?.output));
  if (!answered) {
    throw new HTTPException(422, {
      message: "Your provider couldn’t complete the connection check. Try again shortly.",
    });
  }
  const reported = body?.model;
  return {
    reportedModel:
      typeof reported === "string" && reported.length <= 256 && /^[!-~]+$/u.test(reported)
        ? reported
        : null,
  };
}

/**
 * Check that an organization OpenAI model or Azure OpenAI deployment answers
 * with the organization's own key (and Azure endpoint) before it is saved as a
 * curated model. Same short Responses call and safe errors as the workspace
 * direct-connection setup check; nothing upstream is reflected or persisted.
 */
export async function verifyOrganizationDirectModel(
  input:
    | { provider: "openai"; model: string }
    | { provider: "azure_openai"; model: string; endpoint: string },
  credential: DirectModelAccessCredential,
  fetchImpl: typeof fetch = fetch,
  kind: "chat" | "embedding" = "chat",
): Promise<{ reportedModel: string | null }> {
  const config = DirectModelProviderMetadata.safeParse(input);
  if (!config.success) {
    throw new HTTPException(422, {
      message:
        input.provider === "openai"
          ? "Enter the exact OpenAI model ID."
          : "Enter the exact Azure OpenAI deployment name.",
    });
  }
  return await verifyDirectModelAccess(config.data, credential, fetchImpl, kind);
}

/** The organization Azure OpenAI form of {@link verifyOrganizationDirectModel}. */
export async function verifyOrganizationAzureOpenAIDeployment(
  input: { endpoint: string; deployment: string },
  credential: DirectModelAccessCredential,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await verifyOrganizationDirectModel(
    { provider: "azure_openai", model: input.deployment, endpoint: input.endpoint },
    credential,
    fetchImpl,
  );
}

/**
 * Sign in once as an organization Azure OpenAI connection's Microsoft Entra
 * identity, for a setup check: the organization's own app, or the
 * deployment's identity only while the operator offers it. Errors are safe
 * to show an admin; Entra's own description is never reflected.
 */
export async function organizationAzureEntraSetupToken(
  settings: Settings,
  credential: AzureEntraProviderCredential,
  /** The organization's Azure OpenAI endpoint the token will be used for. */
  endpoint: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ bearerToken: string }> {
  const identity =
    credential.source === "client_secret"
      ? {
          tenantId: credential.tenantId,
          clientId: credential.clientId,
          clientSecret: credential.clientSecret,
        }
      : deploymentAzureOpenAIIdentityCredential(settings);
  if (!identity)
    throw new HTTPException(422, {
      message: "This deployment doesn’t offer its own identity for Azure OpenAI.",
    });
  // The operator may limit the deployment's identity to named resources.
  if (
    credential.source !== "client_secret" &&
    !deploymentAzureOpenAIIdentityAllowsEndpoint(settings, endpoint)
  )
    throw new HTTPException(422, {
      message:
        "This deployment’s identity can’t be used for this Azure OpenAI resource. Use a key or your own Microsoft Entra app, or ask the deployment operator to allow the resource.",
    });
  try {
    const token = await createAzureEntraAccessTokenSource(identity, {
      fetch: (url, init) => fetchImpl(url, init),
    })();
    return { bearerToken: token };
  } catch (error) {
    if (error instanceof AzureEntraTokenError && error.reason === "rejected")
      throw new HTTPException(422, {
        message:
          credential.source === "client_secret"
            ? "Microsoft Entra ID didn’t accept this app. Check the directory (tenant) ID, application (client) ID and client secret."
            : "Microsoft Entra ID didn’t accept this deployment’s identity. Ask the deployment operator to check its configuration.",
      });
    throw new HTTPException(502, {
      message: "We couldn’t reach Microsoft Entra ID. Try again shortly.",
    });
  }
}
