import type { Settings } from "@opengeni/config";
import { type AccessGrant, currentFirstPartyToolIdentity } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  actsWithAccessGivenByPerson,
  externalActorContinuationForAuthorization,
  hasPermission,
  isVerifiedDelegatedHumanAuthorization,
  isVerifiedOrganizationServiceAuthorization,
  outsideAgentReach,
  requireResolvedAccessGrantAuthorization,
  siteViewerForGrant,
} from "@opengeni/core";
import {
  WorkspaceArtifactNotFoundError,
  type buildConnectionTokenResolver,
  getWorkspaceArtifactContentRef,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { isPublishedSiteToolAuthorization } from "../site-publishing/page-tool-authority";
import type { TargetAuthorityFence } from "../workspace-tool-target-fence";
import type { WorkspaceSiteToolContext, WorkspaceToolGatewayAuthorization } from "./types";

export function grantUsesAttemptScopedMcp(grant: AccessGrant): boolean {
  return (
    grant.principalKind === "agent_attempt" ||
    grant.metadata?.delegated === true ||
    typeof grant.metadata?.sessionId === "string"
  );
}

export function requireWorkspaceToolGatewayGrant(grant: AccessGrant): void {
  if (
    grantUsesAttemptScopedMcp(grant) ||
    (grant.principalKind !== undefined && grant.principalKind !== "human_session")
  ) {
    throw new HTTPException(403, { message: "current-human tool access required" });
  }
}

export function requireWorkspaceToolGatewayAuthorization(
  authorization: WorkspaceToolGatewayAuthorization,
): AccessGrant {
  if (isPublishedSiteToolAuthorization(authorization)) return authorization.grant;
  const grant = requireResolvedAccessGrantAuthorization(
    authorization,
    authorization.grant.workspaceId,
  );
  if (isVerifiedOrganizationServiceAuthorization(authorization)) {
    if (grantUsesAttemptScopedMcp(grant))
      throw new HTTPException(403, {
        message: "service tool access cannot carry attempt authority",
      });
    return grant;
  }
  requireWorkspaceToolGatewayGrant(grant);
  if (
    !authorization.canonicalManagedHumanSession &&
    !authorization.canonicalLocalHumanSession &&
    !isVerifiedDelegatedHumanAuthorization(authorization) &&
    !externalActorContinuationForAuthorization(authorization)
  ) {
    throw new HTTPException(403, { message: "current-human tool access required" });
  }
  return grant;
}

/**
 * An approval capability records one person's consent to one call. A verified
 * organization service key may call tools, but there is no person behind it to
 * consent, so it cannot approve its own calls. A host approves as the verified
 * external actor whose approval UI it showed.
 */
export function requireWorkspaceToolApprovalAuthorization(
  authorization: WorkspaceToolGatewayAuthorization,
): AccessGrant {
  const grant = requireWorkspaceToolGatewayAuthorization(authorization);
  if (
    isPublishedSiteToolAuthorization(authorization) ||
    isVerifiedOrganizationServiceAuthorization(authorization)
  ) {
    throw new HTTPException(403, { message: "tool approval requires a person" });
  }
  // A coding agent connected as the person asks; the person decides, in the
  // Opengeni app. Its retry then claims the stored approval.
  if (outsideAgentReach(grant)) {
    throw new HTTPException(403, {
      message:
        "Connected agents can't approve tool calls. The person approves this call in Opengeni, from the link tool_call returned.",
    });
  }
  return grant;
}

/**
 * Approving or declining an outside client's sign-in to a workspace is a
 * person's own decision: it creates access that lasts beyond this request. A
 * service key, a personal key and an agent acting for someone don't make it.
 * A person signed in to the app or through an embedding host does.
 */
export function requireWorkspaceSignInDecisionAuthorization(
  authorization: WorkspaceToolGatewayAuthorization,
): AccessGrant {
  const grant = requireWorkspaceToolGatewayAuthorization(authorization);
  if (
    isPublishedSiteToolAuthorization(authorization) ||
    isVerifiedOrganizationServiceAuthorization(authorization) ||
    actsWithAccessGivenByPerson(authorization)
  ) {
    throw new HTTPException(403, {
      message:
        "Only a signed-in person can approve or decline this sign-in, not a key or an agent.",
    });
  }
  return grant;
}

/** Keep live caller authority independent of native connection acquisition and refresh. */
export function withWorkspaceConnectionAuthorization(
  resolve: ReturnType<typeof buildConnectionTokenResolver>,
  reauthorize?: () => Promise<void>,
): ReturnType<typeof buildConnectionTokenResolver> {
  if (!reauthorize) return resolve;
  return async (input) => {
    await reauthorize();
    const result = await resolve(input);
    await reauthorize();
    if (result.status !== "ok") return result;
    return {
      ...result,
      authorizeProviderRequest: async () => {
        try {
          await reauthorize();
          const allowed = result.authorizeProviderRequest
            ? await result.authorizeProviderRequest()
            : true;
          await reauthorize();
          return allowed;
        } catch {
          return false;
        }
      },
    };
  };
}

/**
 * Credential boundary of a fenced targeted request. Before an execution-mode
 * resolve (which may refresh a token or record use) only the live caller is
 * checked. The returned hook runs immediately before one physical provider
 * request: the native hook, then (targeted) a non-refreshing native preflight
 * that must still name the same connection version, then one full fence
 * evaluation, the hook's last step. A hook retained past the request scope
 * reads nothing.
 */
export function withTargetFenceConnectionAuthorization(
  resolve: ReturnType<typeof buildConnectionTokenResolver>,
  fence: Pick<TargetAuthorityFence, "caller" | "allows" | "assertOpen">,
  options: { preflight: boolean },
): ReturnType<typeof buildConnectionTokenResolver> {
  return async (input) => {
    await fence.caller();
    const result = await resolve(input);
    if (result.status !== "ok") return result;
    return {
      ...result,
      authorizeProviderRequest: async () => {
        try {
          fence.assertOpen();
          if (result.authorizeProviderRequest && !(await result.authorizeProviderRequest()))
            return false;
          if (options.preflight) {
            const live = await resolve({
              ...input,
              forceRefresh: false,
              credentialResolutionMode: "preflight",
            });
            if (
              live.status !== "ok" ||
              live.connectionId !== result.connectionId ||
              live.connectionVersion !== result.connectionVersion ||
              (live.authorizeProviderRequest && !(await live.authorizeProviderRequest()))
            )
              return false;
          }
        } catch {
          return false;
        }
        return await fence.allows();
      },
    };
  };
}

export function workspaceToolGatewaySettingsForGrant(
  settings: Settings,
  grant: AccessGrant,
  allowedIdentities?: readonly { serverId: string; toolName: string }[],
): Settings {
  const allowedServerIds = allowedIdentities
    ? new Set(allowedIdentities.map((identity) => identity.serverId))
    : null;
  return {
    ...settings,
    mcpServers: settings.mcpServers.filter((server) => {
      if (allowedServerIds && !allowedServerIds.has(server.id)) return false;
      if (server.id === "docs" && !hasPermission(grant.permissions, "documents:search")) {
        return false;
      }
      if (server.id === "files" && !hasPermission(grant.permissions, "files:read")) return false;
      return true;
    }),
  };
}

/** A saved Site version, only when the caller can see the Site. */
export type WorkspaceSiteVersionResolver = (
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  artifactId: string,
  versionId: string,
) => Promise<{
  status: Awaited<ReturnType<typeof getWorkspaceArtifactContentRef>>["status"];
  version: Pick<
    Awaited<ReturnType<typeof getWorkspaceArtifactContentRef>>["version"],
    "id" | "requestedTools"
  >;
}>;

const resolveVisibleSiteVersion: WorkspaceSiteVersionResolver = async (
  db,
  grant,
  artifactId,
  versionId,
) =>
  await getWorkspaceArtifactContentRef(
    db,
    grant.workspaceId,
    await siteViewerForGrant(db, grant),
    artifactId,
    versionId,
  );

export async function requireWorkspaceSiteToolAuthorization(
  db: ApiRouteDeps["db"],
  grant: AccessGrant,
  context: WorkspaceSiteToolContext,
  resolveVersion: WorkspaceSiteVersionResolver = resolveVisibleSiteVersion,
): Promise<void> {
  try {
    const { status, version } = await resolveVersion(
      db,
      grant,
      context.siteArtifactId,
      context.siteVersionId,
    );
    const declared = currentFirstPartyToolIdentity(context.declaredIdentity ?? context.identity);
    const requested = version.requestedTools
      .map(currentFirstPartyToolIdentity)
      .some(
        (identity) =>
          identity.serverId === declared.serverId && identity.toolName === declared.toolName,
      );
    if (status !== "active" || version.id !== context.siteVersionId || !requested) {
      throw new HTTPException(403, { message: "site_tool_not_authorized" });
    }
  } catch (error) {
    if (error instanceof WorkspaceArtifactNotFoundError) {
      throw new HTTPException(403, { message: "site_tool_not_authorized" });
    }
    throw error;
  }
}

/** The other workspaces the caller's own turned-on accounts live in, by
 * connection id. Only accounts the caller owns qualify; a colleague's or a
 * shared account never redirects a credential read to another workspace. */
export function ownAccountHomeWorkspaces(
  bindings: readonly {
    connectionId: string;
    subjectScope: string;
    ownerSubjectId?: string | null;
    originWorkspaceId: string;
  }[],
  caller: { subjectId: string; workspaceId: string },
): Map<string, string> {
  return new Map(
    bindings
      .filter(
        (binding) =>
          binding.subjectScope === "subject" &&
          binding.ownerSubjectId === caller.subjectId &&
          binding.originWorkspaceId !== caller.workspaceId,
      )
      .map((binding) => [binding.connectionId, binding.originWorkspaceId]),
  );
}
