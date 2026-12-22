import type { AccessGrant } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  type DisconnectAuditActor,
  type TeamsInstallation,
  getTeamsInstallation,
  getWorkspace,
  getWorkspaceTeamsInstallation,
  installTeamsBot,
  removeTeamsLink,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  TEAMS_ADMIN_ROLE_IDS,
  type TeamsAdminIdentity,
  TeamsAdminProofError,
  mintTeamsAdminState,
  teamsAdminAuthorizationUrl,
  teamsSelfServeTenantAllowed,
  verifyTeamsAdminSignIn,
  verifyTeamsAdminState,
} from "../teams-admin-proof";
import { type TeamsLinkProof, teamsTenantEnabled } from "../teams-protocol";
import { teamsConnectionRefused, teamsLinkConflict } from "../teams-setup-refusals";
import { teamsAdminSignInConfig } from "./account-link";
import { proof } from "./context";
import { confirmTeamsSetup, teamsSelfServeSetupAvailable } from "./onboarding";
import { runtime, status } from "./runtime";

/** Neither an operator-approved installer nor a tenant that may set itself up. */
function setupUnavailable(tenantId: string) {
  return teamsConnectionRefused(
    teamsSelfServeTenantAllowed(tenantId) ? "setup_unavailable" : "consumer_tenant",
  );
}

function setupProof(deps: ApiRouteDeps, token: string): TeamsLinkProof {
  let p: TeamsLinkProof;
  try {
    p = proof(deps, token);
  } catch (error) {
    if (error instanceof HTTPException && error.status === 400)
      throw teamsConnectionRefused("setup_link_invalid");
    throw error;
  }
  if (p.purpose !== "setup" || p.workspaceId !== null || p.generation !== null)
    throw teamsConnectionRefused("setup_link_invalid");
  if (!teamsTenantEnabled(deps.settings, p.tenantId)) throw setupUnavailable(p.tenantId);
  return p;
}

function operatorApprovedInstaller(deps: ApiRouteDeps, p: TeamsLinkProof): boolean {
  return deps.settings.teamsBotSetupAdminIds.includes(`${p.tenantId}:${p.actorId}`);
}

async function requireSetupWorkspace(
  deps: ApiRouteDeps,
  workspaceId: string,
  tenantId: string,
): Promise<void> {
  const workspace = await getWorkspace(deps.db, workspaceId);
  if (workspace?.kind !== "shared") throw teamsConnectionRefused("shared_workspace_required");
  // A disconnected binding to another organization is released when setup
  // completes; only an active one keeps the workspace.
  const existing = await getWorkspaceTeamsInstallation(deps.db, workspaceId);
  if (existing && existing.tenant_id !== tenantId && existing.active)
    throw teamsConnectionRefused("workspace_linked_elsewhere");
}

/**
 * The Microsoft sign-in must belong to this exact setup (proof nonce, tenant,
 * Teams user, Opengeni person and workspace). Self-serve setup also proves a
 * tenant administrator; an operator-approved installer proves only that they
 * are the Teams user the setup link names.
 */
async function requireSetupSignIn(
  deps: ApiRouteDeps,
  p: TeamsLinkProof,
  grant: AccessGrant,
  microsoft: { code: string; state: string },
  purpose: "teams-admin-setup" | "teams-installer-setup",
): Promise<TeamsAdminIdentity> {
  const config = teamsAdminSignInConfig(deps);
  try {
    const state = verifyTeamsAdminState(config.stateSecret, microsoft.state);
    if (
      state.purpose !== purpose ||
      state.proofNonce !== p.nonce ||
      state.tenantId !== p.tenantId ||
      state.actorId !== p.actorId ||
      state.subjectId !== grant.subjectId ||
      state.workspaceId !== grant.workspaceId
    )
      throw new TeamsAdminProofError("state_mismatch");
    return await verifyTeamsAdminSignIn(config, state, microsoft.code, deps.teamsAdminSignInFetch);
  } catch (error) {
    if (!(error instanceof TeamsAdminProofError)) throw error;
    deps.observability?.info("Teams self-serve setup refused", { reason: error.code });
    throw teamsConnectionRefused(error.code);
  }
}

/**
 * Starts setup for a verified browser human who administers `grant`'s shared
 * workspace. Returns the Microsoft sign-in URL that proves a tenant
 * administrator or, for an installer the operator approved, only that they
 * are the Teams user the setup link names.
 */
export async function startTeamsSetupSignIn(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  setupToken: string,
): Promise<{ authorizationUrl: string | null }> {
  const p = setupProof(deps, setupToken);
  await requireSetupWorkspace(deps, grant.workspaceId, p.tenantId);
  const approved = operatorApprovedInstaller(deps, p);
  if (!approved && !teamsSelfServeSetupAvailable(deps.settings, p.tenantId))
    throw setupUnavailable(p.tenantId);
  // Microsoft can only prove a work or school identity.
  if (approved && !teamsSelfServeTenantAllowed(p.tenantId))
    throw teamsConnectionRefused("consumer_tenant");
  const config = teamsAdminSignInConfig(deps);
  const { token, state } = mintTeamsAdminState(config.stateSecret, {
    purpose: approved ? "teams-installer-setup" : "teams-admin-setup",
    proofNonce: p.nonce,
    tenantId: p.tenantId,
    actorId: p.actorId,
    subjectId: grant.subjectId,
    workspaceId: grant.workspaceId,
  });
  return { authorizationUrl: teamsAdminAuthorizationUrl(config, token, state) };
}

/**
 * Binds the Teams tenant to `grant`'s shared workspace for a verified browser
 * human who administers it, and links the installer. It needs the Microsoft
 * sign-in from `startTeamsSetupSignIn`: as a tenant administrator, or, for an
 * installer the operator approved, as the Teams user the setup link names.
 */
export async function completeTeamsSetup(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  input: {
    setupToken: string;
    microsoft?: { code: string; state: string } | undefined;
    /**
     * The installer's Opengeni account may be linked to another Teams account
     * in this workspace: remove only that link, after the administrator and
     * the binding are verified, so a refused setup changes nothing.
     */
    replaceOwnLink?: boolean | undefined;
    /** Who completes setup, audited when it releases the workspace's old binding. */
    audit?: DisconnectAuditActor | undefined;
  },
) {
  const { setupToken, microsoft, replaceOwnLink } = input;
  const p = setupProof(deps, setupToken);
  const approved = operatorApprovedInstaller(deps, p);
  let admin: TeamsAdminIdentity | null = null;
  if (approved) {
    // The installer's Teams account is linked below, so prove who they are
    // before anything else, as for any account link.
    if (!microsoft) throw teamsConnectionRefused("microsoft_sign_in_required");
    await requireSetupSignIn(deps, p, grant, microsoft, "teams-installer-setup");
  } else {
    if (!teamsSelfServeSetupAvailable(deps.settings, p.tenantId))
      throw setupUnavailable(p.tenantId);
    if (!microsoft) throw teamsConnectionRefused("microsoft_sign_in_required");
    // Prove the tenant administrator before revealing anything about the
    // tenant's existing binding.
    admin = await requireSetupSignIn(deps, p, grant, microsoft, "teams-admin-setup");
  }
  const workspace = await getWorkspace(deps.db, grant.workspaceId);
  if (workspace?.kind !== "shared") throw teamsConnectionRefused("shared_workspace_required");
  const existingTenant = await getTeamsInstallation(deps.db, p.tenantId);
  // A Global Administrator may move a disconnected binding to this workspace,
  // so a binding left behind by someone else never locks the organization out.
  // An active binding is never moved or replaced through self-serve setup.
  let release: TeamsInstallation | null = null;
  if (existingTenant && existingTenant.workspace_id !== grant.workspaceId) {
    if (existingTenant.active) throw teamsConnectionRefused("connected_elsewhere");
    if (!admin) throw teamsConnectionRefused("linked_elsewhere");
    if (
      !admin.roles.some((role) => role.toLowerCase() === TEAMS_ADMIN_ROLE_IDS.globalAdministrator)
    )
      throw teamsConnectionRefused("move_requires_global_admin");
    release = existingTenant;
  }
  // Self-serve setup connects a new organization or reconnects a paused
  // binding in its own workspace. It never replaces an active installation.
  if (!approved && existingTenant?.active) throw teamsConnectionRefused("already_connected");
  const existingWorkspace = await getWorkspaceTeamsInstallation(deps.db, grant.workspaceId);
  // The workspace's administrator may connect it to another organization once
  // its old one is disconnected: the old binding is released in the install
  // transaction. An active binding to another organization keeps it.
  const otherOrganization =
    existingWorkspace && existingWorkspace.tenant_id !== p.tenantId ? existingWorkspace : null;
  if (otherOrganization?.active) throw teamsConnectionRefused("workspace_linked_elsewhere");
  const releaseWorkspaceInactive = otherOrganization
    ? {
        installation: otherOrganization,
        audit: input.audit ?? {
          subjectId: grant.subjectId,
          source: "app" as const,
          principalKind: grant.principalKind ?? null,
        },
      }
    : null;
  const ownInstallation = otherOrganization ? null : existingWorkspace;
  // The old workspace's audit names the Microsoft administrator whose
  // authority moved the binding, not an Opengeni identity from elsewhere.
  const replaceInactive =
    release && admin
      ? {
          installation: release,
          audit: {
            subjectId: `microsoft:${admin.tenantId}:${admin.actorId}`,
            source: "app" as const,
            principalKind: "microsoft_global_administrator",
          },
        }
      : null;
  const install = () =>
    installTeamsBot(deps.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      tenantId: p.tenantId,
      actorId: p.actorId,
      subjectId: grant.subjectId,
      nonce: p.nonce,
      requireInactive: !approved,
      replaceInactive,
      releaseWorkspaceInactive,
    });
  try {
    try {
      await install();
    } catch (error) {
      if (
        !replaceOwnLink ||
        !ownInstallation ||
        teamsLinkConflict(error) !== "opengeni_account_linked"
      )
        throw error;
      // The conflicting link is the caller's own in this workspace's
      // installation, which is this tenant's. Nothing else is removed.
      await removeTeamsLink(deps.db, ownInstallation, grant.subjectId);
      await install();
    }
  } catch (error) {
    const cause = error as {
      constraint_name?: string;
      cause?: { constraint_name?: string };
      message?: string;
    };
    if (cause.message === "teams_tenant_already_bound")
      throw teamsConnectionRefused("linked_elsewhere");
    if (cause.message === "teams_installation_changed")
      throw teamsConnectionRefused("connection_changed");
    if (cause.message === "teams_installation_already_active")
      throw teamsConnectionRefused("already_connected");
    if (
      (cause.constraint_name ?? cause.cause?.constraint_name) ===
      "teams_bot_installations_workspace_id_key"
    )
      throw teamsConnectionRefused("workspace_linked_elsewhere");
    // One link per person on each side: the installer is told which side is
    // already linked, never to whom. The page offers to unlink their own.
    const conflict = teamsLinkConflict(error);
    if (conflict)
      throw teamsConnectionRefused(
        conflict === "proof_used"
          ? "setup_link_used"
          : conflict === "other"
            ? "connection_changed"
            : conflict,
      );
    throw error;
  }
  deps.observability?.info("Teams organization connected", {
    method: approved ? "operator_approved" : "tenant_administrator",
    movedDisconnectedBinding: Boolean(replaceInactive),
    releasedOtherOrganization: Boolean(releaseWorkspaceInactive),
  });
  if (p.conversation) {
    const conversation = p.conversation;
    void runtime(deps)
      .then((bot) => confirmTeamsSetup(bot, conversation))
      .catch(() => deps.observability?.info("Teams setup confirmation not delivered", {}));
  }
  return await status(deps, grant.workspaceId, grant.subjectId);
}
