import {
  findEntraSsoPolicyForEmail,
  findMicrosoftIdentity,
  getEntraSsoConnection,
  getEntraSsoUserTenant,
  findAuthUserEmail,
  findAuthUserSignInProfile,
  recordEntraSsoJoinActor,
  recordEntraSsoSignIn,
  type Database,
  type EntraSsoPolicy,
} from "@opengeni/db";
import { APIError } from "better-auth/api";
import type { ManagedAuthProviderId } from "./managed-auth-attempt-context";
import {
  isActiveOrganizationAdmin,
  isActiveOrganizationOwner,
  joinOrganizationAsMember,
} from "./organization-auto-join";

export { isActiveOrganizationAdmin };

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
    (await isActiveOrganizationOwner(db, subjectId, policy.accountId));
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
  onJoined: (organizationId: string) => void = () => undefined,
): Promise<void> {
  const identity = await findMicrosoftIdentity(db, input.authUserId);
  if (!identity) return;
  const profile = await findAuthUserSignInProfile(db, input.authUserId);
  const email = profile?.email ?? null;
  const policy = await findEntraSsoPolicyForEmail(db, email);
  if (!profile || !email || !policy || policy.tenantId !== identity.tenantId) return;
  await recordEntraSsoSignIn(db, {
    authUserId: input.authUserId,
    accountId: policy.accountId,
    tenantId: identity.tenantId,
    objectId: identity.objectId,
  });
  try {
    const outcome = await joinOrganizationAsMember(db, {
      organizationId: policy.accountId,
      authUserId: input.authUserId,
      email,
      emailVerified: profile.emailVerified,
      name: input.name,
      operationLabel: "opengeni:entra-sso",
      // The admin who connected Entra adds the people it vouches for; if they
      // have left, the last admin who changed or viewed the SSO settings, or
      // the emergency owner, does. Otherwise any current owner or admin does,
      // and is recorded so later sign-ins go straight to them.
      preferredActors: async () => {
        const connection = await getEntraSsoConnection(db, policy.accountId);
        if (!connection) return null;
        return [
          connection.connectedBySubjectId,
          connection.updatedBySubjectId,
          connection.emergencyOwnerSubjectId,
        ].filter((actor): actor is string => Boolean(actor));
      },
      onActorFound: (actor) => recordEntraSsoJoinActor(db, policy.accountId, actor),
    });
    if (outcome === "joined") onJoined(policy.accountId);
  } catch (error) {
    warn("Entra SSO could not add a person to their organization", {
      organizationId: policy.accountId,
      error: error instanceof Error ? error.message.slice(0, 200) : "unknown",
    });
  }
}
