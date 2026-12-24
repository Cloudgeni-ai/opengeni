import {
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreateOrganizationApiKeyRequest,
  UpdateOrganizationApiKeyRequest,
  normalizeOrganizationAccessPolicy,
  type OrganizationAccessPolicy,
  DEVELOPER_SETUP_API_KEY_PRESET,
  Permission,
  type AccessContext,
  type ApiKey,
  type OrganizationApiKeyAccess,
  type OrganizationWorkspaceScope,
  serviceAccountAllowsPermission,
  OWNER_LEVEL_API_KEY_MESSAGE,
  ORGANIZATION_KEY_ACCOUNT_PERMISSIONS,
  organizationKeyCreatorGives,
  type OrganizationKeyCreator,
  organizationKeyCreatorRefusal,
  workspaceGrantDelegates,
  workspaceKeyLiteralRefusal,
} from "@opengeni/contracts";
import { permissionSetCovers } from "@opengeni/contracts/personal-integration-setup";
import {
  createApiKey,
  createOrganizationApiKey as createOrganizationApiKeyRecord,
  effectiveKeyPermissions,
  getOrganizationServiceAccount,
  listApiKeys,
  listOrganizationApiKeys,
  getOrganizationApiKey,
  updateOrganizationApiKey,
  OrganizationApiKeyChangedError,
  OrganizationApiKeyWorkspaceScopeError,
  OrganizationApiKeyLimitExceededError,
  OrganizationServiceAccountNotFoundError,
  OrganizationServiceAccountRoleError,
  revokeApiKey,
  revokeOrganizationApiKey,
} from "@opengeni/db";
import { configuredStaticUsageLimits } from "@opengeni/config";
import { zValidator } from "@hono/zod-validator";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  accountScopedApiKeyWorkspaceAuthority,
  credentialWorkspaceLimit,
  requireReachWithinLimit,
  delegatedHumanAccessSetting,
  organizationApiKeyAccess,
  hasPermission,
  holdsOrganizationAdministration,
  holdsOrganizationOwnership,
  organizationWorkspaceInScope,
  requireAccessContext,
  requireAccessGrantAuthorization,
  requireApiKeyManagementContext,
  requireExplicitPermissionDelegation,
  type AccessGrantAuthorization,
  organizationPermissionRefusal,
} from "@opengeni/core";
import { requireLimit } from "@opengeni/core";
import { sha256Hex } from "@opengeni/contracts/values";
import { refuseInvalidJson } from "../http/request-body";

export { organizationApiKeyAccess } from "@opengeni/core";

/** Permissions minted onto a `full` organization API key. */
export const organizationApiKeyPermissions: Permission[] = [
  "account:read",
  "workspace:create",
  "workspace:read",
  "workspace:admin",
  "api_keys:manage",
];

/**
 * Permissions minted onto a `read` organization API key. The key inventories
 * shared workspaces and reads their sessions, events, and files; it holds no
 * `workspace:admin` wildcard, so every control, create, and key-management
 * route denies it, and no `api_keys:manage`, so it cannot mint keys.
 */
export const organizationReadApiKeyPermissions: Permission[] = [
  "account:read",
  "workspace:read",
  "sessions:read",
  "files:read",
];

export function organizationApiKeyPermissionsForAccess(
  access: OrganizationApiKeyAccess,
): Permission[] {
  return access === "developer_setup"
    ? [...DEVELOPER_SETUP_API_KEY_PRESET.permissions]
    : access === "read"
      ? [...organizationReadApiKeyPermissions]
      : [...organizationApiKeyPermissions];
}

/** Existing callers retain their expiry; setup keys default to one day. */
export function organizationApiKeyExpiryDate(
  request: Pick<CreateOrganizationApiKeyRequest, "preset" | "expiresAt"> &
    Partial<Pick<CreateOrganizationApiKeyRequest, "access">>,
  now: Date = new Date(),
): Date | null {
  if (request.expiresAt !== undefined) return new Date(request.expiresAt);
  return request.preset === "developer_setup" || request.access === "developer_setup"
    ? new Date(now.getTime() + DEVELOPER_SETUP_API_KEY_PRESET.defaultExpiryHours * 60 * 60 * 1000)
    : null;
}

function withOrganizationApiKeyAccess(apiKey: ApiKey): ApiKey {
  const workspaceScope = apiKey.workspaceScope ?? { kind: "all" as const };
  return {
    ...apiKey,
    access: organizationApiKeyAccess(apiKey.permissions),
    workspaceScope,
    policy: normalizeOrganizationAccessPolicy({
      preset: "custom",
      permissions: apiKey.permissions,
      workspaceScope,
    }),
  };
}

export function registerApiKeyRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/api-keys", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireWorkspaceApiKeyControl(c, deps, workspaceId);
    return c.json({ apiKeys: await listApiKeys(deps.db, workspaceId) });
  });

  app.post(
    "/v1/workspaces/:workspaceId/api-keys",
    zValidator("json", CreateApiKeyRequest.omit({ workspaceId: true }), refuseInvalidJson),
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const authorization = await requireWorkspaceApiKeyControl(c, deps, workspaceId);
      const grant = authorization.grant;
      const body = c.req.valid("json");
      const permissions: Permission[] =
        body.permissions.length > 0 ? (body.permissions as Permission[]) : ["workspace:read"];
      ensureDelegablePermissions(authorization, permissions);
      await requireLimit(deps, {
        accountId: grant.accountId,
        workspaceId,
        action: "api_key:create",
        quantity: 1,
      });
      const token = generateApiKeyToken();
      const prefix = token.slice(0, 14);
      const apiKey = await createApiKey(deps.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        name: body.name,
        description: body.description ?? null,
        prefix,
        keyHash: await sha256Hex(token),
        permissions,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      });
      return c.json(CreateApiKeyResponse.parse({ apiKey, token }), 201);
    },
  );

  app.delete("/v1/workspaces/:workspaceId/api-keys/:apiKeyId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireWorkspaceApiKeyControl(c, deps, workspaceId);
    const apiKeyId = z.string().uuid().safeParse(c.req.param("apiKeyId"));
    const revoked = apiKeyId.success
      ? await revokeApiKey(deps.db, workspaceId, apiKeyId.data)
      : null;
    if (!revoked) throw new HTTPException(404, { message: "API key not found" });
    return c.json(revoked);
  });

  app.get("/v1/organizations/:organizationId/api-keys", async (c) => {
    const organizationId = c.req.param("organizationId");
    const context = await requireAccessContext(c, deps);
    requireOrganizationApiKeyControlPermission(context, organizationId);
    return c.json({
      apiKeys: (await listOrganizationApiKeys(deps.db, organizationId)).map(
        withOrganizationApiKeyAccess,
      ),
    });
  });

  app.post(
    "/v1/organizations/:organizationId/api-keys",
    zValidator("json", CreateOrganizationApiKeyRequest, refuseInvalidJson),
    async (c) => {
      const organizationId = c.req.param("organizationId");
      const context = await requireAccessContext(c, deps);
      const control = requireOrganizationApiKeyControlPermission(context, organizationId);
      const body = c.req.valid("json");
      const rawBody: Record<string, unknown> = await c.req.json();
      if (body.policy && (rawBody.access !== undefined || rawBody.preset !== undefined))
        throw new HTTPException(400, {
          message: "Choose either a policy or a legacy access tier/preset",
        });
      const token = generateApiKeyToken();
      const permissions =
        body.policy?.permissions ??
        (body.preset === "developer_setup"
          ? [...DEVELOPER_SETUP_API_KEY_PRESET.permissions]
          : organizationApiKeyPermissionsForAccess(body.access));
      await requireMemberLevelKeyCreation(deps, control, organizationId, {
        permissions,
        explicit: Boolean(body.policy),
        serviceAccountId: body.serviceAccountId,
      });
      requireWithinCreatorAccess(context, organizationId, {
        permissions,
        permissionMode: body.policy ? "explicit" : "legacy",
        workspaceScope: body.policy?.workspaceScope ?? { kind: "all" },
      });
      try {
        const apiKey = await createOrganizationApiKeyRecord(deps.db, {
          accountId: organizationId,
          name: body.name,
          description: body.description ?? null,
          prefix: token.slice(0, 14),
          keyHash: await sha256Hex(token),
          permissions,
          ...(body.policy ? { policy: body.policy } : {}),
          expiresAt: organizationApiKeyExpiryDate(body),
          maxActiveKeys: organizationApiKeyLimit(deps),
          rotationSourceApiKeyId: authenticatedApiKeyId(context),
          serviceAccountId: body.serviceAccountId ?? null,
          createdBySubjectId: context.subjectId,
        });
        return c.json(
          CreateApiKeyResponse.parse({ apiKey: withOrganizationApiKeyAccess(apiKey), token }),
          201,
        );
      } catch (error) {
        if (error instanceof OrganizationApiKeyLimitExceededError) {
          throw new HTTPException(429, { message: error.message });
        }
        if (error instanceof OrganizationApiKeyWorkspaceScopeError)
          throw new HTTPException(400, { message: error.message });
        throwServiceAccountError(error);
        throw error;
      }
    },
  );

  app.get("/v1/organizations/:organizationId/api-keys/:apiKeyId", async (c) => {
    const organizationId = c.req.param("organizationId");
    requireOrganizationApiKeyControlPermission(await requireAccessContext(c, deps), organizationId);
    const apiKey = await getOrganizationApiKey(deps.db, organizationId, c.req.param("apiKeyId"));
    if (!apiKey) throw new HTTPException(404, { message: "API key not found" });
    return c.json(withOrganizationApiKeyAccess(apiKey));
  });

  app.patch(
    "/v1/organizations/:organizationId/api-keys/:apiKeyId",
    zValidator("json", UpdateOrganizationApiKeyRequest, refuseInvalidJson),
    async (c) => {
      const organizationId = c.req.param("organizationId");
      const context = await requireAccessContext(c, deps);
      const control = requireOrganizationApiKeyControlPermission(context, organizationId);
      const body = c.req.valid("json");
      // A policy change is checked against the key's access as read here; the
      // write refuses it if that access changed in between.
      let checked: ApiKey | undefined;
      const limited = changesKeyWithinLimit(context, c.req.param("apiKeyId"));
      if (control === "member_level" || body.policy || limited) {
        const existing = await getOrganizationApiKey(
          deps.db,
          organizationId,
          c.req.param("apiKeyId"),
        );
        if (!existing) throw new HTTPException(404, { message: "API key not found" });
        requireMemberLevelKey(control, existing);
        if (limited) requireKeyWithinLimit(context, existing);
        if (
          control === "member_level" &&
          body.policy &&
          !isMemberLevel(
            effectiveKeyPermissions({
              permissions: body.policy.permissions,
              permissionMode: "explicit",
            }),
          )
        )
          throw new HTTPException(403, { message: OWNER_LEVEL_API_KEY_MESSAGE });
        if (body.policy)
          requireWithinCreatorAccess(
            context,
            organizationId,
            { ...body.policy, permissionMode: "explicit" },
            keyAccess(existing),
          );
        if (body.policy) checked = existing;
      }
      try {
        const apiKey = await updateOrganizationApiKey(
          deps.db,
          organizationId,
          c.req.param("apiKeyId"),
          body,
          {
            ...(checked ? { expectedAccess: checked } : {}),
            // A holder promoted to admin in between makes the key the owner's.
            memberHolderOnly: control === "member_level",
          },
        );
        if (!apiKey) throw new HTTPException(404, { message: "API key not found" });
        return c.json(withOrganizationApiKeyAccess(apiKey));
      } catch (error) {
        if (error instanceof OrganizationApiKeyChangedError)
          throw new HTTPException(409, { message: error.message });
        if (error instanceof OrganizationApiKeyWorkspaceScopeError)
          throw new HTTPException(400, { message: error.message });
        throwServiceAccountError(error);
        throw error;
      }
    },
  );

  app.delete("/v1/organizations/:organizationId/api-keys/:apiKeyId", async (c) => {
    const organizationId = c.req.param("organizationId");
    const context = await requireAccessContext(c, deps);
    const control = requireOrganizationApiKeyControlPermission(context, organizationId);
    const limited = changesKeyWithinLimit(context, c.req.param("apiKeyId"));
    if (control === "member_level" || limited) {
      const existing = await getOrganizationApiKey(
        deps.db,
        organizationId,
        c.req.param("apiKeyId"),
      );
      if (!existing) throw new HTTPException(404, { message: "API key not found" });
      requireMemberLevelKey(control, existing);
      if (limited) requireKeyWithinLimit(context, existing);
    }
    const apiKey = await revokeOrganizationApiKey(deps.db, organizationId, c.req.param("apiKeyId"));
    if (!apiKey) {
      throw new HTTPException(404, { message: "API key not found" });
    }
    return c.json(withOrganizationApiKeyAccess(apiKey));
  });
}

/** Service account problems read as the person would expect. */
export function throwServiceAccountError(error: unknown): void {
  if (error instanceof OrganizationServiceAccountNotFoundError)
    throw new HTTPException(404, { message: error.message });
  if (error instanceof OrganizationServiceAccountRoleError)
    throw new HTTPException(400, { message: error.message });
}

export function requireAccountPermission(
  context: AccessContext,
  accountId: string,
  permission: Permission,
): void {
  const grant = context.accountGrants.find((candidate) => candidate.accountId === accountId);
  if (
    !grant ||
    (!grant.permissions.includes(permission) && !grant.permissions.includes("account:admin"))
  ) {
    throw organizationPermissionRefusal(context, permission);
  }
}

function ensureDelegablePermissions(
  authorization: AccessGrantAuthorization,
  requested: Permission[],
): void {
  requireExplicitPermissionDelegation(authorization.grant, requested);
  const missing = requested.filter(
    (permission) =>
      !workspaceGrantDelegates(
        authorization.grant,
        authorization.accountGrant?.permissions ?? [],
        permission,
      ),
  );
  if (missing.length === 0) return;
  throw new HTTPException(403, {
    message:
      authorization.grant.permissions.includes("workspace:admin") &&
      authorization.grant.permissionMode !== "explicit"
        ? workspaceKeyLiteralRefusal(missing, requested)
        : `cannot delegate missing permissions: ${missing.join(", ")}`,
  });
}

/** Key management is not a way for a policy credential to amplify itself. */
function ensureOrganizationPolicyDelegable(
  context: AccessContext,
  policy: Pick<OrganizationAccessPolicy, "permissions" | "workspaceScope">,
  legacy = false,
): void {
  const authority = accountScopedApiKeyWorkspaceAuthority(context);
  const source = context.credential?.policy;
  if (!authority || authority.permissionMode !== "explicit" || !source) return;
  const requested = legacy
    ? Permission.options.filter((permission) => hasPermission(policy.permissions, permission))
    : policy.permissions;
  // A source policy stored before `connections:personal` or
  // `secrets:personal` existed covers it through the broad permission.
  if (requested.some((permission) => !permissionSetCovers(source.permissions, permission)))
    throw new HTTPException(403, {
      message: "cannot delegate permissions beyond organization key policy",
    });
  if (
    source.workspaceScope.kind === "selected" &&
    (policy.workspaceScope.kind === "all" ||
      policy.workspaceScope.workspaceIds.some(
        (id) => !organizationWorkspaceInScope(source.workspaceScope, id),
      ))
  )
    throw new HTTPException(403, {
      message: "cannot delegate workspaces beyond organization key scope",
    });
}

/** What an organization key holds: its stored permissions, how they read, and where. */
type OrganizationKeyAccess = {
  permissions: Permission[];
  permissionMode: "legacy" | "explicit";
  workspaceScope: OrganizationWorkspaceScope;
};

function keyAccess(apiKey: ApiKey): OrganizationKeyAccess {
  return {
    permissions: apiKey.permissions,
    permissionMode: apiKey.permissionMode ?? "legacy",
    workspaceScope: apiKey.workspaceScope ?? { kind: "all" },
  };
}

/** True when this caller is limited to selected workspaces and this isn't its own key. */
function changesKeyWithinLimit(context: AccessContext, apiKeyId: string): boolean {
  return (
    credentialWorkspaceLimit(context).kind !== "all" && authenticatedApiKeyId(context) !== apiKeyId
  );
}

/** A credential limited to selected workspaces only changes keys that stay in them. */
export function requireKeyWithinLimit(context: AccessContext, apiKey: ApiKey): void {
  const { workspaceScope } = keyAccess(apiKey);
  requireReachWithinLimit(
    credentialWorkspaceLimit(context),
    workspaceScope.kind === "all" ? null : workspaceScope.workspaceIds,
    "This API key",
  );
}

/** How a key's workspaces are named: every shared workspace, or selected ones. */
type KeyScope = OrganizationKeyAccess["workspaceScope"];

/**
 * What this caller can give an organization key (a permission, wherever a
 * scope reaches), or null for no limit: anything holding a literal
 * `account:admin` (the owner signed in, or an agent given the owner's
 * administration in every workspace), or an organization key, whose limits stay
 * `ensureOrganizationPolicyDelegable`'s. The owner's agent without it gives
 * what its access setting allows. Anyone else gives what their own grants
 * could give (`organizationKeyCreatorGives`, shared with the form); an agent
 * or personal key acting as such a person also stays within its setting.
 */
function creatorGives(
  context: AccessContext,
  organizationId: string,
): ((permission: Permission, scope: KeyScope) => boolean) | null {
  const held =
    context.accountGrants.find((candidate) => candidate.accountId === organizationId)
      ?.permissions ?? [];
  const setting = delegatedHumanAccessSetting(context);
  const withinSetting = (permission: Permission, scope: KeyScope) =>
    !setting ||
    (hasPermission(setting.permissions, permission, "explicit") &&
      (ORGANIZATION_KEY_ACCOUNT_PERMISSIONS.includes(permission) ||
        (scope.kind === "all"
          ? setting.workspaceScope.kind === "all"
          : scope.workspaceIds.every((workspaceId) =>
              organizationWorkspaceInScope(setting.workspaceScope, workspaceId),
            ))));
  // The owner, and anything acting with the owner's administration, gives any
  // key: setup flows have the owner's agents mint full keys. An agent or
  // personal key limited to selected workspaces stays within its setting.
  if (held.includes("account:admin"))
    return credentialWorkspaceLimit(context).kind === "all" ? null : withinSetting;
  // A full key holds key administration, which only the owner gives; an
  // explicit key keeps its exact policy ceiling. Both are unchanged.
  if (accountScopedApiKeyWorkspaceAuthority(context)) return null;
  // A chat agent's token copies the chat's permissions into its organization
  // grant. Key and allowance administration there came from a workspace (a
  // Workspace admin gives them for workspace keys), so they give no key those
  // powers; only the owner's administration does, handled above.
  const delegatedToken = context.workspaceGrants.some(
    (grant) => grant.metadata?.["delegated"] === true,
  );
  const organizationPermissions = delegatedToken
    ? held.filter(
        (permission) =>
          permission !== "api_keys:manage" && permission !== "usage_allowances:manage",
      )
    : held;
  // The owner holds everything, so their personal key or connected agent
  // without the owner's administration stays within its own setting only.
  if (holdsOrganizationOwnership(context, organizationId)) return withinSetting;
  const creator: OrganizationKeyCreator = {
    organizationPermissions,
    administersOrganization: holdsOrganizationAdministration(context, organizationId),
    workspaceGrant: (workspaceId) =>
      context.workspaceGrants.find(
        (candidate) =>
          candidate.accountId === organizationId && candidate.workspaceId === workspaceId,
      ),
  };
  return (permission, scope) =>
    withinSetting(permission, scope) && organizationKeyCreatorGives(creator, scope, permission);
}

/**
 * An organization key never gets a permission its creator (or whoever changes
 * it) doesn't hold wherever it reaches; a key for every workspace reaches ones
 * created later too. A change never takes away what the key already had: a
 * permission it held may stay where it was. Organization keys keep their own
 * limits. The refusal names what was withheld.
 */
function requireWithinCreatorAccess(
  context: AccessContext,
  organizationId: string,
  requested: OrganizationKeyAccess,
  existing?: OrganizationKeyAccess,
): void {
  if (accountScopedApiKeyWorkspaceAuthority(context)?.permissionMode === "explicit") {
    ensureOrganizationPolicyDelegable(context, requested, requested.permissionMode === "legacy");
    return;
  }
  const gives = creatorGives(context, organizationId);
  if (!gives) return;
  const scope = requested.workspaceScope;
  const before = new Set(existing ? effectiveKeyPermissions(existing) : []);
  const missing = effectiveKeyPermissions(requested).filter((permission) => {
    if (gives(permission, scope)) return false;
    if (!existing || !before.has(permission)) return true;
    // What it already had stays, but reaches no further than it did.
    if (ORGANIZATION_KEY_ACCOUNT_PERMISSIONS.includes(permission)) return false;
    if (existing.workspaceScope.kind === "all") return false;
    if (scope.kind === "all") return true;
    return !scope.workspaceIds.every(
      (workspaceId) =>
        organizationWorkspaceInScope(existing.workspaceScope, workspaceId) ||
        gives(permission, { kind: "selected", workspaceIds: [workspaceId] }),
    );
  });
  if (missing.length > 0)
    throw new HTTPException(403, {
      message: organizationKeyCreatorRefusal(missing, scope.kind),
    });
}

/**
 * How far a caller manages the organization's API keys and service accounts.
 * `full`: a literal `api_keys:manage` or `account:admin` (the owner, an
 * administering organization key). `member_level`: an organization admin
 * signed in as themselves, who manages only member-level keys and service
 * accounts, so nothing they mint or change can hold people, key or billing
 * administration, which stay the owner's.
 */
export type OrganizationApiKeyControl = "full" | "member_level";

export function requireOrganizationApiKeyControlPermission(
  context: AccessContext,
  organizationId: string,
): OrganizationApiKeyControl {
  requireApiKeyManagementContext(context);
  const accountGrant = context.accountGrants.find(
    (candidate) => candidate.accountId === organizationId,
  );
  if (
    accountGrant &&
    !accountGrant.permissions.includes("api_keys:manage") &&
    !accountGrant.permissions.includes("account:admin") &&
    !context.subjectId.startsWith("api_key:") &&
    holdsOrganizationAdministration(context, organizationId)
  )
    return "member_level";
  requireAccountPermission(context, organizationId, "api_keys:manage");
  if (!context.subjectId.startsWith("api_key:")) return "full";
  const authority = accountScopedApiKeyWorkspaceAuthority(context);
  if (
    !authority ||
    authority.accountId !== organizationId ||
    (!authority.permissions.includes("api_keys:manage") &&
      !context.accountGrants.some(
        (grant) =>
          grant.accountId === organizationId && grant.permissions.includes("account:admin"),
      ))
  ) {
    throw new HTTPException(403, { message: "organization API key authority required" });
  }
  return "full";
}

/** What only the owner's keys may hold: people, key and billing administration. */
function isMemberLevel(permissions: readonly Permission[]): boolean {
  return permissions.every((permission) => serviceAccountAllowsPermission("member", permission));
}

/** An organization admin creates only member-level keys, held by member service accounts. */
async function requireMemberLevelKeyCreation(
  deps: ApiRouteDeps,
  control: OrganizationApiKeyControl,
  organizationId: string,
  input: { permissions: Permission[]; explicit: boolean; serviceAccountId?: string | undefined },
): Promise<void> {
  if (control === "full") return;
  const effective = effectiveKeyPermissions({
    permissions: input.permissions,
    permissionMode: input.explicit ? "explicit" : "legacy",
  });
  if (!isMemberLevel(effective))
    throw new HTTPException(403, { message: OWNER_LEVEL_API_KEY_MESSAGE });
  if (input.serviceAccountId)
    await requireMemberServiceAccount(deps, control, organizationId, input.serviceAccountId);
}

/** An organization admin changes or revokes only member-level keys. */
function requireMemberLevelKey(control: OrganizationApiKeyControl, apiKey: ApiKey): void {
  if (control === "full") return;
  const effective = effectiveKeyPermissions({
    permissions: apiKey.permissions,
    permissionMode: apiKey.permissionMode ?? "legacy",
  });
  if (apiKey.serviceAccount?.role === "admin" || !isMemberLevel(effective))
    throw new HTTPException(403, { message: OWNER_LEVEL_API_KEY_MESSAGE });
}

/** An organization admin manages only member service accounts. Missing ones read as not found later. */
export async function requireMemberServiceAccount(
  deps: ApiRouteDeps,
  control: OrganizationApiKeyControl,
  organizationId: string,
  serviceAccountId: string,
): Promise<void> {
  if (control === "full") return;
  const found = await getOrganizationServiceAccount(deps.db, organizationId, serviceAccountId);
  if (found?.role === "admin")
    throw new HTTPException(403, { message: OWNER_LEVEL_API_KEY_MESSAGE });
}

async function requireWorkspaceApiKeyControl(
  c: Parameters<typeof requireAccessContext>[0],
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<AccessGrantAuthorization> {
  requireApiKeyManagementContext(await requireAccessContext(c, deps));
  return await requireAccessGrantAuthorization(c, deps, workspaceId, "api_keys:manage");
}

function authenticatedApiKeyId(context: AccessContext): string | null {
  return context.subjectId.startsWith("api_key:")
    ? context.subjectId.slice("api_key:".length)
    : null;
}

function organizationApiKeyLimit(deps: ApiRouteDeps): number | null {
  if (deps.settings.usageLimitsMode !== "static" && deps.settings.usageLimitsMode !== "managed") {
    return null;
  }
  return configuredStaticUsageLimits(deps.settings).maxApiKeysPerWorkspace ?? null;
}

function generateApiKeyToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const secret = Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `ogk_${secret}`;
}
