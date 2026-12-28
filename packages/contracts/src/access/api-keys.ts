import { z } from "zod";
import * as primitives from "../primitives";
import { OrganizationApiKeyPreset } from "../api-key-presets";
import { defineSchema } from "../define-schema";
import { OrganizationAccessPolicy, OrganizationWorkspaceScope } from "../organization-access";
import { Permission } from "../permissions";
import { OrganizationApiKeyAccess } from "./principals";

export const ApiKey = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.nullableUuid,
    name: primitives.string,
    description: primitives.nullableString,
    prefix: primitives.string,
    permissions: z.array(Permission),
    /**
     * Organization keys only: the access tier derived from `permissions`.
     * Omitted for workspace-scoped keys, whose permissions are explicit.
     */
    access: OrganizationApiKeyAccess.optional(),
    policy: OrganizationAccessPolicy.optional(),
    workspaceScope: OrganizationWorkspaceScope.optional(),
    /** Legacy keys retain their historical workspace-admin wildcard. */
    permissionMode: z.enum(["legacy", "explicit"]).optional(),
    /** Organization keys: the service account that holds the key. */
    serviceAccount: z
      .object({ id: primitives.uuid, name: primitives.string, role: z.enum(["admin", "member"]) })
      .nullable()
      .optional(),
    expiresAt: primitives.nullableString,
    revokedAt: primitives.nullableString,
    lastUsedAt: primitives.nullableString,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type ApiKey = z.infer<typeof ApiKey>;

export const CreateApiKeyRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: primitives.nonEmptyString,
    description: primitives.string.trim().min(1).max(500).optional(),
    workspaceId: primitives.optionalUuid,
    permissions: z.array(Permission).min(1),
    expiresAt: primitives.string.datetime({ offset: true }).optional(),
  }),
);

export type CreateApiKeyRequest = z.infer<typeof CreateApiKeyRequest>;

export const CreateApiKeyResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    apiKey: ApiKey,
    token: primitives.nonEmptyString,
  }),
);

export type CreateApiKeyResponse = z.infer<typeof CreateApiKeyResponse>;

export const CreateOrganizationApiKeyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(200),
      description: primitives.string.trim().min(1).max(500).optional(),
      expiresAt: primitives.string.datetime({ offset: true }).optional(),
      /** Access tier; omitted means `full` so existing callers keep their keys. */
      access: OrganizationApiKeyAccess.default("full"),
      /** Optional creation alias for the developer_setup access tier. */
      preset: OrganizationApiKeyPreset.optional(),
      policy: OrganizationAccessPolicy.optional(),
      /** The service account that holds the key; omitted creates one named after the key. */
      serviceAccountId: primitives.optionalUuid,
    })
    .strict()
    .refine((request) => request.preset !== "developer_setup" || request.access !== "read", {
      path: ["access"],
      message: "Developer setup is not read-only organization API key access",
    })
    .refine((request) => !request.policy || (!request.preset && request.access === "full"), {
      path: ["policy"],
      message: "Choose either a policy or a legacy access tier/preset",
    }),
);

export type CreateOrganizationApiKeyRequest = z.infer<typeof CreateOrganizationApiKeyRequest>;

/**
 * A personal API key acts as the person who created it: anything done with it
 * is done as them, with their current access in this organization, capped by
 * the key's own access setting. It stops working when they leave.
 */
export const PersonalApiKey = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    organizationId: primitives.uuid,
    name: primitives.string,
    description: primitives.nullableString,
    /** The first characters of the key, to recognize it. */
    prefix: primitives.string,
    access: OrganizationAccessPolicy,
    owner: z.object({ subjectId: primitives.string, name: primitives.string }),
    expiresAt: primitives.nullableString,
    lastUsedAt: primitives.nullableString,
    createdAt: primitives.string,
    /**
     * Listed keys: whether the caller can revoke this one. Everyone revokes
     * their own; owners and admins anyone's, except only an owner an owner's.
     */
    canRevoke: primitives.boolean.optional(),
  }),
);

export type PersonalApiKey = z.infer<typeof PersonalApiKey>;

export const ListPersonalApiKeysResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    apiKeys: z.array(PersonalApiKey),
    /** Owners and admins see everyone's keys and can revoke them. */
    canManageAll: primitives.boolean,
  }),
);

export type ListPersonalApiKeysResponse = z.infer<typeof ListPersonalApiKeysResponse>;

export const CreatePersonalApiKeyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(200),
      description: primitives.string.trim().min(1).max(500).optional(),
      access: OrganizationAccessPolicy,
      /** Omitted means the key never expires. */
      expiresAt: primitives.string.datetime({ offset: true }).optional(),
    })
    .strict(),
);

export type CreatePersonalApiKeyRequest = z.infer<typeof CreatePersonalApiKeyRequest>;

export const CreatePersonalApiKeyResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    apiKey: PersonalApiKey,
    /** Shown once. Only a hash is stored. */
    token: primitives.nonEmptyString,
  }),
);

export type CreatePersonalApiKeyResponse = z.infer<typeof CreatePersonalApiKeyResponse>;

export const UpdateOrganizationApiKeyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(200).optional(),
      description: primitives.string.trim().min(1).max(500).nullable().optional(),
      policy: OrganizationAccessPolicy.optional(),
    })
    .strict()
    .refine((request) => Object.keys(request).length > 0, "At least one change is required"),
);

export type UpdateOrganizationApiKeyRequest = z.infer<typeof UpdateOrganizationApiKeyRequest>;
