import {
  NOTIFICATION_SUBTITLE_MAX_CHARS,
  platformNotificationOrigin,
  SessionNotificationPostedPayload,
} from "@opengeni/contracts";
import {
  syncAutomationEventInboxNotice,
  type Database,
  type EventTriggerNotice,
} from "@opengeni/db";
import { appendAndPublishEvents, type EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import { errorMessage } from "@opengeni/contracts/values";

/**
 * Tell an automation's owner, once per episode, that its trigger stopped
 * receiving events and why; withdraw the notice when events flow again. The
 * notice lives on the automation's chat, so it reaches the owner's inbox. When
 * people who may not see the automation read that chat, it goes to the inbox
 * alone.
 */

export type TriggerNoticeDeps = {
  db: Database;
  bus: EventBus;
  observability?: Pick<Observability, "warn"> | undefined;
};

function triggerNoticeKey(taskId: string): string {
  return `automation-trigger-${taskId}`;
}

/** A blocked stream is first checked again after this long. */
export const BLOCKED_RETRY_MIN_MS = 15 * 60_000;
/** ...and, while the app isn't answering, never less often than this. */
export const BLOCKED_RETRY_MAX_MS = 6 * 60 * 60_000;

/** Blocks that back off: the app isn't answering or can't be used. A block a person fixes (a sign-in, a permission) keeps the short wait. */
const BACKS_OFF: ReadonlySet<string> = new Set(["not_answering", "unavailable"]);

/**
 * When to check a blocked stream again. While the app isn't answering: after
 * as long as it has been failing, so the wait roughly doubles each time, from
 * 15 minutes up to 6 hours. A block a person fixes, such as reconnecting,
 * is checked every 15 minutes, so the fix takes hold soon; saving the
 * automation checks at once.
 */
export function blockedRetryAt(
  failingSince: Date | null,
  now: Date,
  reasonCode: string | null,
): Date {
  if (reasonCode === null || !BACKS_OFF.has(reasonCode)) {
    return new Date(now.getTime() + BLOCKED_RETRY_MIN_MS);
  }
  const failingFor = failingSince ? now.getTime() - failingSince.getTime() : 0;
  const wait = Math.min(BLOCKED_RETRY_MAX_MS, Math.max(BLOCKED_RETRY_MIN_MS, failingFor));
  return new Date(now.getTime() + wait);
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export async function postTriggerNotices(
  deps: TriggerNoticeDeps,
  workspaceId: string,
  notices: EventTriggerNotice[],
  change:
    | {
        blocked: true;
        reason: string;
        /** The reason's stable code, recorded on the notice's origin. */
        reasonCode?: string | null | undefined;
      }
    | { blocked: false },
): Promise<void> {
  for (const notice of notices) {
    const { sessionId } = notice;
    // Without a chat nothing is told, but an earlier notice in the inbox still
    // settles when events flow again.
    if (!sessionId && change.blocked) continue;
    const key = triggerNoticeKey(notice.taskId);
    const posted = change.blocked
      ? SessionNotificationPostedPayload.parse({
          key,
          title: "Automation stopped receiving events",
          subtitle: clip(notice.taskName.trim() || "Automation", NOTIFICATION_SUBTITLE_MAX_CHARS),
          body: `${change.reason}. Opengeni keeps checking, and the automation picks up again once this is fixed. Saving the automation checks again at once.`,
          urgency: "normal",
          replaced: false,
          origin: platformNotificationOrigin("automation_trigger", {
            taskId: notice.taskId,
            taskName: notice.taskName.trim(),
            reason: change.reasonCode ?? null,
          }),
        })
      : null;
    const event = posted
      ? { type: "session.notification.posted", payload: posted }
      : { type: "session.notification.withdrawn", payload: { key } };
    try {
      const automation = { taskId: notice.taskId, kind: "trigger" as const };
      const toldInInbox = await syncAutomationEventInboxNotice(
        deps.db,
        workspaceId,
        posted && sessionId
          ? { ...automation, sessionId, notice: posted }
          : { ...automation, sessionId, notice: null },
      );
      if (toldInInbox || !sessionId) continue;
      await appendAndPublishEvents(deps.db, deps.bus, workspaceId, sessionId, [event] as Parameters<
        typeof appendAndPublishEvents
      >[4]);
    } catch (error) {
      // The automation page still shows the trigger's state and reason.
      deps.observability?.warn("Automation trigger notice was not posted", {
        taskId: notice.taskId,
        error: errorMessage(error),
      });
    }
  }
}
