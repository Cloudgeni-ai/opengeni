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
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
  organizationKeyCreatorRefusal,
  workspaceAdminDelegates,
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
  listSharedWorkspaceIdsForAccount,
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
import type { ApiRouteDeps } from "@opengeni/core";
import {
  accountScopedApiKeyWorkspaceAuthority,
  delegatedHumanAccessSetting,
  organizationApiKeyAccess,
  hasPermission,
  holdsOrganizationAdministration,
  organizationWorkspaceInScope,
  requireAccessContext,
  requireAccessGrantAuthorization,
  requireApiKeyManagementContext,
  requireExplicitPermissionDelegation,
  type AccessGrantAuthorization,
  MissingPermissionRefusal,
} from "@opengeni/core";
import { requireLimit } from "@opengeni/core";
import { sha256Hex } from "@opengeni/contracts/values";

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
    zValidator("json", CreateApiKeyRequest.omit({ workspaceId: true })),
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
    return c.json(await revokeApiKey(deps.db, workspaceId, c.req.param("apiKeyId")));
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
    zValidator("json", CreateOrganizationApiKeyRequest),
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
      await requireWithinCreatorAccess(deps, context, organizationId, {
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
    zValidator("json", UpdateOrganizationApiKeyRequest),
    async (c) => {
      const organizationId = c.req.param("organizationId");
      const context = await requireAccessContext(c, deps);
      const control = requireOrganizationApiKeyControlPermission(context, organizationId);
      const body = c.req.valid("json");
      // A policy change is checked against the key's access as read here; the
      // write refuses it if that access changed in between.
      let checked: ApiKey | undefined;
      if (control === "member_level" || body.policy) {
        const existing = await getOrganizationApiKey(
          deps.db,
          organizationId,
          c.req.param("apiKeyId"),
        );
        if (!existing) throw new HTTPException(404, { message: "API key not found" });
        requireMemberLevelKey(control, existing);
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
          await requireWithinCreatorAccess(
            deps,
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
          checked ? { expectedAccess: checked } : {},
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
    if (control === "member_level") {
      const existing = await getOrganizationApiKey(
        deps.db,
        organizationId,
        c.req.param("apiKeyId"),
      );
      if (!existing) throw new HTTPException(404, { message: "API key not found" });
      requireMemberLevelKey(control, existing);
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

function requireAccountPermission(
  context: AccessContext,
  accountId: string,
  permission: Permission,
): void {
  const grant = context.accountGrants.find((candidate) => candidate.accountId === accountId);
  if (
    !grant ||
    (!grant.permissions.includes(permission) && !grant.permissions.includes("account:admin"))
  ) {
    throw new MissingPermissionRefusal(permission);
  }
}

function ensureDelegablePermissions(
  authorization: AccessGrantAuthorization,
  requested: Permission[],
): void {
  requireExplicitPermissionDelegation(authorization.grant, requested);
  const grantPermissions = authorization.grant.permissions;
  if (
    grantPermissions.includes("workspace:admin") &&
    authorization.grant.permissionMode !== "explicit"
  ) {
    const highTrustMissing = requested.filter(
      (permission) =>
        !workspaceAdminDelegates(
          grantPermissions,
          authorization.accountGrant?.permissions ?? [],
          permission,
        ),
    );
    if (highTrustMissing.length === 0) return;
    throw new HTTPException(403, {
      message: workspaceKeyLiteralRefusal(highTrustMissing, requested),
    });
  }
  const missing = requested.filter(
    (permission) => !permissionSetCovers(grantPermissions, permission),
  );
  if (missing.length > 0) {
    throw new HTTPException(403, {
      message: `cannot delegate missing permissions: ${missing.join(", ")}`,
    });
  }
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
  // A source policy stored before `connections:personal` existed covers it
  // through `connections:write`.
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

/** Organization powers, held (and given) only literally, in the organization grant. */
const ORGANIZATION_POWERS: ReadonlySet<Permission> = new Set(
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
);

/** What a key's creator can give it: organization powers, and permissions per workspace. */
type CreatorAccess = {
  organization(permission: Permission): boolean;
  /** True when the creator can give it in every workspace, without looking at each. */
  everywhere(permission: Permission): boolean;
  workspace(permission: Permission, workspaceId: string): boolean;
};

/**
 * What this caller can give an organization key, or null for no limit (the
 * owner: a literal `account:admin`; an organization key, whose limits stay
 * `ensureOrganizationPolicyDelegable`'s). A person (an organization admin who
 * isn't the owner, or an agent acting as someone) gives organization powers
 * they hold literally, and in each workspace what their own access there
 * could give a workspace key (`workspaceAdminDelegates`, the workspace key
 * rule). Organization administration counts as administering every shared
 * workspace, so an admin gives everyday work everywhere, but secret values
 * and people management only where they hold them themselves. An agent acting
 * as a person also stays within its own access setting.
 */
function creatorAccess(context: AccessContext, organizationId: string): CreatorAccess | null {
  const accountGrant = context.accountGrants.find(
    (candidate) => candidate.accountId === organizationId,
  );
  const organizationPermissions = accountGrant?.permissions ?? [];
  if (organizationPermissions.includes("account:admin")) return null;
  // A full key holds key administration, which only the owner gives; an
  // explicit key keeps its exact policy ceiling. Both are unchanged.
  if (accountScopedApiKeyWorkspaceAuthority(context)) return null;
  const administers = holdsOrganizationAdministration(context, organizationId);
  const administered = (permission: Permission, literal: readonly Permission[]) =>
    workspaceAdminDelegates(literal, organizationPermissions, permission);
  const setting = delegatedHumanAccessSetting(context);
  const withinSetting = (permission: Permission, workspaceId?: string) =>
    !setting ||
    (hasPermission(setting.permissions, permission, "explicit") &&
      (workspaceId === undefined
        ? setting.workspaceScope.kind === "all"
        : organizationWorkspaceInScope(setting.workspaceScope, workspaceId)));
  return {
    organization: (permission) => organizationPermissions.includes(permission),
    everywhere: (permission) =>
      administers && administered(permission, []) && withinSetting(permission),
    workspace: (permission, workspaceId) => {
      if (!withinSetting(permission, workspaceId)) return false;
      const grant = context.workspaceGrants.find(
        (candidate) =>
          candidate.accountId === organizationId && candidate.workspaceId === workspaceId,
      );
      if (!grant) return administers && administered(permission, []);
      return administers ||
        (grant.permissionMode !== "explicit" && grant.permissions.includes("workspace:admin"))
        ? administered(permission, grant.permissions)
        : hasPermission(grant.permissions, permission, grant.permissionMode);
    },
  };
}

/**
 * An organization key never gets a permission its creator doesn't hold, in
 * any workspace it reaches (every current shared workspace for "all"). A
 * change never takes away what the key already had: a permission it held in
 * a workspace may stay there. Organization keys keep their own limits.
 * The refusal names what was withheld.
 */
async function requireWithinCreatorAccess(
  deps: ApiRouteDeps,
  context: AccessContext,
  organizationId: string,
  requested: OrganizationKeyAccess,
  existing?: OrganizationKeyAccess,
): Promise<void> {
  if (accountScopedApiKeyWorkspaceAuthority(context)?.permissionMode === "explicit") {
    ensureOrganizationPolicyDelegable(context, requested, requested.permissionMode === "legacy");
    return;
  }
  const creator = creatorAccess(context, organizationId);
  if (!creator) return;
  const before = new Set(existing ? effectiveKeyPermissions(existing) : []);
  const kept = (permission: Permission, workspaceId?: string) =>
    before.has(permission) &&
    (workspaceId === undefined ||
      organizationWorkspaceInScope(existing!.workspaceScope, workspaceId));
  const scope = requested.workspaceScope;
  let reached: string[] | undefined;
  const missing: Permission[] = [];
  for (const permission of effectiveKeyPermissions(requested)) {
    if (ORGANIZATION_POWERS.has(permission)) {
      if (!creator.organization(permission) && !kept(permission)) missing.push(permission);
      continue;
    }
    if (creator.everywhere(permission)) continue;
    reached ??=
      scope.kind === "selected"
        ? scope.workspaceIds
        : await listSharedWorkspaceIdsForAccount(deps.db, organizationId);
    // "All workspaces" with none yet: only what the key already had everywhere.
    const allowed =
      scope.kind === "all" && reached.length === 0
        ? kept(permission) && existing!.workspaceScope.kind === "all"
        : reached.every(
            (workspaceId) =>
              creator.workspace(permission, workspaceId) || kept(permission, workspaceId),
          );
    if (!allowed) missing.push(permission);
  }
  if (missing.length > 0)
    throw new HTTPException(403, { message: organizationKeyCreatorRefusal(missing) });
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
