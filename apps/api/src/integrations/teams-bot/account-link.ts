import type { AccessGrant } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  managedHumanSubjectForRequest,
  requireAccessContext,
  requireAccessGrant,
  requireAccessGrantAuthorization,
} from "@opengeni/core";
import {
  type TeamsInstallation,
  getWorkspaceTeamsInstallation,
  linkTeamsActor,
  namedSubjectIsActiveOrganizationMember,
} from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { isAgentActingAsPerson } from "../../http/acting-person";
import {
  TeamsAdminProofError,
  type TeamsAdminSignInConfig,
  mintTeamsAdminState,
  teamsAdminAuthorizationUrl,
  teamsSelfServeTenantAllowed,
  verifyTeamsAdminSignIn,
  verifyTeamsAdminState,
} from "../teams-admin-proof";
import { type TeamsLinkProof, teamsTenantEnabled } from "../teams-protocol";
import {
  teamsConnectionRefused,
  teamsLinkConflict,
  teamsLinkIdentityMismatch,
} from "../teams-setup-refusals";
import { configuredBase, proof } from "./context";

export async function browserHuman(c: Context, deps: ApiRouteDeps) {
  if (c.req.header("authorization"))
    throw new HTTPException(401, {
      message: "Sign in with your Opengeni account to connect Teams.",
    });
  const authorization = await requireAccessGrantAuthorization(c, deps, c.req.param("workspaceId")!);
  if (!authorization.canonicalManagedHumanSession)
    throw new HTTPException(403, { message: "A signed-in human account is required." });
  return authorization.grant;
}

/**
 * The signed-in person removing Teams, or an agent acting as them. Removing
 * proves nothing at Microsoft, so the workspace grant each route requires next
 * decides, as for the browser.
 */
export async function requireTeamsRemover(c: Context, deps: ApiRouteDeps): Promise<void> {
  if (!isAgentActingAsPerson(c)) await browserHuman(c, deps);
}

/**
 * The signed-in person linking their Teams account in an installation's
 * workspace. Without workspace routing they need to start chats there. With
 * it, linking is an organization matter (any active full member, checked
 * with the proof), so only a signed-in human browser session is required.
 */
export async function teamsLinker(c: Context, deps: ApiRouteDeps): Promise<TeamsLinker> {
  if (!deps.settings.teamsWorkspaceRoutingEnabled) {
    const human = await browserHuman(c, deps);
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId")!, "sessions:create");
    if (grant.subjectId !== human.subjectId) throw new HTTPException(403);
    return grant;
  }
  if (c.req.header("authorization"))
    throw new HTTPException(401, {
      message: "Sign in with your Opengeni account to link Teams.",
    });
  // Unauthenticated requests still get a 401 here.
  await requireAccessContext(c, deps);
  // Only a person signed in to Opengeni themselves in their browser links
  // their Teams account: never a delegated person (an agent's app actions, a
  // published Site's viewer), a key or a service.
  const subjectId = await managedHumanSubjectForRequest(c, deps);
  if (!subjectId)
    throw new HTTPException(403, { message: "A signed-in human account is required." });
  return { subjectId, workspaceId: c.req.param("workspaceId")! };
}

export function teamsAdminSignInConfig(deps: ApiRouteDeps): TeamsAdminSignInConfig {
  return {
    clientId: deps.settings.teamsBotClientId!,
    clientSecret: deps.settings.teamsBotClientSecret!,
    stateSecret: deps.settings.integrationsStateSecret!,
    redirectUri: new URL("/teams/connect", configuredBase(deps)).toString(),
  };
}

/** Who is linking, and the installation workspace the link is for. */
type TeamsLinker = Pick<AccessGrant, "subjectId" | "workspaceId">;

/**
 * The account-link proof, when it belongs to the linker's workspace and its
 * current installation. With workspace routing the linker must be an active
 * full member of the installation's organization (read live), as for a Slack
 * link by organization membership; without it, their grant in the
 * installation's workspace already decided.
 */
async function currentLinkProof(
  deps: ApiRouteDeps,
  grant: TeamsLinker,
  token: string,
): Promise<{ p: TeamsLinkProof; i: TeamsInstallation }> {
  const p = proof(deps, token);
  const i = await getWorkspaceTeamsInstallation(deps.db, grant.workspaceId);
  if (
    p.purpose !== "link" ||
    p.workspaceId !== grant.workspaceId ||
    !i?.active ||
    i.tenant_id !== p.tenantId ||
    i.generation !== p.generation ||
    !teamsTenantEnabled(deps.settings, p.tenantId)
  )
    throw new HTTPException(403, {
      message: "This Teams link does not match the current workspace installation.",
    });
  if (
    deps.settings.teamsWorkspaceRoutingEnabled &&
    !(await namedSubjectIsActiveOrganizationMember(deps.db, {
      accountId: i.account_id,
      subjectId: grant.subjectId,
    }))
  )
    throw teamsConnectionRefused("link_not_organization_member");
  return { p, i };
}

/**
 * Starts the Microsoft sign-in that proves the person opening an account link
 * is the Teams user it names. Any member can link their own Teams account, so
 * it needs no administrator role.
 */
export async function startTeamsLinkSignIn(
  deps: ApiRouteDeps,
  grant: TeamsLinker,
  token: string,
): Promise<{ authorizationUrl: string }> {
  const { p } = await currentLinkProof(deps, grant, token);
  if (!teamsSelfServeTenantAllowed(p.tenantId))
    throw teamsConnectionRefused("link_consumer_tenant");
  const config = teamsAdminSignInConfig(deps);
  const { token: stateToken, state } = mintTeamsAdminState(config.stateSecret, {
    purpose: "teams-account-link",
    proofNonce: p.nonce,
    tenantId: p.tenantId,
    actorId: p.actorId,
    subjectId: grant.subjectId,
    workspaceId: grant.workspaceId,
  });
  return { authorizationUrl: teamsAdminAuthorizationUrl(config, stateToken, state) };
}

/**
 * The Microsoft sign-in must belong to this exact link (proof nonce, tenant,
 * Teams user, Opengeni person and workspace) and be that Teams user: `tid` and
 * `oid` equal the link's tenant and Teams user.
 */
async function requireLinkedMicrosoftIdentity(
  deps: ApiRouteDeps,
  p: TeamsLinkProof,
  grant: TeamsLinker,
  microsoft: { code: string; state: string },
): Promise<void> {
  const config = teamsAdminSignInConfig(deps);
  try {
    const state = verifyTeamsAdminState(config.stateSecret, microsoft.state);
    if (
      state.purpose !== "teams-account-link" ||
      state.proofNonce !== p.nonce ||
      state.tenantId !== p.tenantId ||
      state.actorId !== p.actorId ||
      state.subjectId !== grant.subjectId ||
      state.workspaceId !== grant.workspaceId
    )
      throw new TeamsAdminProofError("state_mismatch");
    await verifyTeamsAdminSignIn(config, state, microsoft.code, deps.teamsAdminSignInFetch);
  } catch (error) {
    if (!(error instanceof TeamsAdminProofError)) throw error;
    deps.observability?.info("Teams account link refused", { reason: error.code });
    switch (error.code) {
      case "tenant_mismatch":
      case "user_mismatch":
        throw teamsLinkIdentityMismatch(p.actorName, error.signedInAs);
      case "consumer_tenant":
        throw teamsConnectionRefused("link_consumer_tenant");
      case "state_invalid":
      case "state_expired":
      case "state_mismatch":
        throw teamsConnectionRefused("link_sign_in_expired");
      default:
        throw teamsConnectionRefused("link_sign_in_failed");
    }
  }
}

/**
 * Links the signed-in person to the Teams account a link proof names, in the
 * workspace's current installation, once a Microsoft sign-in from
 * `startTeamsLinkSignIn` proves they are that Teams user. A link proof alone
 * is not enough: whoever it is forwarded to can't link someone else's Teams
 * account to themselves. One Teams account per Opengeni account in a
 * workspace and one Opengeni account per Teams account: a conflict says which
 * side is already linked, never to whom.
 */
export async function linkTeamsAccount(
  deps: ApiRouteDeps,
  grant: TeamsLinker,
  input: { token: string; microsoft?: { code: string; state: string } | undefined },
) {
  const { p, i } = await currentLinkProof(deps, grant, input.token);
  if (!input.microsoft) throw teamsConnectionRefused("link_sign_in_required");
  // Prove the Teams identity before revealing anything about existing links.
  await requireLinkedMicrosoftIdentity(deps, p, grant, input.microsoft);
  try {
    await linkTeamsActor(deps.db, i, {
      actorId: p.actorId,
      subjectId: grant.subjectId,
      nonce: p.nonce,
    });
  } catch (error) {
    const conflict =
      (error as { message?: unknown } | null)?.message === "teams_installation_changed"
        ? "other"
        : teamsLinkConflict(error);
    if (!conflict) throw error;
    throw teamsConnectionRefused(
      conflict === "proof_used"
        ? "link_used"
        : conflict === "other"
          ? "link_changed"
          : conflict === "opengeni_account_linked"
            ? "link_opengeni_account_linked"
            : conflict,
    );
  }
}
