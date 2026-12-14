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
 * A local change to the workspace list, from a server response. Each one
 * applies to the list in state as is, and replays onto a list read before it
 * only where that list doesn't already have something newer.
 */
export type WorkspaceListChange = {
  apply: (workspaces: Workspace[]) => Workspace[];
  replay: (listed: Workspace[]) => Workspace[];
};

function newerOrSame(a: Workspace, b: Workspace): boolean {
  return !(Date.parse(b.updatedAt) > Date.parse(a.updatedAt));
}

/** A workspace this person created: added, unless the list says otherwise already. */
export function workspaceCreated(workspace: Workspace): WorkspaceListChange {
  return {
    apply: (all) => upsertWorkspace(all, workspace),
    replay: (listed) =>
      listed.some((candidate) => candidate.id === workspace.id) ? listed : [...listed, workspace],
  };
}

/**
 * A workspace as the server returned it after a change. On replay its
 * metadata wins only over an older listed copy, and its pause state only over
 * a lower revision (pausing doesn't touch updatedAt); it never re-adds one the
 * list no longer has.
 */
export function workspaceUpdated(workspace: Workspace): WorkspaceListChange {
  return {
    apply: (all) => upsertWorkspace(all, workspace),
    replay: (listed) =>
      listed.map((candidate) => {
        if (candidate.id !== workspace.id) return candidate;
        const metadata = newerOrSame(workspace, candidate) ? workspace : candidate;
        const inferenceControl =
          candidate.inferenceControl.revision > workspace.inferenceControl.revision
            ? candidate.inferenceControl
            : workspace.inferenceControl;
        return { ...metadata, inferenceControl };
      }),
  };
}

/** A workspace this person deleted. */
export function workspaceRemoved(workspaceId: string): WorkspaceListChange {
  const remove = (all: Workspace[]) => all.filter((workspace) => workspace.id !== workspaceId);
  return { apply: remove, replay: remove };
}

/** A new pause state; replayed only over an older revision. */
export function workspaceInferenceChanged(
  workspaceId: string,
  inferenceControl: Workspace["inferenceControl"],
): WorkspaceListChange {
  const set = (all: Workspace[], whenListed: boolean) =>
    all.map((workspace) =>
      workspace.id === workspaceId &&
      (!whenListed || workspace.inferenceControl.revision < inferenceControl.revision)
        ? { ...workspace, inferenceControl }
        : workspace,
    );
  return { apply: (all) => set(all, false), replay: (listed) => set(listed, true) };
}

/**
 * Local workspace changes, so a list read while they happened can replay
 * them: a refresh's list may predate a rename or deletion saved meanwhile.
 */
export function createWorkspaceChangeLog(limit = 100) {
  let sequence = 0;
  let log: { sequence: number; change: WorkspaceListChange }[] = [];
  return {
    /** Where the log stands now; a refresh notes this before it reads. */
    mark: () => sequence,
    record(change: WorkspaceListChange) {
      sequence += 1;
      log.push({ sequence, change });
      if (log.length > limit) log = log.slice(-limit);
    },
    /** The listed workspaces with every change made since `mark` replayed on top. */
    replay(listed: Workspace[], since: number): Workspace[] {
      return log
        .filter((entry) => entry.sequence > since)
        .reduce((workspaces, entry) => entry.change.replay(workspaces), listed);
    },
  };
}
