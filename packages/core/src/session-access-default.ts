import {
  organizationAccessPresetPermissions,
  type AccessGrant,
  type Permission,
} from "@opengeni/contracts";
import { WORKSPACE_ACCESS_WITHHOLDS } from "@opengeni/contracts/app-action-workspace-access";
import { permissionSetCovers } from "@opengeni/contracts/personal-integration-setup";

import type { AccessGrantAuthorization } from "./access";
import { authorizationContexts } from "./access/access-context";
import { organizationWorkspaceInScope } from "./access/api-key";
import {
  delegatedHumanAccessSetting,
  inChatPersonProofs,
  workspaceExternalPersonProofs,
} from "./access/delegated-human";
import { currentSiteSessionOrigin } from "./site-session-origin";

// Everything but what only the organization can give, which full access in a
// workspace asks for too.
const EVERYTHING_HERE: readonly Permission[] = organizationAccessPresetPermissions("full").filter(
  (permission) => !WORKSPACE_ACCESS_WITHHOLDS.includes(permission),
);

/**
 * The person whose choice for new sessions (see applySessionAccessDefault)
 * this request may carry to the session it starts, or null. It never gives a
 * session more than the request could do there itself:
 *
 * - the person, signed in to the app;
 * - their own agent when it has everything they can do in this workspace, as a
 *   chat with full access here has, or when they allowed this very change in
 *   their chat.
 *
 * An agent or personal key with less, an embed, a chat integration, a child
 * session and a page's own code, whoever looks at it, start one that asks.
 */
export function sessionAccessDefaultPerson(
  grant: AccessGrant,
  authorization: AccessGrantAuthorization | null | undefined,
): string | null {
  const metadata = grant.metadata ?? {};
  if (
    currentSiteSessionOrigin() ||
    grant.principalKind !== "human_session" ||
    grant.serviceInitiator ||
    grant.serviceInitiatorContext ||
    metadata.sessionId !== undefined ||
    metadata.turnId !== undefined ||
    metadata.attemptId !== undefined ||
    !authorization?.contextIntegrity ||
    authorization.grant.subjectId !== grant.subjectId ||
    authorization.grant.workspaceId !== grant.workspaceId
  )
    return null;
  if (authorization.canonicalManagedHumanSession || authorization.canonicalLocalHumanSession)
    return grant.subjectId;
  const context = authorizationContexts.get(authorization);
  const agent = context ? delegatedHumanAccessSetting(context) : null;
  if (!agent || workspaceExternalPersonProofs.has(agent)) return null;
  if (inChatPersonProofs.has(agent)) return grant.subjectId;
  return organizationWorkspaceInScope(agent.workspaceScope, grant.workspaceId) &&
    EVERYTHING_HERE.every((permission) => permissionSetCovers(agent.permissions, permission))
    ? grant.subjectId
    : null;
}
