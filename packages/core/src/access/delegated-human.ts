import {
  type AccessContext,
  type AccessGrant,
  type AccountGrant,
  OrganizationWorkspaceScope,
  Permission,
} from "@opengeni/contracts";
import { sha256Hex } from "@opengeni/contracts/values";
import {
  ORGANIZATION_SUSPENDED_MESSAGE,
  ensureManagedAccessForUser,
  entraSsoApiKeyRefusal,
  externalPersonPersonalWorkspaceId,
  findActiveApiKeyByHash,
  getManagedUserProfilesByIds,
  getWorkspaceGrant,
  managedPersonalWorkspacePermissions,
  resolveOrganizationSuspension,
  subjectHasLiveWorkspaceAuthorityInScope,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { limitedCredentialExemptProofs, withLimitedCredentialMetadata } from "./limited-credential";
import {
  type AccessDeps,
  type AccessGrantAuthorization,
  type DelegatedHumanAuthorization,
  accessResolvedRequests,
  bearerPrefix,
} from "./access-context";
import {
  type OutsideAgentReach,
  frozenReach,
  outsideAgentProofs,
  withOutsideAgentMetadata,
} from "./outside-agent";
import { explicitPermissions, hasLiteralPermission, hasPermission } from "./permission-checks";
import { serviceInitiatorFromHeaders } from "./service-initiator";

const delegatedHumanAuthorizationSchema = z.object({
  organizationId: z.string().uuid(),
  subjectId: z
    .string()
    .max(1024)
    .regex(/^user:[^\s\u0000-\u001f\u007f]+$/),
  permissions: z.array(Permission),
  workspaceScope: OrganizationWorkspaceScope,
});

const delegatedHumanRequests = new WeakMap<Request, DelegatedHumanAuthorization>();

export const delegatedHumanContexts = new WeakMap<AccessContext, DelegatedHumanAuthorization>();

/** Exact-workspace proofs for external users (see stampWorkspacePersonAuthorization). */
export const workspaceExternalPersonProofs = new WeakSet<DelegatedHumanAuthorization>();

/**
 * What a person does from their own chat (see stampDelegatedHumanAuthorization).
 * Its workspace scope says which workspace grants the turn carries; it is not a
 * limit the person chose for a credential (see workspace-limit.ts).
 */
export const inChatPersonProofs = new WeakSet<DelegatedHumanAuthorization>();

const delegatedHumanProfileSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string(),
  emailVerified: z.boolean().optional(),
});

export const verifiedDelegatedHumanAuthorizations = new WeakMap<
  AccessGrantAuthorization,
  {
    proof: DelegatedHumanAuthorization;
    grant: AccessGrant;
    accountGrant: AccountGrant;
  }
>();

/**
 * TRUSTED OAUTH VERIFIED DISPATCH ONLY. Before each stamp the in-process caller
 * must validate the live OAuth grant, revocation, exact native person subject,
 * organization, permission ceilings and workspace scope. This API does not
 * verify OAuth and must NEVER be called with headers, metadata, token claims,
 * a previous request's proof, or other unverified caller input.
 *
 * Stamp the exact raw Request that the actions dispatcher will pass to routes,
 * before any access resolution. Cloning/wrapping a Request does not copy proof.
 * The resolver reloads the real native person's live access on this request
 * (and on fresh reauthorization); no session or cached grant is fabricated or
 * transplanted. This proof never becomes managed-cookie/person-present proof.
 *
 * `personInChat` marks an action the person takes from their own chat, whose
 * changes they confirm one by one. `ownChat` marks one a chat with full access
 * takes for them: its workspace scope isn't a credential's limit.
 */
export function stampDelegatedHumanAuthorization(
  request: Request,
  input: DelegatedHumanAuthorization,
  options: { outsideAgent?: OutsideAgentReach; personInChat?: boolean; ownChat?: boolean } = {},
): void {
  if (delegatedHumanRequests.has(request) || accessResolvedRequests.has(request)) {
    throw new HTTPException(403, { message: "request access authorization already resolved" });
  }
  const parsed = delegatedHumanAuthorizationSchema.safeParse(input);
  if (!parsed.success) {
    throw new HTTPException(403, { message: "invalid delegated human authorization" });
  }
  const verified = parsed.data;
  const workspaceScope: DelegatedHumanAuthorization["workspaceScope"] =
    verified.workspaceScope.kind === "all"
      ? { kind: "all" }
      : { kind: "selected", workspaceIds: [...verified.workspaceScope.workspaceIds] };
  if (workspaceScope.kind === "selected") Object.freeze(workspaceScope.workspaceIds);
  Object.freeze(workspaceScope);
  const proof: DelegatedHumanAuthorization = {
    organizationId: verified.organizationId,
    subjectId: verified.subjectId,
    permissions: [...new Set(verified.permissions)],
    workspaceScope,
  };
  Object.freeze(proof.permissions);
  if (options.outsideAgent) outsideAgentProofs.set(proof, frozenReach(options.outsideAgent));
  if (options.personInChat) {
    inChatPersonProofs.add(proof);
    limitedCredentialExemptProofs.add(proof);
  }
  if (options.ownChat) limitedCredentialExemptProofs.add(proof);
  delegatedHumanRequests.set(request, Object.freeze(proof));
}

/**
 * Verified published-Site dispatch only: the caller has verified the signed
 * gateway, served host and opaque viewer cookie. This is exact-workspace
 * ownership for session routes, not a console login or a generic Site bearer.
 * Native people use the existing delegated-human resolver; external owning
 * users reload their existing membership without provisioning a new identity.
 */
export function stampSiteViewerSessionAuthorization(
  request: Request,
  input: {
    organizationId: string;
    workspaceId: string;
    subjectId: string;
    permissions: Permission[];
  },
): void {
  stampWorkspacePersonAuthorization(request, input);
}

/**
 * TRUSTED VERIFIED DISPATCH ONLY: act as one person in exactly one workspace.
 * The caller has already verified who the person is (a published Site's signed
 * viewer, or the person who sent a chat turn, frozen when it was accepted) and
 * caps the permissions. Native people use the delegated-human resolver limited
 * to that workspace. External users (people of a product that embeds Opengeni)
 * reload their live access to that one workspace, intersected with these
 * permissions, and get no organization-level authority; no identity is
 * provisioned. Never call it with headers, token claims or other unverified input.
 */
export function stampWorkspacePersonAuthorization(
  request: Request,
  input: {
    organizationId: string;
    workspaceId: string;
    subjectId: string;
    permissions: Permission[];
  },
  options: { outsideAgent?: OutsideAgentReach } = {},
): void {
  if (input.subjectId.startsWith("user:")) {
    stampDelegatedHumanAuthorization(
      request,
      {
        ...input,
        workspaceScope: { kind: "selected", workspaceIds: [input.workspaceId] },
      },
      options,
    );
    // One workspace because of where the person is, not a credential's limit.
    limitedCredentialExemptProofs.add(delegatedHumanRequests.get(request)!);
    return;
  }
  if (delegatedHumanRequests.has(request) || accessResolvedRequests.has(request))
    throw new HTTPException(403, { message: "request access authorization already resolved" });
  const parsed = delegatedHumanAuthorizationSchema
    .extend({
      subjectId: z
        .string()
        .max(1024)
        .regex(/^external_user:[^\s\u0000-\u001f\u007f]+$/),
    })
    .parse({ ...input, workspaceScope: { kind: "selected", workspaceIds: [input.workspaceId] } });
  if (parsed.workspaceScope.kind !== "selected") throw new Error("App workspace scope required");
  Object.freeze(parsed.permissions);
  Object.freeze(parsed.workspaceScope.workspaceIds);
  Object.freeze(parsed.workspaceScope);
  const proof = Object.freeze(parsed);
  if (options.outsideAgent) outsideAgentProofs.set(proof, frozenReach(options.outsideAgent));
  workspaceExternalPersonProofs.add(proof);
  delegatedHumanRequests.set(request, proof);
}

/** Token prefix of personal API keys, which act as the person who made them. */
export const PERSONAL_API_KEY_TOKEN_PREFIX = "ogp_";

/**
 * A personal API key acts as its owner. Call once per incoming request, after
 * any middleware that may rebuild the Request and before access resolution:
 * an active personal key stamps this exact raw Request with its owner and
 * access setting, so the request resolves through the same live-access path as
 * a person's signed-in agent (their current membership, role and workspaces,
 * capped by the key) and routes treat it as that person. Anything else is left
 * to the ordinary resolver, which refuses an unknown or revoked key.
 */
export async function stampPersonalApiKeyRequest(
  request: Request,
  deps: Pick<AccessDeps, "db">,
): Promise<boolean> {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith(`${bearerPrefix}${PERSONAL_API_KEY_TOKEN_PREFIX}`)) return false;
  if (
    request.headers.has("x-opengeni-external-actor") ||
    serviceInitiatorFromHeaders(request.headers)
  ) {
    throw new HTTPException(403, {
      message: "A personal API key acts only as the person who created it.",
    });
  }
  const apiKey = await findActiveApiKeyByHash(
    deps.db,
    await sha256Hex(authorization.slice(bearerPrefix.length)),
  );
  if (!apiKey || apiKey.credentialKind !== "personal" || !apiKey.ownerSubjectId) return false;
  // Entra SSO: Microsoft refused the owner at the daily check, or Require SSO
  // covers them and they haven't signed in through it. Their next Microsoft
  // sign-in through the organization restores the key.
  if (apiKey.ownerSubjectId.startsWith("user:")) {
    const refusal = await entraSsoApiKeyRefusal(
      deps.db,
      apiKey.ownerSubjectId.slice("user:".length),
    );
    if (refusal) {
      throw new HTTPException(403, {
        message:
          refusal === "paused"
            ? "This API key is paused because Microsoft no longer confirms its owner. Sign in to Opengeni with Microsoft to restore it."
            : "Your organization requires single sign-on. Sign in to Opengeni with Microsoft to use this API key.",
      });
    }
  }
  // A suspended organization's API keys stop working (its people can still
  // sign in and buy credit).
  await assertOrganizationNotSuspended(deps.db, {
    accountId: apiKey.accountId,
    subjectId: apiKey.ownerSubjectId,
  });
  stampDelegatedHumanAuthorization(request, {
    organizationId: apiKey.accountId,
    subjectId: apiKey.ownerSubjectId,
    permissions: (apiKey.ownerPermissions ?? []).flatMap((permission) => {
      const parsed = Permission.safeParse(permission);
      return parsed.success ? [parsed.data] : [];
    }),
    workspaceScope: apiKey.workspaceScope ?? { kind: "all" },
  });
  return true;
}

/**
 * Refuse a cost path (an API key, a Sites publish, an invitation, an upload)
 * for a suspended organization (resolveOrganizationSuspension) with 403 and a
 * person-facing reason. `subjectId` is the acting person, whose own suspended
 * organizations suspend the ones they run. A failed read admits: suspension is
 * derived from a review decision and must never block a person by accident.
 */
export async function assertOrganizationNotSuspended(
  db: Pick<AccessDeps, "db">["db"],
  input: { accountId: string; subjectId?: string | null },
): Promise<void> {
  let suspended = false;
  try {
    suspended = await resolveOrganizationSuspension(db, input);
  } catch {
    return;
  }
  if (suspended) {
    throw new HTTPException(403, { message: ORGANIZATION_SUSPENDED_MESSAGE });
  }
}

/** Immutable verified dispatch bounds for this exact raw Request, not a grant. */
export function verifiedDelegatedHumanAuthorizationForRequest(
  request: Request,
): DelegatedHumanAuthorization | null {
  return delegatedHumanRequests.get(request) ?? null;
}

/** Exact resolved owning-person authorization; clones and service claims fail.
 * Supplying the raw Request additionally binds proof to that exact dispatch,
 * not another request with the same native person and authorization bounds. */
export function isVerifiedDelegatedHumanAuthorization(
  authorization: AccessGrantAuthorization,
  request?: Request,
): boolean {
  const verified = verifiedDelegatedHumanAuthorizations.get(authorization);
  return Boolean(
    verified &&
    (request === undefined || verified.proof === delegatedHumanRequests.get(request)) &&
    authorization.contextIntegrity &&
    !authorization.canonicalManagedHumanSession &&
    !authorization.canonicalLocalHumanSession &&
    authorization.grant === verified.grant &&
    authorization.accountGrant === verified.accountGrant &&
    authorization.authenticatedSubjectId === verified.proof.subjectId &&
    verified.grant.subjectId === verified.proof.subjectId &&
    verified.grant.accountId === verified.proof.organizationId &&
    delegatedHumanWorkspaceAllowed(verified.proof, verified.grant.workspaceId),
  );
}

export function delegatedHumanWorkspaceAllowed(
  proof: DelegatedHumanAuthorization,
  workspaceId: string,
): boolean {
  return (
    proof.workspaceScope.kind === "all" || proof.workspaceScope.workspaceIds.includes(workspaceId)
  );
}

/**
 * The access setting of an agent acting as a person (a connected agent or a
 * personal API key): its literal permissions and workspaces, the ceiling of
 * everything it does. Null when the person acts themselves.
 */
export function delegatedHumanAccessSetting(
  context: AccessContext,
): DelegatedHumanAuthorization | null {
  return delegatedHumanContexts.get(context) ?? null;
}

/**
 * TRUSTED VERIFIED CALLER ONLY, on the same terms as
 * {@link stampDelegatedHumanAuthorization}: the person's own live grants, their
 * Personal workspace's among them, as a request stamped with this proof would
 * get them. Nobody but a native person has any here.
 */
export async function verifiedPersonWorkspaceGrants(
  deps: AccessDeps,
  input: DelegatedHumanAuthorization,
): Promise<readonly AccessGrant[]> {
  const proof = delegatedHumanAuthorizationSchema.safeParse(input);
  if (!proof.success || deps.settings.productAccessMode === "local") return [];
  const verified = Object.freeze(proof.data);
  // Its scope says which grants a chat's turn carries, not a credential's limit.
  limitedCredentialExemptProofs.add(verified);
  return (await resolveDelegatedHumanAccessContext(deps, verified)).workspaceGrants;
}

export async function resolveDelegatedHumanAccessContext(
  deps: AccessDeps,
  proof: DelegatedHumanAuthorization,
): Promise<AccessContext> {
  if (deps.settings.productAccessMode === "local") {
    throw new HTTPException(403, {
      message: "delegated humans require native organization access",
    });
  }
  if (workspaceExternalPersonProofs.has(proof)) {
    const workspaceId =
      proof.workspaceScope.kind === "selected" && proof.workspaceScope.workspaceIds.length === 1
        ? proof.workspaceScope.workspaceIds[0]
        : null;
    if (!workspaceId)
      throw new HTTPException(403, { message: "this person's workspace is unavailable" });
    const grant = await withWorkspaceSubjectRls(
      deps.db,
      workspaceId,
      proof.subjectId,
      async (tx) => {
        if (
          !(await subjectHasLiveWorkspaceAuthorityInScope(tx, {
            accountId: proof.organizationId,
            workspaceId,
            subjectId: proof.subjectId,
          }))
        )
          return null;
        const membership = await getWorkspaceGrant(tx, proof.subjectId, workspaceId, {
          principalKind: "human_session",
        });
        if (membership) return membership;
        // Otherwise only the person's own workspace, as their active
        // organization membership names it: the same access their own
        // requests get there.
        if (
          (await externalPersonPersonalWorkspaceId(tx, {
            accountId: proof.organizationId,
            subjectId: proof.subjectId,
          })) !== workspaceId
        )
          return null;
        const own: AccessGrant = {
          accountId: proof.organizationId,
          workspaceId,
          subjectId: proof.subjectId,
          principalKind: "human_session",
          permissions: [...managedPersonalWorkspacePermissions],
        };
        return own;
      },
    );
    if (!grant || grant.accountId !== proof.organizationId)
      throw new HTTPException(403, { message: "this person can no longer use this workspace" });
    const bounded = Object.freeze({
      ...withOutsideAgentMetadata(grant, proof),
      permissionMode: "explicit" as const,
      permissions: Object.freeze(
        explicitPermissions(
          Permission.options.filter(
            (permission) =>
              hasPermission(grant.permissions, permission) &&
              hasPermission(proof.permissions, permission, "explicit"),
          ),
        ),
      ) as Permission[],
    });
    const accountGrant = Object.freeze({
      accountId: proof.organizationId,
      subjectId: proof.subjectId,
      permissions: Object.freeze([] as Permission[]) as Permission[],
    });
    const context: AccessContext = Object.freeze({
      mode: "managed",
      subjectId: proof.subjectId,
      accountGrants: Object.freeze([accountGrant]) as AccountGrant[],
      workspaceGrants: Object.freeze([bounded]) as AccessGrant[],
      defaultAccountId: proof.organizationId,
      defaultWorkspaceId: workspaceId,
    });
    delegatedHumanContexts.set(context, proof);
    return context;
  }
  const userId = proof.subjectId.slice("user:".length);
  const profiles = await getManagedUserProfilesByIds(deps.db, [userId]);
  const parsedProfile = delegatedHumanProfileSchema.safeParse(
    profiles.length === 1 && profiles[0]?.id === userId ? profiles[0] : null,
  );
  if (!parsedProfile.success)
    throw new HTTPException(403, { message: "delegated native person is unavailable" });
  const profile = parsedProfile.data;
  const live = await ensureManagedAccessForUser(deps.db, {
    userId: profile.id,
    email: profile.email,
    name: profile.name ?? "",
    provisionFallbackOrganization: false,
    bindPendingInvitations: false,
  });
  const accounts = live.accountGrants.filter((grant) => grant.accountId === proof.organizationId);
  if (
    live.mode !== "managed" ||
    live.subjectId !== proof.subjectId ||
    accounts.length !== 1 ||
    live.accountGrants.some((grant) => grant.subjectId !== proof.subjectId) ||
    live.workspaceGrants.some(
      (grant) =>
        grant.subjectId !== proof.subjectId ||
        grant.principalKind !== "human_session" ||
        grant.metadata?.delegated === true ||
        grant.serviceInitiator ||
        grant.serviceInitiatorContext,
    )
  ) {
    throw new HTTPException(403, { message: "delegated native person authority is unavailable" });
  }
  const verifiedPermissions = [...proof.permissions];
  // The person's own role expands as usual; the connection's access setting is
  // literal, and so is the result: workspace:admin in a Custom setting is never
  // a wildcard for the permissions the person left out.
  const intersectWorkspacePermissions = (permissions: Permission[]) =>
    explicitPermissions(
      Permission.options.filter(
        (permission) =>
          hasPermission(permissions, permission) &&
          hasPermission(verifiedPermissions, permission, "explicit"),
      ),
    );
  const accountGrant: AccountGrant = {
    ...accounts[0]!,
    // Organization/billing authority must be literal on BOTH sides, and so is
    // the result: a workspace:admin entry here never reads as account:admin or
    // billing to a later permission check.
    permissions: explicitPermissions(
      Permission.options.filter(
        (permission) =>
          hasLiteralPermission(accounts[0]!.permissions, permission) &&
          hasLiteralPermission(verifiedPermissions, permission),
      ),
    ),
  };
  const workspaceGrants = live.workspaceGrants
    .filter(
      (grant) =>
        grant.accountId === proof.organizationId &&
        delegatedHumanWorkspaceAllowed(proof, grant.workspaceId),
    )
    .map((grant) => ({
      ...withLimitedCredentialMetadata(withOutsideAgentMetadata(grant, proof), proof),
      permissions: intersectWorkspacePermissions(grant.permissions),
      permissionMode: "explicit" as const,
    }));
  // Proof-bearing authority cannot be changed in place and then reused as if
  // the resolver had authenticated a different subject, scope or ceiling.
  for (const grant of [accountGrant, ...workspaceGrants]) {
    Object.freeze(grant.permissions);
    Object.freeze(grant);
  }
  const context: AccessContext = {
    mode: "managed",
    subjectId: proof.subjectId,
    ...(live.subjectLabel ? { subjectLabel: live.subjectLabel } : {}),
    accountGrants: [accountGrant],
    workspaceGrants,
    defaultAccountId: proof.organizationId,
    defaultWorkspaceId:
      workspaceGrants.find((grant) => grant.workspaceId === live.defaultWorkspaceId)?.workspaceId ??
      workspaceGrants[0]?.workspaceId ??
      null,
  };
  Object.freeze(context.accountGrants);
  Object.freeze(context.workspaceGrants);
  Object.freeze(context);
  delegatedHumanContexts.set(context, proof);
  return context;
}
