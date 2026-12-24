import type { Permission } from "./permissions";

/**
 * Legacy organization API key access tier, derived by the server from the key's
 * permissions: `full` can provision shared workspaces, external members, and
 * `asUser` sessions (user requests additionally need live membership);
 * `read` only inventories shared workspaces and reads their sessions, events,
 * and files. `developer_setup` configures shared workspaces and budgets without
 * API-key management or credential delegation; its default expiry is 24 hours.
 * Organization-key scope excludes Personal workspaces and bypasses neither
 * session visibility nor the explicit `secrets:read` permission requirement.
 */
export type OrganizationApiKeyAccess = "full" | "read" | "developer_setup";

/** Informational preset label; the server recomputes it from explicit permissions. */
export type OrganizationAccessPreset = "read_only" | "full" | "custom";

/** Organization-key scope always excludes Personal workspaces. */
export type OrganizationWorkspaceScope =
  | { kind: "all" }
  | {
      kind: "selected";
      /** Up to 500 unique shared-workspace IDs in the same organization. Empty reaches none. */
      workspaceIds: string[];
    };

export type OrganizationAccessPolicy = {
  preset: OrganizationAccessPreset;
  /** Exact grants, including `workspace:admin` individually; no implicit wildcard. */
  permissions: Permission[];
  workspaceScope: OrganizationWorkspaceScope;
};

export type OrganizationActor = "user" | "organization";

export type ApiKey = {
  id: string;
  accountId: string;
  workspaceId: string | null;
  name: string;
  description: string | null;
  prefix: string;
  permissions: Permission[];
  /** Organization keys only; omitted for workspace-scoped keys. */
  access?: OrganizationApiKeyAccess | undefined;
  policy?: OrganizationAccessPolicy | undefined;
  workspaceScope?: OrganizationWorkspaceScope | undefined;
  /** Legacy keys retain their historical workspace-admin wildcard. */
  permissionMode?: "legacy" | "explicit" | undefined;
  /** Organization keys: the service account that holds the key. */
  serviceAccount?:
    | { id: string; name: string; role: OrganizationServiceAccountRole }
    | null
    | undefined;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateApiKeyRequest = {
  name: string;
  description?: string | undefined;
  permissions: Permission[];
  expiresAt?: string | undefined;
};

export type CreateApiKeyResponse = {
  apiKey: ApiKey;
  /** The full secret token — shown once at creation, never returned again. */
  token: string;
};

export type CreateOrganizationApiKeyRequest = {
  name: string;
  description?: string | undefined;
  expiresAt?: string | undefined;
  /** With no policy, omitted means legacy `full`. */
  access?: OrganizationApiKeyAccess | undefined;
  /** Optional creation alias for the developer_setup access tier. */
  preset?: "developer_setup" | undefined;
  /** Explicit grants and shared-workspace scope; do not combine with legacy access/preset. */
  policy?: OrganizationAccessPolicy | undefined;
  /** The service account that holds the key; omitted creates one named after the key. */
  serviceAccountId?: string | undefined;
};

/** The server requires at least one change. Omitted fields stay unchanged. */
export type UpdateOrganizationApiKeyRequest = {
  name?: string | undefined;
  description?: string | null | undefined;
  /** Replaces the policy and transitions a legacy key to explicit permission semantics. */
  policy?: OrganizationAccessPolicy | undefined;
};

export type ListApiKeysResponse = {
  apiKeys: ApiKey[];
};

// --- Service accounts ----------------------------------------------------------------------------

/** Up to admin, never owner. A member's keys never hold administrator permissions. */
export type OrganizationServiceAccountRole = "admin" | "member";

/** An organization identity with no person behind it; it holds organization API keys. */
export type OrganizationServiceAccount = {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  role: OrganizationServiceAccountRole;
  /** Keys that are not revoked, including expired ones. */
  activeKeyCount: number;
  createdAt: string;
  updatedAt: string;
};

export type ListOrganizationServiceAccountsResponse = {
  serviceAccounts: OrganizationServiceAccount[];
};

export type CreateOrganizationServiceAccountRequest = {
  name: string;
  description?: string | undefined;
  /** Defaults to member. Only an organization administrator can choose admin. */
  role?: OrganizationServiceAccountRole | undefined;
};

/** The server requires at least one change. Making it a member narrows its keys. */
export type UpdateOrganizationServiceAccountRequest = {
  name?: string | undefined;
  description?: string | null | undefined;
  role?: OrganizationServiceAccountRole | undefined;
};

// --- Personal API keys ---------------------------------------------------------------------------

/**
 * A key that acts as the person who created it: their live access in this
 * organization, capped by `access`. It stops working when they leave.
 */
export type PersonalApiKey = {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  /** The first characters of the key, to recognize it. */
  prefix: string;
  access: OrganizationAccessPolicy;
  owner: { subjectId: string; name: string };
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  /**
   * Listed keys: whether the caller can revoke this one. Everyone revokes their
   * own; owners and admins anyone's, except only an owner an owner's.
   */
  canRevoke?: boolean;
};

export type ListPersonalApiKeysResponse = {
  apiKeys: PersonalApiKey[];
  /** Owners and admins see everyone's keys and can revoke them. */
  canManageAll: boolean;
};

export type CreatePersonalApiKeyRequest = {
  name: string;
  description?: string | undefined;
  access: OrganizationAccessPolicy;
  /** Omitted means the key never expires. */
  expiresAt?: string | undefined;
};

export type CreatePersonalApiKeyResponse = {
  apiKey: PersonalApiKey;
  /** The full secret token, shown once at creation. */
  token: string;
};
