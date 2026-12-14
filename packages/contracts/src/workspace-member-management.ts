/*
 * Who manages a shared workspace's people, shared by the API (which enforces
 * it) and the apps (which show the controls), so the Access page never offers
 * what the server refuses.
 */

/** Workspace permissions that manage people (the legacy admin wildcard included). */
export const WORKSPACE_MEMBER_MANAGEMENT_PERMISSIONS = [
  "workspace:admin",
  "members:manage",
] as const;

/** Whether a workspace grant manages people. Every workspace keeps at least one. */
export function grantManagesWorkspaceMembers(permissions: readonly string[]): boolean {
  return permissions.some((permission) =>
    (WORKSPACE_MEMBER_MANAGEMENT_PERMISSIONS as readonly string[]).includes(permission),
  );
}

export interface WorkspaceOrganizationAdministrationInput {
  /** The request is a person signed in as themselves (not a key, token or agent). */
  signedInPerson: boolean;
  /** That person's role in the workspace's organization. */
  organizationRole: string | null | undefined;
  workspaceKind: string | null | undefined;
}

/**
 * An organization owner or admin, signed in as themselves, manages the people
 * of every shared workspace in their organization, with or without a grant
 * there. Personal workspaces stay their owner's alone.
 */
export function administersWorkspaceThroughOrganization(
  input: WorkspaceOrganizationAdministrationInput,
): boolean {
  return (
    input.signedInPerson &&
    input.workspaceKind === "shared" &&
    (input.organizationRole === "owner" || input.organizationRole === "admin")
  );
}

/**
 * Whether someone may change their own grant in this workspace. Only through
 * the organization: that role keeps them in control whatever workspace role
 * they give themselves. Someone who manages people only through their
 * workspace grant could lock themselves out, so another admin changes it.
 * The workspace still keeps at least one member who manages people.
 */
export function changesOwnWorkspaceAccess(
  input: WorkspaceOrganizationAdministrationInput,
): boolean {
  return administersWorkspaceThroughOrganization(input);
}
