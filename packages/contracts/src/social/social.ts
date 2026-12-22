import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const SocialProvider = /* @__PURE__ */ defineSchema(() =>
  z.enum(["x", "reddit", "linkedin", "instagram", "facebook", "tiktok", "youtube", "custom"]),
);

export type SocialProvider = z.infer<typeof SocialProvider>;

export const SocialConnectionStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["connected", "needs_reauth", "disabled"]),
);

export type SocialConnectionStatus = z.infer<typeof SocialConnectionStatus>;

export const ConnectionOwnership = /* @__PURE__ */ defineSchema(() =>
  z.enum(["workspace", "personal"]),
);

export type ConnectionOwnership = z.infer<typeof ConnectionOwnership>;

export const SocialConnection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    /** Present on version-aware deployments; required for observed reconnect. */
    version: z.number().int().positive().optional(),
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    provider: SocialProvider,
    accountHandle: primitives.nonEmptyString,
    accountName: primitives.nullableString,
    externalAccountId: primitives.nullableString,
    ownership: ConnectionOwnership,
    status: SocialConnectionStatus,
    scopes: z.array(primitives.string),
    credentialRef: primitives.nullableString,
    tokenMetadata: z.record(primitives.string, z.unknown()),
    metadata: z.record(primitives.string, z.unknown()),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type SocialConnection = z.infer<typeof SocialConnection>;

export const CreateSocialConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    provider: SocialProvider,
    accountHandle: primitives.nonEmptyString,
    accountName: z.string().min(1).optional(),
    externalAccountId: z.string().min(1).optional(),
    status: SocialConnectionStatus.default("connected"),
    scopes: z.array(primitives.nonEmptyString).default([]),
    credentialRef: z.string().min(1).optional(),
    tokenMetadata: z.record(primitives.string, z.unknown()).default({}),
    metadata: z.record(primitives.string, z.unknown()).default({}),
  }),
);

export type CreateSocialConnectionRequest = z.infer<typeof CreateSocialConnectionRequest>;

export const SocialPost = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    connectionId: primitives.uuid,
    provider: SocialProvider,
    externalPostId: primitives.nullableString,
    url: z.string().url().nullable(),
    authorHandle: primitives.nullableString,
    text: primitives.string,
    publishedAt: primitives.string,
    metrics: z.record(primitives.string, z.number()),
    raw: z.record(primitives.string, z.unknown()),
    createdAt: primitives.string,
  }),
);

export type SocialPost = z.infer<typeof SocialPost>;

export const CreateSocialPostRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connectionId: primitives.uuid,
    externalPostId: z.string().min(1).optional(),
    url: z.string().url().optional(),
    authorHandle: z.string().min(1).optional(),
    text: primitives.nonEmptyString,
    publishedAt: primitives.string.datetime({ offset: true }),
    metrics: z.record(primitives.string, z.number()).default({}),
    raw: z.record(primitives.string, z.unknown()).default({}),
  }),
);

export type CreateSocialPostRequest = z.infer<typeof CreateSocialPostRequest>;

// Social OAuth is first-party (X / Reddit REST APIs), distinct from the MCP
// integrations OAuth flow: these providers have no MCP resource metadata, so
// endpoints are pinned per provider and tokens live in social_connections.
export const SocialOAuthProviderId = /* @__PURE__ */ defineSchema(() => z.enum(["x", "reddit"]));

export type SocialOAuthProviderId = z.infer<typeof SocialOAuthProviderId>;

export const SocialOAuthStartRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    provider: SocialOAuthProviderId,
    ownership: ConnectionOwnership.default("workspace"),
    scopes: z.array(primitives.nonEmptyString).optional(),
    returnPath: z.string().optional(),
  }),
);

export type SocialOAuthStartRequest = z.infer<typeof SocialOAuthStartRequest>;
