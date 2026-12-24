import {
  EVENT_DELIVERY_BODY_RETENTION_DAYS,
  EVENT_RETENTION_DAYS,
  NOTIFICATION_SUBTITLE_MAX_CHARS,
  platformNotificationOrigin,
  SessionNotificationPostedPayload,
} from "@opengeni/contracts";
import type { Settings } from "@opengeni/config";
import {
  closeKeptMcpEventSessions,
  eventTriggersEnabled,
  githubWebhookReconcileFailureAttributes,
  pumpDueEventSourceFeeds,
  pumpDueMcpEventSubscriptions,
  reconcileGitHubWebhookDeliveries,
  runEventSourceFeedStep,
  type EventSourceFeedPumpDeps,
  type GitHubWebhookReconcilerDeps,
  type McpEventSubscriptionPumpDeps,
} from "@opengeni/core";
import {
  claimEventTriggerDispatch,
  EVENT_AUTOMATION_MAX_CHAIN_DEPTH,
  listDueEventTriggerTasks,
  markEventOccurrenceStarted,
  pruneEventIntake,
  QUEUE_DUE_WAKE_TRIGGERS,
  queueEarliestDueInMs,
  recordEventOccurrenceStartFailure,
  sessionListChangesFor,
  syncAutomationEventInboxNotice,
  wakeWorkspaceEventSourceFeeds,
  type AutomationEventNoticeKind,
  type Database,
  type EventChainLimitNotice,
  type EventOccurrenceToStart,
  type EventOwnerOnlyNotice,
  type EventThrottleNotice,
} from "@opengeni/db";
import { appendAndPublishEvents, type EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import { errorMessage } from "@opengeni/contracts/values";
import { queueWakeTriggersReady, startWakeablePump } from "./queue-wake-pump";

/**
 * Turns queued events into runs. Each pass claims automations whose inbox is
 * due, folds their pending events into one occurrence (or holds them under the
 * storm guard), and starts one scheduled-task run per occurrence. A run start
 * that fails is retried with backoff; the occurrence id makes it idempotent.
 */

/** Automations listed per dispatch pass; a full page means more are due now. */
const DUE_EVENT_TRIGGER_PAGE = 32;
/**
 * The longest an idle event pump waits while it hears hints. Every write that
 * makes an automation's events or a subscription due hints with its due time;
 * only a lease left by a crashed replica waits for this.
 */
const EVENT_PUMP_IDLE_MAX_MS = 60_000;

export type EventTriggerDispatchDependencies = {
  db: Database;
  settings: Pick<Settings, "eventTriggersEnabled"> &
    Partial<Pick<Settings, "automationMaxChainDepth">>;
  bus: EventBus;
  /** Start the run of one occurrence; already-started is success. */
  startRun(occurrence: EventOccurrenceToStart): Promise<void>;
  observability?: Pick<Observability, "error" | "warn"> &
    Partial<Pick<Observability, "incrementCounter">>;
};

export function eventThrottleNoticeKey(taskId: string): string {
  return `automation-throttle-${taskId}`;
}

export function eventChainLimitNoticeKey(taskId: string): string {
  return `automation-chain-limit-${taskId}`;
}

export function eventOwnerOnlyNoticeKey(taskId: string): string {
  return `automation-owner-only-${taskId}`;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export function eventThrottleNoticePayload(
  notice: EventThrottleNotice,
): SessionNotificationPostedPayload {
  const resumes = notice.resumesAt.toISOString().slice(11, 16);
  return SessionNotificationPostedPayload.parse({
    key: eventThrottleNoticeKey(notice.taskId),
    title: "Automation is holding events back",
    subtitle: clip(notice.taskName.trim() || "Automation", NOTIFICATION_SUBTITLE_MAX_CHARS),
    body: `It already ran ${notice.maxRunsPerHour} times in the last hour, its limit. New events are collected and handled together in its next run, from about ${resumes} UTC. Raise the limit in the automation's settings if this volume is expected.`,
    urgency: "normal",
    replaced: false,
    origin: platformNotificationOrigin("automation_throttle", {
      taskId: notice.taskId,
      taskName: notice.taskName.trim(),
      maxRunsPerHour: notice.maxRunsPerHour,
      resumesAt: notice.resumesAt.toISOString(),
    }),
  });
}

export function eventChainLimitNoticePayload(
  notice: EventChainLimitNotice,
): SessionNotificationPostedPayload {
  const events = notice.limitedEvents === 1 ? "An event" : `${notice.limitedEvents} events`;
  return SessionNotificationPostedPayload.parse({
    key: eventChainLimitNoticeKey(notice.taskId),
    title: "Automation skipped a chain of automations",
    subtitle: clip(notice.taskName.trim() || "Automation", NOTIFICATION_SUBTITLE_MAX_CHARS),
    body: `${events} came from automations that were themselves started by other automations, ${notice.maxChainDepth} levels deep. To stop automations from waking each other in a loop, it didn't run for them. Its run history shows a skipped run with reason "chain limit".`,
    urgency: "normal",
    replaced: false,
    origin: platformNotificationOrigin("automation_chain_limit", {
      taskId: notice.taskId,
      taskName: notice.taskName.trim(),
      limitedEvents: notice.limitedEvents,
      maxChainDepth: notice.maxChainDepth,
    }),
  });
}

/**
 * Others may read the automation's chat, so the notice names no event: only
 * that some events of its owner's were left out, why, and how to include them.
 */
export function eventOwnerOnlyNoticePayload(
  notice: EventOwnerOnlyNotice,
  /** How the notice names the chat it is about; the inbox isn't in it. */
  chat: "this chat" | "the chat it runs in" = "this chat",
): SessionNotificationPostedPayload {
  const events = notice.withheldEvents === 1 ? "An event" : `${notice.withheldEvents} events`;
  return SessionNotificationPostedPayload.parse({
    key: eventOwnerOnlyNoticeKey(notice.taskId),
    title: "Automation skipped its owner's private events",
    subtitle: clip(notice.taskName.trim() || "Automation", NOTIFICATION_SUBTITLE_MAX_CHARS),
    body: `${events} only the automation's owner may see, such as an Only me meeting or chat, would have run in ${chat}, which is shared with the workspace, so it didn't run for them. To include such events, make ${chat === "this chat" ? chat : "that chat"} Only me, share them with the workspace, or run the automation in a new chat each time. Its run history shows the skipped run.`,
    urgency: "normal",
    replaced: false,
    origin: platformNotificationOrigin("automation_owner_only", {
      taskId: notice.taskId,
      taskName: notice.taskName.trim(),
      withheldEvents: notice.withheldEvents,
    }),
  });
}

async function postNotice(
  deps: EventTriggerDispatchDependencies,
  workspaceId: string,
  notice: { taskId: string; sessionId: string },
  kind: AutomationEventNoticeKind,
  payload: SessionNotificationPostedPayload,
  failure: string,
  inbox: { title: string; body: string } = payload,
): Promise<void> {
  try {
    const target = { taskId: notice.taskId, sessionId: notice.sessionId, kind, notice: inbox };
    if (await syncAutomationEventInboxNotice(deps.db, workspaceId, target)) return;
    await appendAndPublishEvents(deps.db, deps.bus, workspaceId, notice.sessionId, [
      { type: "session.notification.posted", payload },
    ] as Parameters<typeof appendAndPublishEvents>[4]);
  } catch (error) {
    // The automation page and its run history still show what happened.
    deps.observability?.warn(failure, {
      taskId: notice.taskId,
      error: errorMessage(error),
    });
  }
}

/**
 * One bounded pass over automations with due events. Returns how many were
 * due, how many dispatches failed and how many an edit held: a dispatch that
 * threw rolled back and a held one claimed nothing, so both leave their task
 * due without a hint, and the pump retries at its interval.
 */
export async function dispatchDueEventTriggers(
  deps: EventTriggerDispatchDependencies,
): Promise<{ due: number; failed: number; held: number }> {
  const dueTasks = await listDueEventTriggerTasks(deps.db, DUE_EVENT_TRIGGER_PAGE);
  let failed = 0;
  let held = 0;
  for (const due of dueTasks) {
    try {
      const dispatch = await claimEventTriggerDispatch(
        deps.db,
        due.workspaceId,
        due.taskId,
        deps.settings.automationMaxChainDepth ?? EVENT_AUTOMATION_MAX_CHAIN_DEPTH,
      );
      if (dispatch.taskHeld) held += 1;
      if (dispatch.throttleNotice) {
        await postNotice(
          deps,
          due.workspaceId,
          dispatch.throttleNotice,
          "throttle",
          eventThrottleNoticePayload(dispatch.throttleNotice),
          "Automation throttle notice was not posted",
        );
      }
      if (dispatch.chainLimitNotice) {
        await postNotice(
          deps,
          due.workspaceId,
          dispatch.chainLimitNotice,
          "chain-limit",
          eventChainLimitNoticePayload(dispatch.chainLimitNotice),
          "Automation chain limit notice was not posted",
        );
      }
      if (dispatch.ownerOnlyNotice) {
        await postNotice(
          deps,
          due.workspaceId,
          dispatch.ownerOnlyNotice,
          "owner-only",
          eventOwnerOnlyNoticePayload(dispatch.ownerOnlyNotice),
          "Automation private-event notice was not posted",
          eventOwnerOnlyNoticePayload(dispatch.ownerOnlyNotice, "the chat it runs in"),
        );
      }
      for (const occurrence of dispatch.start) {
        try {
          await deps.startRun(occurrence);
          await markEventOccurrenceStarted(deps.db, occurrence.workspaceId, occurrence.id);
        } catch (error) {
          await recordEventOccurrenceStartFailure(
            deps.db,
            occurrence.workspaceId,
            occurrence.id,
            errorMessage(error),
          );
          deps.observability?.warn("Automation event run did not start; it will retry", {
            taskId: occurrence.taskId,
            occurrenceId: occurrence.id,
            attempts: occurrence.startAttempts + 1,
          });
        }
      }
    } catch (error) {
      failed += 1;
      deps.observability?.error("Automation event dispatch will retry", {
        taskId: due.taskId,
        error: errorMessage(error),
      });
    }
  }
  return { due: dueTasks.length, failed, held };
}

function startLoop(
  run: () => Promise<void>,
  intervalMs: number,
  onError: (error: unknown) => void,
): () => Promise<void> {
  let stopped = false;
  let running: Promise<void> | undefined;
  const tick = () => {
    if (stopped || running) return;
    running = run()
      .catch(onError)
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, intervalMs);
  queueMicrotask(tick);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}

/**
 * Asks GitHub again for the App's webhook deliveries that failed (see
 * reconcileGitHubWebhookDeliveries). Every replica looks each `tickMs`; the
 * database lets one pass run per interval across them.
 */
export function startGitHubWebhookReconcilerPump(
  deps: GitHubWebhookReconcilerDeps,
  tickMs = 60_000,
): () => Promise<void> {
  return startLoop(
    async () => {
      const result = await reconcileGitHubWebhookDeliveries(deps);
      if (!result.ran) return;
      if (result.redelivered > 0) {
        deps.observability?.warn("Asked GitHub to redeliver failed webhook deliveries", {
          op: "github_webhook_reconcile",
          redelivered: result.redelivered,
          unsettled: result.unsettled,
        });
      }
      if (!result.caughtUp) {
        deps.observability?.info?.(
          "GitHub webhook reconciler is catching up; the next pass continues",
          {
            op: "github_webhook_reconcile",
            examined: result.examined,
            unsettled: result.unsettled,
          },
        );
      }
    },
    tickMs,
    (error) =>
      deps.observability?.error("GitHub webhook reconciler pass failed; it will retry", {
        ...githubWebhookReconcileFailureAttributes(error),
        error,
      }),
  );
}

/**
 * Starts runs for automations whose events are due. Matching sets a short
 * settle delay before an inbox is due, so a burst of events lands in one run.
 * Every change to that due time hints with it (migration 1714), so an idle
 * pump sleeps until the next one instead of polling; it claims every
 * `intervalMs` while it finds work or can't hear hints.
 */
export function startEventTriggerDispatchPump(
  deps: EventTriggerDispatchDependencies,
  intervalMs = 2_000,
): () => Promise<void> {
  return startWakeablePump({
    name: "event_trigger",
    queues: ["event_trigger"],
    source: sessionListChangesFor(deps.db),
    intervalMs,
    idleMaxMs: EVENT_PUMP_IDLE_MAX_MS,
    // Many automations coming due claim no more often than the fixed interval did.
    dueGapMs: intervalMs,
    hintsReady: queueWakeTriggersReady(deps.db, QUEUE_DUE_WAKE_TRIGGERS.event_trigger),
    earliestDueInMs: () => queueEarliestDueInMs(deps.db, "event_trigger"),
    observability: deps.observability,
    pass: async () => {
      // Off: nothing to claim, and nothing hints.
      if (!eventTriggersEnabled(deps.settings)) return false;
      try {
        // A failed start sets its own retry time, which hints; a failed or held dispatch doesn't.
        const outcome = await dispatchDueEventTriggers(deps);
        if (outcome.failed > 0 || outcome.held > 0) return "failed";
        return outcome.due >= DUE_EVENT_TRIGGER_PAGE;
      } catch (error) {
        deps.observability?.error("Automation event dispatch failed", {
          error: errorMessage(error),
        });
        return "failed";
      }
    },
  });
}

const DAY_SECONDS = 24 * 60 * 60;

/**
 * Reads a workspace's "This workspace" feeds as soon as its facts commit:
 * the database hints on the session-list LISTEN connection, and each hinted
 * workspace's listening feeds are woken and read here, one workspace at a
 * time, with hints that arrive meanwhile coalesced. Without that connection
 * the feeds keep their 15-second timer.
 */
export function startWorkspaceFactWakes(deps: EventSourceFeedPumpDeps): {
  heard: () => boolean;
  stop: () => Promise<void>;
} {
  const source = sessionListChangesFor(deps.db);
  if (!source?.subscribeWorkspaceFacts) return { heard: () => false, stop: async () => {} };
  let connected = false;
  let stopped = false;
  // Its reads schedule the slow safety timer too.
  const stepDeps = { ...deps, workspaceFactsHeard: () => connected };
  const pending = new Set<string>();
  let draining: Promise<void> | undefined;
  const drain = async () => {
    while (pending.size > 0) {
      const workspaceId = pending.values().next().value as string;
      pending.delete(workspaceId);
      if (stopped) return;
      try {
        if (!eventTriggersEnabled(deps.settings)) continue;
        for (const sourceId of await wakeWorkspaceEventSourceFeeds(deps.db, workspaceId)) {
          await runEventSourceFeedStep(stepDeps, workspaceId, sourceId);
        }
      } catch (error) {
        // The feed stays due; the subscription pump reads it.
        deps.observability?.warn("Waking a workspace's event feeds failed", {
          workspaceId,
          error: errorMessage(error),
        });
      }
    }
  };
  const release = source.subscribeWorkspaceFacts((event) => {
    if (event.type !== "facts") {
      connected = event.type === "connected";
      return;
    }
    if (stopped) return;
    pending.add(event.workspaceId);
    draining ??= drain().finally(() => {
      draining = undefined;
    });
  });
  return {
    heard: () => connected,
    stop: async () => {
      stopped = true;
      release();
      await draining;
    },
  };
}

/**
 * Keeps event subscriptions alive: each due MCP subscription is polled, or its
 * webhook subscription created or refreshed, and each due source feed (Gmail)
 * is read, and "This workspace" feeds are also read when their facts commit.
 * Steps hold a lease, so replicas share the work without stepping on each
 * other. Each step's release hints with its next action time (migration
 * 1714), so an idle pump sleeps until then instead of polling.
 */
export function startEventSubscriptionPump(
  deps: McpEventSubscriptionPumpDeps &
    EventSourceFeedPumpDeps & {
      observability?: Partial<Pick<Observability, "incrementCounter">>;
    },
  intervalMs = 5_000,
): () => Promise<void> {
  const wakes = startWorkspaceFactWakes(deps);
  const pumpDeps = { ...deps, workspaceFactsHeard: wakes.heard };
  const stop = startWakeablePump({
    name: "event_subscription",
    queues: ["event_subscription"],
    source: sessionListChangesFor(deps.db),
    intervalMs,
    idleMaxMs: EVENT_PUMP_IDLE_MAX_MS,
    // A step that asks to run again at once can't step more often than the
    // fixed interval did.
    minWakeGapMs: intervalMs,
    dueGapMs: intervalMs,
    hintsReady: queueWakeTriggersReady(deps.db, QUEUE_DUE_WAKE_TRIGGERS.event_subscription),
    earliestDueInMs: () => queueEarliestDueInMs(deps.db, "event_subscription"),
    observability: deps.observability,
    pass: async () => {
      if (!eventTriggersEnabled(deps.settings)) return false;
      try {
        // Keep going while full batches come back, so a backlog drains promptly.
        for (let pass = 0; pass < 10; pass += 1) {
          const stepped = await Promise.all([
            pumpDueMcpEventSubscriptions(pumpDeps),
            pumpDueEventSourceFeeds(pumpDeps),
          ]);
          if (stepped.every((count) => count < 32)) return false;
        }
        return true;
      } catch (error) {
        deps.observability?.error("Event subscription pass failed", {
          error: errorMessage(error),
        });
        return "failed";
      }
    },
  });
  return async () => {
    await stop();
    await wakes.stop();
    // End the MCP sessions the subscriptions kept open between steps.
    await closeKeptMcpEventSessions();
  };
}

/**
 * Deletes raw delivery bodies after 7 days and events and deliveries after 30,
 * in bounded batches. Runs whether or not event triggers are on, so turning
 * them off never keeps people's messages longer.
 */
export function startEventIntakePrunePump(
  deps: { db: Database; observability?: Pick<Observability, "error"> },
  intervalMs = 10 * 60_000,
): () => Promise<void> {
  return startLoop(
    async () => {
      for (let pass = 0; pass < 20; pass += 1) {
        const changed = await pruneEventIntake(deps.db, {
          bodyRetentionSeconds: EVENT_DELIVERY_BODY_RETENTION_DAYS * DAY_SECONDS,
          eventRetentionSeconds: EVENT_RETENTION_DAYS * DAY_SECONDS,
        });
        if (changed === 0) return;
      }
    },
    intervalMs,
    (error) =>
      deps.observability?.error("Event intake retention pass failed", {
        error: errorMessage(error),
      }),
  );
}
