import { Permission, type AccessGrant } from "@opengeni/contracts";
import type { TurnAppActionGrant } from "@opengeni/db";
import {
  hasLiteralPermission,
  hasPermission,
  workspaceSettingsAuthorized,
  type AccessGrantAuthorization,
} from "./access";
import { authorizationContexts } from "./access/access-context";
import {
  delegatedHumanAccessSetting,
  workspaceExternalPersonProofs,
} from "./access/delegated-human";
import {
  authorizationWorkspaceLimit,
  delegatedHumanWorkspaceLimit,
} from "./access/workspace-limit";
import type { ApiRouteDeps } from "./dependencies";

/** The person's personal key or connected agent, limited to selected workspaces. */
function sentWithLimitedCredential(authorization: AccessGrantAuthorization): boolean {
  const context = authorizationContexts.get(authorization);
  const setting = context ? delegatedHumanAccessSetting(context) : null;
  return (
    setting !== null &&
    !workspaceExternalPersonProofs.has(setting) &&
    delegatedHumanWorkspaceLimit(setting).kind === "selected"
  );
}

/**
 * Whether the request came through access somebody was given to act as this
 * person: their personal key, a connected agent, their chat's agent, or a
 * published Site. What it says is not known to be the person's own words. A
 * sign-in to the app and an embed's token carry no such access.
 */
export function actsWithAccessGivenByPerson(authorization: AccessGrantAuthorization): boolean {
  const context = authorizationContexts.get(authorization);
  return !!context && delegatedHumanAccessSetting(context) !== null;
}

/**
 * What a message's turn may do through app actions, frozen when the message
 * is accepted (see resolveSessionAppActionAuthority):
 *
 * - Only a person's own message gets one; agents, API keys and services get
 *   none, so their turns run no app actions.
 * - Changes wait for that person's confirmation in the chat only when they
 *   sent the message signed in to the app itself. Any other accepted person
 *   sign-in is delegated (an embed's host-issued token, an external user,
 *   another integration's person token): someone else vouches for who the
 *   person is, so changes stay off unless the deployment turned on
 *   delegated-sign-in changes, which covers all of them; reads still work.
 *   The person's own key or agent limited to selected workspaces never turns
 *   changes on: they could reach further than it may.
 * - It never carries more than the request itself could do: the workspace
 *   grant and, for organization-level actions, the account grant it was
 *   resolved with, plus `workspace:admin` exactly when that request could
 *   change this workspace's settings (`workspaceSettings`, from
 *   workspaceSettingsAuthorized): a Personal workspace's owner holds no
 *   admin grant there, but configures it like one, and so does their chat.
 * - A credential limited to selected workspaces never passes on
 *   `account:admin`, which reads every workspace (Console, for example).
 */
export function turnAppActionGrant(input: {
  grant: AccessGrant;
  authorization?: AccessGrantAuthorization | null | undefined;
  delegatedSignInChangesEnabled: boolean;
  /** workspaceSettingsAuthorized for this same request and its workspace. */
  workspaceSettings: boolean;
}): TurnAppActionGrant | null {
  const { grant, authorization } = input;
  const metadata = grant.metadata ?? {};
  if (
    grant.principalKind !== "human_session" ||
    grant.serviceInitiator ||
    grant.serviceInitiatorContext ||
    metadata.turnId !== undefined ||
    metadata.attemptId !== undefined ||
    !authorization?.contextIntegrity ||
    authorization.grant.subjectId !== grant.subjectId ||
    authorization.grant.workspaceId !== grant.workspaceId
  ) {
    return null;
  }
  const signedIn =
    authorization.canonicalManagedHumanSession || authorization.canonicalLocalHumanSession;
  const account = authorization.accountGrant;
  const limited = authorizationWorkspaceLimit(authorization).kind === "selected";
  return {
    subjectId: grant.subjectId,
    changes:
      signedIn || (input.delegatedSignInChangesEnabled && !sentWithLimitedCredential(authorization))
        ? "confirm"
        : "none",
    permissions: Permission.options.filter(
      (permission) =>
        !(limited && permission === "account:admin") &&
        (hasPermission(grant.permissions, permission, grant.permissionMode) ||
          (account !== null &&
            account.accountId === grant.accountId &&
            hasLiteralPermission(account.permissions, permission)) ||
          (permission === "workspace:admin" && input.workspaceSettings)),
    ),
  };
}

/** {@link turnAppActionGrant} for one accepted request, typed or spoken in a live voice call. */
export async function resolveTurnAppActionGrant(
  deps: Pick<ApiRouteDeps, "db" | "settings">,
  input: {
    grant: AccessGrant;
    authorization?: AccessGrantAuthorization | null | undefined;
    workspaceId: string;
  },
): Promise<TurnAppActionGrant | null> {
  const { grant, authorization, workspaceId } = input;
  return turnAppActionGrant({
    grant,
    authorization,
    delegatedSignInChangesEnabled: deps.settings.delegatedSignInAppActionChangesEnabled === true,
    workspaceSettings:
      !!authorization && (await workspaceSettingsAuthorized(deps, authorization, workspaceId)),
  });
}
