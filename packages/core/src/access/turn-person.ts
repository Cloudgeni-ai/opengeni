import {
  type AccessGrant,
  FIRST_PARTY_TOOL_AUTHORIZATION,
  type FirstPartyMcpToolName,
  type FirstPartyToolAuthorization,
  type Permission,
  WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
  normalizePermission,
} from "@opengeni/contracts";
import {
  EXTERNAL_CONVERSATION_PERMISSIONS,
  EXTERNAL_PERSONAL_SETUP_PERMISSIONS,
} from "@opengeni/contracts/external-member-defaults";
import { explicitPermissionSets, type TurnPerson, turnPersonLimits } from "./access-context";
import { hasPermission, withheldFromTurnPerson } from "./permission-checks";

/**
 * An external person whose membership holds exactly one of the SDK's two
 * default lists: they say how the person chats, not what their agent may do,
 * which the host app chose with the chat. Any other list was chosen for that
 * person and limits them. When a default changes, people added earlier still
 * hold the old list, so the old one must stay recognised here.
 */
function holdsUnchosenExternalDefaults(person: TurnPerson): boolean {
  if (!person.subjectId.startsWith("external_user:")) return false;
  const held = new Set<Permission>(person.permissions);
  return [EXTERNAL_CONVERSATION_PERMISSIONS, EXTERNAL_PERSONAL_SETUP_PERMISSIONS].some(
    (defaults) =>
      held.size === defaults.length && defaults.every((permission) => held.has(permission)),
  );
}

/**
 * Kept whatever the person holds. `codemode:call` says what kind of credential
 * this is, not what it may do: each call it makes is checked on its own. The
 * organization's powers are already limited to what the person holds in the
 * organization (`agentTurnInitiatorOrganizationPermissions`).
 */
const NOT_LIMITED_BY_MEMBERSHIP = new Set<Permission>([
  "codemode:call",
  ...WORKSPACE_KEY_ACCOUNT_LITERAL_PERMISSIONS,
]);

/**
 * Limit an agent attempt's grant to what the person its turn works for may do
 * now. A chat keeps the permissions it started with, so without this a person
 * whose access was narrowed would keep their old rights through their chats
 * and schedules. The grant object is the request's own, so every check made
 * later in the request sees the limit. Tool lists are built before it applies:
 * what the model was shown never changes with it.
 */
export function limitGrantToTurnPerson(grant: AccessGrant, person: TurnPerson | null): void {
  if (!person || holdsUnchosenExternalDefaults(person)) return;
  const own = turnPersonLimits.get(grant)?.own ?? grant.permissions;
  const personHolds = (permission: Permission) =>
    NOT_LIMITED_BY_MEMBERSHIP.has(permission) ||
    hasPermission(person.permissions, permission) ||
    hasPermission(person.permissions, normalizePermission(permission) as Permission);
  const kept = own.filter(personHolds);
  // A broad permission the person lacks (`workspace:admin`, `secrets:write`)
  // still covers the narrower ones they do hold.
  const narrower = person.permissions.filter(
    (permission) =>
      !NOT_LIMITED_BY_MEMBERSHIP.has(permission) &&
      hasPermission(own, permission, grant.permissionMode) &&
      !hasPermission(kept, permission, grant.permissionMode),
  );
  const limited = [...kept, ...narrower];
  if (explicitPermissionSets.has(own)) explicitPermissionSets.add(limited);
  turnPersonLimits.set(grant, { own, person });
  grant.permissions = limited;
}

/**
 * What a child chat or a schedule may inherit from the agent that makes it: the
 * agent's own permissions, before the limit of the person its turn works for.
 * That limit is applied again at each call the child or the run makes, so
 * storing it would keep a person's narrowed access after they got it back.
 */
export function permissionsToHandOn(grant: AccessGrant): Permission[] {
  return turnPersonLimits.get(grant)?.own ?? grant.permissions;
}

/** Apply the limit a request's grant carries to a fresh copy of that grant. */
export function carryTurnPersonLimit(from: AccessGrant | undefined, to: AccessGrant): void {
  const limited = from && turnPersonLimits.get(from);
  if (limited) limitGrantToTurnPerson(to, limited.person);
}

/**
 * Tools that only end or pause the chat's own work. They stay usable, so a
 * chat whose person lost a permission can still stop cleanly.
 */
const ALWAYS_USABLE_TOOLS: ReadonlySet<string> = new Set<FirstPartyMcpToolName>([
  "goal_complete",
  "goal_pause",
  "wait_for_input",
]);

/**
 * The permission this first-party tool needs that the turn's person no longer
 * gives it, or null when the call may go on.
 */
export function toolPermissionWithheldFromTurnPerson(
  grant: AccessGrant,
  toolName: FirstPartyMcpToolName,
): Permission | null {
  if (!turnPersonLimits.has(grant) || ALWAYS_USABLE_TOOLS.has(toolName)) return null;
  const policy: FirstPartyToolAuthorization = FIRST_PARTY_TOOL_AUTHORIZATION[toolName];
  const missing = policy.allOf?.find((permission) => withheldFromTurnPerson(grant, permission));
  if (missing) return missing;
  if (!policy.anyOf || policy.anyOf.some((held) => hasPermission(grant.permissions, held)))
    return null;
  return policy.anyOf.find((permission) => withheldFromTurnPerson(grant, permission)) ?? null;
}
