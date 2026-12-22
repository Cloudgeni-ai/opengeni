import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { ConnectionMetadata } from "./connections/connections";
import { ConnectorDocumentDestination } from "./connector-destinations";

export const ATLASSIAN_PROVIDER_DOMAIN = "api.atlassian.com" as const;
export const ATLASSIAN_CREDENTIAL_ROLE = "atlassian_knowledge" as const;
export const ATLASSIAN_CREDENTIAL_LABEL = "Atlassian read-only knowledge sync" as const;

export const ATLASSIAN_REQUIRED_SCOPES = [
  "offline_access",
  "read:me",
  "read:jira-work",
  "read:jira-user",
  "read:confluence-content.all",
  "read:confluence-space.summary",
  "search:confluence",
  "read:space:confluence",
  "read:page:confluence",
  "read:comment:confluence",
] as const;

export const AtlassianSourceKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["jira_project", "confluence_space"]),
);
export type AtlassianSourceKind = z.infer<typeof AtlassianSourceKind>;

export const AtlassianSyncCadence = /* @__PURE__ */ defineSchema(() =>
  z.enum(["manual", "hourly", "daily"]),
);
export type AtlassianSyncCadence = z.infer<typeof AtlassianSyncCadence>;

export const AtlassianReadPolicy = /* @__PURE__ */ defineSchema(() =>
  z.enum(["allow", "ask", "block"]),
);
export type AtlassianReadPolicy = z.infer<typeof AtlassianReadPolicy>;

export const AtlassianConnectionLifecycle = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: z.enum([
      "active",
      "paused",
      "token_revoked",
      "app_removed",
      "disconnected",
      "reconnect_required",
      "reconsent_required",
    ]),
    recoverable: primitives.boolean,
    observedAt: primitives.dateTime,
  }),
);
export type AtlassianConnectionLifecycle = z.infer<typeof AtlassianConnectionLifecycle>;

export const AtlassianSelectedSource = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string().min(1).max(300),
    cloudId: z.string().min(1).max(256),
    siteName: z.string().min(1).max(512),
    siteUrl: z.string().url(),
    resourceId: z.string().min(1).max(256),
    key: z.string().min(1).max(128),
    name: z.string().min(1).max(512),
    kind: AtlassianSourceKind,
    destination: ConnectorDocumentDestination.optional(),
    syncCadence: AtlassianSyncCadence,
    syncEnabled: primitives.boolean,
    configGeneration: primitives.positiveInteger,
    readPolicy: AtlassianReadPolicy,
    selectedAt: primitives.dateTime,
  }),
);
export type AtlassianSelectedSource = z.infer<typeof AtlassianSelectedSource>;

export const AtlassianConnectionMetadata = /* @__PURE__ */ defineSchema(() =>
  z.object({
    credentialRole: z.literal(ATLASSIAN_CREDENTIAL_ROLE),
    credentialLabel: z.literal(ATLASSIAN_CREDENTIAL_LABEL),
    atlassianAccountId: z.string().min(1).max(256),
    displayName: z.string().min(1).max(512),
    email: z.string().email().nullable().optional(),
    sites: z
      .array(
        z.object({
          cloudId: z.string().min(1).max(256),
          name: z.string().min(1).max(512),
          url: z.string().url(),
          products: z.array(z.enum(["jira", "confluence"])).max(2),
        }),
      )
      .min(1)
      .max(50),
    verifiedAt: primitives.dateTime,
    accessMode: z.literal("readonly"),
    lifecycle: AtlassianConnectionLifecycle.optional(),
    documentDestination: ConnectorDocumentDestination.optional(),
    selectedSources: z.array(AtlassianSelectedSource).max(100).default([]),
  }),
);
export type AtlassianConnectionMetadata = z.infer<typeof AtlassianConnectionMetadata>;

export const AtlassianOAuthStartRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connectionId: primitives.optionalUuid,
  }),
);
export type AtlassianOAuthStartRequest = z.infer<typeof AtlassianOAuthStartRequest>;

export const AtlassianOAuthStartResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    authorizationUrl: z.string().url(),
    expiresAt: primitives.dateTime,
  }),
);
export type AtlassianOAuthStartResponse = z.infer<typeof AtlassianOAuthStartResponse>;

export const AtlassianBrowseItem = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string().min(1).max(300),
    cloudId: z.string().min(1).max(256),
    siteName: z.string().min(1).max(512),
    siteUrl: z.string().url(),
    resourceId: z.string().min(1).max(256),
    key: z.string().min(1).max(128),
    name: z.string().min(1).max(512),
    kind: AtlassianSourceKind,
    description: z.string().max(2_000).nullable(),
    webUrl: z.string().url(),
  }),
);
export type AtlassianBrowseItem = z.infer<typeof AtlassianBrowseItem>;

export const AtlassianBrowseResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connection: z.lazy(() => ConnectionMetadata),
    items: z.array(AtlassianBrowseItem).max(200),
  }),
);
export type AtlassianBrowseResponse = z.infer<typeof AtlassianBrowseResponse>;

export const SaveAtlassianSourcesRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    sources: z
      .array(
        AtlassianBrowseItem.pick({
          id: true,
          cloudId: true,
          siteName: true,
          siteUrl: true,
          resourceId: true,
          key: true,
          name: true,
          kind: true,
        }),
      )
      .max(100),
    destination: z.object({
      authorityKind: z.enum(["organization", "workspace", "personal"]),
      collectionId: primitives.nullableUuid.default(null),
    }),
    syncCadence: AtlassianSyncCadence,
    syncEnabled: primitives.boolean,
    readPolicy: AtlassianReadPolicy.default("allow"),
  }),
);
export type SaveAtlassianSourcesRequest = z.infer<typeof SaveAtlassianSourcesRequest>;

export const AtlassianLifecycleActionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    action: z.enum(["pause", "resume"]),
    expectedVersion: primitives.positiveInteger,
  }),
);
export type AtlassianLifecycleActionRequest = z.infer<typeof AtlassianLifecycleActionRequest>;

export const AtlassianDisconnectRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedVersion: primitives.positiveInteger,
    idempotencyKey: primitives.uuid,
  }),
);
export type AtlassianDisconnectRequest = z.infer<typeof AtlassianDisconnectRequest>;

export function atlassianScopesAllowRead(scopes: readonly string[]): boolean {
  const granted = new Set(scopes);
  return ATLASSIAN_REQUIRED_SCOPES.every((scope) => granted.has(scope));
}
