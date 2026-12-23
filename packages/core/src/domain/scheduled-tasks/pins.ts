import type {
  AccessGrant,
  McpConnectionAccountSelection,
  ScheduledTask,
  ScheduledTaskAgentConfig,
} from "@opengeni/contracts";
import { HTTPException } from "hono/http-exception";
import { personalConnectionDelegationSourceForGrant } from "../personal-connection-delegations";
import { scheduledTaskTimeZoneName, scheduledTaskTimeZoneProblem } from "../scheduled-task-clock";
import { creationInitiatorForGrant } from "../sessions/initiator";

/**
 * An organization/workspace API key or the deployment's configured key is a
 * machine principal. It is never a person, so it can never be a schedule's
 * execution owner (a human revision authorizer): its schedules are ownerless
 * and run under service authority, exactly like a delegated service's.
 */
function isScheduledTaskMachinePrincipal(grant: AccessGrant): boolean {
  return grant.principalKind === "api_key" || grant.principalKind === "configured_key";
}

/**
 * Only a person pins connector accounts: an authenticated human acting
 * directly, through the schedule editor or their own API call. Agents, API
 * keys, services and delegated bearers never pin; schedules they save follow
 * the owner's current accounts at each run.
 */
export function requireScheduledTaskPinAuthor(grant: AccessGrant): void {
  if (
    isScheduledTaskMachinePrincipal(grant) ||
    personalConnectionDelegationSourceForGrant(grant).kind !== "subject"
  ) {
    throw new HTTPException(403, {
      message:
        "Only a person can pin connector accounts on a schedule. Schedules saved by agents, API keys or services use the owner's current accounts.",
    });
  }
}

/** Stable, duplicate-free pin order so equal choices store identically. */
function normalizedScheduledTaskPins(
  pins: readonly McpConnectionAccountSelection[],
): McpConnectionAccountSelection[] {
  const unique = new Map(
    pins.map((pin) => [`${pin.serverId}\u0000${pin.connectionId}`, pin] as const),
  );
  return [...unique.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, pin]) => ({ serverId: pin.serverId, connectionId: pin.connectionId }));
}

/** Store pins and the do-not-run switch only when they say something. */
export function withScheduledTaskPins(
  config: ScheduledTaskAgentConfig,
  pins: readonly McpConnectionAccountSelection[] | undefined,
  required: boolean,
): ScheduledTaskAgentConfig {
  const {
    pinnedAccounts: _pinnedAccounts,
    pinnedAccountsRequired: _pinnedAccountsRequired,
    ...rest
  } = config;
  const normalized = normalizedScheduledTaskPins(pins ?? []);
  return normalized.length > 0
    ? { ...rest, pinnedAccounts: normalized, ...(required ? { pinnedAccountsRequired: true } : {}) }
    : rest;
}

/** Service attribution cannot become a personal schedule execution owner. */
export function scheduledTaskInitiatorForGrant(grant: AccessGrant) {
  const creator = creationInitiatorForGrant(grant);
  if (
    creator.initiator?.kind === "subject" &&
    (personalConnectionDelegationSourceForGrant(grant).kind === "none" ||
      isScheduledTaskMachinePrincipal(grant))
  ) {
    return { ...creator, initiator: { ...creator.initiator, kind: "service" as const } };
  }
  return creator;
}

/** The schedule as it is saved, or a 422 for one the scheduler would refuse. */
export function scheduledTaskScheduleAsSaved(
  schedule: ScheduledTask["schedule"],
): ScheduledTask["schedule"] {
  if (schedule.type === "calendar") {
    // Refused here, with the scheduler's own check, rather than saved and
    // then never registered.
    const problem = scheduledTaskTimeZoneProblem(schedule.timeZone);
    if (problem) throw new HTTPException(422, { message: problem });
    const timeZone = scheduledTaskTimeZoneName(schedule.timeZone);
    return timeZone === schedule.timeZone ? schedule : { ...schedule, timeZone };
  }
  if (schedule.type !== "interval" || !schedule.startAt || !schedule.endAt) {
    return schedule;
  }
  if (new Date(schedule.startAt).getTime() >= new Date(schedule.endAt).getTime()) {
    throw new HTTPException(422, { message: "interval schedule endAt must be after startAt" });
  }
  return schedule;
}

export function trimmedScheduledTaskName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new HTTPException(422, { message: "scheduled task name is required" });
  }
  return trimmed;
}
