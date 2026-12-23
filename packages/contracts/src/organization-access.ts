import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { Permission, normalizePermission } from "./permissions";
import { withIncludedPermissions, withoutIncludedPermissions } from "./personal-integration-setup";

export const OrganizationAccessPreset = /* @__PURE__ */ defineSchema(() =>
  z.enum(["read_only", "full", "custom"]),
);
export type OrganizationAccessPreset = z.infer<typeof OrganizationAccessPreset>;

export const OrganizationWorkspaceScope = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("all") }).strict(),
    z
      .object({
        kind: z.literal("selected"),
        workspaceIds: z
          .array(primitives.uuid.transform((id) => id.toLowerCase()))
          .max(500)
          .refine((ids) => new Set(ids).size === ids.length, "Workspace IDs must be unique"),
      })
      .strict(),
  ]),
);
export type OrganizationWorkspaceScope = z.infer<typeof OrganizationWorkspaceScope>;

export const OrganizationActor = /* @__PURE__ */ defineSchema(() =>
  z.enum(["user", "organization"]),
);
export type OrganizationActor = z.infer<typeof OrganizationActor>;

/**
 * Every legacy name (`variable-sets:*`, `environments:*`) is an alias of its
 * canonical `secrets:*` permission. Presets list canonical names only, so a
 * key holding exactly the canonical set is a full key.
 */
const canonicalName = (permission: Permission): Permission =>
  normalizePermission(permission) as Permission;
// Computed on first use, never at module load: the web build can place
// `Permission` in a chunk that finishes initializing after this one, and a
// top-level read of `Permission.options` then crashes the whole app.
let permissionSets:
  | { canonical: Permission[]; observational: Permission[]; readOnly: Permission[] }
  | undefined;
function sets() {
  if (permissionSets) return permissionSets;
  const canonical = Permission.options.filter(
    (permission) => canonicalName(permission) === permission,
  );
  /** Everything that only observes. Reading secret values observes too. */
  const observational = canonical.filter((permission) =>
    /:(read|list|view|search)$/.test(permission),
  );
  /** Secret values are opt-in: Read only leaves them out, Custom can add them. */
  const secretValue = new Set<Permission>(["secrets:read"]);
  const readOnly = observational.filter((permission) => !secretValue.has(permission));
  permissionSets = { canonical, observational, readOnly };
  return permissionSets;
}

/** Custom has no implicit permissions. Presets are expanded only by this helper. */
export function organizationAccessPresetPermissions(
  preset: OrganizationAccessPreset,
): Permission[] {
  return preset === "full"
    ? [...sets().canonical]
    : preset === "read_only"
      ? [...sets().readOnly]
      : [];
}

/** True when nothing can be changed, including an empty set and secret-value reads. */
export function isReadOnlyPermissionSet(permissions: readonly Permission[]): boolean {
  return permissions.every((permission) =>
    sets().observational.includes(canonicalName(permission)),
  );
}

const OrganizationAccessPolicyInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      preset: OrganizationAccessPreset,
      // Lazy for the same module-order reason as `sets()` above.
      permissions: z.array(z.lazy(() => Permission)),
      workspaceScope: OrganizationWorkspaceScope,
    })
    .strict(),
);

export type OrganizationAccessPolicy = z.infer<typeof OrganizationAccessPolicyInput>;

/** The stored shape. Its preset is only a label, derived again from the names. */
const StoredOrganizationAccessPolicy = /* @__PURE__ */ defineSchema(() =>
  z.object({ permissions: z.array(z.string()), workspaceScope: OrganizationWorkspaceScope }),
);

/** Canonical ordering, alias mapping and labels; never adds an unrequested grant. */
export function normalizeOrganizationAccessPolicy(
  policy: OrganizationAccessPolicy,
): OrganizationAccessPolicy {
  const parsed = OrganizationAccessPolicyInput.parse(policy);
  // `connections:write` includes one's own accounts and `secrets:write` one's
  // own logins, so a policy stored without the narrow names keeps its exact
  // meaning.
  const requested = new Set(withIncludedPermissions(parsed.permissions.map(canonicalName)));
  const { canonical, readOnly } = sets();
  const permissions = canonical.filter((permission) => requested.has(permission));
  const same = (candidate: readonly Permission[]) =>
    candidate.length === permissions.length &&
    candidate.every((permission) => requested.has(permission));
  return {
    preset: same(canonical) ? "full" : same(readOnly) ? "read_only" : "custom",
    permissions,
    workspaceScope:
      parsed.workspaceScope.kind === "selected"
        ? { kind: "selected", workspaceIds: [...parsed.workspaceScope.workspaceIds].sort() }
        : { kind: "all" },
  };
}

/**
 * A policy as it is stored: what was chosen, without the narrow names a broad
 * one includes. During a rollout, or after going back a release, an older
 * release reads the same rows, and it refuses a policy with a name it doesn't
 * know. `readStoredOrganizationAccessPolicy` adds the narrow names back.
 */
export function organizationAccessPolicyToStore(
  policy: OrganizationAccessPolicy,
): OrganizationAccessPolicy {
  const normalized = normalizeOrganizationAccessPolicy(policy);
  return { ...normalized, permissions: withoutIncludedPermissions(normalized.permissions) };
}

/**
 * Read a stored policy. A permission name this release doesn't know, stored by
 * a newer one, gives nothing here: one such key must not break the others.
 */
export function readStoredOrganizationAccessPolicy(stored: unknown): OrganizationAccessPolicy {
  const { permissions, workspaceScope } = StoredOrganizationAccessPolicy.parse(stored);
  return normalizeOrganizationAccessPolicy({
    preset: "custom",
    permissions: permissions.filter(
      (name): name is Permission => Permission.safeParse(name).success,
    ),
    workspaceScope,
  });
}

export const OrganizationAccessPolicy = /* @__PURE__ */ defineSchema(() =>
  OrganizationAccessPolicyInput.transform(normalizeOrganizationAccessPolicy),
);

/**
 * Change what a connected agent can do. Only the person who connected it can.
 * `appDataAccess`: read and write app data as a viewer (the default) or
 * manage it. `defaultWorkspaceId`: the workspace its tools use when a call
 * names none (null clears it).
 */
export const UpdateOrganizationMcpConnectionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      access: OrganizationAccessPolicy.optional(),
      appDataAccess: z.enum(["viewer", "manager"]).optional(),
      defaultWorkspaceId: primitives.uuid.nullable().optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.access !== undefined ||
        value.appDataAccess !== undefined ||
        value.defaultWorkspaceId !== undefined,
      { message: "Pass access, appDataAccess or defaultWorkspaceId." },
    ),
);

/**
 * The answer to a pending agent sign-in: deny it, or approve it for one
 * organization with the access the agent gets there.
 */
export const McpConnectionDecision = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("decision", [
    z.object({ decision: z.literal("deny") }).strict(),
    z
      .object({
        decision: z.literal("approve"),
        organizationId: primitives.uuid,
        access: OrganizationAccessPolicy,
      })
      .strict(),
  ]),
);

/* ----------------------------------------------------------------------------
   Service accounts: an organization identity with no person behind it. It
   holds organization API keys; its role caps what those keys can be given.
   Up to admin, never owner.
   -------------------------------------------------------------------------- */

/**
 * Everyday work a coding agent connecting as a person starts with, on top of
 * Read only: chats, files, knowledge, apps and their data, automations, and
 * using (never reading or changing) secrets, GitHub and sandbox environments.
 * Never managing people, keys, billing, connections, capabilities, machines or
 * terminals, controlling live screens, or reading secret values.
 */
export const CONNECTED_AGENT_EVERYDAY_PERMISSIONS: readonly Permission[] = [
  "sessions:create",
  "sessions:control",
  "stream:acknowledge",
  "goals:manage",
  "files:upload",
  "files:write",
  "documents:manage",
  "artifacts:read",
  "artifacts:publish",
  "scheduled_tasks:run",
  "scheduled_tasks:manage",
  "secrets:use",
  "github:use",
  "rigs:use",
];

export const OrganizationServiceAccountRole = /* @__PURE__ */ defineSchema(() =>
  z.enum(["admin", "member"]),
);
export type OrganizationServiceAccountRole = z.infer<typeof OrganizationServiceAccountRole>;

/** What only an organization administrator can do; a member service account's keys never hold it. */
export const ORGANIZATION_ADMIN_ONLY_PERMISSIONS: readonly Permission[] = [
  "account:admin",
  "members:manage",
  "billing:manage",
  "api_keys:manage",
  "usage_allowances:manage",
];

/** The permissions a service account's keys may hold, given its role. */
export function serviceAccountAllowsPermission(
  role: OrganizationServiceAccountRole,
  permission: Permission,
): boolean {
  return role === "admin" || !ORGANIZATION_ADMIN_ONLY_PERMISSIONS.includes(permission);
}

export const OrganizationServiceAccount = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    organizationId: primitives.uuid,
    name: z.string().min(1).max(200),
    description: primitives.nullableString,
    role: OrganizationServiceAccountRole,
    /** Keys that are not revoked, including expired ones. */
    activeKeyCount: primitives.nonnegativeInteger,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);
export type OrganizationServiceAccount = z.infer<typeof OrganizationServiceAccount>;

export const ListOrganizationServiceAccountsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    serviceAccounts: z.array(OrganizationServiceAccount),
  }),
);
export type ListOrganizationServiceAccountsResponse = z.infer<
  typeof ListOrganizationServiceAccountsResponse
>;

export const CreateOrganizationServiceAccountRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(200),
      description: primitives.string.trim().min(1).max(500).optional(),
      role: OrganizationServiceAccountRole.default("member"),
    })
    .strict(),
);
export type CreateOrganizationServiceAccountRequest = z.infer<
  typeof CreateOrganizationServiceAccountRequest
>;

export const UpdateOrganizationServiceAccountRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: primitives.string.trim().min(1).max(200).optional(),
      description: primitives.string.trim().min(1).max(500).nullable().optional(),
      role: OrganizationServiceAccountRole.optional(),
    })
    .strict()
    .refine((request) => Object.keys(request).length > 0, "At least one change is required"),
);
export type UpdateOrganizationServiceAccountRequest = z.infer<
  typeof UpdateOrganizationServiceAccountRequest
>;
