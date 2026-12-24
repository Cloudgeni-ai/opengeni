import { z } from "zod";
import * as primitives from "../primitives";
import { McpServerConnectionRef } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { secretValue } from "../secret-value";
import { ToolRef } from "../tools/tool-refs";

export const IntegrationClientMetadata = /* @__PURE__ */ defineSchema(() =>
  z.object({
    client_id: z.string().url(),
    client_name: z.enum(["Opengeni", "OpenGeni"]),
    redirect_uris: z.array(z.string().url()),
    token_endpoint_auth_method: z.literal("none"),
    grant_types: z.array(
      z.enum([
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ]),
    ),
    response_types: z.array(z.literal("code")),
  }),
);

export type IntegrationClientMetadata = z.infer<typeof IntegrationClientMetadata>;

export const CapabilityKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["mcp", "api", "skill", "plugin"]),
);

export type CapabilityKind = z.infer<typeof CapabilityKind>;

export const CapabilitySource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["built_in", "library", "configured", "public_registry", "registry", "manual"]),
);

export type CapabilitySource = z.infer<typeof CapabilitySource>;

export const CapabilityInstallationStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "disabled"]),
);

export type CapabilityInstallationStatus = z.infer<typeof CapabilityInstallationStatus>;

export const CapabilityCatalogAuthKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["oauth2", "api_key", "none", "unknown"]),
);

export type CapabilityCatalogAuthKind = z.infer<typeof CapabilityCatalogAuthKind>;

export const CapabilityCatalogTier = /* @__PURE__ */ defineSchema(() =>
  z.enum(["verified", "community"]),
);

export type CapabilityCatalogTier = z.infer<typeof CapabilityCatalogTier>;

export const CapabilityLifecycleStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "available",
    "installed",
    "connected",
    "ready",
    "needs_attention",
    "unavailable",
    "managed",
  ]),
);

export type CapabilityLifecycleStatus = z.infer<typeof CapabilityLifecycleStatus>;

export const CapabilityReadiness = /* @__PURE__ */ defineSchema(() =>
  z.enum(["ready", "setup_required", "attention", "unavailable"]),
);

export type CapabilityReadiness = z.infer<typeof CapabilityReadiness>;

export const CapabilityAction = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "install",
    "connect",
    "configure",
    "update",
    "repair",
    "disconnect",
    "uninstall",
    "inspect",
  ]),
);

export type CapabilityAction = z.infer<typeof CapabilityAction>;

export const CapabilityLifecycle = /* @__PURE__ */ defineSchema(() =>
  z.object({
    status: CapabilityLifecycleStatus,
    readiness: CapabilityReadiness,
    detail: primitives.nullableString.default(null),
    /** `organization`: an organization connector that reaches this workspace (OR-11). */
    managedBy: z
      .enum(["deployment", "platform", "workspace", "organization"])
      .nullable()
      .default(null),
  }),
);

export type CapabilityLifecycle = z.infer<typeof CapabilityLifecycle>;

export const CapabilityRuntime = /* @__PURE__ */ defineSchema(() =>
  z.object({
    available: primitives.boolean.default(false),
    mcpServerId: z.string().min(1).optional(),
    transport: z.string().min(1).optional(),
    notes: primitives.nullableString.default(null),
    // Registry exposure provenance is server-derived and contains no endpoint or
    // credential material.
    catalogTrust: z
      .object({
        state: z.enum(["trusted", "legacy_active", "unverified"]),
        reason: z.enum([
          "trusted_source",
          "verified_probe",
          "active_installation_compatibility",
          "missing_verification",
        ]),
      })
      .optional(),
    // Server-derived connectability: present when the connector's OAuth
    // authorization server refuses self-registration, so connecting needs an
    // operator-registered client. `configured` is whether this deployment has
    // one; connector surfaces offer the row only when it is true.
    operatorOAuthClient: z.object({ configured: primitives.boolean }).optional(),
  }),
);

export type CapabilityRuntime = z.infer<typeof CapabilityRuntime>;

export const CapabilityCatalogItem = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.nonEmptyString,
    accountId: primitives.optionalUuid,
    workspaceId: primitives.optionalUuid,
    kind: CapabilityKind,
    source: CapabilitySource,
    name: primitives.nonEmptyString,
    description: primitives.nullableString.default(null),
    category: primitives.nonEmptyString.default("custom"),
    tags: z.array(primitives.nonEmptyString).default([]),
    homepageUrl: z.string().url().nullable().default(null),
    endpointUrl: z.string().url().nullable().default(null),
    installUrl: z.string().url().nullable().default(null),
    authModel: z.string().min(1).nullable().default(null),
    providerDomain: z.string().min(1).nullable().default(null),
    surfaceType: z.string().min(1).nullable().default(null),
    transport: z.string().min(1).nullable().default(null),
    mcpUrl: z.string().url().nullable().default(null),
    authKind: CapabilityCatalogAuthKind.nullable().default(null),
    credentialFacts: z.array(z.record(primitives.string, z.unknown())).default([]),
    tier: CapabilityCatalogTier.nullable().default(null),
    provenance: z.string().min(1).nullable().default(null),
    logoAssetPath: z.string().min(1).nullable().default(null),
    importBatchId: primitives.nullableUuid.default(null),
    stale: primitives.boolean.default(false),
    staleAt: primitives.nullableString.default(null),
    tools: z.array(ToolRef).default([]),
    runtime: CapabilityRuntime.default({ available: false, notes: null }),
    lifecycle: CapabilityLifecycle.default({
      status: "available",
      readiness: "setup_required",
      detail: null,
      managedBy: null,
    }),
    actions: z.array(CapabilityAction).default([]),
    /**
     * @deprecated Compatibility projection for existing clients. New surfaces
     * must use lifecycle and actions rather than treating every type as an
     * enable/disable toggle.
     */
    enabled: primitives.boolean.default(false),
    /** @deprecated Compatibility explanation paired with enabled. */
    enabledReason: primitives.nullableString.default(null),
    // The non-secret connection binding stored with an enabled installation.
    // Native workspace refs retain an exact row id. Native subject refs omit it
    // so each caller resolves their own row. The first-party catalog projects a
    // host-owned installation as null for old-browser safety; the schema remains
    // tolerant of additive host projections from embedding-specific catalogs.
    connectionRef: z
      .object({
        connectionId: z.string().min(1).optional(),
        accountSelection: z.literal("all_eligible").optional(),
        authoritySource: z.literal("host").optional(),
        providerDomain: primitives.nonEmptyString,
        kind: primitives.nonEmptyString,
        subjectScope: z.enum(["workspace", "subject"]).optional(),
      })
      .nullable()
      .default(null),
    metadata: z.record(primitives.string, z.unknown()).default({}),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    /**
     * Whether the viewer may remove this custom MCP server from the workspace
     * (`DELETE …/capabilities/:id/installation`): integration admins remove
     * any, a member only one they turned on, while it is on. One that is not
     * on, such as a server that never connected, is deleted by integration
     * admins (`DELETE …/capabilities/:id`). Set by the workspace catalog list;
     * older servers omit it.
     */
    canRemove: primitives.boolean.optional(),
  }),
);

export type CapabilityCatalogItem = z.infer<typeof CapabilityCatalogItem>;

export const CapabilityInstallation = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    capabilityId: primitives.nonEmptyString,
    kind: CapabilityKind,
    status: CapabilityInstallationStatus,
    config: z.record(primitives.string, z.unknown()),
    metadata: z.record(primitives.string, z.unknown()),
    enabledAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type CapabilityInstallation = z.infer<typeof CapabilityInstallation>;

/** `DELETE …/capabilities/:capabilityId/installation`: the installation that was removed. */
export const RemoveCapabilityInstallationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ removed: CapabilityInstallation }).strict(),
);

export type RemoveCapabilityInstallationResponse = z.infer<
  typeof RemoveCapabilityInstallationResponse
>;

export const CreateCapabilityCatalogItemRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string().min(1).optional(),
    kind: z.literal("mcp"),
    source: CapabilitySource.default("manual"),
    name: primitives.nonEmptyString,
    description: z.string().min(1).optional(),
    category: primitives.nonEmptyString.default("custom"),
    tags: z.array(primitives.nonEmptyString).default([]),
    homepageUrl: z.string().url().optional(),
    endpointUrl: z.string().url().optional(),
    installUrl: z.string().url().optional(),
    authModel: z.string().min(1).optional(),
    metadata: z.record(primitives.string, z.unknown()).default({}),
    /**
     * The catalog entry whose Connect card asked for this connection's
     * inputs. The endpoint must then follow that entry's rule (see
     * `@opengeni/contracts/capability-connect-inputs`), or the request is refused.
     */
    connectFor: z.string().min(1).max(512).optional(),
    /**
     * With `connectFor`: the values the person entered on that card, by
     * input id. The API turns them into the endpoint by the entry's rule.
     * Ignored without `connectFor`.
     */
    connectInputs: z
      .record(z.string().min(1).max(64), z.string().max(2048))
      .refine((values) => Object.keys(values).length <= 8, "At most 8 inputs.")
      .optional(),
  }),
);

export type CreateCapabilityCatalogItemRequest = z.infer<typeof CreateCapabilityCatalogItemRequest>;

export const EnableCapabilityRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Automatic setup may create a missing installation, never rewrite an existing one. */
    onlyIfUninstalled: primitives.optionalBoolean,
    config: z.record(primitives.string, z.unknown()).default({}),
    metadata: z.record(primitives.string, z.unknown()).default({}),
    connectionRef: McpServerConnectionRef.optional(),
    /**
     * Credential headers for remote MCP capabilities (for example an
     * Authorization bearer token). Values are encrypted at rest with the
     * workspace secrets key, injected only into the runtime MCP client,
     * and never returned by the API — responses expose header names only.
     */
    headers: secretValue(z.record(primitives.string, primitives.string)).default({}),
  }),
);

export type EnableCapabilityRequest = z.infer<typeof EnableCapabilityRequest>;

/**
 * Moves a custom MCP connector to another address in place
 * (`POST …/capabilities/:capabilityId/address`, and an organization
 * connector's own `…/connectors/:connectorId/address`). It stays the same
 * connector: tool names, tool choices and chats are kept.
 */
export const ChangeConnectorAddressRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Where it is now, as the caller saw it; a different one is refused (409). */
      currentEndpointUrl: primitives.nonEmptyString,
      endpointUrl: z.string().trim().url().max(2048),
      /**
       * Send the saved sign-in to the new address. An OAuth sign-in is kept
       * only when this is true; a key also when only the path changed. A new
       * host never gets a saved key or sign-in without it.
       */
      keepSavedSignIn: primitives.optionalBoolean,
      /** A new key for the new address, replacing the saved one. Never returned. */
      headers: secretValue(z.record(primitives.string, primitives.string)).optional(),
    })
    .strict()
    .refine((value) => !(value.keepSavedSignIn && value.headers), {
      message: "Keep the saved key or send a new one, not both",
      path: ["headers"],
    }),
);

export type ChangeConnectorAddressRequest = z.infer<typeof ChangeConnectorAddressRequest>;

/**
 * What happened to the connector's sign-in: it has none (`none`), the saved
 * one works at the new address (`kept`), the new key replaced it
 * (`replaced`), or the shared account, or each person, signs in once more
 * (`sign_in_again`).
 */
export const ConnectorAddressSignIn = /* @__PURE__ */ defineSchema(() =>
  z.enum(["none", "kept", "replaced", "sign_in_again"]),
);

export type ConnectorAddressSignIn = z.infer<typeof ConnectorAddressSignIn>;

export const ChangeConnectorAddressResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    capabilityId: primitives.nonEmptyString,
    endpointUrl: primitives.nonEmptyString,
    signIn: ConnectorAddressSignIn,
  }),
);

export type ChangeConnectorAddressResponse = z.infer<typeof ChangeConnectorAddressResponse>;

export const CapabilityCatalogResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    items: z.array(CapabilityCatalogItem),
    installations: z.array(CapabilityInstallation),
    /**
     * Who the organization lets turn integrations on: members (the default)
     * or only integration admins. Older servers omit it; treat that as members.
     */
    memberIntegrationSetup: z.enum(["members", "admins"]).optional(),
  }),
);

export type CapabilityCatalogResponse = z.infer<typeof CapabilityCatalogResponse>;

export const DiscoverMcpCapabilitiesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    items: z.array(CapabilityCatalogItem),
    source: z.literal("official_mcp_registry"),
    sourceUrl: z.string().url(),
  }),
);

export type DiscoverMcpCapabilitiesResponse = z.infer<typeof DiscoverMcpCapabilitiesResponse>;
