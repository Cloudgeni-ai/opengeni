import { createHash } from "node:crypto";
import {
  acceptOrganizationInvitation,
  bindPendingOrganizationInvitationsForVerifiedEmail,
  createOrganizationInvitation,
  listAuthUserEmails,
  listOrganizationJoinActorCandidates,
  listOrganizationInvitations,
  listOrganizationMembers,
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
 * replays the same invitation instead of adding the person twice. Each accept
 * has its own operation id, so of concurrent accepts across replicas only one
 * commits and reports "joined"; the others find the membership.
 */
export type OrganizationAutoJoinOutcome =
  /** This call made the person an active member. */
  | "joined"
  /** The person already has a membership there: active, or suspended or removed by an admin (never added back). */
  | "already_member"
  /** The person has a pending invitation there; it keeps the role an admin chose. */
  | "invitation_pending"
  /** Another account of the same mailbox was suspended or removed there; an admin can invite them. */
  | "not_added_back"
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
 * The mailbox an address delivers to, for "was this person removed": case
 * folded and without a "+tag" in the local part, since Google Workspace and
 * Microsoft 365 deliver alice+1@ to alice@.
 */
export function normalizedMailbox(email: string): string {
  const lowered = email.trim().toLowerCase();
  const at = lowered.lastIndexOf("@");
  if (at < 1) return lowered;
  const local = lowered.slice(0, at);
  const plus = local.indexOf("+");
  return `${plus > 0 ? local.slice(0, plus) : local}${lowered.slice(at)}`;
}

const MAX_INVITATION_PAGES = 50;
const MAX_REMEMBERED_INVITATION_EMAILS = 10_000;

/**
 * The address each removed membership's accepted invitation was sent to (null:
 * none found), by organization and membership. It never changes once
 * accepted, so the invitations are scanned only when someone new is removed.
 */
const acceptedInvitationEmails = new Map<string, string | null>();

/**
 * The mailboxes of people suspended or removed from the organization (by an
 * admin, or who left): their accounts' current emails, and the address each
 * accepted invitation of theirs was sent to, which stays after an account is
 * deleted. Read as an organization admin. The scan stops after the newest
 * MAX_INVITATION_PAGES pages of invitations.
 */
async function removedMailboxes(
  db: Database,
  organizationId: string,
  actorSubjectId: string,
): Promise<Set<string>> {
  const members = await listOrganizationMembers(db, { organizationId, actorSubjectId });
  const removed = members.filter(
    (member) => member.status === "suspended" || member.status === "revoked",
  );
  const mailboxes = new Set<string>();
  if (removed.length === 0) return mailboxes;
  const authUserIds = removed
    .map((member) => member.subjectId)
    .filter((subject) => subject.startsWith("user:"))
    .map((subject) => subject.slice("user:".length));
  for (const email of await listAuthUserEmails(db, authUserIds)) {
    mailboxes.add(normalizedMailbox(email));
  }
  const key = (membershipId: string) => `${organizationId}:${membershipId}`;
  const unknown = new Set(
    removed.map((member) => member.id).filter((id) => !acceptedInvitationEmails.has(key(id))),
  );
  if (unknown.size > 0)
    await rememberAcceptedInvitationEmails(db, organizationId, actorSubjectId, unknown);
  for (const member of removed) {
    const email = acceptedInvitationEmails.get(key(member.id));
    if (email) mailboxes.add(normalizedMailbox(email));
  }
  return mailboxes;
}

async function rememberAcceptedInvitationEmails(
  db: Database,
  organizationId: string,
  actorSubjectId: string,
  membershipIds: Set<string>,
): Promise<void> {
  const found = new Map<string, string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_INVITATION_PAGES && found.size < membershipIds.size; page += 1) {
    const { invitations, nextCursor } = await listOrganizationInvitations(db, {
      organizationId,
      actorSubjectId,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const invitation of invitations) {
      const membershipId = invitation.acceptedMembershipId;
      if (membershipId && membershipIds.has(membershipId) && !found.has(membershipId)) {
        found.set(membershipId, invitation.targetEmail);
      }
    }
    if (!nextCursor) break;
    cursor = nextCursor;
  }
  if (acceptedInvitationEmails.size + membershipIds.size > MAX_REMEMBERED_INVITATION_EMAILS) {
    acceptedInvitationEmails.clear();
  }
  for (const membershipId of membershipIds) {
    acceptedInvitationEmails.set(
      `${organizationId}:${membershipId}`,
      found.get(membershipId) ?? null,
    );
  }
}

/** The first of these, then of the organization's people, who is an active owner or admin. */
async function firstActiveAdmin(
  db: Database,
  organizationId: string,
  preferred: readonly string[],
): Promise<string | null> {
  for (const candidate of preferred) {
    if (await isActiveOrganizationAdmin(db, candidate, organizationId)) return candidate;
  }
  for (const candidate of await listOrganizationJoinActorCandidates(db, organizationId)) {
    if (preferred.includes(candidate)) continue;
    if (await isActiveOrganizationAdmin(db, candidate, organizationId)) return candidate;
  }
  return null;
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
 * the derived invitation id makes it one membership, and only the accept that
 * commits reports "joined".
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
     * Accept a pending member invitation to the organization for the person,
     * as this join would have made them a member anyway (its initial
     * workspaces still apply). Covers this join's own invitation left over
     * when an earlier accept failed. Other roles stay pending for the person.
     */
    acceptPendingMemberInvitation?: boolean;
    /**
     * Don't add the person when the organization suspended or removed
     * another account of the same mailbox (normalizedMailbox), so a second
     * account doesn't get a removed person back in.
     */
    refuseRemovedMailboxes?: boolean;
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
  // Each accept is its own command: of concurrent accepts of one invitation
  // only one commits, and the others fail on its revision and find the
  // membership below. A retry after an unclear accept ends there too.
  const accept = async (invitation: { id: string; revision: number }) => {
    await acceptOrganizationInvitation(db, {
      organizationId: input.organizationId,
      actorSubjectId: subjectId,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
    return "joined" as const;
  };
  try {
    // An invitation sent to their email before they had an account counts as
    // pending too; inviting them again would revoke it and lose its role.
    if (input.emailVerified) {
      await bindPendingOrganizationInvitationsForVerifiedEmail(db, {
        subjectId,
        email: input.email,
      });
    }
    const pending = (
      await listSelfOrganizationInvitations(db, { subjectId, limit: 100 })
    ).invitations.filter(
      (invitation) =>
        invitation.organizationId === input.organizationId && invitation.status === "pending",
    );
    if (pending.length > 0) {
      const [only] = pending;
      if (input.acceptPendingMemberInvitation && pending.length === 1 && only?.role === "member") {
        return await accept(only);
      }
      return "invitation_pending";
    }
    const preferred = input.preferredActors ? await input.preferredActors() : [];
    if (preferred === null) return "skipped";
    if (input.refuseRemovedMailboxes) {
      const admin = await firstActiveAdmin(db, input.organizationId, [...new Set(preferred)]);
      if (!admin) throw new OrganizationAutoJoinNoAdminError();
      const removed = await removedMailboxes(db, input.organizationId, admin);
      if (removed.has(normalizedMailbox(input.email))) return "not_added_back";
    }
    const targetName = invitationName(input.name);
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
    return await accept(invitation);
  } catch (error) {
    // A concurrent sign-in of the same person may have joined them first.
    if (await hasMembership(db, subjectId, input.organizationId).catch(() => false)) {
      return "already_member";
    }
    throw error;
  }
}
