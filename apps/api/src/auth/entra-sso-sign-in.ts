import { createHash } from "node:crypto";
import {
  acceptOrganizationInvitation,
  createOrganizationInvitation,
  findEntraSsoPolicyForEmail,
  findMicrosoftIdentity,
  getEntraSsoConnection,
  isEntraSsoAccessPaused,
  findAuthUserEmail,
  listSelfOrganizationMemberships,
  recordEntraSsoSignIn,
  type Database,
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

/**
 * Refuses a sign-in that the person's organization does not allow, and
 * returns the Microsoft tenant to record on the session.
 *
 * - Require SSO: a person whose email domain is covered signs in only with
 *   Microsoft from the organization's tenant; the emergency owner may also
 *   use a password or passkey.
 * - Paused by the daily check: only a Microsoft sign-in, which re-checks
 *   them with Microsoft, restores access.
 */
export async function admitEntraSsoSession(
  db: Database,
  input: { authUserId: string; providerId: ManagedAuthProviderId },
): Promise<{ microsoftTenantId: string | null }> {
  const identity =
    input.providerId === "microsoft" ? await findMicrosoftIdentity(db, input.authUserId) : null;
  const subjectId = `user:${input.authUserId}`;
  const policy = await findEntraSsoPolicyForEmail(db, await userEmail(db, input.authUserId));
  const emergencyOwner =
    policy?.emergencyOwnerSubjectId === subjectId &&
    (input.providerId === "credential" || input.providerId === "passkey");
  if (policy?.requireSso && identity?.tenantId !== policy.tenantId && !emergencyOwner) {
    throw new EntraSsoRequiredError();
  }
  if (!identity && !emergencyOwner && (await isEntraSsoAccessPaused(db, input.authUserId))) {
    throw new EntraSsoRequiredError();
  }
  return { microsoftTenantId: identity?.tenantId ?? null };
}

/** A stable UUID per organization and person, so a retried join replays. */
function derivedOperationId(label: string, value: string): string {
  const hex = createHash("sha256").update(`${label}:${value}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * After a Microsoft sign-in: when the organization turned SSO on for this
 * tenant and email domain, start the person's daily check (clearing a pause)
 * and make them a member of the organization if they are not one. A person
 * an admin suspended or removed is not added back. Joining is best effort:
 * the sign-in itself already succeeded.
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
    const connection = await getEntraSsoConnection(db, policy.accountId);
    if (!connection) return;
    const operationId = derivedOperationId(
      "opengeni:entra-sso:join",
      `${policy.accountId}:${input.authUserId}`,
    );
    const invitation = await createOrganizationInvitation(db, {
      organizationId: policy.accountId,
      // The admin who connected Entra adds the people it vouches for.
      actorSubjectId: connection.connectedBySubjectId,
      operationId,
      targetSubjectId: subjectId,
      targetEmail: email,
      ...(input.name ? { targetName: input.name.slice(0, 200) } : {}),
      role: "member",
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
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
