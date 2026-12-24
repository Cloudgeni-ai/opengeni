/*
 * Organization access in product words: what an organization API key or a
 * connected agent can do (Full access, Everyday work, Read only, or chosen
 * permissions) and where (every workspace including new ones, or selected
 * ones).
 *
 * Presets come from the shared contract (@opengeni/contracts
 * organization-access.ts), so the form and the server always agree. The server
 * is the authority; these helpers only label what a person picks. Everyday
 * work is a fixed permission set the server stores as Custom, so it needs no
 * contract or server change and is enforced exactly as listed.
 */

import {
  CONNECTED_AGENT_EVERYDAY_PERMISSIONS,
  normalizePermission,
  ORGANIZATION_ADMIN_ONLY_PERMISSIONS,
  organizationAccessPresetPermissions,
  serviceAccountAllowsPermission,
  organizationKeyCreatorGives,
  type OrganizationServiceAccountRole,
  type Permission,
} from "@opengeni/contracts";
import type {
  OrganizationAccessPolicy,
  OrganizationAccessPreset,
  OrganizationWorkspaceScope,
} from "@opengeni/sdk";

import { permissionLabel, WORKSPACE_KEY_PERMISSION_GROUPS } from "@/lib/api-key-presets";

export type { OrganizationAccessPolicy, OrganizationAccessPreset, OrganizationWorkspaceScope };

/** Organization-wide scopes first, then everything a workspace key can carry. */
export const ORGANIZATION_PERMISSION_GROUPS: ReadonlyArray<{
  label: string;
  permissions: readonly string[];
}> = [
  {
    label: "Organization",
    permissions: [
      "account:read",
      "account:admin",
      "workspace:create",
      "billing:read",
      "billing:manage",
      "usage_allowances:manage",
    ],
  },
  ...WORKSPACE_KEY_PERMISSION_GROUPS,
];

export function allOrganizationPermissions(): Permission[] {
  return organizationAccessPresetPermissions("full");
}

export function presetPermissions(
  preset: Exclude<OrganizationAccessPreset, "custom">,
): Permission[] {
  return organizationAccessPresetPermissions(preset);
}

/** What the Access choice offers: the three presets, or permissions picked one by one. */
export type AccessChoice = "full" | "everyday" | "read_only" | "custom";

/** The presets shown as cards, broadest first. */
export const ACCESS_PRESET_CHOICES = ["full", "everyday", "read_only"] as const;

/**
 * Everyday work: Read only plus CONNECTED_AGENT_EVERYDAY_PERMISSIONS
 * (sessions, files, knowledge, apps, automations, goals, and using secrets,
 * GitHub and sandbox environments), limited to the permissions the form
 * shows. Never people, keys, billing or workspace administration, managing
 * connections, capabilities or machines, terminals, or secret values. For an
 * agent acting as a person it is limited to what they can give (`ceiling`),
 * as the sign-in default always was; the server still caps every request by
 * their live access.
 */
export function everydayPermissions(ceiling?: ReadonlySet<string>): Permission[] {
  const shown = new Set(ORGANIZATION_PERMISSION_GROUPS.flatMap((group) => group.permissions));
  const wanted = new Set<string>([
    ...presetPermissions("read_only"),
    ...CONNECTED_AGENT_EVERYDAY_PERMISSIONS,
  ]);
  return allOrganizationPermissions().filter(
    (permission) =>
      wanted.has(permission) && shown.has(permission) && (!ceiling || ceiling.has(permission)),
  );
}

/**
 * The policy a preset card stands for. Full access and Read only are stored
 * whole (acting as a person, the server caps them by their live access);
 * Everyday work goes to the server as Custom, limited to `ceiling`.
 */
export function choicePolicy(
  choice: Exclude<AccessChoice, "custom">,
  policy: OrganizationAccessPolicy,
  ceiling?: ReadonlySet<string>,
): OrganizationAccessPolicy {
  return choice === "everyday"
    ? { ...policy, preset: "custom", permissions: everydayPermissions(ceiling) }
    : { ...policy, preset: choice, permissions: presetPermissions(choice) };
}

function samePermissions(left: readonly string[], right: readonly string[]): boolean {
  const wanted = new Set(left.map(normalizePermission));
  // Connecting accounts includes connecting one's own (saved before it was separate).
  // So does changing secrets, with one's own logins.
  if (wanted.has("connections:write")) wanted.add("connections:personal");
  if (wanted.has("secrets:write")) wanted.add("secrets:personal");
  return wanted.size === right.length && right.every((permission) => wanted.has(permission));
}

/**
 * Which choice a policy is: a preset, Everyday work (whole, or limited to
 * `ceiling`), or its own permissions.
 */
export function accessChoiceFor(
  policy: Pick<OrganizationAccessPolicy, "preset" | "permissions">,
  ceiling?: ReadonlySet<string>,
): AccessChoice {
  if (policy.preset !== "custom") return policy.preset;
  return samePermissions(policy.permissions, everydayPermissions()) ||
    (ceiling !== undefined && samePermissions(policy.permissions, everydayPermissions(ceiling)))
    ? "everyday"
    : "custom";
}

/**
 * Everything a service account with this role may give its keys, which is what
 * Full access means for its keys: a member's keys never manage people, keys or
 * billing. The server accepts this list as an explicit policy.
 */
export function serviceAccountFullAccessPermissions(
  role: OrganizationServiceAccountRole,
): Permission[] {
  return presetPermissions("full").filter((permission) =>
    serviceAccountAllowsPermission(role, permission),
  );
}

/**
 * What an organization admin who isn't the owner may give a key: anything a
 * member service account's keys may hold, never people, key or billing
 * administration.
 */
export function memberLevelPermission(permission: string): boolean {
  return serviceAccountAllowsPermission("member", normalizePermission(permission) as Permission);
}

/**
 * A person's own grants, as the access context carries them: what they can
 * give an organization key (`creatorCanGive`).
 */
export type KeyCreatorGrants = {
  organizationId: string;
  accountGrants: readonly { accountId: string; permissions: readonly string[] }[];
  workspaceGrants: readonly {
    accountId: string;
    workspaceId: string;
    permissions: readonly string[];
    permissionMode?: "legacy" | "explicit" | undefined;
  }[];
};

/**
 * Whether an organization admin who isn't the owner can give an organization
 * key this permission wherever it reaches, by the server's rule
 * (`organizationKeyCreatorGives`): a key for every workspace gets everyday
 * work, never secret values; selected workspaces also what they hold in each.
 */
export function creatorCanGive(
  creator: KeyCreatorGrants,
  scope: OrganizationWorkspaceScope,
  permission: string,
): boolean {
  return organizationKeyCreatorGives(
    {
      organizationPermissions:
        creator.accountGrants.find((grant) => grant.accountId === creator.organizationId)
          ?.permissions ?? [],
      administersOrganization: true,
      workspaceGrant: (workspaceId) =>
        creator.workspaceGrants.find(
          (grant) =>
            grant.accountId === creator.organizationId && grant.workspaceId === workspaceId,
        ),
    },
    scope,
    permission,
  );
}

/**
 * Whether the creator could give this permission to a key for one of the
 * workspaces a key can choose (`workspaceIds`, the organization's shared
 * workspaces): a key for every workspace can't, because it also reaches ones
 * created later, but one for chosen workspaces can.
 */
export function creatorCanGiveInChosenWorkspaces(
  creator: KeyCreatorGrants,
  permission: string,
  workspaceIds: readonly string[],
): boolean {
  return workspaceIds.some((workspaceId) =>
    creatorCanGive(creator, { kind: "selected", workspaceIds: [workspaceId] }, permission),
  );
}

/**
 * Whether an organization admin who isn't the owner may change or revoke this
 * key, as the server decides: not held by an admin service account, and holding
 * no administration. A legacy key's workspace:admin implies key management.
 */
export function isMemberLevelApiKey(key: {
  permissions: readonly string[];
  permissionMode?: "legacy" | "explicit" | undefined;
  serviceAccount?: { role: "admin" | "member" } | null | undefined;
}): boolean {
  if (key.serviceAccount?.role === "admin") return false;
  if (key.permissionMode !== "explicit" && key.permissions.includes("workspace:admin"))
    return false;
  return !key.permissions.some((permission) =>
    ORGANIZATION_ADMIN_ONLY_PERMISSIONS.includes(permission as Permission),
  );
}

/** The preset these permissions match exactly, or custom. */
export function presetFor(permissions: readonly string[]): OrganizationAccessPreset {
  // Legacy variable-set names on older keys count as their canonical secrets permission.
  for (const preset of ["full", "read_only"] as const) {
    if (samePermissions(permissions, presetPermissions(preset))) return preset;
  }
  return "custom";
}

export const ACCESS_PRESET_COPY: Record<AccessChoice, { label: string; description: string }> = {
  read_only: {
    label: "Read only",
    description:
      "See sessions, files, knowledge and settings. Can't change anything or read secret values.",
  },
  everyday: {
    label: "Everyday work",
    description: "Sessions, apps, automations, files and knowledge. No admin or secret values.",
  },
  full: {
    label: "Full access",
    description: "Everything, including people, keys, billing and secret values.",
  },
  custom: {
    label: "Custom",
    description: "Pick exactly what it can do.",
  },
};

export function countLabel(count: number): string {
  return `${count} ${count === 1 ? "permission" : "permissions"}`;
}

/**
 * The saved choice in words; a preset stays its name even when capped by a
 * person's access. `everyday: false` for organization API keys
 * (`apiKeyPolicySummary`), whose form names its own presets, so a key is never
 * called Everyday work.
 */
export function policySummary(
  policy: OrganizationAccessPolicy,
  { everyday = true }: { everyday?: boolean } = {},
): string {
  const found = accessChoiceFor(policy);
  const choice = found === "everyday" && !everyday ? "custom" : found;
  if (choice === "custom") return `Custom · ${countLabel(policy.permissions.length)}`;
  return ACCESS_PRESET_COPY[choice].label;
}

/**
 * An organization API key's saved access in words. A key holding everything a
 * member service account may hold is stored as Custom; it reads "Full member
 * access", what was chosen.
 */
export function apiKeyPolicySummary(policy: OrganizationAccessPolicy): string {
  if (policy.preset === "custom") {
    const memberFull = serviceAccountFullAccessPermissions("member");
    const held = new Set<string>(policy.permissions.map(normalizePermission));
    if (held.has("connections:write")) held.add("connections:personal");
    if (held.has("secrets:write")) held.add("secrets:personal");
    if (held.size === memberFull.length && memberFull.every((permission) => held.has(permission)))
      return "Full member access";
  }
  return policySummary(policy, { everyday: false });
}

/** "All workspaces", "Design preview" or "3 workspaces". */
export function scopeSummary(
  scope: OrganizationWorkspaceScope,
  workspaces: readonly { id: string; name: string }[] | null,
): string {
  if (scope.kind === "all") return "All workspaces";
  if (scope.workspaceIds.length === 1) {
    const only = workspaces?.find((workspace) => workspace.id === scope.workspaceIds[0]);
    if (only) return only.name;
  }
  return `${scope.workspaceIds.length} ${scope.workspaceIds.length === 1 ? "workspace" : "workspaces"}`;
}

export { permissionLabel };

const EXTRA_LABELS: Record<string, string> = {
  "usage_allowances:manage": "Set workspace budgets",
};

/** Product label for any organization or workspace permission. */
export function organizationPermissionLabel(permission: string): string {
  return EXTRA_LABELS[permission] ?? permissionLabel(permission);
}

/** Why a policy can't be saved yet, or null. */
export function policyBlockedReason(policy: OrganizationAccessPolicy): string | null {
  if (policy.permissions.length === 0) return "Pick at least one permission.";
  if (policy.workspaceScope.kind === "selected" && policy.workspaceScope.workspaceIds.length === 0)
    return "Choose at least one workspace.";
  return null;
}

/** Read only, every workspace: the least surprising starting point. Lazy for chunk order. */
export function defaultPolicy(): OrganizationAccessPolicy {
  return {
    preset: "read_only",
    permissions: presetPermissions("read_only"),
    workspaceScope: { kind: "all" },
  };
}

/**
 * Where a coding agent connecting as a person starts: Everyday work in every
 * workspace, limited to what the person can do (`ceiling`), exactly as the
 * sign-in default has always been.
 */
export function connectedAgentDefaultPolicy(
  ceiling?: ReadonlySet<string>,
): OrganizationAccessPolicy {
  return {
    preset: "custom",
    permissions: everydayPermissions(ceiling),
    workspaceScope: { kind: "all" },
  };
}
