import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  AzureOpenAIEndpoint,
  CompatibleModelApi,
  CompatibleModelApiKey,
  CompatibleModelApiVersion,
  CompatibleModelAuthHeader,
  CompatibleModelBaseUrl,
  CompatibleModelName,
  CompatibleModelReasoning,
  DirectModelName,
  compatibleModelRequestOptionsRefusal,
} from "../direct-model-provider";
import { OrganizationProviderCustomModel } from "./custom-models";

export const OrganizationModelProviderKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "vercel_gateway",
    "openrouter",
    "anthropic",
    "claude_subscription",
    "opper",
    "elevenlabs",
    "openai",
    "azure_openai",
  ]),
);

export type OrganizationModelProviderKind = z.infer<typeof OrganizationModelProviderKind>;

/**
 * How an organization model provider connection signs in. Every kind uses an
 * API key; Azure OpenAI can instead use Microsoft Entra ID, either with the
 * organization's own app registration (`entra_client_secret`) or, only when
 * the deployment operator offers it, the deployment's own identity
 * (`entra_deployment_identity`).
 */
export const OrganizationModelProviderAuthMethod = /* @__PURE__ */ defineSchema(() =>
  z.enum(["api_key", "entra_client_secret", "entra_deployment_identity"]),
);

export type OrganizationModelProviderAuthMethod = z.infer<
  typeof OrganizationModelProviderAuthMethod
>;

const MicrosoftEntraGuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** A Microsoft Entra directory: its tenant ID, or a verified domain such as `contoso.onmicrosoft.com`. */
const MicrosoftEntraTenant = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .max(253)
    .refine(
      (value) =>
        MicrosoftEntraGuid.test(value) ||
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(value),
      "must be a Microsoft Entra tenant ID or domain",
    ),
);

/**
 * Azure OpenAI only: sign in with Microsoft Entra ID instead of an API key.
 * The client secret is write-only, stored encrypted like a key, and never
 * returned.
 */
export const OrganizationModelProviderEntraAuthentication = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("method", [
    z
      .object({
        method: z.literal("entra_client_secret"),
        /** Directory (tenant) ID of the app registration. */
        tenantId: MicrosoftEntraTenant,
        /** Application (client) ID of the app registration. */
        clientId: primitives.string.trim().regex(MicrosoftEntraGuid, "must be an application ID"),
        clientSecret: primitives.string.trim().min(1).max(8192),
      })
      .strict(),
    z.object({ method: z.literal("entra_deployment_identity") }).strict(),
  ]),
);

export type OrganizationModelProviderEntraAuthentication = z.infer<
  typeof OrganizationModelProviderEntraAuthentication
>;

export const OrganizationModelProviderConnectionResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    providerKind: OrganizationModelProviderKind,
    status: z.enum(["active", "revoked"]),
    version: primitives.positiveInteger,
    /**
     * Azure OpenAI only: the non-secret resource endpoint, normalized to
     * `https://<resource>.openai.azure.com/openai/v1`. Absent for other kinds.
     */
    endpoint: z.string().url().optional(),
    /** Azure OpenAI only: how the connection signs in. Absent for other kinds. */
    authMethod: OrganizationModelProviderAuthMethod.optional(),
    createdAt: primitives.dateTime,
    updatedAt: primitives.dateTime,
  }),
);

export type OrganizationModelProviderConnectionResponse = z.infer<
  typeof OrganizationModelProviderConnectionResponse
>;

export const UpsertOrganizationModelProviderConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: z.number().int().nonnegative().optional(),
      /** The provider key. Required unless `authentication` signs in another way. */
      apiKey: primitives.string.trim().min(1).max(8192).optional(),
      /**
       * Azure OpenAI only: sign in with Microsoft Entra ID instead of
       * `apiKey`. Send exactly one of the two.
       */
      authentication: OrganizationModelProviderEntraAuthentication.optional(),
      /**
       * Required for `azure_openai` and refused for every other kind: the
       * official `https://<resource>.openai.azure.com` resource endpoint (or
       * its `/openai/v1` URL). Arbitrary proxy endpoints are refused.
       */
      endpoint: AzureOpenAIEndpoint.optional(),
      /**
       * OpenAI and Azure OpenAI only: models (Azure deployment names) to offer
       * with the connection. Each is checked with a short request using this
       * key (or sign-in) before anything is saved, then saved with the
       * connection in one step. Models it already offers are kept as they are.
       */
      models: z.array(DirectModelName).min(1).max(16).optional(),
      claudeIdentity: z
        .object({
          accountUuid: primitives.uuid,
          deviceId: primitives.string.regex(/^[a-f0-9]{64}$/),
        })
        .strict()
        .optional(),
    })
    .strict()
    .refine((value) => (value.apiKey === undefined) !== (value.authentication === undefined), {
      message: "send an API key or another sign-in method, not both",
      path: ["apiKey"],
    }),
);

export type UpsertOrganizationModelProviderConnectionRequest = z.infer<
  typeof UpsertOrganizationModelProviderConnectionRequest
>;

export const RevokeOrganizationModelProviderConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ operationId: primitives.uuid, expectedVersion: primitives.positiveInteger }).strict(),
);

export type RevokeOrganizationModelProviderConnectionRequest = z.infer<
  typeof RevokeOrganizationModelProviderConnectionRequest
>;

/**
 * One API key of an organization's Anthropic API connection, which can hold
 * several. The connection's own key is the first; each session keeps one key
 * while it serves. Never includes the key itself.
 */
export const OrganizationAnthropicApiKey = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.string.min(1).max(64),
    /** Null for the connection's own key. */
    label: primitives.string.max(128).nullable(),
    /** Whether this is the connection's own key (replaced or disconnected with the connection). */
    connectionKey: z.boolean(),
    /** The Anthropic organization the key belongs to, when known. */
    anthropicOrganizationId: primitives.string.max(128).nullable(),
    /**
     * When Anthropic refused the key because its organization is out of
     * credits. Null while it serves. A refused key stays out until it is let
     * serve again.
     */
    creditRefusedAt: primitives.dateTime.nullable(),
    createdAt: primitives.dateTime,
  }),
);

export type OrganizationAnthropicApiKey = z.infer<typeof OrganizationAnthropicApiKey>;

export const OrganizationAnthropicApiKeysResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The connection's version; its own key's id changes when the key is replaced. */
    connectionVersion: primitives.positiveInteger,
    keys: z.array(OrganizationAnthropicApiKey).max(64),
  }),
);

export type OrganizationAnthropicApiKeysResponse = z.infer<
  typeof OrganizationAnthropicApiKeysResponse
>;

export const AddOrganizationAnthropicApiKeyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** An Anthropic API key (`sk-ant-api…`), checked with Anthropic before it is saved. */
      apiKey: primitives.string.trim().min(1).max(8192),
      /** A name to tell the key apart, such as the Anthropic account it belongs to. */
      label: primitives.string
        .trim()
        .min(1)
        .max(128)
        .regex(/^[^\r\n|]+$/),
    })
    .strict(),
);

export type AddOrganizationAnthropicApiKeyRequest = z.infer<
  typeof AddOrganizationAnthropicApiKeyRequest
>;

export const UpdateOrganizationAnthropicApiKeyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      label: primitives.string
        .trim()
        .min(1)
        .max(128)
        .regex(/^[^\r\n|]+$/),
    })
    .strict(),
);

export type UpdateOrganizationAnthropicApiKeyRequest = z.infer<
  typeof UpdateOrganizationAnthropicApiKeyRequest
>;

/**
 * One model of an organization's OpenAI-compatible endpoint, with the
 * reasoning levels it accepts (null when it declares none, so chats get no
 * reasoning choice for it).
 */
export const OrganizationCompatibleEndpointModel = /* @__PURE__ */ defineSchema(() =>
  OrganizationProviderCustomModel.extend({ reasoning: CompatibleModelReasoning.nullable() }),
);

export type OrganizationCompatibleEndpointModel = z.infer<
  typeof OrganizationCompatibleEndpointModel
>;

/**
 * An organization's own OpenAI-compatible endpoint: an organization model
 * account like its OpenAI key, of which it can connect several. Its key (if
 * it has one) is write-only; its base URL, API format and name are non-secret.
 */
export const OrganizationCompatibleEndpoint = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    status: z.enum(["active", "revoked"]),
    version: primitives.positiveInteger,
    /** The base URL, usually ending in `/v1`. */
    baseUrl: z.string().url(),
    api: CompatibleModelApi,
    label: primitives.nullableString,
    /** Whether requests carry an API key; false for an endpoint that needs none. */
    hasKey: z.boolean(),
    /**
     * How requests carry the key: `Authorization: Bearer` (the default) or
     * an `api-key` header. Absent from older servers, which send a bearer.
     */
    authHeader: CompatibleModelAuthHeader.optional(),
    /** The `api-version` query parameter every request carries; null when none. */
    apiVersion: primitives.nullableString.optional(),
    /** The endpoint's active models. */
    models: z.array(OrganizationCompatibleEndpointModel),
    createdAt: primitives.dateTime,
    updatedAt: primitives.dateTime,
  }),
);

export type OrganizationCompatibleEndpoint = z.infer<typeof OrganizationCompatibleEndpoint>;

export const OrganizationCompatibleEndpointsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    endpoints: z.array(OrganizationCompatibleEndpoint),
    /** Catalogue models with a known list rate that a model can be priced like. */
    priceBasisModelIds: z.array(primitives.string).optional(),
  }),
);

export type OrganizationCompatibleEndpointsResponse = z.infer<
  typeof OrganizationCompatibleEndpointsResponse
>;

/**
 * Connect an OpenAI-compatible endpoint with its first model. The API checks
 * the model with a short test request to the endpoint before saving. Without
 * `reasoning`, the model's reasoning levels are read from the endpoint's
 * model listing when it publishes them; `null` declares none. Omit `apiKey`
 * (or send it empty) for an endpoint that needs none, such as a local
 * Ollama or LM Studio server: its requests then carry no Authorization
 * header. `baseUrl` must be public HTTPS unless the deployment allows
 * private network targets (self-host), where http and private, LAN and
 * localhost addresses work too. `authHeader: "api_key_header"` sends the key
 * as an `api-key` header instead of `Authorization: Bearer`, and
 * `apiVersion` adds an `api-version` query parameter to every request, as
 * Azure AI Foundry's model inference endpoints expect.
 */
export const CreateOrganizationCompatibleEndpointRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      baseUrl: CompatibleModelBaseUrl,
      apiKey: CompatibleModelApiKey.optional(),
      model: CompatibleModelName,
      api: CompatibleModelApi.default("chat"),
      label: primitives.string
        .trim()
        .min(1)
        .max(60)
        .regex(/^[^\r\n|]+$/)
        .optional(),
      reasoning: CompatibleModelReasoning.nullable().optional(),
      authHeader: CompatibleModelAuthHeader.optional(),
      apiVersion: CompatibleModelApiVersion.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      const refusal = compatibleModelRequestOptionsRefusal(value.baseUrl, value);
      if (refusal)
        ctx.addIssue({ code: "custom", path: [refusal.field], message: refusal.message });
    }),
);

export type CreateOrganizationCompatibleEndpointRequest = z.input<
  typeof CreateOrganizationCompatibleEndpointRequest
>;

/**
 * Replace an endpoint's key, add one to an endpoint connected without a key,
 * or (with an empty key) stop sending one; the API checks it against one of
 * the endpoint's models first.
 */
export const ReplaceOrganizationCompatibleEndpointKeyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger,
      apiKey: CompatibleModelApiKey,
    })
    .strict(),
);

export type ReplaceOrganizationCompatibleEndpointKeyRequest = z.infer<
  typeof ReplaceOrganizationCompatibleEndpointKeyRequest
>;

/**
 * Add a model to an endpoint; the API checks it with the endpoint's key
 * first. `reasoning` works as when connecting the endpoint.
 */
export const CreateOrganizationCompatibleEndpointModelRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      upstreamModelId: CompatibleModelName,
      reasoning: CompatibleModelReasoning.nullable().optional(),
    })
    .strict(),
);

export type CreateOrganizationCompatibleEndpointModelRequest = z.input<
  typeof CreateOrganizationCompatibleEndpointModelRequest
>;

/**
 * Set the reasoning levels of one endpoint model: given levels, `null` for
 * none, or omitted to read them again from the endpoint's model listing.
 */
export const SetOrganizationCompatibleEndpointModelReasoningRequest = /* @__PURE__ */ defineSchema(
  () =>
    z
      .object({
        expectedVersion: primitives.positiveInteger,
        reasoning: CompatibleModelReasoning.nullable().optional(),
      })
      .strict(),
);

export type SetOrganizationCompatibleEndpointModelReasoningRequest = z.input<
  typeof SetOrganizationCompatibleEndpointModelReasoningRequest
>;
