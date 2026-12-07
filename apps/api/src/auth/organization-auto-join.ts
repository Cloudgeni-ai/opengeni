import { createHash } from "node:crypto";
import {
  acceptOrganizationInvitation,
  bindPendingOrganizationInvitationsForVerifiedEmail,
  createOrganizationInvitation,
  listOrganizationJoinActorCandidates,
  listSelfOrganizationInvitations,
  listSelfOrganizationMemberships,
  type Database,
} from "@opengeni/db";

/**
 * The one way Opengeni adds a person to an organization automatically when
 * they sign in: Entra SSO (docs/entra-sso.md) and a deployment's default
 * organization (docs/deployment.md, "One organization for everyone who signs
 * in"). An organization admin invites the person as a member under a derived,
 * idempotent operation id and the person accepts it, so the join has the same
 * audit trail as an ordinary invitation and a retried or concurrent sign-in
 * replays the same commands instead of adding the person twice.
 */
export type OrganizationAutoJoinOutcome =
  /** This call made the person an active member. */
  | "joined"
  /** The person already has a membership there: active, or suspended or removed by an admin (never added back). */
  | "already_member"
  /** The person has a pending invitation there; it keeps the role an admin chose. */
  | "invitation_pending"
  /** Nothing to join with: the caller's precondition no longer holds. */
  | "skipped";

export class OrganizationAutoJoinNoAdminError extends Error {
  constructor() {
    super("no organization admin can add people");
    this.name = "OrganizationAutoJoinNoAdminError";
  }
}

/** A stable UUID per organization and person, so a retried join replays. */
export function derivedOperationId(label: string, value: string): string {
  const hex = createHash("sha256").update(`${label}:${value}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function hasActiveRole(
  db: Database,
  subjectId: string,
  organizationId: string,
  roles: readonly string[],
): Promise<boolean> {
  const memberships = await listSelfOrganizationMemberships(db, subjectId);
  return memberships.some(
    (membership) =>
      membership.organizationId === organizationId &&
      roles.includes(membership.role) &&
      membership.status === "active",
  );
}

/** Whether the person is still an active owner of the organization. */
export async function isActiveOrganizationOwner(
  db: Database,
  subjectId: string,
  organizationId: string,
): Promise<boolean> {
  return await hasActiveRole(db, subjectId, organizationId, ["owner"]);
}

/** Whether the person can still add members to the organization. */
export async function isActiveOrganizationAdmin(
  db: Database,
  subjectId: string,
  organizationId: string,
): Promise<boolean> {
  return await hasActiveRole(db, subjectId, organizationId, ["owner", "admin"]);
}

async function hasMembership(db: Database, subjectId: string, organizationId: string) {
  return (await listSelfOrganizationMemberships(db, subjectId)).some(
    (membership) => membership.organizationId === organizationId,
  );
}

/** An invitation's name holds at most 120 UTF-8 bytes. */
function invitationName(name: string | null): string | null {
  let result = "";
  let bytes = 0;
  for (const character of name?.trim() ?? "") {
    bytes += Buffer.byteLength(character, "utf8");
    if (bytes > 120) break;
    result += character;
  }
  return result.trim() || null;
}

/**
 * Makes the person a member of the organization unless they already have a
 * membership there (in any status) or a pending invitation to it. Throws when
 * no current owner or admin can add them, or when a command fails; the caller
 * decides how to report that, since the sign-in itself already succeeded.
 *
 * Concurrent joins of the same person in this process (several tabs, or the
 * sign-in hook and the onboarding request) share one attempt, and only the
 * first caller reports "joined", so the join is logged once. Across replicas
 * the derived operation ids still make it one membership.
 */
export async function joinOrganizationAsMember(
  db: Database,
  input: {
    organizationId: string;
    authUserId: string;
    email: string;
    /** Pending invitations sent to this email bind to the person only when it is verified. */
    emailVerified: boolean;
    name: string | null;
    /** Namespaces the derived operation ids; never change it for an existing caller. */
    operationLabel: string;
    /**
     * Admins to try first, read only when a join is needed. Null stops the
     * join (the caller's precondition no longer holds).
     */
    preferredActors?: () => Promise<readonly string[] | null>;
    /** An admin found among the organization's people, so later joins can try them first. */
    onActorFound?: (actorSubjectId: string) => Promise<void>;
    now?: () => number;
  },
): Promise<OrganizationAutoJoinOutcome> {
  const key = `${input.operationLabel}:${input.organizationId}:${input.authUserId}`;
  const inFlight = joinsInFlight.get(key);
  if (inFlight) {
    const outcome = await inFlight;
    return outcome === "joined" ? "already_member" : outcome;
  }
  const attempt = joinOrganizationAsMemberOnce(db, input);
  joinsInFlight.set(key, attempt);
  try {
    return await attempt;
  } finally {
    joinsInFlight.delete(key);
  }
}

const joinsInFlight = new Map<string, Promise<OrganizationAutoJoinOutcome>>();

async function joinOrganizationAsMemberOnce(
  db: Database,
  input: Parameters<typeof joinOrganizationAsMember>[1],
): Promise<OrganizationAutoJoinOutcome> {
  const subjectId = `user:${input.authUserId}`;
  if (await hasMembership(db, subjectId, input.organizationId)) return "already_member";
  // An invitation sent to their email before they had an account counts as
  // pending too; inviting them again would revoke it and lose its role.
  if (input.emailVerified) {
    await bindPendingOrganizationInvitationsForVerifiedEmail(db, {
      subjectId,
      email: input.email,
    });
  }
  const pending = await listSelfOrganizationInvitations(db, { subjectId, limit: 100 });
  if (
    pending.invitations.some(
      (invitation) =>
        invitation.organizationId === input.organizationId && invitation.status === "pending",
    )
  ) {
    return "invitation_pending";
  }
  const preferred = input.preferredActors ? await input.preferredActors() : [];
  if (preferred === null) return "skipped";
  const targetName = invitationName(input.name);
  try {
    // The same command per organization, person, day and admin, so a retry
    // or a concurrent sign-in replays it.
    const day = Math.floor((input.now?.() ?? Date.now()) / 86_400_000);
    const expiresAt = new Date((day + 2) * 86_400_000).toISOString();
    const invite = (actorSubjectId: string) =>
      createOrganizationInvitation(db, {
        organizationId: input.organizationId,
        actorSubjectId,
        operationId: derivedOperationId(
          `${input.operationLabel}:join`,
          `${input.organizationId}:${input.authUserId}:${day}:${actorSubjectId}`,
        ),
        targetSubjectId: subjectId,
        targetEmail: input.email,
        ...(targetName ? { targetName } : {}),
        role: "member",
        expiresAt,
      });
    const tried = [...new Set(preferred)];
    let invitation;
    let lastError: unknown;
    for (const actorSubjectId of tried) {
      try {
        invitation = await invite(actorSubjectId);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!invitation) {
      // None of them is an admin any more: any current owner or admin does.
      for (const candidate of await listOrganizationJoinActorCandidates(db, input.organizationId)) {
        if (tried.includes(candidate)) continue;
        if (!(await isActiveOrganizationAdmin(db, candidate, input.organizationId))) continue;
        invitation = await invite(candidate);
        await input.onActorFound?.(candidate);
        break;
      }
    }
    if (!invitation) throw lastError ?? new OrganizationAutoJoinNoAdminError();
    if (invitation.status !== "pending") return "already_member";
    await acceptOrganizationInvitation(db, {
      organizationId: input.organizationId,
      actorSubjectId: subjectId,
      operationId: derivedOperationId(`${input.operationLabel}:accept`, invitation.id),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
    return "joined";
  } catch (error) {
    // A concurrent sign-in of the same person may have joined them first.
    if (await hasMembership(db, subjectId, input.organizationId).catch(() => false)) {
      return "already_member";
    }
    throw error;
  }
}
