import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { CapabilityComponentOwner } from "../installed-skills/sources";
import { IntegrationInstanceKey } from "../integration-instance-key";
import {
  ApiIntegrationAuthPreview,
  ApiIntegrationProtocol,
  InlineOpenApiDocumentSource,
  IntegrationSource,
  IntegrationSourceInput,
} from "../integration-sources";
import { ConnectionOwnership } from "../social/social";
import { SessionMcpServerId } from "../tools/tool-refs";
import { IntegrationDefinitionProvenance } from "./integrations";

/** Responses echo an inline document only by its digest, never its text. */
export const InlineOpenApiDocumentSourceEcho = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: z.literal("openapi_document"),
      sourceKey: InlineOpenApiDocumentSource.shape.sourceKey,
      documentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
      baseUrl: z.string().url().max(2048).optional(),
    })
    .strict(),
);

export const IntegrationSourceProjection = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [...IntegrationSource.options, InlineOpenApiDocumentSourceEcho]),
);

export type IntegrationSourceProjection = z.infer<typeof IntegrationSourceProjection>;

export const PreviewApiIntegrationRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      source: IntegrationSourceInput,
      connectionId: primitives.optionalUuid,
      ownership: ConnectionOwnership.optional(),
    })
    .strict(),
);

export type PreviewApiIntegrationRequest = z.infer<typeof PreviewApiIntegrationRequest>;

export const ApiIntegrationOAuthStartRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      definitionId: z.string().min(1).max(128),
      ownership: ConnectionOwnership.optional(),
      connectionId: primitives.optionalUuid,
      returnPath: z.string().min(1).max(2048).optional(),
    })
    .strict(),
);

export type ApiIntegrationOAuthStartRequest = z.infer<typeof ApiIntegrationOAuthStartRequest>;

/**
 * A custom API's own OAuth 2.0 authorization-code app, configured by a
 * workspace administrator per API provider domain (docs/capabilities.md,
 * "Custom API sign-in"). Members then sign in to the API with their own
 * account. The client secret is write-only: responses say only whether one is
 * stored.
 */
export const CustomApiOAuthTokenEndpointAuthMethod = /* @__PURE__ */ defineSchema(() =>
  z.enum(["client_secret_post", "client_secret_basic", "none"]),
);

export type CustomApiOAuthTokenEndpointAuthMethod = z.infer<
  typeof CustomApiOAuthTokenEndpointAuthMethod
>;

export const CUSTOM_API_OAUTH_CREDENTIAL_ROLE = "custom_api_oauth" as const;

export const CustomApiOAuthApp = /* @__PURE__ */ defineSchema(() =>
  z.object({
    providerDomain: z.string().min(1).max(253),
    authorizationUrl: z.string().url().max(2048),
    tokenUrl: z.string().url().max(2048),
    clientId: z.string().min(1).max(512),
    /** Whether a client secret is stored. The secret itself is never returned. */
    hasClientSecret: z.boolean(),
    tokenEndpointAuthMethod: CustomApiOAuthTokenEndpointAuthMethod,
    scopes: z.array(z.string().min(1).max(512)).min(1).max(64),
    /** Whether sign-in and refresh send the RFC 8707 `resource` parameter. */
    sendResourceParameter: z.boolean(),
    resource: z.string().url().max(2048).nullable(),
    /** The callback URL to register with the authorization server. */
    redirectUri: z.string().url(),
    version: z.number().int().positive(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type CustomApiOAuthApp = z.infer<typeof CustomApiOAuthApp>;

export const ListCustomApiOAuthAppsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    apps: z.array(CustomApiOAuthApp),
    /** The callback URL to register with every app's authorization server. */
    redirectUri: z.string().url(),
  }),
);

export type ListCustomApiOAuthAppsResponse = z.infer<typeof ListCustomApiOAuthAppsResponse>;

export const SaveCustomApiOAuthAppRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      authorizationUrl: z.string().url().max(2048),
      tokenUrl: z.string().url().max(2048),
      clientId: z.string().trim().min(1).max(512),
      /**
       * A new client secret. Omit to keep the stored one when editing; a
       * public client (`tokenEndpointAuthMethod: "none"`) stores none.
       */
      clientSecret: z.string().min(1).max(4096).optional(),
      tokenEndpointAuthMethod: CustomApiOAuthTokenEndpointAuthMethod,
      scopes: z.array(z.string().trim().min(1).max(512)).min(1).max(64),
      sendResourceParameter: z.boolean(),
      /** The RFC 8707 resource indicator; required when it is sent. */
      resource: z.string().url().max(2048).optional(),
      /** The version read before editing; omit to create a new app only. */
      expectedVersion: z.number().int().positive().optional(),
    })
    .strict()
    .refine((value) => !value.sendResourceParameter || Boolean(value.resource), {
      message: "resource is required when sendResourceParameter is true",
      path: ["resource"],
    })
    .refine((value) => !(value.tokenEndpointAuthMethod === "none" && value.clientSecret), {
      message: 'a public client (tokenEndpointAuthMethod "none") has no client secret',
      path: ["clientSecret"],
    }),
);

export type SaveCustomApiOAuthAppRequest = z.infer<typeof SaveCustomApiOAuthAppRequest>;

export const CustomApiOAuthStartRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      providerDomain: z.string().min(1).max(253),
      /** Required for a new Connection; a reconnect keeps the existing one's. */
      ownership: ConnectionOwnership.optional(),
      connectionId: primitives.optionalUuid,
      returnPath: z.string().min(1).max(2048).optional(),
    })
    .strict(),
);

export type CustomApiOAuthStartRequest = z.infer<typeof CustomApiOAuthStartRequest>;

export const API_INTEGRATION_OAUTH_CREDENTIAL_ROLE = "api_integration_oauth" as const;

export const ApiIntegrationOAuthConnectionMetadata = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      credentialRole: z.literal(API_INTEGRATION_OAUTH_CREDENTIAL_ROLE),
      providerFamily: z.enum(["google", "microsoft"]),
      providerPrincipalId: z.string().min(1).max(512),
      providerEmail: z.string().min(1).max(512).nullable(),
      providerDisplayName: z.string().min(1).max(512).nullable(),
      authorizedDefinitionIds: z.array(z.string().min(1).max(128)).min(1).max(32),
      verifiedAt: primitives.string.datetime({ offset: true }),
    })
    .passthrough(),
);

export type ApiIntegrationOAuthConnectionMetadata = z.infer<
  typeof ApiIntegrationOAuthConnectionMetadata
>;

export const ApiIntegrationToolPreview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: z.string().min(1).max(200),
      operationKey: z.string().min(1).max(512),
      name: z.string().min(1).max(200),
      description: z.string().max(4000),
      safety: z.enum(["read", "write", "destructive"]),
      approvalMode: z.enum(["never", "ask"]),
      deprecated: primitives.boolean,
    })
    .strict(),
);

export type ApiIntegrationToolPreview = z.infer<typeof ApiIntegrationToolPreview>;

export const ApiIntegrationPreview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      source: IntegrationSourceProjection,
      definitionId: z.string().min(1).max(200),
      definitionProvenance: IntegrationDefinitionProvenance,
      protocol: ApiIntegrationProtocol,
      capabilityId: z.string().min(1).max(512),
      pluginKey: z.string().min(1).max(200),
      serverId: SessionMcpServerId,
      name: z.string().min(1).max(200),
      description: z.string().max(4000).nullable(),
      provider: z.string().min(1).max(128).nullable(),
      providerDomain: z.string().min(1).max(253),
      baseUrl: z.string().url().max(2048),
      sourceUrl: z.string().url().max(2048).nullable(),
      revisionId: z.string().min(1).max(96),
      contentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
      auth: ApiIntegrationAuthPreview,
      connectionId: primitives.nullableUuid,
      connectionOwnership: ConnectionOwnership.nullable(),
      tools: z.array(ApiIntegrationToolPreview).min(1).max(2000),
      warnings: z.array(z.string().min(1).max(500)).max(32).default([]),
    })
    .strict(),
);

export type ApiIntegrationPreview = z.infer<typeof ApiIntegrationPreview>;

export const InstallApiIntegrationRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      source: IntegrationSourceInput,
      expectedRevisionId: z.string().min(1).max(96),
      expectedContentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
      connectionId: primitives.optionalUuid,
      ownership: ConnectionOwnership.optional(),
      instanceKey: IntegrationInstanceKey.optional(),
      displayName: z.string().min(1).max(200).optional(),
      expectedInstanceVersion: z.number().int().positive().optional(),
      allowedTools: z.array(z.string().min(1).max(200)).max(2000).optional(),
      // Selected write/destructive tools (preview approvalMode "ask") that run
      // without per-call human approval, for unattended/scheduled work. Custom and
      // curated Integrations alike; requires capabilities:manage (members install
      // without it) and re-passes organization acquisition policy. A curated
      // definition may forbid it per operation (IntegrationDefinition.autoApproval).
      // Omission keeps an earlier choice only for the same account and unchanged
      // operations; otherwise every "ask" tool needs approval. Session approval
      // policy, connector Block, and action policies still apply.
      autoApprovedTools: z.array(z.string().min(1).max(200)).max(2000).optional(),
    })
    .strict(),
);

export type InstallApiIntegrationRequest = z.infer<typeof InstallApiIntegrationRequest>;

export const InstalledApiIntegration = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilityId: primitives.nonEmptyString,
      pluginId: primitives.uuid,
      pluginVersionId: primitives.uuid,
      integrationFacetId: primitives.uuid,
      apiFacetId: primitives.uuid,
      pluginInstallationId: primitives.uuid,
      integrationFacetInstallationId: primitives.uuid,
      apiFacetInstallationId: primitives.uuid,
      installationVersion: primitives.positiveInteger,
      instanceId: primitives.uuid,
      instanceKey: IntegrationInstanceKey,
      displayName: z.string().min(1).max(200),
      instanceVersion: primitives.positiveInteger,
      revisionId: primitives.nonEmptyString,
      serverId: SessionMcpServerId,
      status: z.literal("installed"),
    })
    .strict(),
);

export type InstalledApiIntegration = z.infer<typeof InstalledApiIntegration>;

export const ApiIntegrationInstallationSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilityId: primitives.nonEmptyString,
      pluginKey: primitives.nonEmptyString,
      installationVersion: primitives.positiveInteger,
      instanceId: primitives.uuid,
      instanceKey: IntegrationInstanceKey,
      displayName: z.string().min(1).max(200),
      instanceVersion: primitives.positiveInteger,
      serverId: SessionMcpServerId,
      name: primitives.nonEmptyString,
      description: primitives.nullableString,
      protocol: ApiIntegrationProtocol,
      definitionId: z.string().min(1).max(200),
      definitionProvenance: IntegrationDefinitionProvenance,
      providerDomain: primitives.nonEmptyString,
      baseUrl: z.string().url(),
      sourceUrl: z.string().url().nullable(),
      connected: primitives.boolean,
      requiresConnection: primitives.boolean,
      connectionId: primitives.nullableUuid,
      /** A revoked binding is not a candidate for implicit account repair. */
      connectionRevoked: z.literal(true).optional(),
      /** When the bound connection was last used, so a client can pick which account to reconnect. */
      connectionLastUsedAt: primitives.nullableString.optional(),
      ownership: z.enum(["workspace", "personal", "none"]),
      allowedTools: z.array(z.string().min(1).max(200)).max(2000),
      toolCount: primitives.nonnegativeInteger,
      approvalRequiredToolCount: primitives.nonnegativeInteger,
      revisionId: primitives.nonEmptyString,
      contentSha256: primitives.string.regex(/^[0-9a-f]{64}$/),
      /**
       * Set on an instance a Personal workspace carries for its owner from
       * another workspace where they connected it "Only me". It is managed in
       * that workspace, not here.
       */
      personalExtension: z
        .object({
          originWorkspaceId: primitives.uuid,
          originWorkspaceName: primitives.nonEmptyString,
        })
        .strict()
        .optional(),
      /**
       * Set when the organization serves it here (an organization connector of
       * kind "api"): managed in the organization's settings, not here. A
       * workspace manager can turn it off here and back on; `enabledHere` is
       * false while it is off here.
       */
      organizationConnector: z
        .object({
          connectorId: primitives.uuid,
          login: z.enum(["each_person", "organization_key", "none"]),
          /** How the API authenticates: what a person adds when each person signs in. */
          auth: ApiIntegrationAuthPreview,
          enabledHere: primitives.boolean,
        })
        .strict()
        .optional(),
      /**
       * Whether the viewer may remove this account: integration admins remove
       * anything, a member only what they added. Older servers omit it.
       */
      canRemove: primitives.boolean.optional(),
    })
    .strict(),
);

export type ApiIntegrationInstallationSummary = z.infer<typeof ApiIntegrationInstallationSummary>;

export const ListApiIntegrationsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ integrations: z.array(ApiIntegrationInstallationSummary) }).strict(),
);

export type ListApiIntegrationsResponse = z.infer<typeof ListApiIntegrationsResponse>;

export const ApiIntegrationUninstallPreview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilityId: primitives.nonEmptyString,
      instanceKey: IntegrationInstanceKey,
      displayName: z.string().min(1).max(200).nullable(),
      installed: primitives.boolean,
      installationVersion: z.number().int().positive().nullable(),
      instanceVersion: z.number().int().positive().nullable(),
      directOwner: CapabilityComponentOwner.nullable(),
      remainingOwners: z.array(CapabilityComponentOwner),
      removesRuntimeIntegration: primitives.boolean,
      removesDefinition: primitives.boolean,
    })
    .strict(),
);

export type ApiIntegrationUninstallPreview = z.infer<typeof ApiIntegrationUninstallPreview>;

export const UninstallApiIntegrationRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedInstallationVersion: primitives.positiveInteger,
      expectedInstanceVersion: primitives.positiveInteger,
    })
    .strict(),
);

export type UninstallApiIntegrationRequest = z.infer<typeof UninstallApiIntegrationRequest>;

export const UninstallApiIntegrationResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilityId: primitives.nonEmptyString,
      instanceKey: IntegrationInstanceKey,
      status: z.enum(["not_installed", "uninstalled", "retained_by_other_owners"]),
      remainingOwners: z.array(CapabilityComponentOwner),
      definitionStatus: z.enum(["retained", "disabled"]),
    })
    .strict(),
);

export type UninstallApiIntegrationResult = z.infer<typeof UninstallApiIntegrationResult>;
