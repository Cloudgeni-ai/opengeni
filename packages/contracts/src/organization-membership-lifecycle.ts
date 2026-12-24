import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { Permission } from "./permissions";
import { UnbilledUsageMetering } from "./usage-allowances";

export const OrganizationMembershipRole = /* @__PURE__ */ defineSchema(() =>
  z.enum(["owner", "admin", "member"]),
);
export type OrganizationMembershipRole = z.infer<typeof OrganizationMembershipRole>;

export const WorkspaceMemberRole = /* @__PURE__ */ defineSchema(() =>
  z.enum(["viewer", "member", "admin", "custom"]),
);
export type WorkspaceMemberRole = z.infer<typeof WorkspaceMemberRole>;

export const AssignableWorkspaceMemberRole = /* @__PURE__ */ defineSchema(() =>
  z.enum(["viewer", "member", "admin"]),
);
export type AssignableWorkspaceMemberRole = z.infer<typeof AssignableWorkspaceMemberRole>;

export const OrganizationInvitationStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["pending", "accepted", "revoked", "expired"]),
);
export type OrganizationInvitationStatus = z.infer<typeof OrganizationInvitationStatus>;

export const OrganizationUserSetupDeliveryState = /* @__PURE__ */ defineSchema(() =>
  z.enum(["pending", "sent", "failed", "outcome_unknown", "revoked"]),
);
export type OrganizationUserSetupDeliveryState = z.infer<typeof OrganizationUserSetupDeliveryState>;

export const OrganizationUserSetupDelivery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    state: OrganizationUserSetupDeliveryState,
    attemptCount: primitives.nonnegativeInteger,
    revision: primitives.positiveInteger,
    errorClass: z.string().min(1).max(64).nullable(),
    retryState: z.enum(["available", "reconciliation_required", "unavailable"]),
    sentAt: primitives.string.datetime({ offset: true }).nullable(),
    updatedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationUserSetupDelivery = z.infer<typeof OrganizationUserSetupDelivery>;

export const OrganizationInvitation = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    organizationId: primitives.uuid,
    organizationName: primitives.string.trim().min(1).max(120).nullable().default(null),
    targetEmail: z.string().email(),
    targetName: primitives.string.trim().min(1).max(120).nullable().default(null),
    initialWorkspaceIds: z.array(primitives.uuid).max(100).default([]),
    role: OrganizationMembershipRole,
    status: OrganizationInvitationStatus,
    revision: primitives.positiveInteger,
    expiresAt: primitives.string.datetime({ offset: true }),
    acceptedMembershipId: primitives.nullableUuid,
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
    delivery: OrganizationUserSetupDelivery.nullable().default(null),
  }),
);
export type OrganizationInvitation = z.infer<typeof OrganizationInvitation>;

export const OrganizationMember = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    organizationId: primitives.uuid,
    subjectId: z.string().min(1).max(1024),
    name: z.string().min(1).max(1024).nullable().default(null),
    email: z.string().email().max(320).nullable().default(null),
    role: OrganizationMembershipRole,
    status: z.enum(["provisioning", "active", "suspended", "revoked"]),
    authorizationRevision: primitives.positiveInteger,
    personalWorkspaceId: primitives.nullableUuid,
    revokedAt: primitives.string.datetime({ offset: true }).nullable(),
    personalRetentionUntil: primitives.string.datetime({ offset: true }).nullable(),
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationMember = z.infer<typeof OrganizationMember>;

export const OrganizationAdministrationMemberWorkspaceAccess = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    workspaceName: z.string().min(1).max(255),
    membershipId: primitives.uuid,
    role: WorkspaceMemberRole,
    updatedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationAdministrationMemberWorkspaceAccess = z.infer<
  typeof OrganizationAdministrationMemberWorkspaceAccess
>;

/** Safe admin projection. Personal-workspace and personal-resource metadata are absent. */
export const OrganizationAdministrationMember = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    organizationId: primitives.uuid,
    subjectId: z.string().min(1).max(1024),
    name: z.string().min(1).max(1024).nullable(),
    email: z.string().email().max(320).nullable(),
    role: OrganizationMembershipRole,
    status: z.enum(["provisioning", "active", "suspended", "revoked"]),
    authorizationRevision: primitives.positiveInteger,
    /** The member's first shared-workspace grants in name order (at most 50). */
    sharedWorkspaceAccess: z.array(OrganizationAdministrationMemberWorkspaceAccess).max(500),
    /** How many shared workspaces the member can use; may exceed the preview. */
    sharedWorkspaceCount: primitives.nonnegativeInteger,
    revokedAt: primitives.string.datetime({ offset: true }).nullable(),
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationAdministrationMember = z.infer<typeof OrganizationAdministrationMember>;

/**
 * An end user an embedding product manages through the API (an
 * `external_user:` subject created by `asUser` or an external member add).
 * Product users hold an organization membership for their personal workspace
 * and lifecycle, but they are not members: they never appear in the member
 * list, seats, member names or people pickers. Owners and admins find them
 * here; suspend or remove one with the member PATCH and its `id`.
 */
export const OrganizationProductUser = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The organization membership id. */
    id: primitives.uuid,
    organizationId: primitives.uuid,
    subjectId: z.string().min(1).max(1024),
    /** The product's namespace for its ids (`identity.source`, "default" when unset). */
    source: z.string().min(1).max(400).nullable(),
    /**
     * The product's own id for the user (`asUser(id)`), when Opengeni knows it.
     * These limits are UTF-16 units, double the database's character limits.
     */
    externalId: z.string().min(1).max(2048).nullable(),
    /** The name the product sent; display only. */
    displayName: z.string().min(1).max(512).nullable(),
    /** The email the product sent, as given; display only. */
    email: z.string().min(1).max(640).nullable(),
    status: z.enum(["provisioning", "active", "suspended"]),
    authorizationRevision: primitives.positiveInteger,
    /** The first shared-workspace grants in name order (at most 50). */
    sharedWorkspaceAccess: z.array(OrganizationAdministrationMemberWorkspaceAccess).max(50),
    /** How many shared workspaces the product user can use; may exceed the preview. */
    sharedWorkspaceCount: primitives.nonnegativeInteger,
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationProductUser = z.infer<typeof OrganizationProductUser>;

export const ListOrganizationProductUsersQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Part of a name, email, the product's id or its source; case-insensitive. */
    q: z.string().trim().max(200).optional(),
    /** The previous page's `nextCursor`, with the same `q`. */
    cursor: z.string().min(1).max(16384).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
);
export type ListOrganizationProductUsersQuery = z.infer<typeof ListOrganizationProductUsersQuery>;

/** One page of product users, by source and then name. */
export const ListOrganizationProductUsersResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    productUsers: z.array(OrganizationProductUser).max(100),
    nextCursor: z.string().min(1).max(16384).nullable(),
    /** Every product user the query matches, across pages. */
    total: primitives.nonnegativeInteger,
  }),
);
export type ListOrganizationProductUsersResponse = z.infer<
  typeof ListOrganizationProductUsersResponse
>;

/**
 * Who is in the organization, for every member: an active person's display
 * name and whether it is you. No email, role, status or workspace access;
 * owners and admins read those from the administration listing.
 */
export const OrganizationMemberName = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The organization membership id. */
    id: primitives.uuid,
    name: z.string().min(1).max(1024).nullable(),
    you: primitives.boolean,
  }),
);
export type OrganizationMemberName = z.infer<typeof OrganizationMemberName>;

export const OrganizationSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    name: primitives.string.trim().min(1).max(120),
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationSummary = z.infer<typeof OrganizationSummary>;

export const OrganizationPrivateSessionSettings = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationId: primitives.uuid,
    enabled: primitives.boolean,
    available: primitives.boolean,
    version: primitives.nonnegativeInteger,
    updatedAt: primitives.string.datetime({ offset: true }),
    changed: primitives.optionalBoolean,
  }),
);
export type OrganizationPrivateSessionSettings = z.infer<typeof OrganizationPrivateSessionSettings>;

export const UpdateOrganizationPrivateSessionSettingsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      enabled: primitives.boolean,
      expectedVersion: primitives.nonnegativeInteger,
      operationId: primitives.uuid,
    })
    .strict(),
);
export type UpdateOrganizationPrivateSessionSettingsRequest = z.infer<
  typeof UpdateOrganizationPrivateSessionSettingsRequest
>;

/**
 * An organization's privacy choices, after the deployment's limits. A product
 * that embeds Opengeni can only narrow these: `limits` says which choices are
 * fixed for every organization on this deployment.
 */
export const OrganizationPrivacySettings = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationId: primitives.uuid,
    /**
     * Whether members can connect machines of their own (Only me machines).
     * Off: only owners and admins can connect new ones; machines already
     * connected keep working. Workspace and organization machines keep their
     * own rules.
     */
    membersConnectOwnMachines: z.boolean(),
    /** Who can see new chats and schedules unless the person picks otherwise. */
    defaultVisibility: z.enum(["private", "workspace"]),
    /** Whether people have their own Personal workspace to see and work in. */
    personalWorkspaces: z.boolean(),
    /**
     * The most each person can spend from the organization's credits in their
     * own Personal workspace each calendar month (UTC), in USD micros; null
     * for no limit. Work paid by their own model plans or keys doesn't count,
     * and a Personal workspace's own budget wins.
     */
    personalWorkspaceMonthlyCredits: primitives.nonnegativeInteger.safe().nullable(),
    /**
     * How usage that spends no Opengeni credits (the person's own model plans
     * or keys, or models the deployment pays for where credits aren't
     * billed) counts in a Personal workspace without a budget of its own:
     * "list_price" counts it at list price toward the monthly limit and the
     * usage the person sees; "ignore" (the default) counts only credits.
     * Older servers omit it: only credits count.
     */
    personalWorkspaceUnbilledUsage: UnbilledUsageMetering.optional(),
    /** Whether admins see that other people's Only me schedules exist, and can pause them. */
    adminsSeePrivateSchedules: primitives.boolean,
    limits: z.object({
      /** False when this deployment turns Only me off in shared workspaces. */
      onlyMeAllowed: primitives.boolean,
      /** True when new chats and schedules always start as Workspace. */
      defaultVisibilityLocked: primitives.boolean,
      /** True when admins always see that other people's Only me schedules exist. */
      adminsSeePrivateSchedulesLocked: primitives.boolean,
    }),
    updatedAt: primitives.string.datetime({ offset: true }).nullable(),
  }),
);
export type OrganizationPrivacySettings = z.infer<typeof OrganizationPrivacySettings>;

export const UpdateOrganizationPrivacySettingsRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      membersConnectOwnMachines: z.boolean().optional(),
      defaultVisibility: z.enum(["private", "workspace"]).optional(),
      adminsSeePrivateSchedules: primitives.optionalBoolean,
      personalWorkspaces: z.boolean().optional(),
      /** USD micros a month per person; null removes the limit. */
      personalWorkspaceMonthlyCredits: primitives.nonnegativeInteger.safe().nullable().optional(),
      personalWorkspaceUnbilledUsage: UnbilledUsageMetering.optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.membersConnectOwnMachines !== undefined ||
        value.defaultVisibility !== undefined ||
        value.adminsSeePrivateSchedules !== undefined ||
        value.personalWorkspaces !== undefined ||
        value.personalWorkspaceMonthlyCredits !== undefined ||
        value.personalWorkspaceUnbilledUsage !== undefined,
      { message: "Change at least one setting." },
    ),
);
export type UpdateOrganizationPrivacySettingsRequest = z.infer<
  typeof UpdateOrganizationPrivacySettingsRequest
>;

export const OrganizationWorkspaceAccessMember = /* @__PURE__ */ defineSchema(() =>
  z.object({
    membershipId: primitives.uuid,
    organizationMembershipId: primitives.nullableUuid,
    subjectId: z.string().min(1).max(1024),
    name: z.string().min(1).max(1024).nullable(),
    email: z.string().email().max(320).nullable(),
    subjectLabel: z.string().min(1).max(1024).nullable(),
    principalKind: z.enum(["human", "service"]),
    organizationRole: OrganizationMembershipRole.nullable(),
    role: WorkspaceMemberRole,
    permissions: z.array(z.string().min(1).max(128)),
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationWorkspaceAccessMember = z.infer<typeof OrganizationWorkspaceAccessMember>;

/** Most workspaces one administration overview page returns. */
export const ORGANIZATION_WORKSPACE_PAGE_MAX = 200;
/** Most access rows one workspace carries in one page. */
export const ORGANIZATION_WORKSPACE_MEMBER_PAGE_MAX = 200;
export const OrganizationWorkspaceAccess = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    name: primitives.nonEmptyString,
    slug: primitives.nullableString,
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
    /** Every access row of the workspace; `members` is one page of them. */
    memberCount: primitives.nonnegativeInteger,
    /** One page of the roster in name order. */
    members: z.array(OrganizationWorkspaceAccessMember).max(ORGANIZATION_WORKSPACE_MEMBER_PAGE_MAX),
    /**
     * Pass as `memberCursor` to read the roster's next page; null when this
     * page ends it, or when the request asked for no members.
     */
    membersNextCursor: z.string().min(1).max(8192).nullable(),
  }),
);
export type OrganizationWorkspaceAccess = z.infer<typeof OrganizationWorkspaceAccess>;

export const OrganizationWorkspaceRoleDefinition = /* @__PURE__ */ defineSchema(() =>
  z.object({
    role: AssignableWorkspaceMemberRole,
    label: z.string().min(1).max(64),
    description: z.string().min(1).max(512),
    permissions: z.array(Permission).min(1),
  }),
);
export type OrganizationWorkspaceRoleDefinition = z.infer<
  typeof OrganizationWorkspaceRoleDefinition
>;

export const OrganizationAdministrationOverview = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organization: OrganizationSummary,
    roles: z.array(OrganizationWorkspaceRoleDefinition).length(3),
    /** Every shared workspace in the organization, whatever the page or query. */
    workspaceCount: primitives.nonnegativeInteger,
    /** One page of shared workspaces in name order. */
    workspaces: z.array(OrganizationWorkspaceAccess).max(ORGANIZATION_WORKSPACE_PAGE_MAX),
    /** Pass as `cursor` (with the same query) for the next page; null at the end. */
    nextCursor: z.string().min(1).max(8192).nullable(),
  }),
);
export type OrganizationAdministrationOverview = z.infer<typeof OrganizationAdministrationOverview>;

/** Paging and filters of `GET /v1/organizations/:organizationId/overview`. */
export const OrganizationAdministrationOverviewQuery = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      cursor: z.string().min(1).max(8192).optional(),
      limit: z.coerce.number().int().min(0).max(ORGANIZATION_WORKSPACE_PAGE_MAX).optional(),
      /** Case-insensitive part of a workspace name. */
      query: z.string().trim().max(120).optional(),
      memberLimit: z.coerce
        .number()
        .int()
        .min(0)
        .max(ORGANIZATION_WORKSPACE_MEMBER_PAGE_MAX)
        .optional(),
      /** Only this organization member's access in each workspace's roster. */
      organizationMembershipId: primitives.uuid.optional(),
    })
    .strict(),
);
export type OrganizationAdministrationOverviewQuery = z.infer<
  typeof OrganizationAdministrationOverviewQuery
>;

/** Roster paging of `GET /v1/organizations/:organizationId/workspaces/:workspaceId`. */
export const OrganizationWorkspaceAccessQuery = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      memberCursor: z.string().min(1).max(8192).optional(),
      memberLimit: z.coerce
        .number()
        .int()
        .min(0)
        .max(ORGANIZATION_WORKSPACE_MEMBER_PAGE_MAX)
        .optional(),
      organizationMembershipId: primitives.uuid.optional(),
    })
    .strict(),
);
export type OrganizationWorkspaceAccessQuery = z.infer<typeof OrganizationWorkspaceAccessQuery>;

export const CreateOrganizationWorkspaceRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(120),
      operationId: primitives.uuid,
    })
    .strict(),
);
export type CreateOrganizationWorkspaceRequest = z.infer<typeof CreateOrganizationWorkspaceRequest>;

export const UpdateOrganizationWorkspaceRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(120),
      expectedUpdatedAt: primitives.string.datetime({ offset: true }),
      operationId: primitives.uuid,
    })
    .strict(),
);
export type UpdateOrganizationWorkspaceRequest = z.infer<typeof UpdateOrganizationWorkspaceRequest>;

export const PutOrganizationWorkspaceMemberRequest = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("role", [
    z
      .object({
        role: AssignableWorkspaceMemberRole,
        expectedUpdatedAt: primitives.string.datetime({ offset: true }).nullable(),
        operationId: primitives.uuid,
      })
      .strict(),
    z
      .object({
        role: z.literal("custom"),
        permissions: z.array(Permission).max(128),
        expectedUpdatedAt: primitives.string.datetime({ offset: true }).nullable(),
        operationId: primitives.uuid,
      })
      .strict(),
  ]),
);
export type PutOrganizationWorkspaceMemberRequest = z.infer<
  typeof PutOrganizationWorkspaceMemberRequest
>;

export const RevokeOrganizationWorkspaceMemberRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedUpdatedAt: primitives.string.datetime({ offset: true }),
      operationId: primitives.uuid,
    })
    .strict(),
);
export type RevokeOrganizationWorkspaceMemberRequest = z.infer<
  typeof RevokeOrganizationWorkspaceMemberRequest
>;

export const RevokeOrganizationWorkspaceMemberResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      removed: primitives.boolean,
      replay: primitives.boolean,
    })
    .strict(),
);
export type RevokeOrganizationWorkspaceMemberResponse = z.infer<
  typeof RevokeOrganizationWorkspaceMemberResponse
>;

export const CreateOrganizationRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: primitives.string.trim().min(1).max(120),
    operationId: primitives.uuid,
  }),
);
export type CreateOrganizationRequest = z.infer<typeof CreateOrganizationRequest>;

export const CreateOrganizationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organization: OrganizationSummary,
    workspaceId: primitives.uuid,
  }),
);
export type CreateOrganizationResponse = z.infer<typeof CreateOrganizationResponse>;

export const CreateAdditionalOrganizationRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(120),
      workspaceName: primitives.string.trim().min(1).max(120),
      operationId: primitives.uuid,
    })
    .strict(),
);
export type CreateAdditionalOrganizationRequest = z.infer<
  typeof CreateAdditionalOrganizationRequest
>;

export const CreateAdditionalOrganizationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organization: OrganizationSummary,
    workspaceId: primitives.uuid,
    personalWorkspaceId: primitives.uuid,
  }),
);
export type CreateAdditionalOrganizationResponse = z.infer<
  typeof CreateAdditionalOrganizationResponse
>;

export const UpdateOrganizationNameRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: primitives.string.trim().min(1).max(120),
    expectedUpdatedAt: primitives.string.datetime({ offset: true }),
    operationId: primitives.uuid,
  }),
);
export type UpdateOrganizationNameRequest = z.infer<typeof UpdateOrganizationNameRequest>;

export const OrganizationRetentionPolicy = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      organizationId: primitives.uuid,
      mode: z.enum(["retain", "delete_after"]),
      retentionDays: z.number().int().min(30).max(90).nullable(),
      version: primitives.positiveInteger,
      updatedAt: primitives.string.datetime({ offset: true }),
    })
    .superRefine((value, context) => {
      if ((value.mode === "retain") !== (value.retentionDays === null)) {
        context.addIssue({
          code: "custom",
          path: ["retentionDays"],
          message: "retain requires no duration; delete_after requires a duration",
        });
      }
    }),
);
export type OrganizationRetentionPolicy = z.infer<typeof OrganizationRetentionPolicy>;

export const OrganizationRetentionDeletionClaim = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationId: primitives.uuid,
    membershipId: primitives.uuid,
    operationId: primitives.uuid,
    retentionUntil: primitives.string.datetime({ offset: true }),
    claimExpiresAt: primitives.string.datetime({ offset: true }),
    personalWorkspaceId: primitives.nullableUuid,
    objectCount: primitives.nonnegativeInteger,
    deletedObjectCount: primitives.nonnegativeInteger,
  }),
);
export type OrganizationRetentionDeletionClaim = z.infer<typeof OrganizationRetentionDeletionClaim>;

export const OrganizationRetentionDeletionObject = /* @__PURE__ */ defineSchema(() =>
  z.object({
    objectKind: z.enum([
      "file",
      "session_recording",
      "browser_state_artifact",
      "browser_state_upload",
      "transcription_recording_object",
      "video_staging_reference",
      "workspace_artifact_version",
      "editable_artifact_blob",
      "workspace_capture_manifest",
      "workspace_capture_tree_index",
      "workspace_capture_blob",
      "site_file",
      "site_sql",
      "recording_chunk",
      "app_package_export",
      "recording_image",
    ]),
    sourceId: z.string().min(1).max(2048),
    objectBucket: z.string().min(1).max(1024),
    objectKey: z.string().min(1).max(4096),
  }),
);
export type OrganizationRetentionDeletionObject = z.infer<
  typeof OrganizationRetentionDeletionObject
>;

export const OrganizationRetentionDatabaseFinalization = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationId: primitives.uuid,
    membershipId: primitives.uuid,
    operationId: primitives.uuid,
    outcome: z.literal("cleanup_pending"),
    objectBucket: z.string().min(1).max(1024),
    objectCount: primitives.nonnegativeInteger,
    deletedResources: z.record(primitives.string, primitives.nonnegativeInteger),
    databaseFinalizedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationRetentionDatabaseFinalization = z.infer<
  typeof OrganizationRetentionDatabaseFinalization
>;

/** One step of a deletion took a part, and more is left. Counts are by kind. */
export const OrganizationRetentionDatabaseProgress = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationId: primitives.uuid,
    membershipId: primitives.uuid,
    operationId: primitives.uuid,
    outcome: z.literal("in_progress"),
    taken: z.record(primitives.string, primitives.nonnegativeInteger),
    left: primitives.nonnegativeInteger,
    /** What still runs, or is locked. The next step tries it again. */
    busy: z.record(primitives.string, primitives.nonnegativeInteger),
    /** Sandboxes that keep a chat from going. */
    busyGroups: z.array(
      z.object({ workspaceId: primitives.uuid, sandboxGroupId: primitives.uuid }),
    ),
  }),
);
export type OrganizationRetentionDatabaseProgress = z.infer<
  typeof OrganizationRetentionDatabaseProgress
>;

export const OrganizationRetentionDeletionResult = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationId: primitives.uuid,
    membershipId: primitives.uuid,
    operationId: primitives.uuid,
    outcome: z.enum(["completed", "already_completed"]),
    deletedResources: z.record(primitives.string, primitives.nonnegativeInteger),
    completedAt: primitives.string.datetime({ offset: true }),
  }),
);
export type OrganizationRetentionDeletionResult = z.infer<
  typeof OrganizationRetentionDeletionResult
>;

export const OrganizationRetentionDeletionPreview = /* @__PURE__ */ defineSchema(() =>
  z.object({
    membershipId: primitives.uuid,
    retentionUntil: primitives.string.datetime({ offset: true }),
    personalWorkspaceId: primitives.nullableUuid,
    resourceCount: primitives.nonnegativeInteger,
    objectCount: primitives.nonnegativeInteger,
    /** What goes, by kind. A chat counts once, with its sub-chats. */
    resources: z.record(primitives.string, primitives.nonnegativeInteger).optional(),
    /** The member's Only me content that stays, because somebody else can use it. */
    kept: z
      .array(
        z.object({
          kind: primitives.string,
          reason: primitives.string,
          count: primitives.nonnegativeInteger,
        }),
      )
      .optional(),
  }),
);
export type OrganizationRetentionDeletionPreview = z.infer<
  typeof OrganizationRetentionDeletionPreview
>;

export const CreateOrganizationInvitationRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    email: z.string().email().max(320),
    name: primitives.string.trim().min(1).max(120).optional(),
    initialWorkspaceIds: z.array(primitives.uuid).max(100).default([]),
    role: OrganizationMembershipRole.default("member"),
    expiresAt: primitives.string.datetime({ offset: true }),
    operationId: primitives.uuid,
    /**
     * The invited member's Console role once they accept (owners and admins
     * are always full there). Only an organization owner or admin, signed in
     * as themselves, may set one other than `none`.
     */
    consoleRole: z.enum(["none", "viewer", "editor"]).optional(),
  }),
);
export type CreateOrganizationInvitationRequest = z.infer<
  typeof CreateOrganizationInvitationRequest
>;

/**
 * Public, signed-out completion contract for an invitation-bound account setup.
 * The bearer is delivered out of band to the invited email address. It is
 * never persisted in plaintext; `operationId` makes an outcome-unknown retry
 * converge on the first committed result.
 */
export const CompleteOrganizationUserSetupRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    token: z.string().min(32).max(2048),
    name: primitives.string.trim().min(1).max(120),
    password: z.string().min(8).max(128),
    operationId: primitives.uuid,
  }),
);
export type CompleteOrganizationUserSetupRequest = z.infer<
  typeof CompleteOrganizationUserSetupRequest
>;

export const CompleteOrganizationUserSetupResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    status: z.literal("complete"),
  }),
);
export type CompleteOrganizationUserSetupResponse = z.infer<
  typeof CompleteOrganizationUserSetupResponse
>;

export const PreviewOrganizationUserSetupRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ token: z.string().min(32).max(2048) }).strict(),
);
export type PreviewOrganizationUserSetupRequest = z.infer<
  typeof PreviewOrganizationUserSetupRequest
>;

export const OrganizationUserSetupPreviewWorkspace = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    workspaceName: z.string().min(1).max(255),
    role: AssignableWorkspaceMemberRole,
  }),
);
export type OrganizationUserSetupPreviewWorkspace = z.infer<
  typeof OrganizationUserSetupPreviewWorkspace
>;

const OrganizationUserSetupPreviewUnavailable = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: z.enum(["unavailable", "expired", "revoked", "completed"]),
  }),
);
const OrganizationUserSetupPreviewPending = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: z.literal("pending"),
    organizationId: primitives.uuid,
    organizationName: primitives.string.trim().min(1).max(120),
    targetEmail: z.string().email().max(320),
    targetName: primitives.string.trim().min(1).max(120).nullable(),
    organizationRole: OrganizationMembershipRole,
    sharedWorkspaceAccess: z.array(OrganizationUserSetupPreviewWorkspace).max(100),
    expiresAt: primitives.string.datetime({ offset: true }),
  }),
);
export const OrganizationUserSetupPreview = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("state", [
    OrganizationUserSetupPreviewUnavailable,
    OrganizationUserSetupPreviewPending,
  ]),
);
export type OrganizationUserSetupPreview = z.infer<typeof OrganizationUserSetupPreview>;

export const RetryOrganizationUserSetupDeliveryRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ operationId: primitives.uuid }).strict(),
);
export type RetryOrganizationUserSetupDeliveryRequest = z.infer<
  typeof RetryOrganizationUserSetupDeliveryRequest
>;

/** Authenticated organization-name-only setup after ordinary account creation. */
export const CompleteSelfServiceOrganizationSetupRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationName: primitives.string.trim().min(1).max(120),
    operationId: primitives.uuid,
    /**
     * The signup answer to "How do you want to use Opengeni?": get help with
     * everyday things (`everyday`), add AI agents to a product (`embed`) or run
     * agents in the cloud (`cloud`). Stored per person and organization: the
     * first answer is kept for analytics, and a later change goes through
     * `ChangeSignupUseCaseRequest`.
     */
    useCase: z.enum(["everyday", "embed", "cloud"]).optional(),
  }),
);
export type CompleteSelfServiceOrganizationSetupRequest = z.infer<
  typeof CompleteSelfServiceOrganizationSetupRequest
>;

/**
 * The person went Back after their organization exists and answered "How do
 * you want to use Opengeni?" again. Their current answer follows them to every
 * device; the first answer stays as recorded.
 */
export const ChangeSignupUseCaseRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      organizationId: primitives.uuid,
      useCase: z.enum(["everyday", "embed", "cloud"]),
    })
    .strict(),
);
export type ChangeSignupUseCaseRequest = z.infer<typeof ChangeSignupUseCaseRequest>;

export const ChangeSignupUseCaseResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ useCase: z.enum(["everyday", "embed", "cloud"]) }),
);
export type ChangeSignupUseCaseResponse = z.infer<typeof ChangeSignupUseCaseResponse>;

export const CompleteSelfServiceOrganizationSetupResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    status: z.literal("complete"),
    organizationId: primitives.uuid,
    personalWorkspaceId: primitives.uuid,
  }),
);
export type CompleteSelfServiceOrganizationSetupResponse = z.infer<
  typeof CompleteSelfServiceOrganizationSetupResponse
>;

export const SelfServiceOrganizationOnboardingStatus = /* @__PURE__ */ defineSchema(() =>
  z.object({
    state: z.enum(["required", "invitation_pending", "unavailable", "complete"]),
  }),
);
export type SelfServiceOrganizationOnboardingStatus = z.infer<
  typeof SelfServiceOrganizationOnboardingStatus
>;

export const AcceptOrganizationInvitationRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedRevision: primitives.positiveInteger,
    operationId: primitives.uuid,
  }),
);
export type AcceptOrganizationInvitationRequest = z.infer<
  typeof AcceptOrganizationInvitationRequest
>;

export const RevokeOrganizationInvitationRequest = AcceptOrganizationInvitationRequest;
export type RevokeOrganizationInvitationRequest = z.infer<
  typeof RevokeOrganizationInvitationRequest
>;

export const OrganizationMemberTransitionKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["change_role", "suspend", "reactivate", "offboard"]),
);
export type OrganizationMemberTransitionKind = z.infer<typeof OrganizationMemberTransitionKind>;

export const UpdateOrganizationMemberRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: OrganizationMemberTransitionKind,
      role: OrganizationMembershipRole.optional(),
      expectedAuthorizationRevision: primitives.positiveInteger,
      operationId: primitives.uuid,
      reason: primitives.string.trim().min(1).max(512).optional(),
    })
    .superRefine((value, context) => {
      if ((value.kind === "change_role") !== (value.role !== undefined)) {
        context.addIssue({
          code: "custom",
          path: ["role"],
          message: "role is required only for change_role",
        });
      }
    }),
);
export type UpdateOrganizationMemberRequest = z.infer<typeof UpdateOrganizationMemberRequest>;

export const UpdateOrganizationRetentionPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      mode: z.enum(["retain", "delete_after"]),
      retentionDays: z.number().int().min(30).max(90).nullable(),
      expectedVersion: primitives.positiveInteger,
      operationId: primitives.uuid,
    })
    .superRefine((value, context) => {
      if ((value.mode === "retain") !== (value.retentionDays === null)) {
        context.addIssue({
          code: "custom",
          path: ["retentionDays"],
          message: "retain requires no duration; delete_after requires a duration",
        });
      }
    }),
);
export type UpdateOrganizationRetentionPolicyRequest = z.infer<
  typeof UpdateOrganizationRetentionPolicyRequest
>;

export const ListOrganizationInvitationsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    invitations: z.array(OrganizationInvitation).max(101),
  }),
);
export const ListOrganizationInvitationsPageQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    cursor: primitives.optionalUuid,
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
);
export type ListOrganizationInvitationsPageQuery = z.infer<
  typeof ListOrganizationInvitationsPageQuery
>;
export const ListOrganizationInvitationsPageResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    invitations: z.array(OrganizationInvitation).max(100),
    nextCursor: primitives.nullableUuid,
  }),
);
export type ListOrganizationInvitationsPageResponse = z.infer<
  typeof ListOrganizationInvitationsPageResponse
>;
export const AcceptOrganizationInvitationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    invitation: OrganizationInvitation,
    membership: OrganizationMember,
  }),
);
export type AcceptOrganizationInvitationResponse = z.infer<
  typeof AcceptOrganizationInvitationResponse
>;
export const ListOrganizationMembersResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    members: z.array(OrganizationMember),
  }),
);
export const ListOrganizationAdministrationMembersResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    members: z.array(OrganizationAdministrationMember).max(1000),
  }),
);
/**
 * `available` is false until the deployment's database grants the names
 * list; `members` is then empty.
 */
export const ListOrganizationMemberNamesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    available: primitives.boolean,
    members: z.array(OrganizationMemberName).max(1000),
  }),
);
export type ListOrganizationMemberNamesResponse = z.infer<
  typeof ListOrganizationMemberNamesResponse
>;
export const ListSelfOrganizationMembershipsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    memberships: z.array(OrganizationMember),
  }),
);
