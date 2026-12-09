import type {
  OrganizationMember,
  OrganizationMembershipRole,
  OrganizationRetentionPolicy,
} from "../types";

/** The organization settings pages, in nav order. */
// Rail order: a person who opens a page they can't use lands on the first one they can.
export const ORGANIZATION_ADMIN_SECTIONS = [
  "general",
  "people",
  "workspaces",
  "identity",
  "shared",
  "models",
  "integrations",
  "agents",
  "insights",
  "billing",
  "developer",
  "security",
] as const;

export type OrganizationAdminSection = (typeof ORGANIZATION_ADMIN_SECTIONS)[number];

/** Section names older links still use, and the page each one now lives on. */
export const LEGACY_ORGANIZATION_SECTIONS = {
  overview: "general",
  knowledge: "identity",
  recovery: "security",
  retention: "security",
} as const satisfies Record<string, OrganizationAdminSection>;

export type LegacyOrganizationAdminSection = keyof typeof LEGACY_ORGANIZATION_SECTIONS;

/** Any section value a URL may carry, mapped onto today's page. */
export function parseOrganizationSection(value: unknown): OrganizationAdminSection | undefined {
  if ((ORGANIZATION_ADMIN_SECTIONS as readonly unknown[]).includes(value)) {
    return value as OrganizationAdminSection;
  }
  if (typeof value === "string" && value in LEGACY_ORGANIZATION_SECTIONS) {
    return LEGACY_ORGANIZATION_SECTIONS[value as LegacyOrganizationAdminSection];
  }
  return undefined;
}

export type OrganizationAdminResource =
  | "integrations"
  | "overview"
  | "private-sessions"
  | "privacy"
  | "inference-residency"
  | "agent-admin-access"
  | "own-machines"
  | "members"
  | "admin-invitations"
  | "incoming-invitations"
  | "recovery"
  | "retention"
  | "billing"
  | "invoices"
  | "entitlements";
export type OrganizationAdminOperationLane = "read" | "mutation";
export type OrganizationAdminOperationSlot =
  `${OrganizationAdminResource}:${OrganizationAdminOperationLane}`;

export type OrganizationAdminIdentity = {
  principalGeneration: number;
  subjectId: string;
  organizationId: string;
  workspaceId: string;
};

export type OrganizationAdminOperation = {
  identity: OrganizationAdminIdentity;
  resource: OrganizationAdminResource;
  lane: OrganizationAdminOperationLane;
  sequence: number;
};

export function organizationAdminOperationSlot(
  resource: OrganizationAdminResource,
  lane: OrganizationAdminOperationLane,
): OrganizationAdminOperationSlot {
  return `${resource}:${lane}`;
}

export function organizationAdminIdentityKey(identity: OrganizationAdminIdentity): string {
  return [
    identity.principalGeneration,
    identity.subjectId,
    identity.organizationId,
    identity.workspaceId,
  ].join(":");
}

export function sameOrganizationAdminIdentity(
  left: OrganizationAdminIdentity | null,
  right: OrganizationAdminIdentity,
): boolean {
  return (
    left !== null && organizationAdminIdentityKey(left) === organizationAdminIdentityKey(right)
  );
}

export function beginOrganizationAdminOperation(input: {
  identity: OrganizationAdminIdentity;
  resource: OrganizationAdminResource;
  lane: OrganizationAdminOperationLane;
  previousSequence: number;
}): OrganizationAdminOperation {
  return {
    identity: input.identity,
    resource: input.resource,
    lane: input.lane,
    sequence: input.previousSequence + 1,
  };
}

export function ownsOrganizationAdminOperation(input: {
  currentIdentity: OrganizationAdminIdentity | null;
  currentOperation: OrganizationAdminOperation | null;
  accepted: OrganizationAdminOperation;
}): boolean {
  return (
    sameOrganizationAdminIdentity(input.currentIdentity, input.accepted.identity) &&
    input.currentOperation?.resource === input.accepted.resource &&
    input.currentOperation.lane === input.accepted.lane &&
    input.currentOperation.sequence === input.accepted.sequence &&
    sameOrganizationAdminIdentity(input.currentOperation.identity, input.accepted.identity)
  );
}

/** Stable, non-reversible display identity until the API exposes safe profile data. */
export function maskedOrganizationSubject(subjectId: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(subjectId)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `Member • ${hash.toString(16).padStart(8, "0").toUpperCase()}`;
}

export type OrganizationMemberCapabilities = {
  canChangeRole: boolean;
  allowedRoles: OrganizationMembershipRole[];
  canSuspend: boolean;
  canReactivate: boolean;
  canOffboard: boolean;
};

/**
 * Mirrors the membership command's owner/admin/member transition authority
 * (migration 0263; since 1945 an admin can also make a member an admin). An
 * admin acts only on members, so they cannot undo an admin they made.
 */
export function organizationMemberCapabilities(
  actorRole: OrganizationMembershipRole | null,
  target: Pick<OrganizationMember, "role" | "status">,
  activeOwnerCount: number,
): OrganizationMemberCapabilities {
  if (!actorRole || actorRole === "member" || target.status === "revoked") {
    return {
      canChangeRole: false,
      allowedRoles: [],
      canSuspend: false,
      canReactivate: false,
      canOffboard: false,
    };
  }
  const actorMayManageTarget = actorRole === "owner" || target.role === "member";
  if (!actorMayManageTarget) {
    return {
      canChangeRole: false,
      allowedRoles: [],
      canSuspend: false,
      canReactivate: false,
      canOffboard: false,
    };
  }
  const isLastActiveOwner =
    target.role === "owner" && target.status === "active" && activeOwnerCount <= 1;
  return {
    canChangeRole: target.status === "active" && !isLastActiveOwner,
    allowedRoles:
      actorRole === "owner" && !isLastActiveOwner
        ? ["owner", "admin", "member"]
        : actorRole === "admin"
          ? ["admin", "member"]
          : [],
    canSuspend: target.status === "active" && !isLastActiveOwner,
    canReactivate: target.status === "suspended",
    canOffboard:
      (target.status === "active" || target.status === "suspended") && !isLastActiveOwner,
  };
}

/** Owners invite anyone; admins invite members and admins, never owners. */
export function canInviteOrganizationRole(
  actorRole: OrganizationMembershipRole | null,
  invitedRole: OrganizationMembershipRole,
): boolean {
  return actorRole === "owner" || (actorRole === "admin" && invitedRole !== "owner");
}

/** The same reach as inviting: an admin never revokes an owner invitation. */
export function canRevokeOrganizationInvitation(
  actorRole: OrganizationMembershipRole | null,
  invitedRole: OrganizationMembershipRole,
): boolean {
  return actorRole === "owner" || (actorRole === "admin" && invitedRole !== "owner");
}

export function validRetentionDays(value: number): boolean {
  return Number.isInteger(value) && value >= 30 && value <= 90;
}

export function retentionPolicySummary(
  policy: Pick<OrganizationRetentionPolicy, "mode" | "retentionDays">,
): string {
  return policy.mode === "retain"
    ? "Retain removed members' personal data indefinitely."
    : `Make removed members' personal data eligible for operator cleanup after ${policy.retentionDays} days.`;
}

export function isOrganizationConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 409
  );
}
