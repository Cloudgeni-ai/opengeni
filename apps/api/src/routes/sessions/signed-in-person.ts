import type { Settings } from "@opengeni/config";
import type { AccessGrant } from "@opengeni/contracts";
import { type AccessGrantAuthorization, turnAppActionGrant } from "@opengeni/core";

/**
 * Whether this request is a person deciding for themselves: signed in to the
 * app, or in an embed the deployment opted in. The same rule that decides
 * whether a message may confirm app-action changes; a key, chat integration or
 * other token with this identity can't.
 */
export function decidesAsSignedInPerson(
  settings: Settings,
  grant: AccessGrant,
  authorization: AccessGrantAuthorization | null | undefined,
): boolean {
  return (
    turnAppActionGrant({
      grant,
      authorization,
      delegatedSignInChangesEnabled: settings.delegatedSignInAppActionChangesEnabled === true,
      // Only `changes` is read here; nothing is frozen.
      workspaceSettings: false,
    })?.changes === "confirm"
  );
}
