import {
  type AccessContext,
  type AccessGrant,
  DEVELOPER_SETUP_API_KEY_PRESET,
  type OrganizationApiKeyAccess,
  type OrganizationWorkspaceScope,
  Permission,
  organizationAccessPresetPermissions,
} from "@opengeni/contracts";
import {
  ExternalActorSelection,
  type ExternalIdentity,
  splitExternalIdentityProfile,
} from "@opengeni/contracts/external-identities";
import { sha256Hex } from "@opengeni/contracts/values";
import {
  ensureExternalIdentity,
  externalIdentityReadGranted,
  findActiveApiKeyByHash,
  lockExternalWorkspaceMembershipLifecycle,
  lockExternalWorkspaceMembershipLifecycleShared,
  nestedPostgresSqlState,
  readExternalIdentity,
  readExternalWorkspaceRevocationWatermark,
  rememberEndUserLabel,
  resolveExternalIdentityLink,
  withAccountRls,
} from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  type AccessDeps,
  accountScopedApiKeyAccountPermissions,
  accountScopedApiKeyContexts,
  accountScopedApiKeyWorkspaceExcludedPermissions,
  bearerToken,
  developerSetupApiKeyContexts,
  externalActorContexts,
} from "./access-context";
import { assertOrganizationNotSuspended } from "./delegated-human";
import {
  ceilingCovers,
  explicitPermissions,
  hasPermission,
  requirePermissionsWithinCeiling,
} from "./permission-checks";
import { serviceInitiatorFromHeaders } from "./service-initiator";

/** Canonical authentication provenance, including the backing key of asUser. */
export function requireApiKeyManagementContext(context: AccessContext): void {
  if (developerSetupApiKeyContexts.has(context)) {
    throw new HTTPException(403, { message: "Developer setup keys cannot manage API keys" });
  }
}

/** Membership is not an escape hatch for minting durable credentials. */
export function requireApiKeyDelegationContext(
  context: AccessContext,
  permissions: Permission[],
): void {
  const authority = accountScopedApiKeyWorkspaceAuthority(context);
  const external = externalActorContexts.get(context);
  const ceiling = authority ?? external;
  if (ceiling?.permissionMode === "explicit") {
    requirePermissionsWithinCeiling(ceiling.permissions, permissions);
  }
  if (
    ceiling?.permissionMode === "explicit" &&
    permissions.includes("workspace:admin") &&
    organizationAccessPresetPermissions("full").some(
      (permission) =>
        !accountScopedApiKeyWorkspaceExcludedPermissions.has(permission) &&
        !ceilingCovers(ceiling.permissions, permission),
    )
  ) {
    throw new HTTPException(403, {
      message: "cannot delegate a legacy workspace-admin wildcard from a custom policy",
    });
  }
  if (
    (hasPermission(permissions, "api_keys:manage") ||
      hasPermission(permissions, "members:manage")) &&
    developerSetupApiKeyContexts.has(context)
  ) {
    throw new HTTPException(403, {
      message: "Setup credentials cannot delegate API key management",
    });
  }
}

export const apiKeyServiceContexts = new WeakMap<
  AccessContext,
  Pick<AccessGrant, "serviceInitiator" | "serviceInitiatorContext">
>();

export type AccountScopedApiKeyWorkspaceAuthority = Readonly<{
  accountId: string;
  permissions: Permission[];
  workspaceScope: OrganizationWorkspaceScope;
  permissionMode: "legacy" | "explicit";
}>;

export function organizationWorkspaceInScope(
  scope: OrganizationWorkspaceScope,
  workspaceId: string,
): boolean {
  return scope.kind === "all" || scope.workspaceIds.includes(workspaceId.toLowerCase());
}

/**
 * Return account-scoped API-key workspace authority only for the exact
 * AccessContext object stamped by successful API-key authentication. Subject
 * shape alone is deliberately insufficient.
 */
export function accountScopedApiKeyWorkspaceAuthority(
  context: AccessContext,
): AccountScopedApiKeyWorkspaceAuthority | null {
  const authority = accountScopedApiKeyContexts.get(context);
  if (!authority) return null;
  const matchingAccountGrants = context.accountGrants.filter(
    (grant) => grant.accountId === authority.accountId && grant.subjectId === context.subjectId,
  );
  if (
    !context.subjectId.startsWith("api_key:") ||
    matchingAccountGrants.length !== 1 ||
    context.defaultAccountId !== authority.accountId ||
    context.defaultWorkspaceId !== null
  ) {
    return null;
  }
  return {
    accountId: authority.accountId,
    permissions:
      authority.permissionMode === "explicit"
        ? explicitPermissions([...authority.permissions])
        : [...authority.permissions],
    workspaceScope: authority.workspaceScope,
    permissionMode: authority.permissionMode,
  };
}

/** Classify stored scopes without changing the legacy full/read permission sets. */
export function organizationApiKeyAccess(permissions: Permission[]): OrganizationApiKeyAccess {
  if (
    permissions.length === DEVELOPER_SETUP_API_KEY_PRESET.permissions.length &&
    DEVELOPER_SETUP_API_KEY_PRESET.permissions.every((permission) =>
      permissions.includes(permission),
    )
  )
    return "developer_setup";
  return permissions.includes("workspace:admin") ? "full" : "read";
}

export async function apiKeyAccessContext(
  c: Context,
  deps: AccessDeps,
  mode: "configured" | "managed",
): Promise<AccessContext | null> {
  const bearer = bearerToken(c);
  if (!bearer) {
    return null;
  }
  const apiKey = await findActiveApiKeyByHash(deps.db, await sha256Hex(bearer));
  if (!apiKey) {
    return null;
  }
  // Verified at request entry (stampPersonalApiKeyRequest) and resolved as
  // its owner; reaching here means that step did not run. Never fall back to
  // a key-shaped principal.
  if (apiKey.credentialKind === "personal") {
    throw new HTTPException(401, { message: "personal API key could not be verified" });
  }
  // A suspended organization's API keys stop working.
  await assertOrganizationNotSuspended(deps.db, { accountId: apiKey.accountId });
  const externalHeader = c.req.header("x-opengeni-external-actor");
  const service = serviceInitiatorFromHeaders(c.req.raw.headers);
  if (
    service &&
    apiKey.credentialKind !== "organization" &&
    apiKey.credentialKind !== "workspace"
  ) {
    throw new HTTPException(422, {
      message: "service initiator headers require an organization or workspace API key",
    });
  }
  if (externalHeader !== undefined) {
    if (apiKey.workspaceId !== null || apiKey.credentialKind !== "organization") {
      throw new HTTPException(403, { message: "external actors require an organization key" });
    }
    let selection: ExternalActorSelection;
    try {
      if (externalHeader.length > 16384) throw new Error("oversize");
      selection = ExternalActorSelection.parse(JSON.parse(decodeURIComponent(externalHeader)));
    } catch {
      throw new HTTPException(400, { message: "invalid external actor selection" });
    }
    // Display details (name, email) are never part of the identity.
    const { identity: actorIdentity, profile: actorProfile } = splitExternalIdentityProfile(
      selection.identity,
    );
    const statedPermissions =
      selection.mode === "external" && selection.membership
        ? [...new Set(selection.membership.permissions)].sort()
        : null;
    // Plain external requests may admit the user (first use or a stated
    // membership), so they order themselves against every removal.
    const admits = selection.mode === "external" && !service;
    let identity: ExternalIdentity;
    let revocationWatermark: string | null = null;
    try {
      // A known user reads its identity under the membership fence held
      // shared: ordered against every lifecycle writer and revoke (they hold
      // it exclusively), but not against the organization's other requests,
      // which would otherwise authenticate one at a time. Migration 1343
      // activates the read; retain the prior grant-state fallback for rolling
      // compatibility and first-use provisioning.
      const known = await withAccountRls(deps.db, apiKey.accountId, async (tx) => {
        if (!(await externalIdentityReadGranted(tx))) return null;
        await lockExternalWorkspaceMembershipLifecycleShared(tx, apiKey.accountId);
        const existing = await readExternalIdentity(tx, {
          accountId: apiKey.accountId,
          ...actorIdentity,
        });
        if (!existing) return null;
        // Under the same fence as every revoke: a revoke stamped above this
        // watermark happened after this request authenticated.
        return {
          identity: existing,
          revocationWatermark: admits ? await readExternalWorkspaceRevocationWatermark(tx) : null,
        };
      });
      ({ identity, revocationWatermark } =
        known ??
        (await withAccountRls(deps.db, apiKey.accountId, async (tx) => {
          // First use provisions the identity. Provisioning locks the live
          // membership after its identity lock. Claim the lifecycle prefix
          // first so a membership-fenced session writer can recheck that
          // identity without a lock inversion.
          await lockExternalWorkspaceMembershipLifecycle(tx, apiKey.accountId);
          const ensured = await ensureExternalIdentity(tx, {
            accountId: apiKey.accountId,
            ...actorIdentity,
          });
          return {
            identity: ensured,
            revocationWatermark: admits ? await readExternalWorkspaceRevocationWatermark(tx) : null,
          };
        })));
    } catch (error) {
      if (nestedPostgresSqlState(error) === "42501") {
        throw new HTTPException(403, { message: "external identity is unavailable" });
      }
      throw new HTTPException(503, { message: "external identity authority is unavailable" });
    }
    // Console shows the product's own user id beside the end user's sessions.
    // Display only and best effort: it never delays or fails authentication.
    void rememberEndUserLabel(deps.db, {
      accountId: identity.accountId,
      subjectId: identity.subjectId,
      source: identity.source,
      externalId: identity.externalId,
      ...actorProfile,
    });
    const linked =
      selection.mode === "linked_native"
        ? // Its own transaction, which only reads: the fence held shared
          // orders it against every link and membership change without
          // queueing the organization's other requests behind it.
          await resolveExternalIdentityLink(
            deps.db,
            {
              identity,
              linkId: selection.linkId,
              expectedRevision: selection.expectedLinkRevision,
            },
            { membershipFence: "shared" },
          )
        : null;
    if (selection.mode === "linked_native" && !linked)
      throw new HTTPException(403, { message: "Native identity link is unavailable or changed" });
    const effectiveSubjectId = linked?.link.nativeSubjectId ?? identity.subjectId;
    const context: AccessContext = {
      mode,
      subjectId: effectiveSubjectId,
      accountGrants: [
        { accountId: identity.accountId, subjectId: effectiveSubjectId, permissions: [] },
      ],
      workspaceGrants: [],
      defaultAccountId: identity.accountId,
      defaultWorkspaceId: null,
    };
    externalActorContexts.set(context, {
      identity,
      keyId: apiKey.id,
      permissions:
        apiKey.permissionMode === "explicit"
          ? explicitPermissions([...apiKey.permissions])
          : [...apiKey.permissions],
      workspaceScope: apiKey.workspaceScope ?? { kind: "all" },
      permissionMode: apiKey.permissionMode ?? "legacy",
      ...(linked ? { linked } : {}),
      firstUseMembership: selection.mode !== "linked_native" && !linked && !service,
      revocationWatermark,
      ...(statedPermissions && revocationWatermark !== null && !service
        ? {
            statedMembership: {
              permissions: statedPermissions,
              revocationWatermark,
              applied: new Map<string, Promise<void>>(),
            },
          }
        : {}),
    });
    if (organizationApiKeyAccess(apiKey.permissions) === "developer_setup") {
      developerSetupApiKeyContexts.add(context);
    }
    return context;
  }
  const subjectId = `api_key:${apiKey.id}`;
  const accountPermissions = apiKey.workspaceId
    ? apiKey.permissions.filter(
        (permission) => permission === "billing:read" || permission === "billing:manage",
      )
    : apiKey.permissions.filter((permission) =>
        accountScopedApiKeyAccountPermissions.has(permission),
      );
  const context: AccessContext = {
    mode,
    subjectId,
    subjectLabel: apiKey.name,
    accountGrants: [
      {
        accountId: apiKey.accountId,
        subjectId,
        subjectLabel: apiKey.name,
        permissions: accountPermissions,
      },
    ],
    workspaceGrants: apiKey.workspaceId
      ? [
          {
            workspaceId: apiKey.workspaceId,
            accountId: apiKey.accountId,
            subjectId,
            subjectLabel: apiKey.name,
            permissions: apiKey.permissions,
            principalKind: "api_key",
            ...service,
          },
        ]
      : [],
    defaultAccountId: apiKey.accountId,
    defaultWorkspaceId: apiKey.workspaceId,
  };
  if (service) apiKeyServiceContexts.set(context, service);
  if (
    apiKey.credentialKind === "organization" &&
    organizationApiKeyAccess(apiKey.permissions) === "developer_setup"
  ) {
    developerSetupApiKeyContexts.add(context);
  }
  if (apiKey.workspaceId === null && apiKey.credentialKind === "organization") {
    accountScopedApiKeyContexts.set(
      context,
      Object.freeze({
        accountId: apiKey.accountId,
        workspaceScope: apiKey.workspaceScope ?? { kind: "all" as const },
        permissionMode: apiKey.permissionMode ?? "legacy",
        permissions: Object.freeze(
          apiKey.permissions.filter(
            (permission) => !accountScopedApiKeyWorkspaceExcludedPermissions.has(permission),
          ),
        ),
      }),
    );
  }
  // Report the exact stamped authority consumed by accessGrantAuthorization,
  // rather than re-deriving organization-key permissions from a separate rule.
  // This projection is never an authorization input, and the asUser branch
  // above deliberately omits it instead of advertising the service's authority.
  const authority = accountScopedApiKeyWorkspaceAuthority(context);
  const workspaceGrant =
    apiKey.credentialKind === "workspace" ? context.workspaceGrants[0] : undefined;
  const workspacePermissions = authority?.permissions ?? workspaceGrant?.permissions;
  if (workspacePermissions) {
    context.credential = {
      kind: authority ? "organization_api_key" : "workspace_api_key",
      ...(authority ? { access: organizationApiKeyAccess(apiKey.permissions) } : {}),
      accountId: apiKey.accountId,
      workspaceId: apiKey.workspaceId,
      effectiveWorkspacePermissions: Permission.options.filter(
        (permission) =>
          !(developerSetupApiKeyContexts.has(context) && permission === "api_keys:manage") &&
          !accountScopedApiKeyWorkspaceExcludedPermissions.has(permission) &&
          hasPermission(workspacePermissions, permission),
      ),
      ...(authority ? { policy: apiKey.policy, workspaceScope: authority.workspaceScope } : {}),
      note: authority
        ? `These permissions apply to ${authority.workspaceScope.kind === "all" ? "every" : "selected"} shared workspace${authority.workspaceScope.kind === "all" ? "" : "s"} in this organization, not Personal workspaces. workspaceGrants need not enumerate them; accountGrants report organization-level permissions. asUser requests also require user authority.`
        : "These permissions apply only to the workspace identified by workspaceId; they grant no organization-wide workspace authority.",
    };
  }
  return context;
}
