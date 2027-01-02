import {
  PRIVATE_EVENT_SOURCE_NEEDS_AUDIENCE_CODE,
  type AccessGrant,
  type HiddenChatScheduledTask,
  type PrivateScheduledTaskSummary,
  type ScheduledTask,
  type SessionVisibility,
} from "@opengeni/contracts";
import {
  getPrivateSessionCreatePolicy,
  getScheduledTask,
  getSessionAuthorityProjections,
  getVisibleSessionTenancyVisibility,
  listHiddenChatScheduledTasks,
  listPrivateScheduledTaskSummaries,
  ownPrivateSubject,
  pausePrivateScheduledTask,
  scheduledTaskViewerSubject,
  stopHiddenChatScheduledTask,
  type AudienceSubjects,
  type Database,
  type PrivateSubjectId,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  hasPermission,
  isVerifiedDelegatedHumanAuthorization,
  type AccessGrantAuthorization,
} from "../access";

import {
  privacyDeploymentLimits,
  resolveOrganizationPrivacy,
  type PrivacySettings,
} from "../application/organization-privacy";
import type { PrivateEventSource } from "./event-triggers/automation-events";
import { creationInitiatorForGrant } from "./sessions/initiator";
import { isAuthenticatedPersonAuthorization } from "./slack-bot";

/**
 * Who is reading schedules: the person (or the person an agent acts for) and
 * whose Only me ones they see (null once an agent goes on after that person
 * left), whether they administer the workspace, and whether, as an admin, they
 * see that other people's Only me schedules exist. The organization can turn
 * that last part off; a deployment can require it.
 */
export type ScheduledTaskViewer = AudienceSubjects & {
  admin: boolean;
  seesPrivateSummaries: boolean;
};

/**
 * `full`: everything. `summary`: an admin's view of someone else's Only me
 * schedule (owner, cadence, cost) and pause. `none`: indistinguishable from a
 * schedule that does not exist.
 */
export type ScheduledTaskAccess = "full" | "summary" | "none";

export async function scheduledTaskViewerForGrant(
  db: Database,
  grant: AccessGrant,
  settings: PrivacySettings,
): Promise<ScheduledTaskViewer> {
  const subjects = await audienceSubjectsForGrant(db, grant);
  const admin = hasPermission(grant.permissions, "workspace:admin", grant.permissionMode);
  return {
    ...subjects,
    admin,
    seesPrivateSummaries:
      admin &&
      (await resolveOrganizationPrivacy({ db, settings }, grant.accountId))
        .adminsSeePrivateSchedules,
  };
}

/**
 * The viewer for a check that only asks "may they see it in full?". Summary
 * access never matters there, so it needs no organization setting.
 */
async function scheduledTaskFullViewerForGrant(
  db: Database,
  grant: AccessGrant,
): Promise<ScheduledTaskViewer> {
  const subjects = await audienceSubjectsForGrant(db, grant);
  return { ...subjects, admin: false, seesPrivateSummaries: false };
}

/**
 * The person a grant acts for, or null for keys and services: whom their
 * limits, permissions and ownership follow. It opens nothing Only me; that is
 * {@link privateSubjectForGrant}.
 */
export async function scheduledTaskViewerSubjectForGrant(
  db: Database,
  grant: AccessGrant,
): Promise<string | null> {
  return (await audienceSubjectsForGrant(db, grant)).subjectId;
}

/** Whose Only me things a grant may read, or null: keys, services, someone who left. */
export async function privateSubjectForGrant(
  db: Database,
  grant: AccessGrant,
): Promise<PrivateSubjectId | null> {
  return (await audienceSubjectsForGrant(db, grant)).privateSubject;
}

/** The person a grant acts for, and whose Only me things it may read. */
export async function audienceSubjectsForGrant(
  db: Database,
  grant: AccessGrant,
): Promise<AudienceSubjects> {
  const creator = creationInitiatorForGrant(grant);
  if (!creator.actor) {
    // This is a projection of the already authenticated grant, not resource
    // authorization. The non-agent DB path only copied this immutable initiator;
    // actual Site/schedule reads still enforce their ordinary tenant boundary.
    const subject = creator.initiator?.kind === "subject" ? creator.initiator.subjectId : null;
    return subject && !subject.startsWith("api_key:")
      ? { subjectId: subject, privateSubject: ownPrivateSubject(subject) }
      : { subjectId: null, privateSubject: null };
  }
  // An agent's audience comes from its live durable attempt: retain the exact
  // verification and ownership locks, never infer its human from token claims.
  return scheduledTaskViewerSubject(db, {
    workspaceId: grant.workspaceId,
    ...(creator.initiator ? { createdBy: creator.initiator } : {}),
    ...(creator.context ? { createdByContext: creator.context } : {}),
    createdByActor: creator.actor,
  });
}

export function scheduledTaskAccess(
  viewer: ScheduledTaskViewer,
  task: Pick<ScheduledTask, "visibility" | "ownerSubjectId">,
): ScheduledTaskAccess {
  if (task.visibility !== "private") return "full";
  if (viewer.privateSubject !== null && task.ownerSubjectId === viewer.privateSubject)
    return "full";
  return viewer.seesPrivateSummaries ? "summary" : "none";
}

/**
 * Each automation with the audience it has now. One whose runs go into an
 * Only me chat is hidden with that chat, also when the chat became Only me
 * after the automation was made, so it reads as Only me here. This is what a
 * person is shown and what an edit starts from; who may open the automation is
 * still decided by its stored audience together with the chat's.
 */
export async function withScheduledTaskAudience(
  db: Database,
  tasks: ScheduledTask[],
): Promise<ScheduledTask[]> {
  const chatOf = (task: ScheduledTask) =>
    task.visibility === "private" ? null : (task.targetSessionId ?? task.reusableSessionId);
  const chats = tasks.flatMap((task) => chatOf(task) ?? []);
  if (chats.length === 0) return tasks;
  const projections = await getSessionAuthorityProjections(db, tasks[0]!.workspaceId, chats);
  return tasks.map((task) =>
    projections.get(chatOf(task) ?? "")?.visibility === "user_private"
      ? { ...task, visibility: "private" }
      : task,
  );
}

function scheduledTaskNotFound(): HTTPException {
  return new HTTPException(404, { message: "scheduled task not found" });
}

/** A schedule this caller may see in full; anything else is a plain 404. */
export async function requireVisibleScheduledTask(
  db: Database,
  grant: AccessGrant,
  taskId: string,
  viewer?: ScheduledTaskViewer,
): Promise<ScheduledTask> {
  const task = await getScheduledTask(db, grant.workspaceId, taskId);
  if (!task) throw scheduledTaskNotFound();
  const resolved = viewer ?? (await scheduledTaskFullViewerForGrant(db, grant));
  if (scheduledTaskAccess(resolved, task) !== "full") throw scheduledTaskNotFound();
  return task;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The person asking for their own automations whose chat is hidden from them,
 * or null. Only someone signed in themselves: an API key (also a personal one),
 * a service, an agent or an outside agent acting for them gets nothing.
 */
function hiddenChatScheduledTaskOwner(authorization: AccessGrantAuthorization): string | null {
  return isAuthenticatedPersonAuthorization(authorization) &&
    !isVerifiedDelegatedHumanAuthorization(authorization)
    ? authorization.grant.subjectId
    : null;
}

/** The caller's own automations that continue a chat they can't see. */
export async function hiddenChatScheduledTasksForOwner(
  db: Database,
  authorization: AccessGrantAuthorization,
): Promise<HiddenChatScheduledTask[]> {
  const ownerSubjectId = hiddenChatScheduledTaskOwner(authorization);
  if (ownerSubjectId === null) return [];
  return await listHiddenChatScheduledTasks(db, {
    workspaceId: authorization.grant.workspaceId,
    ownerSubjectId,
  });
}

/** Pause or delete one of them; anything else is a plain 404. */
export async function stopHiddenChatScheduledTaskAsOwner(
  db: Database,
  authorization: AccessGrantAuthorization,
  taskId: string,
  action: "pause" | "delete",
): Promise<void> {
  const ownerSubjectId = hiddenChatScheduledTaskOwner(authorization);
  if (
    ownerSubjectId === null ||
    !UUID_PATTERN.test(taskId) ||
    !(await stopHiddenChatScheduledTask(db, {
      workspaceId: authorization.grant.workspaceId,
      ownerSubjectId,
      taskId,
      action,
    }))
  )
    throw scheduledTaskNotFound();
}

/** An admin's summary of someone else's Only me schedule, or null. */
export async function privateScheduledTaskSummaryForAdmin(
  db: Database,
  grant: AccessGrant,
  taskId: string,
  viewer: ScheduledTaskViewer,
): Promise<PrivateScheduledTaskSummary | null> {
  if (!viewer.seesPrivateSummaries || !UUID_PATTERN.test(taskId)) return null;
  const [summary] = await listPrivateScheduledTaskSummaries(db, {
    workspaceId: grant.workspaceId,
    excludeOwnerSubjectId: viewer.subjectId,
    taskId,
  });
  return summary ?? null;
}

/**
 * A schedule this caller may pause: one they see in full, or, for an admin,
 * someone else's Only me schedule, which they only ever see as a summary. That
 * schedule often posts into a chat the admin cannot see, so it is read through
 * the summary and never loaded in full.
 */
export async function requirePausableScheduledTask(
  db: Database,
  grant: AccessGrant,
  taskId: string,
  viewer: ScheduledTaskViewer,
): Promise<
  | { access: "full"; task: ScheduledTask }
  | { access: "summary"; summary: PrivateScheduledTaskSummary }
> {
  const resolved = viewer;
  const task = await getScheduledTask(db, grant.workspaceId, taskId);
  if (task && scheduledTaskAccess(resolved, task) === "full") return { access: "full", task };
  const summary = await privateScheduledTaskSummaryForAdmin(db, grant, taskId, resolved);
  if (!summary) throw scheduledTaskNotFound();
  return { access: "summary", summary };
}

/**
 * Pause someone else's Only me schedule as a workspace admin and return its
 * refreshed summary. Only its owner can change, run or resume it.
 */
export async function pausePrivateScheduledTaskAsAdmin(
  db: Database,
  grant: AccessGrant,
  taskId: string,
  viewer: ScheduledTaskViewer,
): Promise<PrivateScheduledTaskSummary> {
  if (!viewer.seesPrivateSummaries) throw scheduledTaskNotFound();
  const paused = await pausePrivateScheduledTask(db, {
    workspaceId: grant.workspaceId,
    taskId,
    excludeOwnerSubjectId: viewer.subjectId,
  });
  const summary = paused
    ? await privateScheduledTaskSummaryForAdmin(db, grant, taskId, viewer)
    : null;
  if (!summary) throw scheduledTaskNotFound();
  return summary;
}

export const SCHEDULED_TASK_PRIVATE_TARGET_MESSAGE =
  "This schedule posts into an Only me chat, so it is Only me too.";
export const SCHEDULED_TASK_PRIVATE_OWNER_MESSAGE = "Only a person can have an Only me schedule.";
export const SCHEDULED_TASK_OWNERLESS_PRIVATE_CHAT_MESSAGE =
  "This automation has no owner, so it can't run in an Only me chat. Move it to a new chat or a shared one, or share this chat.";
export const SCHEDULED_TASK_OWNERLESS_SHARE_MESSAGE =
  "This automation has no owner, so it can't be Only me. Choose Workspace to move it out of the Only me chat; everyone in the workspace can then see it.";
export const SCHEDULED_TASK_PRIVATE_DISABLED_MESSAGE =
  "Only me schedules are turned off for this organization.";

/** Whether a refusal's `cause` says a client can offer to share the automation instead. */
export function isPrivateEventSourceNeedsAudienceCause(value: unknown): boolean {
  return (
    (value as { code?: unknown } | null | undefined)?.code ===
    PRIVATE_EVENT_SOURCE_NEEDS_AUDIENCE_CODE
  );
}

/** Long source names are cut so the refusal keeps what to do about it. */
function privateEventSourceNeedsAudienceMessage(source: PrivateEventSource): string {
  const name = source.name.length > 80 ? `${source.name.slice(0, 79)}…` : source.name;
  return `Only its owner can see "${name}", so an automation that listens to it is Only me, and they can't have Only me automations in this workspace. If they agree to share the automation and its chats with everyone in the workspace, send visibility "workspace".`;
}

/**
 * Whether this person may start something new as Only me in this workspace: a
 * chat, a schedule or a Site. In their Personal workspace, whenever the
 * platform offers private sessions; elsewhere, when the organization allows
 * Only me and the deployment does not turn it off.
 */
export async function mayStartOnlyMe(
  db: Database,
  settings: PrivacySettings,
  workspaceId: string,
  subjectId: string,
): Promise<boolean> {
  const policy = await getPrivateSessionCreatePolicy(db, {
    workspaceId,
    actorSubjectId: subjectId,
  }).catch(() => null);
  return policy
    ? policy.personalWorkspace
      ? policy.platformAvailable
      : policy.organizationEnabled && privacyDeploymentLimits(settings).onlyMeAllowed
    : false;
}

/**
 * The audience to store for a created or edited schedule. A schedule that
 * posts into an Only me chat is always Only me, and an edit that takes it out
 * of that chat keeps it Only me unless the same edit chooses the workspace:
 * `current` is its audience as `withScheduledTaskAudience` reads it. Choosing
 * Only me needs a human owner who may create Only me chats in this workspace.
 *
 * An automation that starts listening to a source only its owner sees
 * (`newPrivateSource`) is Only me unless the request names an audience. Where
 * Only me isn't possible the request is refused, never shared instead.
 */
export async function resolveScheduledTaskVisibility(input: {
  db: Database;
  settings: PrivacySettings;
  grant: AccessGrant;
  requested: SessionVisibility | undefined;
  current: Pick<ScheduledTask, "visibility"> | null;
  targetSessionId: string | null;
  ownerSubjectId: string | null;
  newPrivateSource: PrivateEventSource | null;
}): Promise<"user_private" | "workspace_shared"> {
  const targetPrivate =
    input.targetSessionId !== null &&
    (await getVisibleSessionTenancyVisibility(
      input.db,
      input.grant.workspaceId,
      input.targetSessionId,
    )) === "user_private";
  const forced = targetPrivate;
  if (forced && input.requested === "workspace")
    throw new HTTPException(422, { message: SCHEDULED_TASK_PRIVATE_TARGET_MESSAGE });
  const unasked = input.newPrivateSource ? "private" : (input.current?.visibility ?? "workspace");
  const wanted = forced ? "private" : (input.requested ?? unasked);
  if (wanted === "workspace") return "workspace_shared";
  if (!input.ownerSubjectId)
    throw new HTTPException(422, { message: SCHEDULED_TASK_PRIVATE_OWNER_MESSAGE });
  // Narrowing an existing Only me schedule never needs a fresh permission; a
  // newly private one needs the organization to allow Only me.
  if (input.current?.visibility !== "private" && !forced) {
    if (
      !(await mayStartOnlyMe(
        input.db,
        input.settings,
        input.grant.workspaceId,
        input.ownerSubjectId,
      ))
    )
      throw input.newPrivateSource && !input.requested
        ? new HTTPException(422, {
            message: privateEventSourceNeedsAudienceMessage(input.newPrivateSource),
            cause: { code: PRIVATE_EVENT_SOURCE_NEEDS_AUDIENCE_CODE },
          })
        : new HTTPException(403, { message: SCHEDULED_TASK_PRIVATE_DISABLED_MESSAGE });
  }
  return "user_private";
}
