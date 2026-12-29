import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { REASONING_EFFORT_LEVELS, ReasoningEffort } from "./reasoning-effort";
import { z } from "zod";

export const DirectModelProvider = /* @__PURE__ */ defineSchema(() =>
  z.enum(["openai", "azure_openai", "openai_compatible"]),
);
export type DirectModelProvider = z.infer<typeof DirectModelProvider>;

/** Which OpenAI-compatible API a workspace's own endpoint serves. */
export const CompatibleModelApi = /* @__PURE__ */ defineSchema(() => z.enum(["chat", "responses"]));
export type CompatibleModelApi = z.infer<typeof CompatibleModelApi>;

const COMPATIBLE_OPERATION_SUFFIX = /\/(?:chat\/completions|responses|completions|models)$/i;
/** An Azure AI Foundry resource host, whose model inference API is at `/models`. */
const FOUNDRY_MODEL_INFERENCE_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.services\.ai\.azure\.com$/i;

/**
 * The stored credential of an OpenAI-compatible endpoint connected without an
 * API key (a local Ollama, LM Studio, vLLM or llama.cpp server often needs
 * none). Requests to such an endpoint carry no Authorization header; this
 * value itself is never sent.
 */
export const COMPATIBLE_MODEL_NO_API_KEY = "opengeni:no-api-key" as const;

/** An OpenAI-compatible endpoint's API key, or the no-key marker when none was given. */
export function compatibleModelStoredApiKey(apiKey: string | null | undefined): string {
  const key = apiKey?.trim();
  return key ? key : COMPATIBLE_MODEL_NO_API_KEY;
}

/**
 * How an OpenAI-compatible endpoint takes its key: as `Authorization: Bearer
 * <key>` (the default, what OpenAI and most compatible servers expect), or as
 * an `api-key: <key>` header (Azure AI Foundry's model inference endpoints
 * and other Azure-style APIs).
 */
export const CompatibleModelAuthHeader = /* @__PURE__ */ defineSchema(() =>
  z.enum(["authorization_bearer", "api_key_header"]),
);
export type CompatibleModelAuthHeader = z.infer<typeof CompatibleModelAuthHeader>;

/**
 * The `api-version` query parameter an OpenAI-compatible endpoint needs on
 * every request (Azure AI Foundry's model inference endpoints take one, such
 * as `2024-05-01-preview`). Letters, digits, dots, dashes and underscores
 * only, so it can never add another query parameter or change the path.
 */
export const CompatibleModelApiVersion = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Enter an API version like 2024-05-01-preview"),
);

/** The header that carries an OpenAI-compatible endpoint's stored key, if any. */
export function compatibleModelAuthorizationHeaders(
  apiKey: string,
  authHeader: CompatibleModelAuthHeader = "authorization_bearer",
): Record<string, string> {
  if (!apiKey || apiKey === COMPATIBLE_MODEL_NO_API_KEY) return {};
  return authHeader === "api_key_header"
    ? { "api-key": apiKey }
    : { authorization: `Bearer ${apiKey}` };
}

/**
 * The URL of one operation of an OpenAI-compatible endpoint (`path` starts
 * with `/`), with the endpoint's `api-version` query parameter when it has
 * one. The base URL itself never carries a query.
 */
export function compatibleModelRequestUrl(
  baseUrl: string,
  path: string,
  apiVersion?: string | null,
): string {
  return apiVersion
    ? `${baseUrl}${path}?api-version=${encodeURIComponent(apiVersion)}`
    : `${baseUrl}${path}`;
}

/** The query every request to an OpenAI-compatible endpoint carries, if any. */
export function compatibleModelDefaultQuery(
  apiVersion?: string | null,
): Record<string, string> | undefined {
  return apiVersion ? { "api-version": apiVersion } : undefined;
}

/**
 * Where a Google Vertex AI OpenAI-compatible base URL points: the Google
 * Cloud project, the location (`global`, a region such as `europe-west4`, or
 * the `us` / `eu` multi-region) and the endpoint (`openapi` for Gemini and the
 * other models Google hosts, or the ID of a model the project deployed).
 */
export type VertexAiEndpoint = {
  project: string;
  location: string;
  endpoint: string;
};

const VERTEX_AI_PATH =
  /^\/v1(?:beta1)?\/projects\/([A-Za-z0-9][A-Za-z0-9.:_-]{0,62})\/locations\/([a-z][a-z0-9-]{0,62})\/endpoints\/([A-Za-z0-9][A-Za-z0-9_-]{0,62})$/;
const VERTEX_AI_MULTI_REGIONS = new Set(["us", "eu"]);

/** The Vertex AI API host that serves a location. */
function vertexAiHost(location: string): string {
  if (location === "global") return "aiplatform.googleapis.com";
  return VERTEX_AI_MULTI_REGIONS.has(location)
    ? `aiplatform.${location}.rep.googleapis.com`
    : `${location}-aiplatform.googleapis.com`;
}

/**
 * The Vertex AI endpoint a base URL names, or null for any other URL. Only
 * Google's own HTTPS hosts count, and the host must be the one that serves
 * the location in the path. A base URL that passes this is signed in to with a
 * Google service account (see googleServiceAccountKeyOf), never with a key.
 */
export function vertexAiEndpointOf(baseUrl: string | null | undefined): VertexAiEndpoint | null {
  if (!baseUrl) return null;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  const match = VERTEX_AI_PATH.exec(url.pathname.replace(/\/+$/, ""));
  if (!match) return null;
  const [, project, location, endpoint] = match as unknown as [string, string, string, string];
  return url.hostname.toLowerCase() === vertexAiHost(location)
    ? { project, location, endpoint }
    : null;
}

/** Whether a base URL is on a Google Vertex AI host at all, well-formed or not. */
export function isVertexAiHost(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return /(?:^|[.-])aiplatform(?:\.[a-z]+\.rep)?\.googleapis\.com$/.test(
      new URL(baseUrl).hostname.toLowerCase(),
    );
  } catch {
    return false;
  }
}

/** The OpenAI-compatible base URL of a Google Cloud project's Vertex AI models in one location. */
export function vertexAiBaseUrl(input: { project: string; location: string }): string {
  const location = input.location.trim().toLowerCase() || "global";
  return `https://${vertexAiHost(location)}/v1/projects/${input.project.trim()}/locations/${location}/endpoints/openapi`;
}

/**
 * A model ID as Vertex AI's OpenAI-compatible API takes it. Google's own
 * models are named with their publisher (`google/gemini-3.8-flash`), so a
 * bare ID gets the `google/` prefix; other publishers' IDs already carry one.
 */
export function vertexAiModelId(model: string): string {
  const id = model.trim();
  return id && !id.includes("/") ? `google/${id}` : id;
}

/** The parts of a Google service account key file that sign a token request. */
export type GoogleServiceAccountKey = {
  clientEmail: string;
  privateKey: string;
  privateKeyId: string | null;
  projectId: string | null;
};

/**
 * Read a Google service account key file (the JSON Google Cloud downloads
 * for a service account key). Null for anything else, including the other
 * credential files Google issues (`authorized_user`, `external_account`).
 */
export function googleServiceAccountKeyOf(
  value: string | null | undefined,
): GoogleServiceAccountKey | null {
  const text = value?.trim();
  if (!text || text.length > 16_384 || !text.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const key = parsed as Record<string, unknown>;
  const read = (field: string) => (typeof key[field] === "string" ? (key[field] as string) : "");
  const clientEmail = read("client_email").trim();
  const privateKey = read("private_key");
  if (
    key.type !== "service_account" ||
    !/^[^@\s]{1,128}@[A-Za-z0-9.-]{1,128}$/.test(clientEmail) ||
    !privateKey.includes("PRIVATE KEY")
  )
    return null;
  return {
    clientEmail,
    privateKey,
    privateKeyId: read("private_key_id").trim() || null,
    projectId: read("project_id").trim() || null,
  };
}

/**
 * The base URL of an OpenAI-compatible API, such as
 * `https://api.example.com/v1`. Only its shape is checked here: which hosts
 * and schemes a deployment accepts is the server's decision (public HTTPS
 * only, unless the operator allows private network targets; see
 * `compatibleModelBaseUrlRefusal`), and every request to it is DNS-pinned and
 * refuses redirects at call time. A pasted operation path
 * (`/chat/completions`, `/responses`, `/models`) is trimmed off, except that
 * `/models` stays on an Azure AI Foundry host, where it is the model
 * inference API's base.
 */
export const CompatibleModelBaseUrl = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .max(512)
    .url()
    .superRefine((value, ctx) => {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        // The preceding URL validator supplies the normal validation issue.
        return;
      }
      if (
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        !url.hostname ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Enter your API’s base URL, like https://api.example.com/v1",
        });
      }
    })
    .transform((value) => {
      const url = new URL(value);
      const trimmed = url.pathname.replace(/\/+$/, "");
      // Azure AI Foundry's model inference API lives at `/models` itself
      // (`https://RESOURCE.services.ai.azure.com/models/chat/completions`),
      // so there that path is the base URL, not a pasted model listing.
      if (FOUNDRY_MODEL_INFERENCE_HOST.test(url.hostname) && /^\/models$/i.test(trimmed))
        return `${url.origin}/models`;
      const path = trimmed.replace(COMPATIBLE_OPERATION_SUFFIX, "");
      return url.origin + path.replace(/\/+$/, "");
    }),
);

/**
 * Azure shows one resource under several hosts that share its name: the
 * Azure OpenAI endpoint (`NAME.openai.azure.com`), its Cognitive Services
 * endpoint (`NAME.cognitiveservices.azure.com`) and, for an Azure AI Foundry
 * resource, its Foundry endpoint (`NAME.services.ai.azure.com`). Each serves
 * the resource's deployments through the same Azure OpenAI v1 API.
 */
const AZURE_OPENAI_RESOURCE_HOST =
  /^([a-z0-9](?:[a-z0-9-]{0,62}))\.(?:openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/i;
const AZURE_FOUNDRY_PROJECT_PATH = /^\/api\/projects\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/?$/;

/**
 * The resource name of an Azure OpenAI, Cognitive Services or Azure AI
 * Foundry resource endpoint, or null for anything else. The path may be
 * empty, the v1 API path (`/openai/v1`) or, on a Foundry host, a Foundry
 * project (`/api/projects/NAME`), whose deployments are the resource's.
 */
export function azureOpenAIResourceOf(value: string | null | undefined): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.search || url.hash) return null;
  const host = url.hostname.toLowerCase();
  const resource = AZURE_OPENAI_RESOURCE_HOST.exec(host)?.[1];
  if (!resource) return null;
  const path = url.pathname;
  const pathAllowed =
    ["", "/", "/openai/v1", "/openai/v1/"].includes(path) ||
    (host.endsWith(".services.ai.azure.com") && AZURE_FOUNDRY_PROJECT_PATH.test(path));
  return pathAllowed ? resource.toLowerCase() : null;
}

/**
 * An Azure OpenAI resource endpoint, stored as the resource's Azure OpenAI
 * v1 base URL `https://NAME.openai.azure.com/openai/v1`. The resource's
 * Cognitive Services and Azure AI Foundry endpoints are read as the same
 * resource. Customer credentials stay pinned to Azure's own hosts, never
 * arbitrary URLs.
 */
export const AzureOpenAIEndpoint = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .url()
    .superRefine((value, ctx) => {
      if (azureOpenAIResourceOf(value) === null) {
        ctx.addIssue({
          code: "custom",
          message:
            "Enter your Azure OpenAI or Azure AI Foundry HTTPS resource endpoint, like https://RESOURCE.openai.azure.com",
        });
      }
    })
    .transform((value) => `https://${azureOpenAIResourceOf(value)}.openai.azure.com/openai/v1`),
);

/** An exact OpenAI model or Azure OpenAI deployment name. */
export const DirectModelName = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
);

/**
 * An OpenAI-compatible endpoint's API key as a person enters it; empty means
 * the endpoint needs none. The reserved no-key marker is not a key.
 */
export const CompatibleModelApiKey = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .max(8192)
    .refine((key) => key !== COMPATIBLE_MODEL_NO_API_KEY, "Enter the key your endpoint gave you"),
);

/**
 * A model ID exactly as an OpenAI-compatible API lists it under `/models`,
 * which can include an organization prefix or tag (`org/model:tag`).
 */
export const CompatibleModelName = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/),
);

/**
 * The reasoning levels a model on an OpenAI-compatible endpoint accepts as
 * `reasoning_effort`, and the one it uses by default. Read from the
 * endpoint's model listing when it publishes them, or set by the person who
 * connected it. A model without this declaration gets no reasoning choice and
 * no `reasoning_effort` in its requests.
 */
export const CompatibleModelReasoning = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      efforts: z
        .array(ReasoningEffort)
        .min(1)
        .max(REASONING_EFFORT_LEVELS.length)
        .transform((efforts) => REASONING_EFFORT_LEVELS.filter((level) => efforts.includes(level))),
      defaultEffort: ReasoningEffort,
    })
    .strict()
    .superRefine((value, ctx) => {
      if (!value.efforts.includes(value.defaultEffort)) {
        ctx.addIssue({
          code: "custom",
          path: ["defaultEffort"],
          message: "The default reasoning level must be one of the model’s levels",
        });
      }
    }),
);
export type CompatibleModelReasoning = z.output<typeof CompatibleModelReasoning>;

const LISTED_EFFORT_FIELDS = ["supported_reasoning_efforts", "reasoning_efforts"] as const;
const LISTED_DEFAULT_FIELDS = ["default_reasoning_effort", "reasoning_effort"] as const;

/**
 * The reasoning levels one entry of an OpenAI-compatible `/models` listing
 * publishes (`supported_reasoning_efforts`, with its default in
 * `default_reasoning_effort` or `reasoning_effort`). Levels Opengeni has no
 * name for are skipped. Null when the entry publishes none it can use.
 */
export function compatibleModelReasoningFromListing(
  entry: unknown,
): CompatibleModelReasoning | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const record = entry as Record<string, unknown>;
  const listed = LISTED_EFFORT_FIELDS.map((field) => record[field]).find(Array.isArray);
  if (!listed) return null;
  const known = new Set(
    listed.filter((value): value is ReasoningEffort => ReasoningEffort.safeParse(value).success),
  );
  const efforts = REASONING_EFFORT_LEVELS.filter((level) => known.has(level));
  if (efforts.length === 0) return null;
  const declared = LISTED_DEFAULT_FIELDS.map((field) => record[field]).find(
    (value): value is ReasoningEffort =>
      ReasoningEffort.safeParse(value).success && efforts.includes(value as ReasoningEffort),
  );
  const defaultEffort =
    declared ??
    (["medium", "high", "low"] as const).find((level) => efforts.includes(level)) ??
    efforts.find((level) => level !== "none") ??
    efforts[0]!;
  return { efforts, defaultEffort };
}

/**
 * Vertex AI signs every request with a Google access token and takes no
 * `api-version`, so neither request option applies to a Vertex AI base URL.
 */
export function compatibleModelRequestOptionsRefusal(
  baseUrl: string | null | undefined,
  options: {
    authHeader?: CompatibleModelAuthHeader | null | undefined;
    apiVersion?: string | null | undefined;
  },
): { field: "authHeader" | "apiVersion"; message: string } | null {
  if (!isVertexAiHost(baseUrl)) return null;
  if (options.authHeader && options.authHeader !== "authorization_bearer")
    return { field: "authHeader", message: "Vertex AI signs in as a Google service account" };
  if (options.apiVersion) return { field: "apiVersion", message: "Vertex AI takes no api-version" };
  return null;
}

export const DirectModelProviderMetadata = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      provider: DirectModelProvider,
      model: CompatibleModelName,
      endpoint: AzureOpenAIEndpoint.optional(),
      baseUrl: CompatibleModelBaseUrl.optional(),
      api: CompatibleModelApi.optional(),
      label: primitives.string.trim().min(1).max(60).optional(),
      /** OpenAI-compatible endpoints only: the model's reasoning levels. */
      reasoning: CompatibleModelReasoning.optional(),
      /**
       * OpenAI-compatible endpoints only: how the key is sent. Omitted means
       * `authorization_bearer`.
       */
      authHeader: CompatibleModelAuthHeader.optional(),
      /** OpenAI-compatible endpoints only: the `api-version` query parameter every request carries. */
      apiVersion: CompatibleModelApiVersion.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      if (value.provider !== "openai_compatible") {
        if (!DirectModelName.safeParse(value.model).success) {
          ctx.addIssue({
            code: "custom",
            path: ["model"],
            message: "Enter the exact model or deployment name",
          });
        }
        for (const field of [
          "baseUrl",
          "api",
          "label",
          "reasoning",
          "authHeader",
          "apiVersion",
        ] as const) {
          if (value[field] !== undefined) {
            ctx.addIssue({
              code: "custom",
              path: [field],
              message: "Only an OpenAI-compatible endpoint sets this",
            });
          }
        }
      }
      if (value.provider === "azure_openai" && !value.endpoint) {
        ctx.addIssue({
          code: "custom",
          path: ["endpoint"],
          message: "Azure OpenAI needs an endpoint",
        });
      }
      if (value.provider !== "azure_openai" && value.endpoint) {
        ctx.addIssue({
          code: "custom",
          path: ["endpoint"],
          message:
            value.provider === "openai"
              ? "OpenAI uses its official API endpoint"
              : "An OpenAI-compatible endpoint uses baseUrl",
        });
      }
      if (value.provider === "openai_compatible" && !value.baseUrl) {
        ctx.addIssue({
          code: "custom",
          path: ["baseUrl"],
          message: "An OpenAI-compatible endpoint needs its base URL",
        });
      }
      const vertexRefusal = compatibleModelRequestOptionsRefusal(value.baseUrl, value);
      if (vertexRefusal)
        ctx.addIssue({
          code: "custom",
          path: [vertexRefusal.field],
          message: vertexRefusal.message,
        });
    }),
);
export type DirectModelProviderMetadata = z.infer<typeof DirectModelProviderMetadata>;

/** The API origin a direct model connection sends its key to. */
export function directModelBaseUrl(config: DirectModelProviderMetadata): string {
  return config.provider === "openai"
    ? "https://api.openai.com/v1"
    : config.provider === "azure_openai"
      ? config.endpoint!
      : config.baseUrl!;
}

const DIRECT_MODEL_PROVIDER_ID_PREFIXES = {
  openai: "workspace-openai-",
  azure_openai: "workspace-azure-openai-",
  openai_compatible: "workspace-compatible-",
} as const satisfies Record<DirectModelProvider, string>;

/** Whether a provider id names a workspace's own direct model connection. */
export function isDirectModelProviderId(providerId: string | null | undefined): boolean {
  return (
    typeof providerId === "string" &&
    Object.values(DIRECT_MODEL_PROVIDER_ID_PREFIXES).some((prefix) => providerId.startsWith(prefix))
  );
}

/** The direct model provider a workspace provider id belongs to, if any. */
export function directModelProviderOfProviderId(
  providerId: string | null | undefined,
): DirectModelProvider | null {
  if (typeof providerId !== "string") return null;
  for (const [provider, prefix] of Object.entries(DIRECT_MODEL_PROVIDER_ID_PREFIXES)) {
    if (providerId.startsWith(prefix)) return provider as DirectModelProvider;
  }
  return null;
}

export function directModelConnectionSpec(connection: {
  id: string;
  version: number;
  subjectId: string | null;
  kind: string;
  status: string;
  providerDomain: string;
  metadata: Record<string, unknown>;
}) {
  if (
    connection.subjectId !== null ||
    connection.kind !== "api_key" ||
    connection.status !== "active"
  )
    return null;
  const parsed = DirectModelProviderMetadata.safeParse(connection.metadata.directModelProvider);
  if (!parsed.success || connection.metadata.credentialRole !== `direct_${parsed.data.provider}`)
    return null;
  const config = parsed.data;
  const baseUrl = directModelBaseUrl(config);
  if (connection.providerDomain.toLowerCase() !== new URL(baseUrl).hostname) return null;
  const providerId = `${DIRECT_MODEL_PROVIDER_ID_PREFIXES[config.provider]}${connection.id}`;
  return {
    ...config,
    baseUrl,
    providerId,
    modelId: `${providerId}/${connection.version}/${config.model}`,
    connectionId: connection.id,
    version: connection.version,
  };
}

export function isDirectModelId(modelId: string): boolean {
  return /^workspace-(?:openai|azure-openai|compatible)-[0-9a-f-]{36}\//.test(modelId);
}
