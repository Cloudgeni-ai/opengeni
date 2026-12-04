import { createHash } from "node:crypto";
import {
  acceptOrganizationInvitation,
  createOrganizationInvitation,
  findEntraSsoPolicyForEmail,
  findMicrosoftIdentity,
  getEntraSsoConnection,
  getEntraSsoUserTenant,
  findAuthUserEmail,
  listEntraSsoJoinActorCandidates,
  listSelfOrganizationInvitations,
  listSelfOrganizationMemberships,
  recordEntraSsoJoinActor,
  recordEntraSsoSignIn,
  type Database,
  type EntraSsoPolicy,
} from "@opengeni/db";
import { APIError } from "better-auth/api";
import type { ManagedAuthProviderId } from "./managed-auth-attempt-context";

/**
 * Entra ID single sign-on at sign-in (docs/entra-sso.md). Every Better Auth
 * session is created through the session hook, so this is the one place each
 * sign-in method (password, passkey, Google, GitHub, Apple, Microsoft, and
 * the Console and app handoffs) is checked.
 */

export const ENTRA_SSO_REQUIRED_CODE = "SSO_REQUIRED" as const;

export class EntraSsoRequiredError extends APIError {
  constructor() {
    super("FORBIDDEN", {
      code: ENTRA_SSO_REQUIRED_CODE,
      message: "sso required",
    });
  }
}

const userEmail = findAuthUserEmail;

/** Whether the person is still an active owner of the organization. */
async function hasActiveRole(
  db: Database,
  subjectId: string,
  accountId: string,
  roles: readonly string[],
) {
  const memberships = await listSelfOrganizationMemberships(db, subjectId);
  return memberships.some(
    (membership) =>
      membership.organizationId === accountId &&
      roles.includes(membership.role) &&
      membership.status === "active",
  );
}

async function isActiveOwner(db: Database, subjectId: string, accountId: string) {
  return await hasActiveRole(db, subjectId, accountId, ["owner"]);
}

/** Whether the person can still add members to the organization. */
export async function isActiveOrganizationAdmin(
  db: Database,
  subjectId: string,
  accountId: string,
): Promise<boolean> {
  return await hasActiveRole(db, subjectId, accountId, ["owner", "admin"]);
}

/**
 * Refuses a sign-in that the person's organization does not allow, and
 * returns the Microsoft tenant to record on the session.
 *
 * - Require SSO: a person whose email domain is covered signs in only with
 *   Microsoft from the organization's tenant; the emergency owner may also
 *   use a password or passkey while they are still an active owner.
 * - Paused by the daily check: only a fresh Microsoft sign-in in the same
 *   tenant, which re-checks them with Microsoft, restores access. Console
 *   and app handoffs carry the original provider but are not fresh. The
 *   emergency owner's password or passkey sign-in still works, so they can
 *   get back in when the tenant cut everyone off.
 */
export async function admitEntraSsoSession(
  db: Database,
  input: {
    authUserId: string;
    providerId: ManagedAuthProviderId;
    /** The Microsoft OAuth callback itself, right after Microsoft signed the person in. */
    freshMicrosoftSignIn: boolean;
  },
): Promise<{ microsoftTenantId: string | null }> {
  const identity =
    input.providerId === "microsoft" ? await findMicrosoftIdentity(db, input.authUserId) : null;
  const subjectId = `user:${input.authUserId}`;
  const policy = await findEntraSsoPolicyForEmail(db, await userEmail(db, input.authUserId));
  const emergencyOwner =
    policy?.requireSso === true &&
    policy.emergencyOwnerSubjectId === subjectId &&
    (input.providerId === "credential" || input.providerId === "passkey") &&
    (await isActiveOwner(db, subjectId, policy.accountId));
  if (policy?.requireSso && identity?.tenantId !== policy.tenantId && !emergencyOwner) {
    throw new EntraSsoRequiredError();
  }
  const sso = await getEntraSsoUserTenant(db, input.authUserId);
  if (sso?.paused && !emergencyOwner) {
    const restores =
      input.freshMicrosoftSignIn && identity !== null && identity.tenantId === sso.tenantId;
    if (!restores) throw new EntraSsoRequiredError();
  }
  return { microsoftTenantId: identity?.tenantId ?? null };
}

/**
 * Before a Microsoft identity is linked to a person: under Require SSO only
 * the organization's tenant may be linked, so a refused sign-in leaves no
 * link behind (one Microsoft identity per person).
 */
export async function admitMicrosoftLink(
  db: Database,
  input: { authUserId: string; microsoftAccountId: string },
): Promise<void> {
  const tenantId = input.microsoftAccountId.split(":")[0]?.toLowerCase();
  const policy: EntraSsoPolicy | null = await findEntraSsoPolicyForEmail(
    db,
    await userEmail(db, input.authUserId),
  );
  if (policy?.requireSso && tenantId !== policy.tenantId) throw new EntraSsoRequiredError();
}

/** A stable UUID per organization and person, so a retried join replays. */
function derivedOperationId(label: string, value: string): string {
  const hex = createHash("sha256").update(`${label}:${value}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * After a fresh Microsoft sign-in (the OAuth callback, never a handoff): when
 * the organization turned SSO on for this tenant and email domain, start the
 * person's daily check (clearing a pause) and make them a member of the
 * organization if they are not one and have no pending invitation (which
 * keeps the role an admin chose). A person an admin suspended or removed is
 * not added back. Joining is best effort: the sign-in already succeeded.
 */
export async function completeEntraSsoSignIn(
  db: Database,
  input: { authUserId: string; name: string | null },
  warn: (message: string, attributes: Record<string, string>) => void = () => undefined,
): Promise<void> {
  const identity = await findMicrosoftIdentity(db, input.authUserId);
  if (!identity) return;
  const email = await userEmail(db, input.authUserId);
  const policy = await findEntraSsoPolicyForEmail(db, email);
  if (!email || !policy || policy.tenantId !== identity.tenantId) return;
  await recordEntraSsoSignIn(db, {
    authUserId: input.authUserId,
    accountId: policy.accountId,
    tenantId: identity.tenantId,
    objectId: identity.objectId,
  });
  const subjectId = `user:${input.authUserId}`;
  try {
    const memberships = await listSelfOrganizationMemberships(db, subjectId);
    if (memberships.some((membership) => membership.organizationId === policy.accountId)) return;
    const pending = await listSelfOrganizationInvitations(db, { subjectId, limit: 100 });
    if (
      pending.invitations.some(
        (invitation) =>
          invitation.organizationId === policy.accountId && invitation.status === "pending",
      )
    ) {
      return;
    }
    const connection = await getEntraSsoConnection(db, policy.accountId);
    if (!connection) return;
    // The same command per organization, person and day, so a retry replays.
    const day = Math.floor(Date.now() / 86_400_000);
    const expiresAt = new Date((day + 2) * 86_400_000).toISOString();
    // The admin who connected Entra adds the people it vouches for; if they
    // have left, the last admin who changed or viewed the SSO settings, or
    // the emergency owner, does.
    const recorded = [
      ...new Set(
        [
          connection.connectedBySubjectId,
          connection.updatedBySubjectId,
          connection.emergencyOwnerSubjectId,
        ].filter((actor): actor is string => Boolean(actor)),
      ),
    ];
    const invite = (actorSubjectId: string) =>
      createOrganizationInvitation(db, {
        organizationId: policy.accountId,
        actorSubjectId,
        operationId: derivedOperationId(
          "opengeni:entra-sso:join",
          `${policy.accountId}:${input.authUserId}:${day}:${actorSubjectId}`,
        ),
        targetSubjectId: subjectId,
        targetEmail: email,
        ...(input.name ? { targetName: input.name.slice(0, 200) } : {}),
        role: "member",
        expiresAt,
      });
    let invitation;
    let lastError: unknown;
    for (const actorSubjectId of recorded) {
      try {
        invitation = await invite(actorSubjectId);
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!invitation) {
      // None of them is an admin any more: any current owner or admin does,
      // and is recorded so later sign-ins go straight to them.
      for (const candidate of await listEntraSsoJoinActorCandidates(db, policy.accountId)) {
        if (recorded.includes(candidate)) continue;
        if (!(await isActiveOrganizationAdmin(db, candidate, policy.accountId))) continue;
        invitation = await invite(candidate);
        await recordEntraSsoJoinActor(db, policy.accountId, candidate);
        break;
      }
    }
    if (!invitation) throw lastError ?? new Error("no organization admin can add people");
    if (invitation.status !== "pending") return;
    await acceptOrganizationInvitation(db, {
      organizationId: policy.accountId,
      actorSubjectId: subjectId,
      operationId: derivedOperationId("opengeni:entra-sso:accept", invitation.id),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
  } catch (error) {
    warn("Entra SSO could not add a person to their organization", {
      organizationId: policy.accountId,
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
  }
}
