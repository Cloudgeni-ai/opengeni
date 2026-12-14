// Pure helpers behind the workspace switcher's create/rename affordances.
import { hasAccountPermission } from "./permissions";
import type { AccessContext, ClientConfig, Workspace } from "../types";

/** Sentinel <option> value for the "New workspace…" entry in the switcher. */
export const CREATE_WORKSPACE_OPTION = "__create-workspace__";

/**
 * The account a new workspace would be created under: prefer the account of
 * the active workspace, then the subject's default account, then any account
 * grant that can create workspaces. Null when the subject cannot create one
 * anywhere — the affordance hides instead of failing on submit.
 */
export function workspaceCreationAccountId(
  context: AccessContext,
  activeAccountId: string | null,
): string | null {
  for (const candidate of [activeAccountId, context.defaultAccountId]) {
    if (candidate && hasAccountPermission(context, candidate, "workspace:create")) {
      return candidate;
    }
  }
  return (
    context.accountGrants.find(
      (grant) =>
        grant.permissions.includes("workspace:create") ||
        grant.permissions.includes("account:admin"),
    )?.accountId ?? null
  );
}

/**
 * Whether this person administers the organization: an owner or admin in a
 * session that may administer one (a signed-in person, or the single local
 * user). Administrators manage its workspaces, so this also decides who has
 * Organization settings > Workspaces to create on, and who instead creates by
 * name in the picker (a deployment key). Kept here, in the startup graph,
 * because the rail's picker needs it; organization settings build on it.
 */
export function administersOrganization(input: {
  accessContext: AccessContext;
  clientConfig: Pick<ClientConfig, "productAccessMode"> & {
    auth: Pick<ClientConfig["auth"], "mode">;
  };
  accountId: string | null;
}): boolean {
  if (!input.accountId) return false;
  const role = input.accessContext.accountGrants.find(
    (grant) => grant.accountId === input.accountId,
  )?.role;
  const administratorSession =
    input.clientConfig.auth.mode === "managedSession" ||
    input.clientConfig.productAccessMode === "local";
  return administratorSession && (role === "owner" || role === "admin");
}

/**
 * The API's organization-administration rule, for the organization-wide
 * resources that use it (organization Knowledge, documents and Skills, the
 * company profile, vaults, machines and Sandbox Environments): a literal `account:admin` grant (the owner, the single
 * local user), or an owner or admin in a signed-in session. The single local
 * user always holds the literal grant, so the local-mode role branch in
 * `administersOrganization` never widens anything here. Billing, roles and
 * ownership stay with `account:admin` alone.
 *
 * Organization integrations and member-level organization API keys and
 * service accounts follow it too; owner-level keys and admin service accounts
 * stay with `account:admin`.
 */
export function canAdministerOrganization(input: {
  accessContext: AccessContext;
  clientConfig: Pick<ClientConfig, "productAccessMode"> & {
    auth: Pick<ClientConfig["auth"], "mode">;
  };
  accountId: string | null | undefined;
}): boolean {
  const accountId = input.accountId ?? null;
  if (!accountId) return false;
  if (hasAccountPermission(input.accessContext, accountId, "account:admin")) return true;
  // Embedders and fixtures can render before a client config is known; no
  // config proves no signed-in session, so only the literal grant counts then.
  const clientConfig = input.clientConfig as typeof input.clientConfig | undefined;
  if (!clientConfig?.auth) return false;
  return administersOrganization({ ...input, clientConfig, accountId });
}

/** Replace-or-append a workspace in the cached list (create + rename share it). */
export function upsertWorkspace(workspaces: Workspace[], workspace: Workspace): Workspace[] {
  if (workspaces.some((candidate) => candidate.id === workspace.id)) {
    return workspaces.map((candidate) => (candidate.id === workspace.id ? workspace : candidate));
  }
  return [...workspaces, workspace];
}

/**
 * A freshly listed set of workspaces, keeping any copy already in state that
 * is newer (a rename saved while the list was in flight). The list decides
 * which workspaces there are.
 */
export function mergeListedWorkspaces(current: Workspace[], listed: Workspace[]): Workspace[] {
  const known = new Map(current.map((workspace) => [workspace.id, workspace]));
  return listed.map((workspace) => {
    const held = known.get(workspace.id);
    return held && Date.parse(held.updatedAt) > Date.parse(workspace.updatedAt) ? held : workspace;
  });
}
