import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  containsSecretReference,
  CreateEventSourceRequest,
  EventSourceName,
  EventSourceRef,
  EventSourceSigningSecretInput,
  EventSourceVisibility,
  isReadyEventSourceKey,
  stableJson,
  WEBHOOK_FORMAT_PRESET_NAMES,
  WebhookFormat,
  webhookFormatOfPreset,
  type AccessGrant,
  type EventSource,
  type EventTypeDescriptor,
  type ScheduledTask,
  type WebhookFormatPreset,
  UpdateEventSourceRequest,
} from "@opengeni/contracts";
import {
  addReadyEventSource,
  callerHasLimitedCredential,
  createEventSourceForViewer,
  deleteEventSourceForViewer,
  eventSourceAccess,
  eventSourceWebhookUrl,
  eventTriggersEnabled,
  inboundWebhookBaseUrl,
  listEventSourceTypes,
  listReadyEventSources,
  requireEventSource,
  resolveTurnBillingOrigin,
  scheduledTaskViewerForGrant,
  updateEventSourceForViewer,
  withSlackSourceSharing,
  changedSourceWithTriggerHealth,
  withTriggerHealth,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  eventSummariesForReader,
  getEventRunOccurrence,
  getInboundEvents,
  listEventDeliveries,
  listEventSources,
  type EventSourceRecord,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import * as z4 from "zod/v4";
import { githubAppWebhookPort } from "../github-access";
import { ToolArgumentError } from "./tool-refusal";

type JsonResult = (value: unknown) => { content: Array<{ type: "text"; text: string }> };

/** Event summaries one events_get page returns for a run. */
const RUN_EVENTS_PAGE_SIZE = 50;

/** Deliveries a webhook source's view shows, newest first, to check its setup. */
const RECENT_DELIVERIES = 5;

/**
 * A custom webhook's format as the tools take it: an object the event-triggers
 * Skill describes, checked against the full schema on use. Its JSON Schema
 * would put several kilobytes in every agent's tool list.
 */
const FormatInput = z4
  .record(z4.string(), z4.unknown())
  .optional()
  .describe("A custom webhook's format, as the event-triggers Skill describes");

/** A format the agent wrote, or a tool error that says what is wrong with it. */
function parseFormat(format: Record<string, unknown>): WebhookFormat {
  const parsed = WebhookFormat.safeParse(format);
  if (parsed.success) return parsed.data;
  throw new ToolArgumentError(`The format is not valid:\n${z4.prettifyError(parsed.error)}`);
}

/**
 * A signing secret reference reaches these tools as its value. One still
 * written as a reference did not resolve (secrets are off for this agent), and
 * storing its text would make every delivery fail.
 */
function assertResolvedSecret(signingSecret: string | undefined): void {
  if (signingSecret !== undefined && containsSecretReference(signingSecret)) {
    throw new ToolArgumentError(
      "signingSecret is still a secret reference because this agent can't use secrets. Ask a person to paste the secret in Automations.",
    );
  }
}

/** The fields conditions can match on a type and its MCP arguments, without empty ones. */
function eventTypeDetails(type: EventTypeDescriptor) {
  return {
    ...(type.fields.length > 0
      ? {
          fields: type.fields.map(({ field, description }) =>
            description ? { field, description } : { field },
          ),
        }
      : {}),
    ...(type.argumentsSchema ? { argumentsSchema: type.argumentsSchema } : {}),
  };
}

/** What a trigger can name on a source, with its details unless they are given once for every type. */
function eventTypeForModel(
  type: EventTypeDescriptor,
  withDetails: boolean,
  fieldDescriptions?: ReadonlyMap<string, string>,
) {
  const details = eventTypeDetails(type);
  return {
    type: type.type,
    description: type.description,
    ...(withDetails && fieldDescriptions && details.fields
      ? {
          ...details,
          // A field described in fieldDescriptions is named; one this type
          // describes differently keeps its own description.
          fields: details.fields.map((field) =>
            fieldDescriptions.get(field.field) === field.description ||
            (field.description === undefined && !fieldDescriptions.has(field.field))
              ? field.field
              : field,
          ),
        }
      : withDetails
        ? details
        : {}),
    ...(type.available ? {} : { unavailable: type.unavailableReason ?? "Not available" }),
  };
}

/** Each field's description shared by more than one type: the one most of them use. */
function sharedFieldDescriptions(types: EventTypeDescriptor[]): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const type of types) {
    for (const { field, description } of type.fields) {
      if (!description) continue;
      const seen = counts.get(field) ?? new Map<string, number>();
      seen.set(description, (seen.get(description) ?? 0) + 1);
      counts.set(field, seen);
    }
  }
  const shared = new Map<string, string>();
  for (const [field, seen] of counts) {
    const [description, uses] = [...seen].sort((a, b) => b[1] - a[1])[0]!;
    if (uses > 1) shared.set(field, description);
  }
  return shared;
}

/**
 * A source's event types. When every type has the same fields and arguments
 * schema, as on a server whose events share one shape, they are given once
 * in `everyEventType` instead of repeated for each of possibly hundreds of
 * types. Otherwise a field description several types share is given once in
 * `fieldDescriptions` and the types name the field.
 */
export function eventTypesForModel(types: EventTypeDescriptor[]) {
  const [first, ...rest] = types.map(eventTypeDetails);
  const shared =
    first && rest.length > 0 && Object.keys(first).length > 0 ? stableJson(first) : null;
  const same = shared !== null && rest.every((details) => stableJson(details) === shared);
  if (same) {
    return {
      everyEventType: first,
      eventTypes: types.map((type) => eventTypeForModel(type, false)),
    };
  }
  const fieldDescriptions = sharedFieldDescriptions(types);
  return {
    ...(fieldDescriptions.size > 0
      ? { fieldDescriptions: Object.fromEntries(fieldDescriptions) }
      : {}),
    eventTypes: types.map((type) => eventTypeForModel(type, true, fieldDescriptions)),
  };
}

function sourceForModel(
  source: Pick<
    EventSourceRecord,
    "id" | "name" | "kind" | "adapter" | "format" | "status" | "statusReason" | "lastDeliveryAt"
  > &
    Partial<Pick<EventSourceRecord, "routeId">> & { triggersBlocked?: boolean },
  webhookBaseUrl?: string | null,
) {
  return {
    id: source.id,
    name: source.name,
    kind: source.kind,
    ...(source.adapter ? { adapter: source.adapter } : {}),
    ...(source.format?.preset ? { preset: source.format.preset } : {}),
    ...(webhookBaseUrl && source.kind === "webhook" && source.routeId
      ? { webhookUrl: eventSourceWebhookUrl(webhookBaseUrl, source.routeId) }
      : {}),
    status: source.status,
    ...(source.statusReason ? { statusReason: source.statusReason } : {}),
    ...(source.triggersBlocked ? { triggersBlocked: true } : {}),
    lastEventAt: source.lastDeliveryAt?.toISOString() ?? null,
  };
}

/**
 * What to give the sending app: the URL, and for an app that can't sign, the
 * URL with the secret in its query.
 */
function webhookRegistration(source: Pick<EventSource, "webhookUrl" | "format">) {
  if (!source.webhookUrl) {
    return {
      note: "This deployment has no public webhook address (OPENGENI_WEBHOOK_BASE_URL or OPENGENI_PUBLIC_BASE_URL), so apps can't reach the source yet.",
    };
  }
  const signature = source.format?.signature;
  return signature?.scheme === "url_token"
    ? {
        registerUrl: `${source.webhookUrl}?${signature.parameter}=<secret>`,
        note: "Give the app registerUrl with <secret> replaced by the same secret reference you passed as signingSecret.",
      }
    : { registerUrl: source.webhookUrl };
}

const eventSourcesListInput = { sourceId: EventSourceRef.optional() };

const eventsGetInput = {
  eventId: z4.string().uuid().optional(),
  scheduledTaskRunId: z4.string().uuid().optional(),
  offset: z4.number().int().nonnegative().max(10_000).optional(),
};

const eventSourcesCreateWebhookInput = {
  name: EventSourceName,
  preset: z4
    .enum(WEBHOOK_FORMAT_PRESET_NAMES as [WebhookFormatPreset, ...WebhookFormatPreset[]])
    .optional(),
  format: FormatInput,
  signingSecret: EventSourceSigningSecretInput.optional(),
  visibility: EventSourceVisibility.optional(),
};

const eventSourcesUpdateInput = {
  sourceId: z4.string().uuid(),
  name: EventSourceName.optional(),
  visibility: EventSourceVisibility.optional(),
  status: z4.enum(["active", "disabled"]).optional(),
  signingSecret: EventSourceSigningSecretInput.optional(),
  format: FormatInput,
};

const eventSourcesDeleteInput = { sourceId: z4.string().uuid() };

/**
 * The agent's access to event sources and stored events. Creating and
 * changing triggers goes through scheduled_tasks_create and _update. Sources
 * that need no setting up are listed by key and added for the person the
 * first time they are used; an agent that may set up automations also adds,
 * changes and deletes webhook sources. Absent where the deployment does not
 * run event triggers.
 */
export function registerEventTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  json: JsonResult,
  requireVisibleTask: (id: string) => Promise<ScheduledTask>,
  /** The session may set up automations, so it may add a ready source by reading it. */
  canAddSources: boolean,
): void {
  if (!eventTriggersEnabled(deps.settings)) return;
  const viewer = () => scheduledTaskViewerForGrant(deps.db, grant, deps.settings);
  const network = {
    db: deps.db,
    settings: deps.settings,
    ...(deps.eventSourceFetch ? { fetch: deps.eventSourceFetch } : {}),
  };
  const notFound = (sourceId: string, cause?: unknown) =>
    new Error(`Event source not found: ${sourceId}`, cause ? { cause } : undefined);
  const webhookBaseUrl = inboundWebhookBaseUrl(deps.settings)?.replace(/\/+$/u, "") ?? null;
  // A person-facing failure (bad secret, source in use) as the tool's error.
  const plainError = (error: unknown): never => {
    if (error instanceof HTTPException) throw new Error(error.message, { cause: error });
    throw error;
  };
  const manageable = async (sourceId: string) =>
    await requireEventSource(deps.db, await viewer(), grant.workspaceId, sourceId, "manage").catch(
      (error: unknown) => {
        if (error instanceof HTTPException && error.status === 404) throw notFound(sourceId, error);
        return plainError(error);
      },
    );

  server.registerTool(
    "event_sources_list",
    {
      description:
        "List the event sources automations can trigger on: connected apps such as GitHub, Slack and Gmail, webhook endpoints, and MCP connections that offer events. readyToAdd lists sources that need no setup (MCP servers the user is signed in to that offer events, their Gmail, their Slack direct messages, This workspace for meetings and app data changes): a readyToAdd id works anywhere a source id does, and the user's source is added the first time it is used. Pass sourceId to get the event types that source offers, the fields conditions can match, and an MCP event type's subscription arguments. Use them in the events field of scheduled_tasks_create and scheduled_tasks_update. A source with triggersBlocked still works: fix what statusReason says rather than adding another.",
      inputSchema: eventSourcesListInput,
    },
    async ({ sourceId }) => {
      const reader = await viewer();
      if (sourceId) {
        let source: Awaited<ReturnType<typeof requireEventSource>>;
        if (isReadyEventSourceKey(sourceId)) {
          if (!canAddSources) throw notFound(sourceId);
          source = await addReadyEventSource(network, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            ownerSubjectId: reader.privateSubject,
            createdBySubjectId: grant.subjectId,
            key: sourceId,
          }).catch((error: unknown) => {
            if (error instanceof HTTPException) throw new Error(error.message, { cause: error });
            throw error;
          });
        } else {
          source = await requireEventSource(
            deps.db,
            reader,
            grant.workspaceId,
            sourceId,
            "use",
          ).catch((error: unknown) => {
            if (error instanceof HTTPException && error.status === 404)
              throw notFound(sourceId, error);
            throw error;
          });
        }
        source = (
          await withSlackSourceSharing(
            deps.db,
            { accountId: grant.accountId, workspaceId: grant.workspaceId },
            [source],
          )
        )[0]!;
        const eventTypes = await listEventSourceTypes({
          db: deps.db,
          settings: deps.settings,
          source,
          githubApp: source.kind === "github" ? githubAppWebhookPort(deps) : null,
          ...(deps.eventSourceFetch ? { fetch: deps.eventSourceFetch } : {}),
        });
        const manages = eventSourceAccess(reader, source) === "manage";
        const deliveries =
          source.kind === "webhook"
            ? (
                await listEventDeliveries(deps.db, grant.workspaceId, source.id, {
                  limit: RECENT_DELIVERIES,
                })
              ).deliveries
            : [];
        const [shown] = await withTriggerHealth(deps.db, grant.workspaceId, [source]);
        return json({
          source: {
            ...sourceForModel(shown!, webhookBaseUrl),
            ...(manages && source.format ? { format: source.format } : {}),
          },
          ...eventTypesForModel(eventTypes),
          ...(source.kind === "webhook"
            ? {
                recentDeliveries: deliveries.map((delivery) => ({
                  receivedAt: delivery.receivedAt,
                  status: delivery.status,
                  ...(delivery.reason ? { reason: delivery.reason } : {}),
                  ...(delivery.eventTypes.length > 0 ? { eventTypes: delivery.eventTypes } : {}),
                })),
              }
            : {}),
        });
      }
      const [sources, ready] = await Promise.all([
        listEventSources(deps.db, grant.workspaceId, reader.privateSubject)
          .then((all) =>
            withSlackSourceSharing(
              deps.db,
              { accountId: grant.accountId, workspaceId: grant.workspaceId },
              all,
            ),
          )
          .then((all) => withTriggerHealth(deps.db, grant.workspaceId, all))
          .then((all) =>
            all
              .filter((source) => eventSourceAccess(reader, source) !== "none")
              .map((source) => sourceForModel(source)),
          ),
        canAddSources
          ? listReadyEventSources(network, {
              accountId: grant.accountId,
              workspaceId: grant.workspaceId,
              ownerSubjectId: reader.privateSubject,
            })
          : Promise.resolve([]),
      ]);
      const readyToAdd = ready.map(({ key, name, kind }) => ({ id: key, name, kind }));
      return json({
        sources,
        ...(readyToAdd.length > 0 ? { readyToAdd } : {}),
        ...(sources.length === 0 && readyToAdd.length === 0
          ? {
              note: canAddSources
                ? "No event sources are available yet. A person adds GitHub and Slack sources in Automations, connecting an app whose MCP server offers events makes it ready here, and event_sources_create_webhook adds any other app's webhooks."
                : "No event sources are available yet. A person adds webhook, GitHub and Slack sources in Automations, and connecting an app whose MCP server offers events makes it ready here; tell the user which app's events this needs.",
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "events_get",
    {
      description:
        "Read stored events. Pass eventId for one event with all its stored data, or scheduledTaskRunId for the events an automation run carried, paged with offset. Events are kept for 30 days.",
      inputSchema: eventsGetInput,
    },
    async ({ eventId, scheduledTaskRunId, offset }) => {
      if ((eventId === undefined) === (scheduledTaskRunId === undefined))
        throw new ToolArgumentError("Pass either eventId or scheduledTaskRunId");
      if (eventId) {
        const [event] = await getInboundEvents(deps.db, grant.workspaceId, [eventId]);
        const visible =
          event !== undefined &&
          (await requireEventSource(
            deps.db,
            await viewer(),
            grant.workspaceId,
            event.sourceId,
            "use",
          ).then(
            () => true,
            () => false,
          ));
        if (!event || !visible)
          throw new ToolArgumentError(`Event not found: ${eventId}. Events are kept for 30 days.`);
        return json({ event });
      }
      const run = await getEventRunOccurrence(deps.db, grant.workspaceId, scheduledTaskRunId!);
      if (!run) throw new ToolArgumentError(`Run ${scheduledTaskRunId} is not an event run`);
      const task = await requireVisibleTask(run.taskId);
      const start = offset ?? 0;
      const events = eventSummariesForReader(
        run.occurrence.events.slice(start, start + RUN_EVENTS_PAGE_SIZE),
        { ownerSubjectId: task.ownerSubjectId, readerSubjectId: (await viewer()).privateSubject },
      );
      const next = start + events.length;
      return json({
        scheduledTaskRunId,
        eventCount: run.occurrence.eventCount,
        events,
        ...(next < run.occurrence.events.length ? { nextOffset: next } : {}),
        ...(run.occurrence.events.length < run.occurrence.eventCount
          ? {
              note: `Only the first ${run.occurrence.events.length} of ${run.occurrence.eventCount} events were kept for this run.`,
            }
          : {}),
      });
    },
  );

  if (!canAddSources) return;

  /** A source as the agent sees it after a change, with what to give the app. */
  const changedSource = (source: EventSource) => ({
    source: {
      id: source.id,
      name: source.name,
      kind: source.kind,
      ...(source.format?.preset ? { preset: source.format.preset } : {}),
      status: source.status,
      ...(source.statusReason ? { statusReason: source.statusReason } : {}),
      ...(source.triggersBlocked ? { triggersBlocked: true } : {}),
    },
    ...(source.kind === "webhook" ? webhookRegistration(source) : {}),
  });

  server.registerTool(
    "event_sources_create_webhook",
    {
      description:
        "Add a webhook source so another app's webhooks can start automations. Pass preset for Linear, Sentry, Tailscale or Azure Monitor (azure-monitor), or a format written from the app's webhook docs as the event-triggers Skill explains. Pass signingSecret as a saved secret's reference; without it the source refuses deliveries until event_sources_update sets one. Give the app the returned registerUrl, then check its deliveries with event_sources_list and the sourceId.",
      inputSchema: eventSourcesCreateWebhookInput,
    },
    async ({ name, preset, format, signingSecret, visibility }) => {
      if ((preset === undefined) === (format === undefined))
        throw new ToolArgumentError("Pass either preset or format");
      assertResolvedSecret(signingSecret);
      const request = CreateEventSourceRequest.parse({
        kind: "webhook",
        adapter: "custom",
        name,
        format: format ? parseFormat(format) : webhookFormatOfPreset(preset!),
        ...(signingSecret !== undefined ? { signingSecret } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
      });
      const created = await createEventSourceForViewer({
        db: deps.db,
        settings: deps.settings,
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        createdBySubjectId: grant.subjectId,
        viewer: await viewer(),
        request,
        baseUrl: webhookBaseUrl ?? "",
        // An outside agent, or one in an API chat, setting the secret or
        // format makes the source's deliveries API use.
        billingOrigin: await resolveTurnBillingOrigin(deps.db, { grant }),
        limitedCredential: await callerHasLimitedCredential(deps.db, grant),
      }).catch(plainError);
      return json(changedSource(withoutUnroutableUrl(created.source)));
    },
  );

  server.registerTool(
    "event_sources_update",
    {
      description:
        "Change an event source you manage: its name, visibility or status, or a custom webhook's signingSecret (a saved secret's reference) or format. Setting a waiting webhook's first secret turns it on.",
      inputSchema: eventSourcesUpdateInput,
    },
    async ({ sourceId, format, ...changes }) => {
      assertResolvedSecret(changes.signingSecret);
      const patch: Record<string, unknown> = Object.fromEntries(
        Object.entries(changes).filter(([, value]) => value !== undefined),
      );
      if (format) patch.format = parseFormat(format);
      if (Object.keys(patch).length === 0) throw new ToolArgumentError("Pass at least one change");
      const source = await manageable(sourceId);
      const updated = await updateEventSourceForViewer({
        db: deps.db,
        settings: deps.settings,
        source,
        request: UpdateEventSourceRequest.parse(patch),
        baseUrl: webhookBaseUrl ?? "",
        ...(patch.signingSecret !== undefined || patch.format !== undefined
          ? {
              billingOrigin: await resolveTurnBillingOrigin(deps.db, { grant }),
              limitedCredential: await callerHasLimitedCredential(deps.db, grant),
            }
          : {}),
      }).catch(plainError);
      const shown = await changedSourceWithTriggerHealth(
        deps.db,
        grant.workspaceId,
        source,
        updated,
      );
      return json(changedSource(withoutUnroutableUrl(shown)));
    },
  );

  server.registerTool(
    "event_sources_delete",
    {
      description:
        "Delete an event source you manage, with its stored deliveries and events. Remove the triggers automations have on it first.",
      inputSchema: eventSourcesDeleteInput,
    },
    async ({ sourceId }) => {
      await deleteEventSourceForViewer({
        db: deps.db,
        source: await manageable(sourceId),
      }).catch(plainError);
      return json({ deleted: sourceId });
    },
  );

  /** Without a public base URL the client view's URL is relative, which no app can use. */
  function withoutUnroutableUrl(source: EventSource): EventSource {
    return webhookBaseUrl ? source : { ...source, webhookUrl: null };
  }
}
