import type { Settings } from "@opengeni/config";
import {
  ScheduledTaskEventsInput,
  isReadyEventSourceKey,
  type ParsedEventTriggerInput,
  type ParsedScheduledTaskEventsInput,
  type ScheduledTask,
  type ScheduledTaskAction,
  type ScheduledTaskRun,
  type ScheduledTaskScheduleSpec,
} from "@opengeni/contracts";
import {
  eventSourceVisibleTo,
  eventSummariesForReader,
  getEventSource,
  getScheduledTaskEvents,
  getScheduledTaskRunEventOccurrences,
  rearmScheduledTaskEvents,
  setScheduledTaskEvents,
  type Database,
  type PrivateSubjectId,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { eventSourceShapes, eventTriggerShapeProblem } from "./event-data-shapes";
import { mcpServerDisplayName, withMcpEventSourceClient } from "./mcp-event-source-client";
import {
  mcpEventArgumentsProblem,
  mcpEventStreamKey,
  mcpEventTypeUnavailableReason,
  mcpSourceEventTypes,
  mcpWebhookBaseUrl,
} from "./mcp-event-types";
import type { McpEventType } from "./mcp-events-protocol";
import { addReadyEventSource } from "./ready-sources";
import { eventTriggersEnabled, mcpSourceHttpError, type McpEventSourceNetwork } from "./sources";

/**
 * Event triggers on an automation (a scheduled task). They are validated
 * with the rest of a create or update and written in the same transaction.
 */

/** A trigger ready to write; an MCP trigger carries the stream (type and arguments) it listens on. */
export type ValidatedEventTrigger = ParsedEventTriggerInput & { streamKey?: string };
export type ValidatedScheduledTaskEvents = Omit<ParsedScheduledTaskEventsInput, "triggers"> & {
  triggers: ValidatedEventTrigger[];
  /** The sources among the triggers that only the automation's owner sees. */
  privateSources: PrivateEventSource[];
};

/** An event source only its owner sees, as a refusal names it. */
export type PrivateEventSource = { id: string; name: string };

/** Validate the requested triggers against the automation they will belong to. */
export async function validateScheduledTaskEvents(
  input: {
    settings: Settings;
    db: Database;
    accountId: string;
    workspaceId: string;
    /** The automation's owner; a private source fires only that person's automations. */
    ownerSubjectId: string | null;
    /** Who is saving it, recorded as the creator of a ready source it adds. */
    actorSubjectId: string;
    /** The automation being edited: its unchanged MCP triggers stay valid if the server is unreachable. */
    taskId?: string;
    schedule: ScheduledTaskScheduleSpec;
    action: ScheduledTaskAction;
    events: ParsedScheduledTaskEventsInput;
  } & McpEventSourceNetwork,
): Promise<ValidatedScheduledTaskEvents> {
  const events = ScheduledTaskEventsInput.parse(input.events);
  if (events.triggers.length === 0) return { triggers: [], privateSources: [] };
  if (!eventTriggersEnabled(input.settings)) {
    throw new HTTPException(422, { message: "Event triggers are not enabled on this deployment" });
  }
  if (input.action.kind !== "agent_turn" && input.action.kind !== "app_sync") {
    throw new HTTPException(422, {
      message: "Only agent automations and app data syncs can have event triggers",
    });
  }
  if (events.once && input.schedule.type !== "manual" && input.schedule.type !== "once") {
    throw new HTTPException(422, {
      message:
        "A run-once automation can't also repeat on a schedule. Use a one-time schedule or none.",
    });
  }
  const sources = new Map<string, Awaited<ReturnType<typeof getEventSource>>>();
  // A ready source's key names the owner's own source, added on first use.
  const ready = new Map<string, Promise<string>>();
  const network = {
    db: input.db,
    settings: input.settings,
    ...(input.fetch ? { fetch: input.fetch } : {}),
  };
  const sourceIdOf = async (ref: string, index: number): Promise<string> => {
    if (!isReadyEventSourceKey(ref)) return ref;
    let added = ready.get(ref);
    if (!added) {
      added = addReadyEventSource(network, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        ownerSubjectId: input.ownerSubjectId,
        createdBySubjectId: input.actorSubjectId,
        key: ref,
      }).then((source) => source.id);
      ready.set(ref, added);
    }
    try {
      return await added;
    } catch (error) {
      const problem =
        error instanceof HTTPException
          ? error
          : new HTTPException(503, { message: "The source couldn't be added. Try again shortly." });
      throw new HTTPException(problem.status, {
        message: `Trigger ${index + 1}: ${problem.message}`,
      });
    }
  };
  const mcpTypes = new Map<string, Promise<McpEventType[]>>();
  let existingStreams: Set<string> | undefined;
  const triggers: ValidatedEventTrigger[] = [];
  for (const [index, requested] of events.triggers.entries()) {
    const trigger = { ...requested, sourceId: await sourceIdOf(requested.sourceId, index) };
    if (!sources.has(trigger.sourceId)) {
      sources.set(
        trigger.sourceId,
        await getEventSource(input.db, input.workspaceId, trigger.sourceId),
      );
    }
    const source = sources.get(trigger.sourceId);
    if (!source || !eventSourceVisibleTo(source, input.ownerSubjectId)) {
      throw new HTTPException(422, {
        message:
          source && input.ownerSubjectId === null && source.visibility === "private"
            ? `Trigger ${index + 1}: a schedule that runs as the workspace can only use workspace event sources, not one only its owner sees`
            : `Trigger ${index + 1}: the event source is missing or private to someone else`,
      });
    }
    // A trigger that could never fire is refused rather than kept silently.
    const unmatchable = eventTriggerShapeProblem(
      trigger,
      eventSourceShapes(source.kind),
      source.name,
    );
    if (unmatchable) {
      throw new HTTPException(422, {
        message: `Trigger ${index + 1}${
          unmatchable.condition === null ? "" : `, condition ${unmatchable.condition + 1}`
        }: ${unmatchable.message}`,
      });
    }
    if (source.kind === "mcp") {
      const [type, ...rest] = trigger.eventTypes;
      if (rest.length > 0 || !type || type.includes("*")) {
        throw new HTTPException(422, {
          message: `Trigger ${index + 1}: an MCP trigger subscribes to exactly one event type`,
        });
      }
      const args = trigger.arguments ?? {};
      const streamKey = mcpEventStreamKey(type, args);
      let types = mcpTypes.get(source.id);
      if (!types) {
        types = withMcpEventSourceClient(network, source, (client, { server }) =>
          mcpSourceEventTypes(client, source, mcpServerDisplayName(server)),
        );
        // Settled below; a rejection here must not go unhandled meanwhile.
        types.catch(() => undefined);
        mcpTypes.set(source.id, types);
      }
      let offered: McpEventType[] | null = null;
      try {
        offered = await types;
      } catch (error) {
        existingStreams ??= await existingMcpStreams(input.db, input.workspaceId, input.taskId);
        // An unchanged trigger stays as it was; its subscription reports problems itself.
        if (!existingStreams.has(`${source.id}:${streamKey}`)) {
          const problem = mcpSourceHttpError(error, source.name);
          throw new HTTPException(problem.status, {
            message: `Trigger ${index + 1}: ${problem.message}`,
          });
        }
      }
      if (offered) {
        const found = offered.find((candidate) => candidate.name === type);
        const problem = !found
          ? `${source.name} doesn't offer "${type}" events`
          : (mcpEventTypeUnavailableReason(found, mcpWebhookBaseUrl(input.settings) !== null)
              ?.text ?? mcpEventArgumentsProblem(found, args));
        if (problem) {
          throw new HTTPException(422, { message: `Trigger ${index + 1}: ${problem}` });
        }
      }
      triggers.push({ ...trigger, arguments: args, streamKey });
      continue;
    }
    if (trigger.arguments !== undefined) {
      throw new HTTPException(422, {
        message: `Trigger ${index + 1}: subscription arguments are only for MCP event sources`,
      });
    }
    triggers.push(trigger);
  }
  const privateSources = [...sources.values()].flatMap((source) =>
    source?.visibility === "private" ? [{ id: source.id, name: source.name }] : [],
  );
  return { ...events, triggers, privateSources };
}

/**
 * The private source an edit adds: one the automation didn't already listen
 * to. An edit that keeps its sources doesn't change who can see it.
 */
export async function newlyPrivateEventSource(
  db: Database,
  task: Pick<ScheduledTask, "workspaceId" | "id">,
  events: ValidatedScheduledTaskEvents | null,
): Promise<PrivateEventSource | null> {
  if (!events || events.privateSources.length === 0) return null;
  const current = (await getScheduledTaskEvents(db, task.workspaceId, [task.id])).get(task.id);
  const known = new Set((current?.triggers ?? []).map((trigger) => trigger.sourceId));
  return events.privateSources.find((source) => !known.has(source.id)) ?? null;
}

/** The MCP streams an automation already listens on, as `sourceId:streamKey`. */
async function existingMcpStreams(
  db: Database,
  workspaceId: string,
  taskId: string | undefined,
): Promise<Set<string>> {
  if (!taskId) return new Set();
  const events = (await getScheduledTaskEvents(db, workspaceId, [taskId])).get(taskId);
  return new Set(
    (events?.triggers ?? []).flatMap((trigger) =>
      trigger.sourceKind === "mcp" && trigger.eventTypes[0]
        ? [
            `${trigger.sourceId}:${mcpEventStreamKey(trigger.eventTypes[0], trigger.arguments ?? {})}`,
          ]
        : [],
    ),
  );
}

/**
 * The schedule of an automation that already has `once` event triggers may
 * only change to another schedule a run-once automation allows.
 */
export async function validateScheduleForExistingEvents(input: {
  db: Database;
  workspaceId: string;
  taskId: string;
  schedule: ScheduledTaskScheduleSpec;
}): Promise<void> {
  if (input.schedule.type === "manual" || input.schedule.type === "once") return;
  const events = (await getScheduledTaskEvents(input.db, input.workspaceId, [input.taskId])).get(
    input.taskId,
  );
  if (events?.once) {
    throw new HTTPException(422, {
      message: "A run-once automation can't also repeat on a schedule. Turn off run once first.",
    });
  }
}

/** Write validated triggers inside the create or update transaction. */
export async function writeScheduledTaskEvents(
  tx: Database,
  task: Pick<ScheduledTask, "accountId" | "workspaceId" | "id">,
  events: ValidatedScheduledTaskEvents,
): Promise<void> {
  await setScheduledTaskEvents(tx, {
    accountId: task.accountId,
    workspaceId: task.workspaceId,
    taskId: task.id,
    triggers: events.triggers,
    maxRunsPerHour: events.maxRunsPerHour,
    once: events.triggers.length === 0 ? undefined : events.once,
    runPerSubject: events.runPerSubject,
    quietSeconds: events.quietSeconds,
  });
}

/** A resumed automation starts over: a run-once automation can fire again. */
export async function rearmScheduledTaskEventsOnResume(
  tx: Database,
  task: Pick<ScheduledTask, "workspaceId" | "id">,
): Promise<void> {
  await rearmScheduledTaskEvents(tx, task.workspaceId, task.id);
}

/**
 * A run-once automation that already ran. It stays active but nothing starts
 * it, so turning it on again (resume) re-arms it like a paused one.
 */
export async function scheduledTaskFinishedOnce(
  db: Database,
  task: Pick<ScheduledTask, "workspaceId" | "id">,
): Promise<boolean> {
  const events = (await getScheduledTaskEvents(db, task.workspaceId, [task.id])).get(task.id);
  return Boolean(events?.once && events.completedAt);
}

/** Attach each automation's event triggers to a read. */
export async function withScheduledTaskEvents(
  db: Database,
  tasks: ScheduledTask[],
): Promise<ScheduledTask[]> {
  const workspaceId = tasks[0]?.workspaceId;
  if (!workspaceId) return tasks;
  const events = await getScheduledTaskEvents(
    db,
    workspaceId,
    tasks.map((task) => task.id),
  );
  if (events.size === 0) return tasks;
  return tasks.map((task) => {
    const found = events.get(task.id);
    return found ? { ...task, events: found } : task;
  });
}

/**
 * Attach the events an event run carried, as `reader` may see them: an event
 * only the automation's owner may see (their private meeting or chat) keeps
 * only which event it was for anyone else.
 */
export async function withScheduledTaskRunEventOccurrences(
  db: Database,
  runs: ScheduledTaskRun[],
  reader: { ownerSubjectId: string | null; readerSubjectId: PrivateSubjectId | null },
): Promise<ScheduledTaskRun[]> {
  const eventRuns = runs.filter((run) => run.triggerType === "event");
  const workspaceId = eventRuns[0]?.workspaceId;
  if (!workspaceId) return runs;
  const occurrences = await getScheduledTaskRunEventOccurrences(
    db,
    workspaceId,
    eventRuns.map((run) => run.id),
  );
  return runs.map((run) => {
    if (run.triggerType !== "event") return run;
    const occurrence = occurrences.get(run.id);
    return {
      ...run,
      eventOccurrence: occurrence
        ? { ...occurrence, events: eventSummariesForReader(occurrence.events, reader) }
        : null,
    };
  });
}
