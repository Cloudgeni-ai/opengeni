/**
 * "Runs as: The workspace" (docs/scheduled-task-access.md, Who owns a
 * schedule). A signed-in person may create a schedule nobody owns, like one an
 * API key creates: its runs use service authority with workspace connections
 * and secrets only, nobody can be notified from them, and anyone holding
 * `scheduled_tasks:manage` may change or run it.
 *
 * The person who set it up is kept as the creator's label and in an audit
 * row, never as an authority subject: the stored creator is a service subject
 * of the task's own (`scheduledTaskWorkspaceRunSubjectId`), so no scoped
 * lookup a run makes (machines, Sandbox Environments, personal resource
 * authority, subscription pools, connector accounts) can resolve anything of
 * that person's.
 */
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type AccessGrant,
  type Permission,
  type ResourceRef,
  type ScheduledTaskAgentConfig,
} from "@opengeni/contracts";
import {
  canonicalSecretPermissions,
  getScheduledTaskCreatorPolicy,
  getWorkspaceUsage,
  recordAuditEvent,
  requireWorkspace,
  type Database,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  hasPermission,
  hasVerifiedOwningUserAuthorization,
  type AccessGrantAuthorization,
} from "../access";
import { personalConnectionDelegationSourceForGrant } from "./personal-connection-delegations";
import { scheduledTaskViewerSubjectForGrant } from "./scheduled-task-audience";

/**
 * A signed-in person: the canonical managed cookie session (or a verified
 * external owning user) or the exact built-in local human. Provenance stamps,
 * never grant shape; API keys, services, delegated bearers and agent attempts
 * do not qualify.
 */
export function isSignedInSchedulePerson(
  authorization: AccessGrantAuthorization,
  workspaceId: string,
): boolean {
  const { grant } = authorization;
  if (grant.workspaceId !== workspaceId) return false;
  if (
    authorization.canonicalLocalHumanSession &&
    authorization.contextIntegrity &&
    authorization.authenticatedSubjectId === grant.subjectId &&
    grant.principalKind === "human_session" &&
    grant.metadata?.delegated !== true &&
    !grant.serviceInitiator
  )
    return true;
  return (
    hasVerifiedOwningUserAuthorization(authorization) &&
    personalConnectionDelegationSourceForGrant(grant).kind === "subject"
  );
}

export const SCHEDULED_TASK_WORKSPACE_RUN_AUDIT_ACTION = "scheduled_task.created_as_workspace";

export const SCHEDULED_TASK_WORKSPACE_RUN_AGENT_MESSAGE =
  "Only a signed-in person can make a schedule run as the workspace. Agents can't choose it.";

/**
 * The service subject a workspace-run schedule records as its creator. It is
 * the task's own and names no person, so it never matches anyone's personal
 * resources.
 */
export function scheduledTaskWorkspaceRunSubjectId(taskId: string): string {
  return `scheduled-task:${taskId}`;
}

/**
 * Who may ask for `runAs: "workspace"`: a signed-in person holding
 * `scheduled_tasks:manage`, or a key or service whose schedules are ownerless
 * anyway (the choice then changes nothing; a delegated bearer's schedules are
 * ownerless too). Agents and anyone else acting for a person get 403.
 */
export function requireScheduledTaskWorkspaceRunAuthor(input: {
  authorization: AccessGrantAuthorization | undefined;
  grant: AccessGrant;
  /** The creator would already be a service with no owner (a key or service). */
  ownerlessAnyway: boolean;
}): void {
  if (!hasPermission(input.grant.permissions, "scheduled_tasks:manage", input.grant.permissionMode))
    throw new HTTPException(403, {
      message: "You need permission to manage automations to make one run as the workspace.",
    });
  if (input.ownerlessAnyway) return;
  if (
    !input.authorization ||
    input.authorization.grant !== input.grant ||
    !isSignedInSchedulePerson(input.authorization, input.grant.workspaceId)
  )
    throw new HTTPException(403, { message: SCHEDULED_TASK_WORKSPACE_RUN_AGENT_MESSAGE });
}

const WORKSPACE_RUN = "A schedule that runs as the workspace";

/**
 * Where a person may make one. A Personal workspace's connections are that
 * person's own, so nothing there can run as "the workspace". Nor can someone
 * whose own usage allowance an admin limits: runs nobody owns are counted only
 * against the workspace's allowance, so the schedule would step around theirs.
 * Workspace admins can change their own allowance, so theirs doesn't stop them.
 */
export async function assertWorkspaceRunAllowedHere(
  db: Database,
  grant: AccessGrant,
): Promise<void> {
  const workspace = await requireWorkspace(db, grant.workspaceId);
  if (workspace.kind === "personal")
    throw new HTTPException(422, {
      message: `${WORKSPACE_RUN} can't be made in a Personal workspace; its connections are yours.`,
    });
  await assertOwnerlessRunsWithinMemberAllowance(db, grant, "make");
}

/**
 * Runs nobody owns are counted only against the workspace's allowance, so a
 * member whose own allowance an admin limits can't make, change, turn back on
 * or run one, nor can their agents; that would step around their allowance.
 * Workspace admins can change their own allowance, so theirs doesn't stop
 * them. Keys and services have no member allowance.
 */
export async function assertOwnerlessRunsWithinMemberAllowance(
  db: Database,
  grant: AccessGrant,
  verb: "make" | "change" | "run",
): Promise<void> {
  if (hasPermission(grant.permissions, "workspace:admin", grant.permissionMode)) return;
  // An agent's grant names the worker, not the person it acts for.
  const person = await scheduledTaskViewerSubjectForGrant(db, grant);
  if (!person) return;
  const usage = await getWorkspaceUsage(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: person,
    limit: 1,
  });
  if (usage.members.some((member) => member.subjectId === person && member.limit !== null))
    throw new HTTPException(422, {
      message: `Your usage allowance applies to everything you run, so you can't ${verb} ${WORKSPACE_RUN.charAt(0).toLowerCase()}${WORKSPACE_RUN.slice(1)}. Ask a workspace admin.`,
    });
}

function personalGitHubRepositories(resources: readonly ResourceRef[] | undefined): boolean {
  return (resources ?? []).some(
    (resource) => resource.kind === "repository" && resource.connectionType === "github_personal",
  );
}

/**
 * Options that need a person's own authority, refused for a schedule nobody
 * owns with a 422 that says what to change. Only me audiences and private
 * chats are refused by the audience rule (`resolveScheduledTaskVisibility`),
 * personal connector pins by the account check, which resolves no person's
 * accounts for it, and personal event sources by the trigger check.
 */
export function assertScheduledTaskFitsWorkspaceRun(input: {
  agentConfig: Partial<Pick<ScheduledTaskAgentConfig, "resources" | "memoryScope">>;
  learningScope?: "workspace" | "personal" | undefined;
  creatorLocked?: boolean | undefined;
  /** The requested audience; Only me needs a person to own it. */
  visibility?: "workspace" | "private" | undefined;
  /** The chat it posts into is someone's Only me chat. */
  privateChat?: boolean | undefined;
}): void {
  if (input.visibility === "private")
    throw new HTTPException(422, {
      message: `${WORKSPACE_RUN} is visible to everyone in the workspace; it can't be Only me.`,
    });
  if (input.privateChat)
    throw new HTTPException(422, {
      message: `${WORKSPACE_RUN} can't post into an Only me chat.`,
    });
  if (input.creatorLocked)
    throw new HTTPException(422, {
      message: `${WORKSPACE_RUN} can't be locked to its creator; anyone who can manage automations can change it.`,
    });
  if (personalGitHubRepositories(input.agentConfig.resources))
    throw new HTTPException(422, {
      message: `${WORKSPACE_RUN} opens repositories through the workspace's GitHub app, not Your GitHub.`,
    });
  if (input.agentConfig.memoryScope === "user" || input.learningScope === "personal")
    throw new HTTPException(422, {
      message: `${WORKSPACE_RUN} can't use anyone's personal knowledge or memory.`,
    });
}

/** A personal Connected Machine or Sandbox Environment belongs to a person. */
export function assertWorkspaceRunResourceScope(
  kind: "machine" | "rig",
  scope: string | null | undefined,
): void {
  if (scope !== "user") return;
  throw new HTTPException(422, {
    message:
      kind === "machine"
        ? `${WORKSPACE_RUN} can't use a personal Connected Machine. Choose a workspace machine or the managed sandbox.`
        : `${WORKSPACE_RUN} can't use a personal Sandbox Environment. Choose a workspace one.`,
  });
}

/**
 * Least privilege: a workspace-run schedule's runs never get Opengeni
 * permissions the person who set it up does not hold. Null when they hold
 * every default the runs would get anyway, so the runs keep following the
 * defaults like any other ownerless schedule.
 */
export function workspaceRunCreatorPermissions(grant: AccessGrant): Permission[] | null {
  const held = DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
    hasPermission(grant.permissions, permission, grant.permissionMode),
  );
  return held.length === DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.length ? null : held;
}

/**
 * Least privilege on later edits too: a person, or their agent, who changes
 * what a schedule made as the workspace does (its message, tools, agent or
 * where it runs) steers runs that keep the Opengeni permissions frozen when it
 * was made, so they must hold those permissions themselves. Renaming, pausing
 * or resuming steers nothing. Schedules keys made, and edits by keys and
 * services, keep the existing rule: anyone with `scheduled_tasks:manage`.
 */
export async function assertOwnerlessEditWithinEditorPermissions(
  db: Database,
  grant: AccessGrant,
  task: { id: string; createdBy?: { subjectId?: string | undefined } | null | undefined },
): Promise<void> {
  if (task.createdBy?.subjectId !== scheduledTaskWorkspaceRunSubjectId(task.id)) return;
  // Keys and services, which act for no person, keep the existing rule. An
  // agent's permissions are at most its person's.
  if (!(await scheduledTaskViewerSubjectForGrant(db, grant))) return;
  const policy = await getScheduledTaskCreatorPolicy(db, grant.workspaceId, task.id);
  const runs = policy?.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS;
  const missing = runs.some(
    (permission) => !hasPermission(grant.permissions, permission, grant.permissionMode),
  );
  if (missing)
    throw new HTTPException(403, {
      message: `${WORKSPACE_RUN} can do things you don't have permission to do, so you can't change what it does. Ask a workspace admin.`,
    });
}

/**
 * A run posted into an existing chat uses that chat's Opengeni permissions,
 * so a schedule made as the workspace may post only into a chat whose
 * permissions stay within the schedule's own (`ceiling`; null is the
 * defaults). Otherwise the chat would lift its runs past the person.
 * Legacy permission names count as their current ones on both sides, so
 * saving and every run compare the same permissions.
 */
export function workspaceRunTargetExceedsCeiling(
  target: { firstPartyMcpPermissions?: readonly Permission[] | null } | null | undefined,
  ceiling: readonly Permission[] | null,
): boolean {
  if (!target) return false;
  const allowed = new Set(
    canonicalSecretPermissions(ceiling ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS),
  );
  const chat = canonicalSecretPermissions(
    target.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  );
  return chat.some((permission) => !allowed.has(permission));
}

/** Refuses a chat {@link workspaceRunTargetExceedsCeiling} rules out, when saving. */
export function assertWorkspaceRunTargetWithinCeiling(
  target: { firstPartyMcpPermissions?: readonly Permission[] | null } | null | undefined,
  ceiling: readonly Permission[] | null,
): void {
  if (workspaceRunTargetExceedsCeiling(target, ceiling))
    throw new HTTPException(422, {
      message: `${WORKSPACE_RUN} can't post into this chat: the chat can do more than this automation's runs may. Choose another chat or a new chat each run.`,
    });
}

/** Who set a workspace-run schedule up, audited in the same transaction. */
export async function recordScheduledTaskWorkspaceRunCreated(
  tx: Database,
  input: { grant: AccessGrant; taskId: string },
): Promise<void> {
  await recordAuditEvent(tx, {
    accountId: input.grant.accountId,
    workspaceId: input.grant.workspaceId,
    subjectId: input.grant.subjectId,
    action: SCHEDULED_TASK_WORKSPACE_RUN_AUDIT_ACTION,
    targetType: "scheduled_task",
    targetId: input.taskId,
    metadata: {
      runAs: "workspace",
      principalKind: input.grant.principalKind ?? null,
    },
  });
}
