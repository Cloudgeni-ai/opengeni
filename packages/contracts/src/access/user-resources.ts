import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { OrganizationMembershipStatus, ResourceAuthorityScope } from "./roles";

export const PersonalResourceRetentionMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["retain", "delete_after"]),
);

export type PersonalResourceRetentionMode = z.infer<typeof PersonalResourceRetentionMode>;

export const SessionTenancyVisibility = /* @__PURE__ */ defineSchema(() =>
  z.enum(["user_private", "workspace_shared"]),
);

export const UserResourceAuthorityScope = /* @__PURE__ */ defineSchema(() => z.literal("user"));

export const UserResourceKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "connection",
    "document",
    "variable_set",
    "rig",
    "connected_machine",
    "subscription_connection",
  ]),
);

export type UserResourceKind = z.infer<typeof UserResourceKind>;

export const USER_RESOURCE_ACTION_BY_KIND = {
  connection: "connection.use",
  document: "document.read",
  variable_set: "variable_set.use",
  rig: "rig.use",
  connected_machine: "connected_machine.use",
  // An `always` grant in a workspace turns a person's own Codex, Claude or
  // SuperGrok subscription on for their own turns there.
  subscription_connection: "subscription_connection.use",
} as const satisfies Record<UserResourceKind, string>;

export const UserResourceLifecycleGrantMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["once", "session", "always"]),
);

export const PERSONAL_RESOURCE_SHARED_OUTPUT_WARNING_VERSION = 1 as const;

export const PERSONAL_RESOURCE_SHARED_OUTPUT_WARNING =
  "Personal resources used in a workspace-shared session may influence outputs visible to other workspace members. The underlying credentials and secret values are not shared by the attachment itself.";

/**
 * Owner-authored issuance intent for the fixed personal Rig/Connected Machine
 * closure selected by one session. The server derives every resource,
 * authority and action from the locked session; callers never nominate grants.
 */
export const PersonalResourceAttachmentIntent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      mode: UserResourceLifecycleGrantMode,
      expectedAuthorityEpoch: z.number().int().positive().optional(),
      workspaceSharedAcknowledged: primitives.boolean.default(false),
      sharedOutputWarningVersion: z.literal(PERSONAL_RESOURCE_SHARED_OUTPUT_WARNING_VERSION),
      /**
       * An explicit "Allow": the person chose just now to let this chat use its
       * Connected Machine, also where that machine is turned off in this
       * workspace. Without it a `session` consent only renews what the chat already
       * had, like an ordinary message: a machine that is turned off is then left
       * out, and the message waits. Older servers refuse the field, so send it
       * only to one that answers `sessionMachineAccess.turnedOffHere`.
       */
      explicitAllow: z.literal(true).optional(),
    })
    .strict(),
);

export type PersonalResourceAttachmentIntent = z.infer<typeof PersonalResourceAttachmentIntent>;

export function requireEstablishedPersonalResourceEpoch(
  value: {
    personalResourceAttachment?: PersonalResourceAttachmentIntent | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (
    value.personalResourceAttachment !== undefined &&
    value.personalResourceAttachment.expectedAuthorityEpoch === undefined
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["personalResourceAttachment", "expectedAuthorityEpoch"],
      message: "established-session attachment requires expectedAuthorityEpoch",
    });
  }
}

/** Credential-free accepted-work projection. Resource ids remain private. */
export const PersonalResourceAttachmentSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      mode: UserResourceLifecycleGrantMode,
      context: SessionTenancyVisibility,
      resourceCount: primitives.positiveInteger,
      resourceKinds: z
        .array(z.enum(["variable_set", "rig", "connected_machine"]))
        .min(1)
        .max(3),
      sharedOutputWarningVersion: z.literal(PERSONAL_RESOURCE_SHARED_OUTPUT_WARNING_VERSION),
    })
    .strict(),
);

export type PersonalResourceAttachmentSummary = z.infer<typeof PersonalResourceAttachmentSummary>;

/** Public owner-management deliberately excludes race-prone standalone `once`. */
export const ManagedUserResourceGrantMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["session", "always"]),
);

export const UserResourceAuthorityGrant = /* @__PURE__ */ defineSchema(() =>
  z.object({
    grantId: primitives.uuid,
    targetWorkspaceId: primitives.uuid,
    targetSessionId: primitives.nullableUuid,
    action: z.enum([
      "connection.use",
      "document.read",
      "variable_set.use",
      "rig.use",
      "connected_machine.use",
      "subscription_connection.use",
    ]),
    mode: UserResourceLifecycleGrantMode,
    context: SessionTenancyVisibility,
    authorityEpoch: z.number().int().positive().nullable(),
    generation: primitives.positiveInteger,
    status: z.enum(["active", "consumed", "revoked", "expired"]),
    expiresAt: z.string().datetime().nullable(),
    delegation: z.lazy(() => UserResourceDelegation),
  }),
);

export const UserResourceAuthoritySummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    authorityId: primitives.uuid,
    resourceKind: UserResourceKind,
    resourceId: primitives.uuid,
    originWorkspaceId: primitives.nullableUuid,
    generation: primitives.positiveInteger,
    status: z.enum(["active", "retained", "revoked"]),
    grants: z.array(UserResourceAuthorityGrant),
  }),
);

export const ListUserResourceAuthoritiesQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    scope: UserResourceAuthorityScope,
    resourceKind: UserResourceKind.exclude(["connection"]),
    cursor: primitives.optionalUuid,
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
);

export const ListUserResourceAuthoritiesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    scope: UserResourceAuthorityScope,
    authorities: z.array(UserResourceAuthoritySummary),
    nextCursor: primitives.nullableUuid,
  }),
);

export const IssueUserResourceGrantRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      scope: UserResourceAuthorityScope,
      /** `connection` turns your own login on for your messages in this
       * workspace; it takes only `always` (D-54). */
      resourceKind: UserResourceKind,
      mode: ManagedUserResourceGrantMode,
      context: SessionTenancyVisibility,
      sessionId: z.string().uuid().nullable().optional(),
      expectedAuthorityEpoch: z.number().int().positive().nullable().optional(),
      workspaceSharedAcknowledged: primitives.boolean.default(false),
    })
    .superRefine((value, context) => {
      if (value.resourceKind === "connection" && value.mode !== "always") {
        context.addIssue({
          code: "custom",
          path: ["mode"],
          message: "an own login is turned on for a workspace with always",
        });
      }
      if (value.context === "workspace_shared" && !value.workspaceSharedAcknowledged) {
        context.addIssue({
          code: "custom",
          path: ["workspaceSharedAcknowledged"],
          message: "workspace_shared requires durable shared-output acknowledgement",
        });
      }
      if (value.mode === "always" && (value.sessionId || value.expectedAuthorityEpoch)) {
        context.addIssue({
          code: "custom",
          path: ["sessionId"],
          message: "always is unbound from session authority",
        });
      }
      if (value.mode === "session" && (!value.sessionId || !value.expectedAuthorityEpoch)) {
        context.addIssue({
          code: "custom",
          path: ["sessionId"],
          message: "session grants require a target session and expectedAuthorityEpoch",
        });
      }
    }),
);

export const UserResourceGrantMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    scope: UserResourceAuthorityScope,
    grant: UserResourceAuthorityGrant,
  }),
);

export const UserResourceGrantRevocationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    scope: UserResourceAuthorityScope,
    grant: z.object({
      grantId: primitives.uuid,
      generation: primitives.positiveInteger,
      status: z.literal("revoked"),
      revokedAt: primitives.dateTime,
    }),
  }),
);

export const RevokeUserResourceGrantQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    scope: UserResourceAuthorityScope,
  }),
);

/**
 * Your own things that you turn on workspace by workspace: your logins
 * (`connection`), model plans (`subscription_connection`) and machines
 * (`connected_machine`). "Where it works" lists each workspace you belong to
 * in the organization and whether the thing works there for your own
 * messages. Nobody else's messages ever use it.
 */
export const OwnResourceReachKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["connection", "subscription_connection", "connected_machine"]),
);

export const OwnResourceReachQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    resourceKind: OwnResourceReachKind,
    resourceId: primitives.uuid,
  }),
);

export const OwnResourceReachWorkspace = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    name: z.string(),
    /** Your Personal workspace. */
    personal: primitives.boolean,
    /** The workspace this was asked from. */
    current: primitives.boolean,
    /** It works here for your own messages. */
    on: primitives.boolean,
    /** Always on here and can't be turned off: logins and plans in your Personal workspace. */
    alwaysOn: primitives.boolean,
    /** You may turn it on or off here. Turning off is always allowed when it is on. */
    canChange: primitives.boolean,
    /**
     * A connector's login whose connector this shared workspace hasn't turned
     * on: nothing here uses it yet, even when it is on. Turning it on here
     * turns the connector on too, for each person's own account, where you
     * may. Absent otherwise.
     */
    connectorOff: primitives.boolean.optional(),
    /**
     * For a machine that is on here, when this list is read for that one
     * machine: your chats here that stop using it if you turn it off, and how
     * many of them have work running on it now. Absent when it couldn't be
     * counted, and from older servers.
     */
    chatsUsingIt: z
      .object({ count: z.number().int().nonnegative(), working: z.number().int().nonnegative() })
      .optional(),
  }),
);

export const OwnResourceReachResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    resourceKind: OwnResourceReachKind,
    resourceId: primitives.uuid,
    /** Personal first, then by name. */
    workspaces: z.array(OwnResourceReachWorkspace),
  }),
);

export const SetOwnResourceReachRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      resourceKind: OwnResourceReachKind,
      resourceId: primitives.uuid,
      on: primitives.boolean,
    })
    .strict(),
);

export const SetOwnResourceReachResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspace: OwnResourceReachWorkspace,
  }),
);

/**
 * One of your own logins, model plans or machines, with where it works. "My
 * things" lists them all at once for the organization.
 */
export const OwnResource = /* @__PURE__ */ defineSchema(() =>
  z.object({
    resourceKind: OwnResourceReachKind,
    resourceId: primitives.uuid,
    /** A login's or plan's account (its email when known), or a machine's name. */
    name: z.string(),
    /**
     * Login: the service it signs in to (its provider domain). Plan: the
     * provider (`codex`, `claude`, `xai`). Machine: null.
     */
    provider: z.string().nullable(),
    /** Plan only: the plan the provider reports, when known. */
    plan: z.string().nullable(),
    /** Personal first, then by name. Only workspaces where you can see it. */
    workspaces: z.array(OwnResourceReachWorkspace),
  }),
);

export const OwnResourcesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Logins, then plans, then machines, each by name. */
    resources: z.array(OwnResource),
  }),
);

export type OwnResourceReachKind = z.infer<typeof OwnResourceReachKind>;

export type OwnResourceReachQuery = z.infer<typeof OwnResourceReachQuery>;

export type OwnResourceReachWorkspace = z.infer<typeof OwnResourceReachWorkspace>;

export type OwnResourceReachResponse = z.infer<typeof OwnResourceReachResponse>;

export type SetOwnResourceReachRequest = z.infer<typeof SetOwnResourceReachRequest>;

export type SetOwnResourceReachResponse = z.infer<typeof SetOwnResourceReachResponse>;

export type OwnResource = z.infer<typeof OwnResource>;

export type OwnResourcesResponse = z.infer<typeof OwnResourcesResponse>;

export type UserResourceAuthorityGrant = z.infer<typeof UserResourceAuthorityGrant>;

export type UserResourceAuthoritySummary = z.infer<typeof UserResourceAuthoritySummary>;

export type ListUserResourceAuthoritiesQuery = z.infer<typeof ListUserResourceAuthoritiesQuery>;

export type ListUserResourceAuthoritiesResponse = z.infer<
  typeof ListUserResourceAuthoritiesResponse
>;

export type IssueUserResourceGrantRequest = z.infer<typeof IssueUserResourceGrantRequest>;

export type UserResourceGrantMutationResponse = z.infer<typeof UserResourceGrantMutationResponse>;

export type UserResourceGrantRevocationResponse = z.infer<
  typeof UserResourceGrantRevocationResponse
>;

export type SessionTenancyVisibility = z.infer<typeof SessionTenancyVisibility>;

/** Public/session API vocabulary. Persistence keeps the explicit tenancy names. */
export const SessionVisibility = /* @__PURE__ */ defineSchema(() =>
  z.enum(["private", "workspace"]),
);

export type SessionVisibility = z.infer<typeof SessionVisibility>;

export function sessionVisibilityToPublic(value: SessionTenancyVisibility): SessionVisibility {
  return value === "user_private" ? "private" : "workspace";
}

export function sessionVisibilityFromPublic(value: SessionVisibility): SessionTenancyVisibility {
  return value === "private" ? "user_private" : "workspace_shared";
}

export const UserResourceGrantMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["once", "session", "always"]),
);

export type UserResourceGrantMode = z.infer<typeof UserResourceGrantMode>;

/** Canonical non-wildcard action named by a personal-resource grant. */
export const UserResourceGrantAction = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9](?:[a-z0-9._:-]*[a-z0-9])?$/u),
);

export type UserResourceGrantAction = z.infer<typeof UserResourceGrantAction>;

export const UserResourceGrantStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "consumed", "revoked", "expired"]),
);

export type UserResourceGrantStatus = z.infer<typeof UserResourceGrantStatus>;

function refineUserResourceGrantFence(
  value: {
    mode: UserResourceGrantMode;
    sessionId: string | null;
    authorityEpoch: number | null;
  },
  context: z.RefinementCtx,
): void {
  const sessionBoundMode = value.mode === "once" || value.mode === "session";
  const hasSession = value.sessionId !== null;
  const hasAuthorityEpoch = value.authorityEpoch !== null;

  if (sessionBoundMode && !hasSession) {
    context.addIssue({
      code: "custom",
      path: ["sessionId"],
      message: "once and session grants require an exact sessionId",
    });
  }
  if (sessionBoundMode && !hasAuthorityEpoch) {
    context.addIssue({
      code: "custom",
      path: ["authorityEpoch"],
      message: "once and session grants require an authorityEpoch fence",
    });
  }
  if (!sessionBoundMode && (hasSession || hasAuthorityEpoch)) {
    context.addIssue({
      code: "custom",
      path: ["mode"],
      message: "always grants must not carry a session or authority-epoch fence",
    });
  }
  if (hasSession !== hasAuthorityEpoch) {
    context.addIssue({
      code: "custom",
      path: ["authorityEpoch"],
      message: "sessionId and authorityEpoch must be present or absent together",
    });
  }
}

/** Self-only organization membership projection; no subject identifier leaks. */
export const OrganizationMembershipProjection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    organizationId: primitives.uuid,
    status: OrganizationMembershipStatus,
    personalWorkspaceId: primitives.nullableUuid,
    personalRetentionUntil: primitives.string.datetime({ offset: true }).nullable(),
  }),
);

export type OrganizationMembershipProjection = z.infer<typeof OrganizationMembershipProjection>;

/**
 * Exact active-membership facts returned by managed-human login provisioning.
 * Retention is intentionally absent because the narrow provisioning capability
 * neither reads nor mutates offboarding policy.
 */
export const ManagedOrganizationMembershipProjection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    organizationId: primitives.uuid,
    status: z.literal("active"),
    personalWorkspaceId: primitives.uuid,
    /**
     * False when the organization turned Personal workspaces off: the person
     * no longer sees or starts new work there. Absent means on.
     */
    personalWorkspacesEnabled: z.boolean().optional(),
    /**
     * The person's current answer to "How do you want to use Opengeni?" for
     * this organization, so the new-chat page leads with matching suggestions
     * on every device. Absent when the server keeps no answer for them.
     */
    signupUseCase: z.enum(["everyday", "embed", "cloud"]).optional(),
  }),
);

export type ManagedOrganizationMembershipProjection = z.infer<
  typeof ManagedOrganizationMembershipProjection
>;

export const ListManagedOrganizationMembershipsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    memberships: z.array(ManagedOrganizationMembershipProjection),
  }),
);

export type ListManagedOrganizationMembershipsResponse = z.infer<
  typeof ListManagedOrganizationMembershipsResponse
>;

/**
 * Opaque user-resource authority projection. Ownership is represented by the
 * server-issued authority id, never a raw subject or membership id.
 */
export const UserResourceAuthorityProjection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    organizationId: primitives.uuid,
    scope: z.literal("user"),
    resourceKind: z.string().min(1).max(64),
    originWorkspaceId: primitives.nullableUuid,
    generation: primitives.positiveInteger,
    status: z.enum(["active", "retained", "revoked"]),
  }),
);

export type UserResourceAuthorityProjection = z.infer<typeof UserResourceAuthorityProjection>;

/**
 * Opaque grant projection. A grant is still inert until a server-side access
 * boundary proves the organization, owner, workspace, session context, and
 * current authority epoch.
 */
export const UserResourceGrantProjection = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      authorityId: primitives.uuid,
      organizationId: primitives.uuid,
      workspaceId: primitives.uuid,
      sessionId: primitives.nullableUuid,
      action: UserResourceGrantAction,
      mode: UserResourceGrantMode,
      context: SessionTenancyVisibility,
      authorityEpoch: z.number().int().positive().nullable(),
      generation: primitives.positiveInteger,
      status: UserResourceGrantStatus,
      expiresAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .superRefine(refineUserResourceGrantFence),
);

export type UserResourceGrantProjection = z.infer<typeof UserResourceGrantProjection>;

/**
 * Extensible immutable delegation payload for accepted work. It contains only
 * opaque authority/grant identity and execution fences, never owner identity
 * or credential material.
 */
export const UserResourceDelegation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      authorityId: primitives.uuid,
      grantId: primitives.uuid,
      organizationId: primitives.uuid,
      workspaceId: primitives.uuid,
      sessionId: primitives.nullableUuid,
      action: UserResourceGrantAction,
      mode: UserResourceGrantMode,
      context: SessionTenancyVisibility,
      authorityEpoch: z.number().int().positive().nullable(),
      authorityGeneration: primitives.positiveInteger,
      grantGeneration: primitives.positiveInteger,
      resourceVersionId: z.string().uuid().nullable().optional(),
    })
    .superRefine(refineUserResourceGrantFence),
);

export type UserResourceDelegation = z.infer<typeof UserResourceDelegation>;

/**
 * Compatibility envelope for future resource selectors. Omitted scope and
 * authority parse to workspace-only behavior; user authority is impossible
 * without one complete opaque delegation.
 */
export const ResourceAuthorityEnvelope = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      scope: ResourceAuthorityScope.default("workspace"),
      userDelegation: UserResourceDelegation.optional(),
    })
    .superRefine((value, context) => {
      if (value.scope === "user" && value.userDelegation === undefined) {
        context.addIssue({
          code: "custom",
          path: ["userDelegation"],
          message: "user scope requires an explicit immutable delegation",
        });
      }
      if (value.scope !== "user" && value.userDelegation !== undefined) {
        context.addIssue({
          code: "custom",
          path: ["userDelegation"],
          message: "only user scope may carry a user delegation",
        });
      }
    }),
);

export type ResourceAuthorityEnvelope = z.infer<typeof ResourceAuthorityEnvelope>;
