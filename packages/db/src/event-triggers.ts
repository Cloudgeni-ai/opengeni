import {
  currentWebhookAdapter,
  DEFAULT_EVENT_RUNS_PER_HOUR,
  EVENT_QUIET_MAX_WAIT_FACTOR,
  EventCondition,
  InboundEventSummary,
  type BillingOrigin,
  type EventActor,
  type EventDelivery,
  type EventDeliveryStatus,
  type EventSourceKind,
  type EventSourceStatus,
  type EventSourceVisibility,
  type EventStatusReasonCode,
  type EventTrigger,
  type InboundEvent,
  type ParsedEventTriggerInput,
  type ScheduledTaskEvents,
  type ScheduledTaskRunEventOccurrence,
  type WebhookEventAdapter,
  stableJson,
  WebhookFormat,
} from "@opengeni/contracts";
import { createHash, createHmac } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { rawRows, withWorkspaceRls, type Database } from "./database";
import {
  agentTriggerRepositoriesOff,
  agentTriggerRepositoryIds,
  eventAboutRepositories,
  eventInRepositories,
} from "./agent-trigger-repositories";
import { triggerHearsSource } from "./event-trigger-listening";
import * as schema from "./schema";

// Migration 0929. Event sources deliver into a workspace; each raw delivery is
// stored, verified and deduplicated, then normalized into events. Matching an
// event against active triggers queues it in its automation's inbox in the
// same transaction. The dispatcher folds an automation's inbox into one
// occurrence, which becomes one scheduled-task run with trigger type `event`.

type SourceRow = typeof schema.eventSources.$inferSelect;
type DeliveryRow = typeof schema.eventDeliveries.$inferSelect;
type EventRow = typeof schema.inboundEvents.$inferSelect;
type TriggerRow = typeof schema.eventTriggers.$inferSelect;

/**
 * Why a source or trigger is not active: the English sentence people and
 * agents read, a code (`EVENT_STATUS_REASON_CODES`) clients word in their own
 * language, and what the app or server said, when it said something.
 */
export type EventStatusReason = {
  text: string;
  code: EventStatusReasonCode;
  detail?: string | null;
};

const STATUS_REASON_MAX_CHARS = 500;

function storedStatusReason(status: string, reason: EventStatusReason | null | undefined) {
  if (status === "active" || !reason) {
    return {
      statusReason: status === "active" ? null : "Blocked",
      statusReasonCode: null,
      statusReasonDetail: null,
    };
  }
  const detail = reason.detail?.trim().slice(0, STATUS_REASON_MAX_CHARS) || null;
  return {
    statusReason: reason.text.trim().slice(0, STATUS_REASON_MAX_CHARS) || "Blocked",
    statusReasonCode: reason.code,
    statusReasonDetail: detail,
  };
}

/** The stored reason as clients read it: none while active. */
function statusReasonFields(row: {
  status: string;
  statusReason: string | null;
  statusReasonCode: string | null;
  statusReasonDetail: string | null;
}) {
  const active = row.status === "active";
  return {
    statusReason: active ? null : row.statusReason,
    statusReasonCode: active ? null : row.statusReasonCode,
    statusReasonDetail: active || !row.statusReasonCode ? null : row.statusReasonDetail,
  };
}

/** The Temporal workflow id, and so the run producer key, of an occurrence's run. */
export function eventOccurrenceProducerKey(occurrenceId: string): string {
  return `scheduled-task-event:${occurrenceId}`;
}

export type EventSourceRecord = {
  id: string;
  accountId: string;
  workspaceId: string;
  kind: EventSourceKind;
  adapter: WebhookEventAdapter | null;
  /** How a custom webhook reads its app's deliveries; null for every other source. */
  format: WebhookFormat | null;
  name: string;
  ownerSubjectId: string | null;
  visibility: EventSourceVisibility;
  status: EventSourceStatus;
  statusReason: string | null;
  statusReasonCode: string | null;
  statusReasonDetail: string | null;
  secretEncrypted: string | null;
  /**
   * 'api' once an API caller set or received the webhook signing secret, or
   * named the URL a workspace MCP source listens to: every delivery verified
   * with it, or arriving on its subscriptions, is API use. Never turned back.
   */
  secretBillingOrigin: "api" | null;
  externalKey: string | null;
  mcpServerId: string | null;
  /** A workspace MCP source's server URL, signed in by the credential provider. */
  mcpServerUrl: string | null;
  connectionId: string | null;
  /** The webhook URL's route id; null for sources without a URL. */
  routeId: string | null;
  lastDeliveryAt: Date | null;
  createdBySubjectId: string;
  createdAt: Date;
  updatedAt: Date;
};

/** A stored custom webhook format; one that no longer parses reads as none, so deliveries are refused. */
function storedWebhookFormat(value: unknown): WebhookFormat | null {
  if (value === null || value === undefined) return null;
  const parsed = WebhookFormat.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function mapSource(row: SourceRow, routeId: string | null): EventSourceRecord {
  // A source stored as `linear` or `sentry` reads as custom with that preset.
  const webhook = currentWebhookAdapter({
    adapter: (row.adapter as WebhookEventAdapter | null) ?? null,
    format: storedWebhookFormat(row.webhookFormat),
  });
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    kind: row.kind as EventSourceKind,
    adapter: webhook.adapter,
    format: webhook.format,
    name: row.name,
    ownerSubjectId: row.ownerSubjectId,
    visibility: row.visibility as EventSourceVisibility,
    status: row.status as EventSourceStatus,
    ...statusReasonFields(row),
    secretEncrypted: row.secretEncrypted,
    secretBillingOrigin: row.secretBillingOrigin === "api" ? "api" : null,
    externalKey: row.externalKey,
    mcpServerId: row.mcpServerId,
    mcpServerUrl: row.mcpServerUrl,
    connectionId: row.connectionId,
    routeId,
    lastDeliveryAt: row.lastDeliveryAt,
    createdBySubjectId: row.createdBySubjectId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Whether a person (or, with null, a workspace-level caller) may see and use a source. */
export function eventSourceVisibleTo(
  source: Pick<EventSourceRecord, "visibility" | "ownerSubjectId">,
  subjectId: string | null,
): boolean {
  return (
    source.visibility === "workspace" ||
    source.ownerSubjectId === null ||
    (subjectId !== null && source.ownerSubjectId === subjectId)
  );
}

async function routesBySource(db: Database, sourceIds: string[]): Promise<Map<string, string>> {
  if (sourceIds.length === 0) return new Map();
  const rows = await db
    .select({
      sourceId: schema.eventIngressRoutes.sourceId,
      routeId: schema.eventIngressRoutes.routeId,
    })
    .from(schema.eventIngressRoutes)
    .where(
      and(
        inArray(schema.eventIngressRoutes.sourceId, sourceIds),
        eq(schema.eventIngressRoutes.kind, "webhook"),
      ),
    );
  return new Map(rows.map((row) => [row.sourceId, row.routeId]));
}

export type CreateEventSourceInput = {
  accountId: string;
  workspaceId: string;
  createdBySubjectId: string;
  kind: EventSourceKind;
  name: string;
  ownerSubjectId: string | null;
  visibility: EventSourceVisibility;
  adapter?: WebhookEventAdapter | null;
  format?: WebhookFormat | null;
  secretEncrypted?: string | null;
  /** 'api' when an API caller sets or receives the secret at creation. */
  secretBillingOrigin?: "api" | null;
  /** Defaults to active; a pasted webhook waiting for its secret starts blocked. */
  status?: EventSourceStatus;
  statusReason?: EventStatusReason | null;
  externalKey?: string | null;
  mcpServerId?: string | null;
  mcpServerUrl?: string | null;
  connectionId?: string | null;
  /** A GitHub source's routes are keyed with this (see githubInstallationRouteKey). */
  routeSecret?: Uint8Array | null;
  /**
   * A webhook only: a create with the same key by the same creator returns
   * the source it made (`created: false`) while that source isn't disabled;
   * one asking for another owner, adapter, format, name or visibility throws
   * `EventSourceIdempotencyConflictError`. Creates with one key are serialized.
   */
  idempotencyKey?: string | null;
};

/** An idempotency key reused for a webhook create that asks for something else. */
export class EventSourceIdempotencyConflictError extends Error {
  constructor() {
    super("This idempotency key already made a webhook from a different request");
    this.name = "EventSourceIdempotencyConflictError";
  }
}

/**
 * Create a source. Webhook sources are new and get a routed URL, unless an
 * idempotency key names one already made. App, MCP and "This workspace"
 * sources are one per installation, mailbox, connection or person: creating
 * one that exists returns it unchanged (`created: false`), except that a
 * GitHub source's routes are recomputed either way, which repairs lost ones.
 */
export async function createEventSource(
  db: Database,
  input: CreateEventSourceInput,
): Promise<{ source: EventSourceRecord; created: boolean }> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) =>
    scoped.transaction(async (tx) => {
      const keyed =
        input.kind === "webhook" && input.idempotencyKey
          ? webhookIdempotency(input.idempotencyKey, input)
          : null;
      if (keyed) {
        // One create per key at a time, across every API process.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`event-source-idempotency:${input.workspaceId}:${input.createdBySubjectId}:${keyed.prefix}`}, 0))`,
        );
        const [existing] = await tx
          .select()
          .from(schema.eventSources)
          .where(
            and(
              eq(schema.eventSources.workspaceId, input.workspaceId),
              eq(schema.eventSources.kind, "webhook"),
              sql`left(${schema.eventSources.externalKey}, ${keyed.prefix.length}) = ${keyed.prefix}`,
              eq(schema.eventSources.createdBySubjectId, input.createdBySubjectId),
              // A source now owned by someone else is never handed back.
              input.ownerSubjectId === null
                ? isNull(schema.eventSources.ownerSubjectId)
                : eq(schema.eventSources.ownerSubjectId, input.ownerSubjectId),
              sql`${schema.eventSources.status} <> 'disabled'`,
            ),
          )
          .orderBy(desc(schema.eventSources.createdAt))
          .limit(1);
        if (existing) {
          // The repo's idempotency rule: the same key with another request
          // is a conflict, never a second source or someone else's.
          if (existing.externalKey !== keyed.externalKey) {
            throw new EventSourceIdempotencyConflictError();
          }
          const [route] = await tx
            .select({ routeId: schema.eventIngressRoutes.routeId })
            .from(schema.eventIngressRoutes)
            .where(
              and(
                eq(schema.eventIngressRoutes.sourceId, existing.id),
                eq(schema.eventIngressRoutes.kind, "webhook"),
              ),
            )
            .limit(1);
          return { source: mapSource(existing, route?.routeId ?? null), created: false };
        }
      }
      const values = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        kind: input.kind,
        adapter: input.adapter ?? null,
        webhookFormat: input.format ?? null,
        name: input.name,
        ownerSubjectId: input.ownerSubjectId,
        visibility: input.visibility,
        secretEncrypted: input.secretEncrypted ?? null,
        secretBillingOrigin: input.secretBillingOrigin ?? null,
        ...(input.status
          ? { status: input.status, ...storedStatusReason(input.status, input.statusReason) }
          : {}),
        externalKey: keyed?.externalKey ?? input.externalKey ?? null,
        mcpServerId: input.mcpServerId ?? null,
        mcpServerUrl: input.mcpServerUrl ?? null,
        connectionId: input.connectionId ?? null,
        createdBySubjectId: input.createdBySubjectId,
      };
      const [inserted] = await tx
        .insert(schema.eventSources)
        .values(values)
        .onConflictDoNothing()
        .returning();
      if (!inserted) {
        const [existing] = await tx
          .select()
          .from(schema.eventSources)
          .where(
            and(
              eq(schema.eventSources.workspaceId, input.workspaceId),
              eq(schema.eventSources.kind, input.kind),
              input.kind === "mcp"
                ? and(
                    eq(schema.eventSources.mcpServerId, input.mcpServerId ?? ""),
                    input.ownerSubjectId === null
                      ? isNull(schema.eventSources.ownerSubjectId)
                      : eq(schema.eventSources.ownerSubjectId, input.ownerSubjectId),
                    input.connectionId
                      ? eq(schema.eventSources.connectionId, input.connectionId)
                      : isNull(schema.eventSources.connectionId),
                  )
                : input.kind === "workspace" || input.kind === "github_personal"
                  ? eq(schema.eventSources.ownerSubjectId, input.ownerSubjectId ?? "")
                  : eq(schema.eventSources.externalKey, input.externalKey ?? ""),
            ),
          )
          .limit(1);
        if (!existing) throw new Error("event source create conflicted without an existing source");
        if (input.kind === "github") {
          await syncGitHubEventRoutes(tx, input.workspaceId, input.routeSecret ?? null);
        }
        return { source: mapSource(existing, null), created: false };
      }
      // A generic webhook's URL names its own route, and a GitHub source is
      // routed by its workspace's installations. Slack callbacks arrive
      // already resolved to their workspace, Gmail and "This workspace" are
      // read rather than delivered, and an MCP subscription adds its webhook
      // route when it subscribes, so those get none here.
      let routeId: string | null = null;
      if (input.kind === "github") {
        await syncGitHubEventRoutes(tx, inserted.workspaceId, input.routeSecret ?? null);
      } else if (input.kind === "webhook") {
        const [route] = await tx
          .insert(schema.eventIngressRoutes)
          .values({
            accountId: inserted.accountId,
            workspaceId: inserted.workspaceId,
            sourceId: inserted.id,
            kind: "webhook",
          })
          .returning({ routeId: schema.eventIngressRoutes.routeId });
        routeId = route?.routeId ?? null;
      }
      if (eventSourceKindHasFeed(input.kind)) {
        await tx.insert(schema.eventSourceFeeds).values({
          sourceId: inserted.id,
          accountId: inserted.accountId,
          workspaceId: inserted.workspaceId,
        });
      }
      return { source: mapSource(inserted, routeId), created: true };
    }),
  );
}

/**
 * Sources whose events Opengeni reads from the app's change history instead
 * of receiving them: each has a feed (migration 0935) the feed pump reads.
 * "This workspace" reads Opengeni's own recording events the same way.
 */
export function eventSourceKindHasFeed(kind: EventSourceKind): boolean {
  return kind === "gmail" || kind === "workspace" || kind === "github_personal";
}

/**
 * How a webhook's idempotency key is stored in its `external_key`: the key's
 * hash, then the hash of what the create asked for (owner, adapter, format,
 * name, visibility), so any key fits, none is kept as sent, and a repeat with
 * another request is told apart without a column of its own.
 */
function webhookIdempotency(
  key: string,
  input: CreateEventSourceInput,
): { prefix: string; externalKey: string } {
  const prefix = `idempotency:${createHash("sha256").update(key).digest("hex")}:`;
  const request = stableJson({
    owner: input.ownerSubjectId,
    adapter: input.adapter ?? "standard",
    format: input.format ?? null,
    name: input.name,
    visibility: input.visibility,
  });
  return {
    prefix,
    externalKey: `${prefix}${createHash("sha256").update(request).digest("hex")}`,
  };
}

/** Have the feed pump read these sources' feeds now. */
export async function wakeEventSourceFeeds(
  scoped: Database,
  workspaceId: string,
  sourceIds: readonly string[],
): Promise<void> {
  if (sourceIds.length === 0) return;
  await scoped
    .update(schema.eventSourceFeeds)
    .set({ nextActionAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(schema.eventSourceFeeds.workspaceId, workspaceId),
        inArray(schema.eventSourceFeeds.sourceId, [...sourceIds]),
        sql`${schema.eventSourceFeeds.nextActionAt} > now()`,
      ),
    );
}

/**
 * The route key of one GitHub App installation's deliveries.
 * event_ingress_routes has no tenant RLS (intake finds the workspace through
 * it), so it never holds a provider identity: the key is an HMAC-SHA-256 of
 * the installation under the deployment's route secret. Equality lookups work
 * the same; the table alone tells nobody which installation a workspace uses.
 */
export function githubInstallationRouteKey(
  routeSecret: Uint8Array,
  installationId: number,
): string {
  return createHmac("sha256", routeSecret)
    .update(`github installation ${installationId}`)
    .digest("hex");
}

/**
 * A workspace's GitHub source receives the deliveries of every GitHub App
 * installation bound to the workspace. Its routes are recomputed from the
 * bindings whenever a binding or the source changes, inside the writer's
 * workspace scope. Intake still checks each delivery's repository against the
 * workspace's current binding, so a route is only ever a candidate. Without a
 * route secret (a deployment with no encryption key) nothing can be routed,
 * so the source keeps no routes.
 */
export async function syncGitHubEventRoutes(
  scoped: Database,
  workspaceId: string,
  routeSecret: Uint8Array | null,
): Promise<void> {
  const sources = await scoped
    .select({ id: schema.eventSources.id, accountId: schema.eventSources.accountId })
    .from(schema.eventSources)
    .where(
      and(eq(schema.eventSources.workspaceId, workspaceId), eq(schema.eventSources.kind, "github")),
    );
  if (sources.length === 0) return;
  const installations = routeSecret
    ? await scoped
        .select({ installationId: schema.githubInstallations.installationId })
        .from(schema.githubInstallations)
        .where(eq(schema.githubInstallations.workspaceId, workspaceId))
    : [];
  const wanted = new Set(
    installations.map((row) => githubInstallationRouteKey(routeSecret!, row.installationId)),
  );
  for (const source of sources) {
    const routes = await scoped
      .select({
        routeId: schema.eventIngressRoutes.routeId,
        externalKey: schema.eventIngressRoutes.externalKey,
      })
      .from(schema.eventIngressRoutes)
      .where(eq(schema.eventIngressRoutes.sourceId, source.id));
    const stale = routes.filter((route) => !wanted.has(route.externalKey ?? ""));
    if (stale.length > 0) {
      await scoped.delete(schema.eventIngressRoutes).where(
        inArray(
          schema.eventIngressRoutes.routeId,
          stale.map((route) => route.routeId),
        ),
      );
    }
    const present = new Set(routes.map((route) => route.externalKey));
    const missing = [...wanted].filter((key) => !present.has(key));
    if (missing.length > 0) {
      await scoped.insert(schema.eventIngressRoutes).values(
        missing.map((externalKey) => ({
          accountId: source.accountId,
          workspaceId,
          sourceId: source.id,
          kind: "github",
          externalKey,
        })),
      );
    }
  }
}

/** Sources a person can see: shared ones, workspace app sources and their own. */
export async function listEventSources(
  db: Database,
  workspaceId: string,
  viewerSubjectId: string | null,
): Promise<EventSourceRecord[]> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select()
      .from(schema.eventSources)
      .where(
        and(
          eq(schema.eventSources.workspaceId, workspaceId),
          or(
            eq(schema.eventSources.visibility, "workspace"),
            isNull(schema.eventSources.ownerSubjectId),
            ...(viewerSubjectId ? [eq(schema.eventSources.ownerSubjectId, viewerSubjectId)] : []),
          ),
        ),
      )
      .orderBy(desc(schema.eventSources.createdAt), desc(schema.eventSources.id));
    const routes = await routesBySource(
      scoped,
      rows.map((row) => row.id),
    );
    return rows.map((row) => mapSource(row, routes.get(row.id) ?? null));
  });
}

/** One source, including its encrypted secret. Callers check visibility. */
export async function getEventSource(
  db: Database,
  workspaceId: string,
  sourceId: string,
): Promise<EventSourceRecord | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const [row] = await scoped
      .select()
      .from(schema.eventSources)
      .where(
        and(eq(schema.eventSources.workspaceId, workspaceId), eq(schema.eventSources.id, sourceId)),
      )
      .limit(1);
    if (!row) return null;
    const routes = await routesBySource(scoped, [row.id]);
    return mapSource(row, routes.get(row.id) ?? null);
  });
}

/** A workspace's app source for one app identity (a Slack team), if it has one. */
export async function findAppEventSource(
  db: Database,
  workspaceId: string,
  kind: "slack",
  externalKey: string,
): Promise<EventSourceRecord | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const [row] = await scoped
      .select()
      .from(schema.eventSources)
      .where(
        and(
          eq(schema.eventSources.workspaceId, workspaceId),
          eq(schema.eventSources.kind, kind),
          eq(schema.eventSources.externalKey, externalKey),
        ),
      )
      .limit(1);
    return row ? mapSource(row, null) : null;
  });
}

export async function updateEventSource(
  db: Database,
  workspaceId: string,
  sourceId: string,
  patch: {
    name?: string;
    visibility?: EventSourceVisibility;
    status?: EventSourceStatus;
    statusReason?: EventStatusReason | null;
    secretEncrypted?: string;
    /**
     * 'api' with a secret an API caller sets or receives, written with the
     * secret in one statement. There is no way to clear it.
     */
    secretBillingOrigin?: "api";
    format?: WebhookFormat;
  },
): Promise<EventSourceRecord | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const [row] = await scoped
      .update(schema.eventSources)
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
        ...(patch.status !== undefined
          ? { status: patch.status, ...storedStatusReason(patch.status, patch.statusReason) }
          : {}),
        ...(patch.secretEncrypted !== undefined ? { secretEncrypted: patch.secretEncrypted } : {}),
        ...(patch.secretBillingOrigin === "api" ? { secretBillingOrigin: "api" } : {}),
        // A format makes the source custom, including one stored as `linear` or `sentry`.
        ...(patch.format !== undefined ? { webhookFormat: patch.format, adapter: "custom" } : {}),
        updatedAt: sql`now()`,
      })
      .where(
        and(eq(schema.eventSources.workspaceId, workspaceId), eq(schema.eventSources.id, sourceId)),
      )
      .returning();
    if (!row) return null;
    // Turning a source off or on, or sharing it, changes whether its feed is wanted.
    if (patch.status !== undefined || patch.visibility !== undefined) {
      await wakeEventSourceFeeds(scoped, workspaceId, [row.id]);
    }
    const routes = await routesBySource(scoped, [row.id]);
    return mapSource(row, routes.get(row.id) ?? null);
  });
}

/**
 * Delete a source and its history. A source automations still use is kept:
 * the result names them so the caller can say which to change first.
 */
export async function deleteEventSource(
  db: Database,
  workspaceId: string,
  sourceId: string,
): Promise<{ kind: "deleted" } | { kind: "missing" } | { kind: "in_use"; taskIds: string[] }> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) =>
    scoped.transaction(async (tx) => {
      const users = await rawRows<{ task_id: string }>(
        tx,
        sql`select distinct trigger.task_id from event_triggers trigger
          join scheduled_tasks task on task.id = trigger.task_id and task.workspace_id = trigger.workspace_id
          where trigger.workspace_id = ${workspaceId} and trigger.source_id = ${sourceId}
            and task.deleted_at is null
          order by trigger.task_id limit 20`,
      );
      if (users.length > 0)
        return { kind: "in_use" as const, taskIds: users.map((row) => row.task_id) };
      const deleted = await tx
        .delete(schema.eventSources)
        .where(
          and(
            eq(schema.eventSources.workspaceId, workspaceId),
            eq(schema.eventSources.id, sourceId),
          ),
        )
        .returning({ id: schema.eventSources.id });
      return deleted.length > 0 ? { kind: "deleted" as const } : { kind: "missing" as const };
    }),
  );
}

/** Credential-free lookup of a webhook URL's route; the source row still authenticates. */
export async function resolveEventIngressRoute(
  db: Database,
  routeId: string,
): Promise<{
  accountId: string;
  workspaceId: string;
  sourceId: string;
  kind: EventSourceKind;
} | null> {
  const [row] = await db
    .select({
      accountId: schema.eventIngressRoutes.accountId,
      workspaceId: schema.eventIngressRoutes.workspaceId,
      sourceId: schema.eventIngressRoutes.sourceId,
      kind: schema.eventIngressRoutes.kind,
    })
    .from(schema.eventIngressRoutes)
    .where(eq(schema.eventIngressRoutes.routeId, routeId))
    .limit(1);
  return row ? { ...row, kind: row.kind as EventSourceKind } : null;
}

/** Every workspace GitHub source one GitHub App installation delivers to. */
export async function listGitHubEventRoutes(
  db: Database,
  routeSecret: Uint8Array,
  installationId: number,
): Promise<Array<{ accountId: string; workspaceId: string; sourceId: string }>> {
  return await db
    .select({
      accountId: schema.eventIngressRoutes.accountId,
      workspaceId: schema.eventIngressRoutes.workspaceId,
      sourceId: schema.eventIngressRoutes.sourceId,
    })
    .from(schema.eventIngressRoutes)
    .where(
      and(
        eq(schema.eventIngressRoutes.kind, "github"),
        eq(
          schema.eventIngressRoutes.externalKey,
          githubInstallationRouteKey(routeSecret, installationId),
        ),
      ),
    )
    .limit(100);
}

/** One normalized event, bounded to its columns. */
export type StoredEventInput = {
  externalId: string | null;
  streamKey: string;
  type: string;
  occurredAt: Date;
  subject: string | null;
  summary: string;
  url: string | null;
  actor: EventActor;
  data: Record<string, unknown>;
  dataTruncated: boolean;
  gapBefore: boolean;
  /**
   * The chain depth of the automation run that caused the event, or 0 when
   * none did (every event from another app). Migration 1105.
   */
  chainDepth?: number;
};

/** The parts of a stored trigger a matcher reads. */
export type EventTriggerMatchInput = {
  eventTypes: readonly string[];
  conditions: readonly EventCondition[];
  includeOwnEvents: boolean;
};

/** Decides whether an event fires a trigger; supplied by the caller (core matching). */
export type EventTriggerMatcher = (
  event: Pick<StoredEventInput, "type" | "subject" | "summary" | "url" | "actor" | "data">,
  trigger: EventTriggerMatchInput,
) => boolean;

export type RecordEventDeliveryInput = {
  accountId: string;
  workspaceId: string;
  sourceId: string;
  /** The MCP subscription stream the delivery arrived on; empty for other sources. */
  streamKey?: string;
  status: EventDeliveryStatus;
  reason: string | null;
  /**
   * The sender's delivery identity, or a digest of the body. It repeats only
   * within one stream: see `eventDeliveryDedupeKey`.
   */
  dedupeKey: string;
  /**
   * How long the dedupe key means "the same delivery". Set for a key that is
   * only a digest of the body (see BODY_HASH_DEDUPE_WINDOW_MS): a sender's
   * retry repeats the body soon after, while the same body much later is a
   * new event. Unset, a key is the same delivery for as long as it is kept.
   */
  dedupeWindowMs?: number;
  /** The verified raw body, kept for replay; null for rejected deliveries. */
  body: Uint8Array | null;
  bodyBytes: number;
  bodySha256: string;
  headers: Record<string, string>;
  events: StoredEventInput[];
  replayOfDeliveryId?: string | null;
  match: EventTriggerMatcher;
  /** How long the dispatcher waits for more events before starting a run. */
  settleMs?: number;
  /**
   * Who is behind this delivery: the caller of a test event or a replay, or
   * for a webhook, whoever holds its signing secret (see
   * `EventSourceRecord.secretBillingOrigin`). API marks the automations it
   * fires API use in this delivery's own transaction, before any of their
   * runs can start, so those runs never pay from plan credit.
   */
  billingOrigin?: BillingOrigin;
};

export type RecordEventDeliveryResult = {
  delivery: EventDelivery;
  /** The sender delivered this same delivery before; nothing new was stored. */
  duplicate: boolean;
  /** Events stored now; events the source already delivered are skipped. */
  eventIds: string[];
  /** Automations that queued at least one of the events. */
  matchedTaskIds: string[];
};

export const EVENT_DISPATCH_SETTLE_MS = 3_000;

/**
 * How stale a source's `last_delivery_at` may get. People see it as "last
 * event 3 minutes ago"; it is not used to decide anything. Rewriting it on
 * every delivery made the source's row a hot row: each delivery's
 * transaction held the row's lock until it committed, so deliveries to one
 * source ran one at a time and a burst queued up on it.
 */
export const EVENT_SOURCE_LAST_DELIVERY_REFRESH_MS = 60_000;

/**
 * How long a delivery identified only by its body's digest counts as a
 * retry of an earlier one with the same body. Senders retry within hours
 * (GitHub and Slack within minutes); an identical body a day later, such as
 * the same heartbeat or the same status posted again, is a new event.
 */
export const BODY_HASH_DEDUPE_WINDOW_MS = 24 * 60 * 60_000;

/**
 * How long a dispatcher has to start the runs it claimed before another
 * claim returns them again (see claimEventTriggerDispatch).
 */
export const EVENT_DISPATCH_VISIBILITY_MS = 60_000;

/**
 * The key a delivery is deduplicated on, per stream like the events it
 * carries (`inbound_events_external_uq`). A source without streams keeps
 * its sender's key. Each MCP subscription stream is its own sender: a
 * server may send one delivery id (often the event's id) to every
 * subscription an event matches, and each of those deliveries is new to its
 * own stream, not a repeat of another stream's.
 */
function eventDeliveryDedupeKey(streamKey: string, dedupeKey: string): string {
  return streamKey === "" ? dedupeKey : `stream:${streamKey}:${dedupeKey}`;
}

/** The events one delivery became: their ids, and their types each once, in order. */
type DeliveryEvents = { ids: string[]; types: string[] };

const NO_DELIVERY_EVENTS: DeliveryEvents = { ids: [], types: [] };

function deliveryEventsOf(events: ReadonlyArray<{ id: string; type: string }>): DeliveryEvents {
  return {
    ids: events.map((event) => event.id),
    types: [...new Set(events.map((event) => event.type))],
  };
}

function mapDelivery(row: DeliveryRow, events: DeliveryEvents): EventDelivery {
  return {
    id: row.id,
    sourceId: row.sourceId,
    receivedAt: row.receivedAt.toISOString(),
    status: row.status as EventDeliveryStatus,
    reason: row.reason,
    eventIds: events.ids,
    eventTypes: events.types,
    bodyBytes: row.bodyBytes,
    bodyRetained: row.body !== null,
    duplicateCount: row.duplicateCount,
    replayOfDeliveryId: row.replayOfDeliveryId,
  };
}

const storedConditions = z.array(EventCondition);

/**
 * Store one delivery and its events, and queue matching events in their
 * automations' inboxes, all in one transaction. A repeated delivery (same
 * dedupe key on the same stream) only counts the repeat. Events the source
 * already delivered (same external id on the same stream) are skipped.
 */
export async function recordEventDelivery(
  db: Database,
  input: RecordEventDeliveryInput,
): Promise<RecordEventDeliveryResult> {
  return await withWorkspaceRls(db, input.workspaceId, async (scoped) =>
    scoped.transaction((tx) => recordEventDeliveryInTransaction(tx, input)),
  );
}

/**
 * `recordEventDelivery` inside a caller's workspace-scoped transaction, so a
 * caller can commit its own state (an MCP subscription's cursor) atomically
 * with the delivery.
 */
export async function recordEventDeliveryInTransaction(
  tx: Database,
  input: RecordEventDeliveryInput,
): Promise<RecordEventDeliveryResult> {
  const settleMs = Math.max(0, Math.floor(input.settleMs ?? EVENT_DISPATCH_SETTLE_MS));
  const dedupeKey = eventDeliveryDedupeKey(input.streamKey ?? "", input.dedupeKey);
  if (input.dedupeWindowMs !== undefined && input.replayOfDeliveryId == null) {
    // An earlier delivery with this key outside the window is history, not
    // this delivery's first attempt: retire its key (kept unique by its id)
    // so this one is stored as new.
    await tx.execute(
      sql`update event_deliveries
        set dedupe_key = dedupe_key || ':expired:' || id::text
        where source_id = ${input.sourceId}::uuid and dedupe_key = ${dedupeKey}
          and replay_of_delivery_id is null
          and received_at < now() - make_interval(
            secs => ${Math.max(0, input.dedupeWindowMs) / 1000}::double precision)`,
    );
  }
  const [stored] = await rawRows<DeliveryRowRaw & { duplicate: boolean }>(
    tx,
    sql`insert into event_deliveries (
        account_id, workspace_id, source_id, stream_key, status, reason, dedupe_key, body,
        body_bytes, body_sha256, headers, replay_of_delivery_id
      ) values (
        ${input.accountId}, ${input.workspaceId}, ${input.sourceId}, ${input.streamKey ?? ""},
        ${input.status}, ${input.reason}, ${dedupeKey},
        ${input.body ? Buffer.from(input.body) : null}, ${input.bodyBytes}, ${input.bodySha256},
        ${JSON.stringify(input.headers)}::jsonb, ${input.replayOfDeliveryId ?? null}
      )
      on conflict (source_id, dedupe_key) where replay_of_delivery_id is null
      do update set duplicate_count = event_deliveries.duplicate_count + 1,
        last_duplicate_at = now()
      returning *, (xmax <> 0) as duplicate`,
  );
  if (!stored) throw new Error("event delivery was not stored");
  const deliveryRow = deliveryRowFromRaw(stored);
  if (stored.duplicate) {
    const events = await deliveryEvents(tx, input.workspaceId, [deliveryRow.id]);
    return {
      delivery: mapDelivery(deliveryRow, events.get(deliveryRow.id) ?? NO_DELIVERY_EVENTS),
      duplicate: true,
      eventIds: [],
      matchedTaskIds: [],
    };
  }
  const inserted: Array<{ id: string; event: StoredEventInput }> = [];
  for (const event of input.events) {
    const [row] = await tx
      .insert(schema.inboundEvents)
      .values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sourceId: input.sourceId,
        deliveryId: deliveryRow.id,
        externalId: event.externalId,
        streamKey: event.streamKey,
        type: event.type,
        occurredAt: event.occurredAt,
        subject: event.subject,
        summary: event.summary,
        url: event.url,
        actorKind: event.actor.kind,
        actorName: event.actor.name,
        data: event.data,
        dataTruncated: event.dataTruncated,
        gapBefore: event.gapBefore,
        chainDepth: Math.max(0, Math.min(32_767, Math.floor(event.chainDepth ?? 0))),
        // The write time, not the transaction's: events of one delivery
        // then list in the order the source sent them.
        receivedAt: sql`clock_timestamp()`,
      })
      .onConflictDoNothing()
      .returning({ id: schema.inboundEvents.id });
    if (row) inserted.push({ id: row.id, event });
  }
  const matched = await queueMatchingEvents(tx, input, deliveryRow.id, inserted);
  const [updated] = await tx
    .update(schema.eventDeliveries)
    .set({ eventCount: inserted.length })
    .where(eq(schema.eventDeliveries.id, deliveryRow.id))
    .returning();
  // Near the end, so the automations' settings rows stay locked against a
  // dispatcher's claim only from here to the commit.
  await moveEventDispatchDue(tx, input.workspaceId, matched, settleMs);
  // After the settings rows: a claim locks an automation's settings row and
  // then its task row (the occurrence's foreign key), so taking the task rows
  // first here could deadlock with it.
  if (input.billingOrigin === "api" && matched.length > 0) {
    // Rows lock in id order, so concurrent deliveries can't deadlock here.
    await tx.execute(
      sql`UPDATE scheduled_tasks SET billing_origin = 'api'
        WHERE workspace_id = ${input.workspaceId}::uuid AND id IN (
          SELECT id FROM scheduled_tasks
          WHERE account_id = ${input.accountId}::uuid AND workspace_id = ${input.workspaceId}::uuid
            AND id = ANY(${`{${matched.join(",")}}`}::uuid[])
            AND billing_origin IS DISTINCT FROM 'api'
          ORDER BY id FOR UPDATE)`,
    );
  }
  // Last: earlier releases update the settings rows before the source row, so
  // holding the source row while waiting for a settings row could deadlock
  // with one of their deliveries during a rolling deploy.
  await touchEventSourceLastDelivery(tx, input.workspaceId, input.sourceId);
  return {
    delivery: mapDelivery(
      updated ?? deliveryRow,
      deliveryEventsOf(inserted.map((entry) => ({ id: entry.id, type: entry.event.type }))),
    ),
    duplicate: false,
    eventIds: inserted.map((entry) => entry.id),
    matchedTaskIds: matched,
  };
}

/**
 * Refresh the source's last-delivery time when it is older than
 * EVENT_SOURCE_LAST_DELIVERY_REFRESH_MS. Only one delivery a minute writes the
 * row, and a delivery that finds it locked (by another delivery refreshing it,
 * or an edit of the source) skips it instead of waiting, so concurrent
 * deliveries to one source never queue behind each other here. It is the last
 * statement of the delivery, so the row stays locked only until the commit.
 */
async function touchEventSourceLastDelivery(
  tx: Database,
  workspaceId: string,
  sourceId: string,
): Promise<void> {
  await tx.execute(
    sql`update event_sources set last_delivery_at = now()
      where workspace_id = ${workspaceId}::uuid and id = (
        select id from event_sources
        where workspace_id = ${workspaceId}::uuid and id = ${sourceId}::uuid
          and (last_delivery_at is null or last_delivery_at < now() - make_interval(
            secs => ${EVENT_SOURCE_LAST_DELIVERY_REFRESH_MS / 1000}::double precision))
        for no key update skip locked)`,
  );
}

type DeliveryRowRaw = {
  id: string;
  account_id: string;
  workspace_id: string;
  source_id: string;
  stream_key: string;
  received_at: Date | string;
  status: string;
  reason: string | null;
  dedupe_key: string;
  body: Uint8Array | null;
  body_bytes: number;
  body_sha256: string;
  headers: Record<string, string>;
  event_count: number;
  duplicate_count: number;
  last_duplicate_at: Date | string | null;
  replay_of_delivery_id: string | null;
};

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function deliveryRowFromRaw(raw: DeliveryRowRaw): DeliveryRow {
  return {
    id: raw.id,
    accountId: raw.account_id,
    workspaceId: raw.workspace_id,
    sourceId: raw.source_id,
    streamKey: raw.stream_key,
    receivedAt: asDate(raw.received_at),
    status: raw.status,
    reason: raw.reason,
    dedupeKey: raw.dedupe_key,
    body: raw.body,
    bodyBytes: raw.body_bytes,
    bodySha256: raw.body_sha256,
    headers: raw.headers,
    eventCount: raw.event_count,
    duplicateCount: raw.duplicate_count,
    lastDuplicateAt: raw.last_duplicate_at === null ? null : asDate(raw.last_duplicate_at),
    replayOfDeliveryId: raw.replay_of_delivery_id,
  };
}

async function deliveryEvents(
  db: Database,
  workspaceId: string,
  deliveryIds: string[],
): Promise<Map<string, DeliveryEvents>> {
  const result = new Map<string, DeliveryEvents>();
  if (deliveryIds.length === 0) return result;
  const rows = await db
    .select({
      id: schema.inboundEvents.id,
      type: schema.inboundEvents.type,
      deliveryId: schema.inboundEvents.deliveryId,
    })
    .from(schema.inboundEvents)
    .where(
      and(
        eq(schema.inboundEvents.workspaceId, workspaceId),
        inArray(schema.inboundEvents.deliveryId, deliveryIds),
      ),
    )
    .orderBy(schema.inboundEvents.occurredAt, schema.inboundEvents.id);
  const byDelivery = new Map<string, Array<{ id: string; type: string }>>();
  for (const row of rows) {
    if (!row.deliveryId) continue;
    const group = byDelivery.get(row.deliveryId);
    if (group) group.push(row);
    else byDelivery.set(row.deliveryId, [row]);
  }
  for (const [deliveryId, events] of byDelivery) result.set(deliveryId, deliveryEventsOf(events));
  return result;
}

/**
 * Evaluate the source's active triggers on runnable automations and queue
 * each matching event once per automation. A trigger only sees a private
 * source when its automation belongs to the source's owner (or, for a
 * personal app sync, the source is an opted-in person's own Gmail or GitHub
 * like the owner's one its trigger names; see triggerHearsSource), and an
 * event only fires the triggers of the stream it arrived on (an MCP
 * subscription).
 *
 * One event starts at most one run per agent and owner: when several
 * automations of the same agent (`agentConfig.agentId`) and owner match an
 * event, only one queues it: one that isn't held back by the storm guard or
 * a blocker its owner was told about, then the oldest. An automation left
 * with none of the delivery's events records a skipped run (reason
 * `duplicate_agent_run`) in its run history, once per streak of them.
 * Automations of different agents or owners, and ones without an agent,
 * each run.
 */
async function queueMatchingEvents(
  tx: Database,
  input: RecordEventDeliveryInput,
  deliveryId: string,
  events: Array<{ id: string; event: StoredEventInput }>,
): Promise<string[]> {
  if (events.length === 0) return [];
  const triggers = await rawRows<{
    id: string;
    task_id: string;
    event_types: string[];
    conditions: unknown;
    include_own_events: boolean;
    stream_key: string;
    agent_id: string | null;
    task_created_at: Date | string;
    task_account_id: string;
    authority_revision: number;
    execution_digest: string | null;
    owner_subject_id: string | null;
    held: boolean;
    source_kind: string;
    agent_repositories: unknown;
  }>(
    tx,
    sql`select trigger.id, trigger.task_id, trigger.event_types, trigger.conditions,
        trigger.include_own_events, trigger.stream_key,
        nullif(task.agent_config ->> 'agentId', '') as agent_id,
        task.created_at as task_created_at, task.account_id as task_account_id,
        task.authority_revision, task.execution_digest, task.owner_subject_id,
        (settings.throttled_since is not null or exists (
          select 1 from scheduled_task_blocker_reviews review
          where review.workspace_id = task.workspace_id and review.task_id = task.id
            and review.state = 'notified')) as held,
        source.kind as source_kind, agent.repositories as agent_repositories
      from event_triggers trigger
      join scheduled_tasks task
        on task.id = trigger.task_id and task.workspace_id = trigger.workspace_id
      join scheduled_task_event_settings settings
        on settings.task_id = trigger.task_id and settings.workspace_id = trigger.workspace_id
      join event_sources source
        on source.id = trigger.source_id and source.workspace_id = trigger.workspace_id
      left join agents agent
        on agent.workspace_id = task.workspace_id
          and agent.id::text = task.agent_config ->> 'agentId'
      where trigger.workspace_id = ${input.workspaceId}
        and trigger.status = 'active' and task.status = 'active' and task.deleted_at is null
        and settings.completed_at is null
        and ${triggerHearsSource(sql`${input.sourceId}::uuid`)}
      order by trigger.task_id, trigger.position`,
  );
  const queued = new Map<string, Map<string, { triggerIds: string[]; occurredAt: Date }>>();
  for (const trigger of triggers) {
    const conditions = storedConditions.safeParse(trigger.conditions);
    if (!conditions.success) continue;
    const repositoryIds = agentTriggerRepositoryIds(
      trigger.source_kind,
      trigger.agent_repositories,
      conditions.data,
    );
    // Even one that names its own repositories doesn't start for the agent's that are off.
    const repositoriesOff = agentTriggerRepositoriesOff(
      trigger.source_kind,
      trigger.agent_repositories,
    );
    for (const { id, event } of events) {
      if (
        trigger.stream_key !== event.streamKey ||
        (repositoryIds !== null && !eventInRepositories(event.data, repositoryIds)) ||
        eventAboutRepositories(event.data, repositoriesOff) ||
        !input.match(event, {
          eventTypes: trigger.event_types,
          conditions: conditions.data,
          includeOwnEvents: trigger.include_own_events,
        })
      ) {
        continue;
      }
      const forTask = queued.get(trigger.task_id) ?? new Map();
      const entry = forTask.get(id) ?? { triggerIds: [], occurredAt: event.occurredAt };
      entry.triggerIds.push(trigger.id);
      forTask.set(id, entry);
      queued.set(trigger.task_id, forTask);
    }
  }
  if (queued.size === 0) return [];
  // At most one run per agent and owner for each event.
  const tasks = new Map(triggers.map((trigger) => [trigger.task_id, trigger]));
  const byAgent = new Map<string, (typeof triggers)[number][]>();
  for (const taskId of queued.keys()) {
    const task = tasks.get(taskId);
    if (!task?.agent_id) continue;
    const key = JSON.stringify([task.agent_id, task.owner_subject_id]);
    const group = byAgent.get(key);
    if (group) group.push(task);
    else byAgent.set(key, [task]);
  }
  for (const agentTasks of byAgent.values()) {
    if (agentTasks.length < 2) continue;
    const ranked = [...agentTasks].sort(
      (a, b) =>
        Number(a.held) - Number(b.held) ||
        asDate(a.task_created_at).getTime() - asDate(b.task_created_at).getTime() ||
        (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0),
    );
    const taken = new Set<string>();
    for (const task of ranked) {
      const forTask = queued.get(task.task_id)!;
      for (const eventId of [...forTask.keys()]) {
        if (taken.has(eventId)) forTask.delete(eventId);
        else taken.add(eventId);
      }
    }
    for (const duplicate of ranked) {
      if (queued.get(duplicate.task_id)!.size > 0) continue;
      queued.delete(duplicate.task_id);
      await recordSkippedEventRun(tx, {
        accountId: duplicate.task_account_id,
        workspaceId: input.workspaceId,
        taskId: duplicate.task_id,
        authorityRevision: Number(duplicate.authority_revision),
        executionDigest: duplicate.execution_digest,
        producerKey: eventDuplicateAgentRunProducerKey(deliveryId, duplicate.task_id),
        reason: EVENT_DUPLICATE_AGENT_RUN_REASON,
        oncePerStreak: true,
      });
    }
  }
  if (queued.size === 0) return [];
  const rows = [...queued].flatMap(([taskId, forTask]) =>
    [...forTask].map(([eventId, entry]) => ({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      taskId,
      eventId,
      triggerIds: entry.triggerIds,
      occurredAt: entry.occurredAt,
    })),
  );
  await tx.insert(schema.scheduledTaskEventInbox).values(rows).onConflictDoNothing();
  return [...queued.keys()];
}

/**
 * When an automation with newly queued events is next due, from its settings
 * row `settings`.
 *
 * Without a quiet period the run is due a few seconds after the first
 * pending event. With one, a group of events is ready once its quiet period
 * has passed; the claim works out which groups are ready, so the due time
 * only needs to be no later than the earliest a group can be. A due time
 * that is only a claim's start deadline (see claimEventTriggerDispatch)
 * never holds new events back.
 */
function eventDispatchDueAfterNewEvents(settleMs: number): SQL {
  const settle = sql`now() + make_interval(secs => ${settleMs / 1000}::double precision)`;
  return sql`case when settings.quiet_seconds is null
      then case when settings.dispatch_due_at = settings.dispatch_start_deadline_at
        then least(settings.dispatch_due_at, ${settle})
        else coalesce(settings.dispatch_due_at, ${settle}) end
      else least(settings.dispatch_due_at, now() + make_interval(secs => settings.quiet_seconds))
    end`;
}

/**
 * Make the automations that queued events due, writing each settings row only
 * when its due time moves. During a burst nearly every delivery finds the
 * automation already due, and rewriting the row anyway made every delivery
 * that matched it wait for the one before it to commit.
 *
 * The rows are locked FOR KEY SHARE, which concurrent deliveries share but a
 * dispatcher's claim (FOR UPDATE) does not: no claim can run between this
 * check and this delivery's commit, so a claim either finished before (and
 * the check sees the due time it left, cleared or not) or starts after and
 * sees this delivery's inbox rows. Other deliveries only bring a due time
 * earlier. Besides the claim, only a failed start's backoff
 * (recordEventOccurrenceStartFailure) postpones it, and its lock doesn't wait
 * for this one; the outcome is the same as when every delivery wrote the row,
 * because that write kept a later due time it found (`coalesce`) as well.
 * One statement, as the unconditional update was: `moves` is
 * judged on the row version the lock returns (the newest committed one), and
 * the update rereads the row it locks, so neither works from the statement's
 * older snapshot.
 */
async function moveEventDispatchDue(
  tx: Database,
  workspaceId: string,
  taskIds: string[],
  settleMs: number,
): Promise<void> {
  if (taskIds.length === 0) return;
  const dueAt = eventDispatchDueAfterNewEvents(settleMs);
  const ids = sql`${`{${[...taskIds].sort().join(",")}}`}::uuid[]`;
  // `locked` is read in full by the final select, so every row is locked
  // even when none moves; the moving rows are then locked for the update in
  // task order, so concurrent deliveries can't deadlock here.
  await tx.execute(
    sql`with locked as materialized (
        select settings.task_id, (${dueAt}) is distinct from settings.dispatch_due_at as moves
        from scheduled_task_event_settings settings
        where settings.workspace_id = ${workspaceId}::uuid and settings.task_id = any(${ids})
        order by settings.task_id
        for key share
      ), moved as (
        update scheduled_task_event_settings settings
        set dispatch_due_at = ${dueAt}, updated_at = now()
        where settings.workspace_id = ${workspaceId}::uuid and settings.task_id in (
          select target.task_id from scheduled_task_event_settings target
          where target.workspace_id = ${workspaceId}::uuid
            and target.task_id in (select locked.task_id from locked where locked.moves)
          order by target.task_id
          for no key update)
        returning settings.task_id
      )
      select (select count(*) from locked)::int as locked, (select count(*) from moved)::int as moved`,
  );
}

/** A stored delivery with what a replay needs. */
export type EventDeliveryForReplay = {
  delivery: EventDelivery;
  body: Uint8Array | null;
  headers: Record<string, string>;
  /** The MCP subscription stream it arrived on; empty for other sources. */
  streamKey: string;
};

export async function getEventDeliveryForReplay(
  db: Database,
  workspaceId: string,
  sourceId: string,
  deliveryId: string,
): Promise<EventDeliveryForReplay | null> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const [row] = await scoped
      .select()
      .from(schema.eventDeliveries)
      .where(
        and(
          eq(schema.eventDeliveries.workspaceId, workspaceId),
          eq(schema.eventDeliveries.sourceId, sourceId),
          eq(schema.eventDeliveries.id, deliveryId),
        ),
      )
      .limit(1);
    if (!row) return null;
    const events = await deliveryEvents(scoped, workspaceId, [row.id]);
    return {
      delivery: mapDelivery(row, events.get(row.id) ?? NO_DELIVERY_EVENTS),
      body: row.body,
      headers: row.headers,
      streamKey: row.streamKey,
    };
  });
}

type Cursor = { at: Date; id: string };

export function encodeEventCursor(at: Date, id: string): string {
  return Buffer.from(`${at.toISOString()}|${id}`, "utf8").toString("base64url");
}

export function decodeEventCursor(cursor: string | null | undefined): Cursor | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
  const date = at ? new Date(at) : null;
  if (
    !date ||
    !Number.isFinite(date.getTime()) ||
    !id ||
    !z.string().uuid().safeParse(id).success
  ) {
    return null;
  }
  return { at: date, id };
}

export async function listEventDeliveries(
  db: Database,
  workspaceId: string,
  sourceId: string,
  options: { limit: number; cursor?: string | null },
): Promise<{ deliveries: EventDelivery[]; nextCursor: string | null }> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
  const cursor = decodeEventCursor(options.cursor);
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select()
      .from(schema.eventDeliveries)
      .where(
        and(
          eq(schema.eventDeliveries.workspaceId, workspaceId),
          eq(schema.eventDeliveries.sourceId, sourceId),
          ...(cursor
            ? [
                or(
                  lt(schema.eventDeliveries.receivedAt, cursor.at),
                  and(
                    eq(schema.eventDeliveries.receivedAt, cursor.at),
                    lt(schema.eventDeliveries.id, cursor.id),
                  ),
                ),
              ]
            : []),
        ),
      )
      .orderBy(desc(schema.eventDeliveries.receivedAt), desc(schema.eventDeliveries.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const events = await deliveryEvents(
      scoped,
      workspaceId,
      page.map((row) => row.id),
    );
    const last = page.at(-1);
    return {
      deliveries: page.map((row) => mapDelivery(row, events.get(row.id) ?? NO_DELIVERY_EVENTS)),
      nextCursor: rows.length > limit && last ? encodeEventCursor(last.receivedAt, last.id) : null,
    };
  });
}

function mapEvent(row: EventRow, sourceKind: EventSourceKind): InboundEvent {
  return {
    id: row.id,
    sourceId: row.sourceId,
    sourceKind,
    type: row.type,
    occurredAt: row.occurredAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    subject: row.subject,
    summary: row.summary,
    url: row.url,
    actor: { kind: row.actorKind as EventActor["kind"], name: row.actorName },
    data: row.data,
    dataTruncated: row.dataTruncated,
    gapBefore: row.gapBefore,
  };
}

/** Recent events of the given sources, newest first. */
export async function listInboundEvents(
  db: Database,
  workspaceId: string,
  options: { sourceIds: string[]; limit: number; cursor?: string | null },
): Promise<{ events: InboundEvent[]; nextCursor: string | null }> {
  if (options.sourceIds.length === 0) return { events: [], nextCursor: null };
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
  const cursor = decodeEventCursor(options.cursor);
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select({ event: schema.inboundEvents, sourceKind: schema.eventSources.kind })
      .from(schema.inboundEvents)
      .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.inboundEvents.sourceId))
      .where(
        and(
          eq(schema.inboundEvents.workspaceId, workspaceId),
          inArray(schema.inboundEvents.sourceId, options.sourceIds),
          ...(cursor
            ? [
                or(
                  lt(schema.inboundEvents.receivedAt, cursor.at),
                  and(
                    eq(schema.inboundEvents.receivedAt, cursor.at),
                    lt(schema.inboundEvents.id, cursor.id),
                  ),
                ),
              ]
            : []),
        ),
      )
      .orderBy(desc(schema.inboundEvents.receivedAt), desc(schema.inboundEvents.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      events: page.map((row) => mapEvent(row.event, row.sourceKind as EventSourceKind)),
      nextCursor:
        rows.length > limit && last
          ? encodeEventCursor(last.event.receivedAt, last.event.id)
          : null,
    };
  });
}

/** The event types a source delivered recently, most frequent first. */
export async function listRecentEventTypes(
  db: Database,
  workspaceId: string,
  sourceId: string,
  limit = 100,
): Promise<Array<{ type: string; count: number; lastReceivedAt: Date }>> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await rawRows<{
      type: string;
      count: number | string;
      last_received_at: Date | string;
    }>(
      scoped,
      sql`select type, count(*) as count, max(received_at) as last_received_at
        from inbound_events
        where workspace_id = ${workspaceId} and source_id = ${sourceId}
        group by type
        order by count(*) desc, type
        limit ${Math.max(1, Math.min(500, Math.floor(limit)))}`,
    );
    return rows.map((row) => ({
      type: row.type,
      count: Number(row.count),
      lastReceivedAt: asDate(row.last_received_at),
    }));
  });
}

/** Events by id, in the order asked; ids that expired or never existed are absent. */
export async function getInboundEvents(
  db: Database,
  workspaceId: string,
  eventIds: string[],
): Promise<InboundEvent[]> {
  if (eventIds.length === 0) return [];
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const rows = await scoped
      .select({ event: schema.inboundEvents, sourceKind: schema.eventSources.kind })
      .from(schema.inboundEvents)
      .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.inboundEvents.sourceId))
      .where(
        and(
          eq(schema.inboundEvents.workspaceId, workspaceId),
          inArray(schema.inboundEvents.id, eventIds),
        ),
      );
    const byId = new Map(
      rows.map((row) => [row.event.id, mapEvent(row.event, row.sourceKind as EventSourceKind)]),
    );
    return eventIds.flatMap((id) => {
      const event = byId.get(id);
      return event ? [event] : [];
    });
  });
}

function mapTrigger(row: TriggerRow, sourceKind: EventSourceKind): EventTrigger {
  const conditions = storedConditions.safeParse(row.conditions);
  return {
    id: row.id,
    sourceId: row.sourceId,
    sourceKind,
    eventTypes: row.eventTypes,
    conditions: conditions.success ? conditions.data : [],
    includeOwnEvents: row.includeOwnEvents,
    arguments: row.arguments ?? null,
    status: row.status as EventTrigger["status"],
    ...statusReasonFields(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The event triggers and event run policy of automations that have them. */
export async function getScheduledTaskEvents(
  db: Database,
  workspaceId: string,
  taskIds: string[],
): Promise<Map<string, ScheduledTaskEvents>> {
  const result = new Map<string, ScheduledTaskEvents>();
  if (taskIds.length === 0) return result;
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const settings = await scoped
      .select()
      .from(schema.scheduledTaskEventSettings)
      .where(
        and(
          eq(schema.scheduledTaskEventSettings.workspaceId, workspaceId),
          inArray(schema.scheduledTaskEventSettings.taskId, taskIds),
        ),
      );
    if (settings.length === 0) return result;
    const triggers = await scoped
      .select({ trigger: schema.eventTriggers, sourceKind: schema.eventSources.kind })
      .from(schema.eventTriggers)
      .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.eventTriggers.sourceId))
      .where(
        and(
          eq(schema.eventTriggers.workspaceId, workspaceId),
          inArray(
            schema.eventTriggers.taskId,
            settings.map((row) => row.taskId),
          ),
        ),
      )
      .orderBy(schema.eventTriggers.taskId, schema.eventTriggers.position);
    for (const row of settings) {
      result.set(row.taskId, {
        triggers: triggers
          .filter((entry) => entry.trigger.taskId === row.taskId)
          .map((entry) => mapTrigger(entry.trigger, entry.sourceKind as EventSourceKind)),
        maxRunsPerHour: row.maxRunsPerHour,
        once: row.once,
        runPerSubject: row.runPerSubject,
        quietSeconds: row.quietSeconds,
        completedAt: row.completedAt?.toISOString() ?? null,
        throttledSince: row.throttledSince?.toISOString() ?? null,
      });
    }
    return result;
  });
}

/**
 * Replace an automation's event triggers and set its event run policy. A
 * trigger keeps its id while its position stays, so runs keep pointing at it.
 * No triggers removes the policy too; the automation is a plain schedule
 * again. `once` re-arms whenever it is set. MCP triggers carry the stream key
 * of their subscription, which is created here when missing.
 */
export async function setScheduledTaskEvents(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    taskId: string;
    triggers: Array<ParsedEventTriggerInput & { streamKey?: string }>;
    maxRunsPerHour?: number | undefined;
    once?: boolean | undefined;
    runPerSubject?: boolean | undefined;
    /** Null goes back to the default settle delay; undefined keeps what is stored. */
    quietSeconds?: number | null | undefined;
  },
): Promise<ScheduledTaskEvents | null> {
  await withWorkspaceRls(db, input.workspaceId, async (scoped) =>
    scoped.transaction(async (tx) => {
      await tx.execute(
        sql`select id from scheduled_tasks where workspace_id = ${input.workspaceId} and id = ${input.taskId} for update`,
      );
      const previous = await tx
        .select({
          sourceId: schema.eventTriggers.sourceId,
          streamKey: schema.eventTriggers.streamKey,
        })
        .from(schema.eventTriggers)
        .where(
          and(
            eq(schema.eventTriggers.workspaceId, input.workspaceId),
            eq(schema.eventTriggers.taskId, input.taskId),
          ),
        );
      if (input.triggers.length === 0) {
        await tx
          .delete(schema.eventTriggers)
          .where(
            and(
              eq(schema.eventTriggers.workspaceId, input.workspaceId),
              eq(schema.eventTriggers.taskId, input.taskId),
            ),
          );
        await tx
          .delete(schema.scheduledTaskEventSettings)
          .where(
            and(
              eq(schema.scheduledTaskEventSettings.workspaceId, input.workspaceId),
              eq(schema.scheduledTaskEventSettings.taskId, input.taskId),
            ),
          );
        await tx.execute(
          sql`update scheduled_task_event_inbox set status = 'skipped'
            where workspace_id = ${input.workspaceId} and task_id = ${input.taskId} and status = 'pending'`,
        );
        await syncEventSubscriptions(tx, input.workspaceId, input.taskId, previous);
        return;
      }
      await tx
        .insert(schema.scheduledTaskEventSettings)
        .values({
          taskId: input.taskId,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          maxRunsPerHour: input.maxRunsPerHour ?? DEFAULT_EVENT_RUNS_PER_HOUR,
          once: input.once ?? false,
          runPerSubject: input.runPerSubject ?? false,
          quietSeconds: input.quietSeconds ?? null,
        })
        .onConflictDoUpdate({
          target: schema.scheduledTaskEventSettings.taskId,
          set: {
            ...(input.maxRunsPerHour !== undefined ? { maxRunsPerHour: input.maxRunsPerHour } : {}),
            ...(input.runPerSubject !== undefined ? { runPerSubject: input.runPerSubject } : {}),
            ...(input.quietSeconds !== undefined ? { quietSeconds: input.quietSeconds } : {}),
            ...(input.once !== undefined
              ? input.once
                ? { once: true, completedAt: null, armedAt: sql`now()` }
                : { once: false, completedAt: null }
              : {}),
            updatedAt: sql`now()`,
          },
        });
      const existing = await tx
        .select()
        .from(schema.eventTriggers)
        .where(
          and(
            eq(schema.eventTriggers.workspaceId, input.workspaceId),
            eq(schema.eventTriggers.taskId, input.taskId),
          ),
        );
      const byPosition = new Map(existing.map((row) => [row.position, row]));
      for (const [position, trigger] of input.triggers.entries()) {
        const values = {
          sourceId: trigger.sourceId,
          eventTypes: trigger.eventTypes,
          conditions: trigger.conditions,
          includeOwnEvents: trigger.includeOwnEvents,
          arguments: trigger.arguments ?? null,
          streamKey: trigger.streamKey ?? "",
          status: "active",
          statusReason: null,
          statusReasonCode: null,
          statusReasonDetail: null,
        };
        const current = byPosition.get(position);
        if (current) {
          await tx
            .update(schema.eventTriggers)
            .set({ ...values, updatedAt: sql`now()` })
            .where(eq(schema.eventTriggers.id, current.id));
        } else {
          await tx.insert(schema.eventTriggers).values({
            ...values,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            taskId: input.taskId,
            position,
          });
        }
      }
      const stale = existing.filter((row) => row.position >= input.triggers.length);
      if (stale.length > 0) {
        await tx.delete(schema.eventTriggers).where(
          inArray(
            schema.eventTriggers.id,
            stale.map((row) => row.id),
          ),
        );
      }
      await syncEventSubscriptions(tx, input.workspaceId, input.taskId, previous);
    }),
  );
  return (
    (await getScheduledTaskEvents(db, input.workspaceId, [input.taskId])).get(input.taskId) ?? null
  );
}

/**
 * Create the MCP subscriptions an automation's triggers want and wake every
 * subscription and source feed it uses or used, so the pumps start, keep or
 * end each one now instead of at its next poll or refresh. The pumps decide
 * from the committed triggers and automation whether a subscription or feed
 * is still wanted, so this may run before a status change in the same
 * transaction.
 */
export async function syncEventSubscriptions(
  tx: Database,
  workspaceId: string,
  taskId: string,
  previous: ReadonlyArray<{ sourceId: string; streamKey: string }> = [],
): Promise<void> {
  await tx.execute(
    sql`insert into mcp_event_subscriptions (
        account_id, workspace_id, source_id, stream_key, event_name, arguments
      )
      select distinct on (trigger.source_id, trigger.stream_key)
        trigger.account_id, trigger.workspace_id, trigger.source_id, trigger.stream_key,
        trigger.event_types[1], coalesce(trigger.arguments, '{}'::jsonb)
      from event_triggers trigger
      join scheduled_tasks task
        on task.id = trigger.task_id and task.workspace_id = trigger.workspace_id
      join event_sources source
        on source.id = trigger.source_id and source.workspace_id = trigger.workspace_id
      where trigger.workspace_id = ${workspaceId} and trigger.task_id = ${taskId}
        and trigger.stream_key <> '' and trigger.status <> 'disabled'
        and source.kind = 'mcp' and task.deleted_at is null
      order by trigger.source_id, trigger.stream_key
      on conflict (source_id, stream_key) do nothing`,
  );
  const earlier = previous.filter((entry) => entry.streamKey !== "");
  await tx.execute(
    sql`update mcp_event_subscriptions subscription
      set next_action_at = now(), updated_at = now()
      where subscription.workspace_id = ${workspaceId} and subscription.next_action_at > now()
        and (
          (subscription.source_id, subscription.stream_key) in (
            select trigger.source_id, trigger.stream_key from event_triggers trigger
            where trigger.workspace_id = ${workspaceId} and trigger.task_id = ${taskId}
              and trigger.stream_key <> '')
          ${
            earlier.length > 0
              ? sql`or (subscription.source_id, subscription.stream_key) in (${sql.join(
                  earlier.map((entry) => sql`(${entry.sourceId}::uuid, ${entry.streamKey})`),
                  sql`, `,
                )})`
              : sql``
          }
        )`,
  );
  await tx.execute(
    sql`update event_source_feeds feed
      set next_action_at = now(), updated_at = now()
      where feed.workspace_id = ${workspaceId} and feed.next_action_at > now()
        and (
          feed.source_id in (
            select trigger.source_id from event_triggers trigger
            where trigger.workspace_id = ${workspaceId} and trigger.task_id = ${taskId})
          ${
            previous.length > 0
              ? sql`or feed.source_id in (${sql.join(
                  previous.map((entry) => sql`${entry.sourceId}::uuid`),
                  sql`, `,
                )})`
              : sql``
          }
        )`,
  );
}

/** A resumed automation starts over: `once` can fire again and the guard forgets the past episode. */
export async function rearmScheduledTaskEvents(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, async (scoped) => {
    await scoped.execute(
      sql`update scheduled_task_event_settings
        set armed_at = now(), completed_at = null, throttle_notified = false, updated_at = now()
        where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
    await syncEventSubscriptions(scoped, workspaceId, taskId);
  });
}

/**
 * Have the pumps look at an automation's MCP streams and source feeds now,
 * after it was paused, resumed or deleted, so a stream nothing wants is ended
 * at once and a feed starts reading as soon as an automation listens again.
 */
export async function wakeScheduledTaskEventSubscriptions(
  db: Database,
  workspaceId: string,
  taskId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scoped) =>
    syncEventSubscriptions(scoped, workspaceId, taskId),
  );
}

/** An automation whose trigger changed state because its source or stream did. */
export type EventTriggerNotice = {
  taskId: string;
  taskName: string;
  /** The chat the owner opens from the notice; null when the automation never ran. */
  sessionId: string | null;
};

/**
 * Block (or unblock) every trigger listening on one stream of a source (the
 * empty stream key is every trigger of a source without streams), with a
 * plain-language reason. Returns the automations whose triggers changed state
 * now, so the owner is told once per episode.
 */
export async function setEventStreamTriggerStatus(
  db: Database,
  workspaceId: string,
  stream: { sourceId: string; streamKey: string },
  status: "active" | "blocked",
  reason: EventStatusReason | null,
): Promise<EventTriggerNotice[]> {
  const stored = storedStatusReason(status, reason);
  return await withWorkspaceRls(db, workspaceId, async (scoped) => {
    const changed = await rawRows<{ task_id: string; was: string }>(
      scoped,
      sql`with previous as (
          select id, status from event_triggers
          where workspace_id = ${workspaceId} and source_id = ${stream.sourceId}
            and stream_key = ${stream.streamKey} and status <> 'disabled'
          for update
        )
        update event_triggers trigger
        set status = ${status}, status_reason = ${stored.statusReason},
          status_reason_code = ${stored.statusReasonCode},
          status_reason_detail = ${stored.statusReasonDetail}, updated_at = now()
        from previous
        where trigger.id = previous.id
          and (trigger.status <> ${status}
            or trigger.status_reason is distinct from ${stored.statusReason}
            or trigger.status_reason_code is distinct from ${stored.statusReasonCode}
            or trigger.status_reason_detail is distinct from ${stored.statusReasonDetail})
        returning trigger.task_id, previous.status as was`,
    );
    const transitioned = [
      ...new Set(changed.filter((row) => row.was !== status).map((row) => row.task_id)),
    ];
    if (transitioned.length === 0) return [];
    const tasks = await rawRows<{ id: string; name: string; session_id: string | null }>(
      scoped,
      sql`select task.id, task.name,
          coalesce(task.reusable_session_id, (
            select run.session_id from scheduled_task_runs run
            where run.workspace_id = task.workspace_id and run.task_id = task.id
              and run.session_id is not null
            order by run.created_at desc limit 1)) as session_id
        from scheduled_tasks task
        where task.workspace_id = ${workspaceId} and task.deleted_at is null
          and task.id in (${sql.join(
            transitioned.map((taskId) => sql`${taskId}::uuid`),
            sql`, `,
          )})
        order by task.id`,
    );
    return tasks.map((task) => ({
      taskId: task.id,
      taskName: task.name,
      sessionId: task.session_id,
    }));
  });
}

/** Identity-only inventory of automations whose inbox is due; every read after it is workspace-scoped. */
export async function listDueEventTriggerTasks(
  db: Database,
  limit = 32,
): Promise<Array<{ taskId: string; workspaceId: string }>> {
  const rows = await rawRows<{ task_id: string; workspace_id: string }>(
    db,
    sql`select * from opengeni_private.list_due_event_trigger_tasks_v1(${limit})`,
  );
  return rows.map((row) => ({ taskId: row.task_id, workspaceId: row.workspace_id }));
}

/** How the triggers of running automations on one source fare. */
export type EventSourceTriggerHealth = {
  /** Triggers of active automations that still listen (a run-once one that ran doesn't) and aren't turned off. */
  live: number;
  /** Of those, the blocked ones, newest first. */
  blocked: Array<{ statusReason: string | null; code: string | null; detail: string | null }>;
};

/** Per source, its live triggers and why the blocked ones are blocked. */
export async function listEventSourceTriggerHealth(
  db: Database,
  workspaceId: string,
  sourceIds: readonly string[],
): Promise<Map<string, EventSourceTriggerHealth>> {
  const health = new Map<string, EventSourceTriggerHealth>();
  if (sourceIds.length === 0) return health;
  const rows = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{
      source_id: string;
      status: string;
      status_reason: string | null;
      status_reason_code: string | null;
      status_reason_detail: string | null;
    }>(
      scoped,
      sql`select trigger.source_id, trigger.status, trigger.status_reason,
          trigger.status_reason_code, trigger.status_reason_detail
        from event_triggers trigger
        join scheduled_tasks task
          on task.id = trigger.task_id and task.workspace_id = trigger.workspace_id
        join scheduled_task_event_settings settings
          on settings.task_id = trigger.task_id and settings.workspace_id = trigger.workspace_id
        where trigger.workspace_id = ${workspaceId} and trigger.status <> 'disabled'
          and task.status = 'active' and task.deleted_at is null
          -- A run-once automation that has run no longer listens.
          and settings.completed_at is null
          and trigger.source_id in (${sql.join(
            sourceIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})
        order by trigger.updated_at desc, trigger.id`,
    ),
  );
  for (const row of rows) {
    const entry = health.get(row.source_id) ?? { live: 0, blocked: [] };
    entry.live += 1;
    if (row.status === "blocked") {
      entry.blocked.push({
        statusReason: row.status_reason,
        code: row.status_reason_code,
        detail: row.status_reason_detail,
      });
    }
    health.set(row.source_id, entry);
  }
  return health;
}

/** At most this many events are carried into one run; the rest are counted. */
export const EVENT_OCCURRENCE_CARRIED_EVENTS_MAX = 50;
const EVENT_OCCURRENCE_SUMMARIES_MAX_BYTES = 60 * 1024;

export type EventOccurrenceToStart = {
  id: string;
  accountId: string;
  workspaceId: string;
  taskId: string;
  startAttempts: number;
};

export type EventThrottleNotice = {
  taskId: string;
  taskName: string;
  /** The chat the owner opens from the notice. */
  sessionId: string;
  maxRunsPerHour: number;
  resumesAt: Date;
};

export type EventTriggerDispatch = {
  /** Occurrences whose run should be started now (new, or earlier starts that failed). */
  start: EventOccurrenceToStart[];
  /** The storm guard engaged for this automation; tell its owner once. */
  throttleNotice: EventThrottleNotice | null;
  /** The chain limit left events out; tell the owner once each time it engages. */
  chainLimitNotice: EventChainLimitNotice | null;
  /**
   * Events only the owner may see were left out because the run's chat is
   * shared; tell the owner once per streak, so they aren't lost unnoticed.
   */
  ownerOnlyNotice: EventOwnerOnlyNotice | null;
};

/** Default deepest chain of automations waking each other; see the design doc. */
export const EVENT_AUTOMATION_MAX_CHAIN_DEPTH = 3;

/** Events left out of a run because it would have been deeper than the chain limit. */
export type EventChainLimitNotice = {
  taskId: string;
  taskName: string;
  /** The chat the owner opens from the notice. */
  sessionId: string;
  maxChainDepth: number;
  limitedEvents: number;
};

/** Owner-only events left out of an automation whose chat is shared with the workspace. */
export type EventOwnerOnlyNotice = {
  taskId: string;
  taskName: string;
  /** The chat the owner opens from the notice. */
  sessionId: string;
  withheldEvents: number;
};

/** The producer key of the skipped run that records one engagement of the chain limit. */
export function eventChainLimitProducerKey(firstInboxId: string): string {
  return `scheduled-task-event-chain-limit:${firstInboxId}`;
}

/** Why an automation's run was skipped: another automation of its agent took the same delivery. */
export const EVENT_DUPLICATE_AGENT_RUN_REASON = "duplicate_agent_run";

/**
 * Why events were left out of an automation's runs: they are only its
 * owner's (a private meeting or chat) and its chat is shared with the
 * workspace.
 */
export const EVENT_OWNER_ONLY_REASON = "owner_only_event";

/** The producer key of the skipped run that records owner-only events left out of a shared chat. */
export function eventOwnerOnlyProducerKey(firstInboxId: string): string {
  return `scheduled-task-event-owner-only:${firstInboxId}`;
}

/** The producer key of the skipped run that records one delivery left to another automation of the agent. */
export function eventDuplicateAgentRunProducerKey(deliveryId: string, taskId: string): string {
  return `scheduled-task-event-duplicate:${deliveryId}:${taskId}`;
}

type DispatchFacts = {
  account_id: string;
  task_status: string;
  task_deleted: boolean;
  task_name: string;
  authority_revision: number;
  execution_digest: string | null;
  chain_limit_engaged: boolean;
  session_id: string | null;
  max_runs_per_hour: number;
  once: boolean;
  completed_at: Date | string | null;
  armed_at: Date | string;
  throttled_since: Date | string | null;
  throttle_notified: boolean;
  consumed_since_armed: boolean;
  recent_occurrences: number;
  oldest_recent_occurrence_at: Date | string | null;
  task_owner: string | null;
  sync_owner: string | null;
  /** The stored value: `user_private` (Only me) or `workspace_shared`. */
  task_visibility: string;
  task_run_mode: string;
  /** The visibility of the chat the automation continues, when it has one. */
  kept_chat_visibility: string | null;
  run_per_subject: boolean;
  quiet_seconds: number | null;
  /** The transaction's database time, which every readiness check uses. */
  now: Date | string;
};

/** A pending inbox event with what a run needs to carry it. */
type PendingInboxEvent = {
  inbox: typeof schema.scheduledTaskEventInbox.$inferSelect;
  event: {
    id: string;
    sourceId: string;
    type: string;
    occurredAt: Date;
    subject: string | null;
    summary: string;
    url: string | null;
    actorKind: string;
    actorName: string | null;
    gapBefore: boolean;
    chainDepth: number;
    visibility: string | null;
  };
  sourceKind: string;
  sourceVisibility: string;
  sourceOwner: string | null;
};

/** Events that become one run, and when they may start it. */
type EventRunGroup = {
  /** The subject the run is about; null when runs are not per subject or the events have none. */
  subject: string | null;
  entries: PendingInboxEvent[];
  readyAtMs: number;
};

/** How often a subject whose previous run's chat still works is checked again. */
export const EVENT_SUBJECT_BUSY_RECHECK_MS = 30_000;
/**
 * A subject waits for its previous run's chat at most this long after that
 * run was created, so a chat that never settles does not hold it forever.
 */
export const EVENT_SUBJECT_BUSY_HOLD_MS = 2 * 3_600_000;

/**
 * Split pending events into the runs they start. Without `runPerSubject` all
 * of them make one run; with it, events about the same subject do, ordered by
 * the first event's arrival. Without a quiet period a group is ready at once
 * (the settle delay already passed); with one, once no event about it arrived
 * for that long, or at the latest `EVENT_QUIET_MAX_WAIT_FACTOR` times that
 * after its first event.
 */
export function eventRunGroups(
  pending: readonly PendingInboxEvent[],
  policy: { runPerSubject: boolean; quietSeconds: number | null },
): EventRunGroup[] {
  const bySubject = new Map<string, PendingInboxEvent[]>();
  for (const entry of pending) {
    const key = policy.runPerSubject ? (entry.event.subject ?? "") : "";
    const entries = bySubject.get(key);
    if (entries) entries.push(entry);
    else bySubject.set(key, [entry]);
  }
  const groups = [...bySubject].map(([key, entries]) => {
    const arrivals = entries.map((entry) => entry.inbox.createdAt.getTime());
    const first = Math.min(...arrivals);
    const last = Math.max(...arrivals);
    const quietMs = policy.quietSeconds === null ? null : policy.quietSeconds * 1000;
    return {
      subject: policy.runPerSubject && key !== "" ? key : null,
      entries,
      firstMs: first,
      readyAtMs:
        quietMs === null
          ? first
          : Math.min(last + quietMs, first + quietMs * EVENT_QUIET_MAX_WAIT_FACTOR),
    };
  });
  return groups
    .sort((a, b) => a.firstMs - b.firstMs)
    .map(({ subject, entries, readyAtMs }) => ({
      subject,
      entries,
      readyAtMs,
    }));
}

/**
 * The subjects among `subjects` whose previous run of this automation has
 * not settled: its run is still being started, or its chat is still working.
 * A chat the dispatcher's workspace scope can't read (an Only me chat) counts
 * as settled, so its subject runs as it would without the policy. The
 * subject comes from the carried events themselves, not the run history's
 * summary, which leaves it out for another person's private source.
 * Only for a new chat per run: a kept chat works on every subject, and the
 * automation's overlap policy already decides what happens while it works.
 */
async function busyEventSubjects(
  tx: Database,
  input: { workspaceId: string; taskId: string; subjects: readonly string[] },
): Promise<Set<string>> {
  if (input.subjects.length === 0) return new Set();
  const rows = await rawRows<{ subject: string }>(
    tx,
    sql`select distinct event.subject as subject
      from scheduled_task_event_occurrences occurrence
      cross join lateral unnest(occurrence.event_ids) carried(event_id)
      join inbound_events event on event.id = carried.event_id
      left join scheduled_task_runs run
        on run.workspace_id = occurrence.workspace_id
        and run.producer_key = 'scheduled-task-event:' || occurrence.id::text
      left join sessions chat
        on chat.workspace_id = run.workspace_id and chat.id = run.session_id
      where occurrence.workspace_id = ${input.workspaceId}
        and occurrence.task_id = ${input.taskId}
        and occurrence.created_at > now() - make_interval(secs => ${EVENT_SUBJECT_BUSY_HOLD_MS / 1000})
        and event.subject in (${sql.join(
          input.subjects.map((subject) => sql`${subject}`),
          sql`, `,
        )})
        and (occurrence.status = 'pending' or run.status = 'queued'
          or chat.status in ('queued', 'running', 'recovering', 'waiting_capacity'))`,
  );
  return new Set(rows.map((row) => row.subject));
}

/**
 * One occurrence for a group of pending events, in the claim's transaction:
 * the run history keeps a bounded summary of each event it carries, and every
 * event of the group is marked batched into it.
 */
async function createEventOccurrence(
  tx: Database,
  context: { workspaceId: string; taskId: string; facts: DispatchFacts },
  group: EventRunGroup,
): Promise<EventOccurrenceToStart> {
  const { workspaceId, taskId, facts } = context;
  const pending = group.entries;
  const summaries: InboundEventSummary[] = [];
  const carried: string[] = [];
  let summaryBytes = 2;
  for (const entry of pending) {
    if (carried.length >= EVENT_OCCURRENCE_CARRIED_EVENTS_MAX) break;
    // Another person's private source (a personal sync's subscriber):
    // the run history, which the automation's readers see, keeps only
    // which event it was, never its content.
    const othersPrivate =
      entry.sourceVisibility === "private" &&
      entry.sourceOwner !== null &&
      entry.sourceOwner !== facts.task_owner &&
      entry.sourceOwner !== facts.sync_owner;
    const ownerOnly = workspaceEventOwnerOnly(entry.sourceKind, entry.event.visibility);
    const summary = InboundEventSummary.parse({
      id: entry.event.id,
      sourceId: entry.event.sourceId,
      sourceKind: entry.sourceKind,
      type: entry.event.type,
      occurredAt: entry.event.occurredAt.toISOString(),
      ...(othersPrivate
        ? REDACTED_EVENT_SUMMARY
        : {
            subject: entry.event.subject,
            summary: entry.event.summary,
            url: entry.event.url,
            actor: { kind: entry.event.actorKind, name: entry.event.actorName },
          }),
      // Stated for every This workspace event, so history from before
      // the field existed is told apart (and kept from other readers).
      ...(entry.sourceKind === "workspace" ? { ownerOnly } : {}),
    });
    const size = byteLength(summary) + 1;
    if (summaryBytes + size > EVENT_OCCURRENCE_SUMMARIES_MAX_BYTES) break;
    summaryBytes += size;
    summaries.push(summary);
    carried.push(entry.event.id);
  }
  const triggerIds = [...new Set(pending.flatMap((entry) => entry.inbox.triggerIds))].slice(0, 16);
  const [occurrence] = await tx
    .insert(schema.scheduledTaskEventOccurrences)
    .values({
      accountId: facts.account_id,
      workspaceId,
      taskId,
      triggerIds,
      eventCount: pending.length,
      eventIds: carried,
      events: summaries,
      gapBefore: pending.some((entry) => entry.event.gapBefore),
    })
    .returning();
  if (!occurrence) throw new Error("event occurrence was not created");
  await tx
    .update(schema.scheduledTaskEventInbox)
    .set({ status: "batched", occurrenceId: occurrence.id })
    .where(
      inArray(
        schema.scheduledTaskEventInbox.id,
        pending.map((entry) => entry.inbox.id),
      ),
    );
  return {
    id: occurrence.id,
    accountId: occurrence.accountId,
    workspaceId,
    taskId,
    startAttempts: 0,
  };
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * One dispatcher step for one automation, under its settings lock. Pending
 * inbox events become one occurrence unless the storm guard holds them back,
 * the automation is not runnable (they are skipped), or a once-automation has
 * already run (it completes instead). Events that would make the run deeper
 * than `maxChainDepth` are left out and skipped, with a skipped run receipt
 * (reason `chain_limit`). Occurrences whose start failed earlier are returned
 * again. A concurrent dispatcher holding the lock makes this a no-op.
 *
 * A claim that returns runs to start keeps the automation due again by a
 * start deadline, EVENT_DISPATCH_VISIBILITY_MS later (migration 1916): a
 * dispatcher that dies before it starts them (or records the failure)
 * leaves its occurrences pending, and the next claim after the deadline
 * returns them again. Starting a run is idempotent by occurrence, so a slow
 * start that a second dispatcher repeats is harmless. New events are not held
 * back by the deadline (see the intake), and a recorded start failure
 * replaces it with its backoff.
 */
export async function claimEventTriggerDispatch(
  db: Database,
  workspaceId: string,
  taskId: string,
  maxChainDepth: number = EVENT_AUTOMATION_MAX_CHAIN_DEPTH,
): Promise<EventTriggerDispatch> {
  return await withWorkspaceRls(db, workspaceId, async (scoped) =>
    scoped.transaction(async (tx) => {
      const dispatch = await claimLockedEventTriggerDispatch(
        tx,
        workspaceId,
        taskId,
        maxChainDepth,
      );
      // Another dispatcher holds the automation, or it is not due: that
      // dispatcher owns its start deadline, so this one writes nothing.
      if (dispatch === null) return noEventTriggerDispatch();
      if (dispatch.start.length > 0) {
        const deadline = sql`now() + make_interval(secs => ${EVENT_DISPATCH_VISIBILITY_MS / 1000}::double precision)`;
        await tx.execute(
          sql`update scheduled_task_event_settings
            set dispatch_start_deadline_at = ${deadline},
              dispatch_due_at = least(coalesce(dispatch_due_at, 'infinity'::timestamptz), ${deadline}),
              updated_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
        );
      } else {
        await tx.execute(
          sql`update scheduled_task_event_settings set dispatch_start_deadline_at = null
            where workspace_id = ${workspaceId} and task_id = ${taskId}
              and dispatch_start_deadline_at is not null`,
        );
      }
      return dispatch;
    }),
  );
}

function noEventTriggerDispatch(): EventTriggerDispatch {
  return { start: [], throttleNotice: null, chainLimitNotice: null, ownerOnlyNotice: null };
}

/** Null when the automation is not due or another dispatcher holds it. */
async function claimLockedEventTriggerDispatch(
  tx: Database,
  workspaceId: string,
  taskId: string,
  maxChainDepth: number,
): Promise<EventTriggerDispatch | null> {
  const none = noEventTriggerDispatch();
  const locked = await rawRows<{ task_id: string }>(
    tx,
    sql`select task_id from scheduled_task_event_settings
          where workspace_id = ${workspaceId} and task_id = ${taskId}
            and dispatch_due_at is not null and dispatch_due_at <= now()
          for update skip locked`,
  );
  if (locked.length === 0) return null;
  const [facts] = await rawRows<DispatchFacts>(
    tx,
    sql`select task.account_id, task.status as task_status,
            task.deleted_at is not null as task_deleted, task.name as task_name,
            task.authority_revision, task.execution_digest,
            task.owner_subject_id as task_owner, task.action ->> 'ownerSubjectId' as sync_owner,
            task.visibility as task_visibility, task.run_mode as task_run_mode,
            (select kept.visibility from sessions kept
              where kept.workspace_id = task.workspace_id
                and kept.id = task.reusable_session_id) as kept_chat_visibility,
            coalesce((select run.error = 'chain_limit' and run.admission_refusal is not null
              from scheduled_task_runs run
              where run.workspace_id = task.workspace_id and run.task_id = task.id
                and run.error is distinct from ${EVENT_DUPLICATE_AGENT_RUN_REASON}
                and run.error is distinct from ${EVENT_OWNER_ONLY_REASON}
              order by run.created_at desc, run.id desc limit 1), false) as chain_limit_engaged,
            coalesce(task.reusable_session_id, (
              select run.session_id from scheduled_task_runs run
              where run.workspace_id = task.workspace_id and run.task_id = task.id
                and run.session_id is not null
              order by run.created_at desc limit 1)) as session_id,
            settings.max_runs_per_hour, settings.once, settings.completed_at, settings.armed_at,
            settings.run_per_subject, settings.quiet_seconds, now() as now,
            settings.throttled_since, settings.throttle_notified,
            (exists (select 1 from scheduled_task_runs run
                where run.workspace_id = task.workspace_id and run.task_id = task.id
                  and run.created_at >= settings.armed_at
                  and run.error is distinct from ${EVENT_DUPLICATE_AGENT_RUN_REASON}
                  and run.error is distinct from ${EVENT_OWNER_ONLY_REASON})
              or exists (select 1 from scheduled_task_event_occurrences occurrence
                where occurrence.workspace_id = task.workspace_id and occurrence.task_id = task.id
                  and occurrence.created_at >= settings.armed_at)) as consumed_since_armed,
            (select count(*)::int from scheduled_task_event_occurrences occurrence
              where occurrence.workspace_id = task.workspace_id and occurrence.task_id = task.id
                and occurrence.created_at > now() - interval '1 hour') as recent_occurrences,
            (select min(occurrence.created_at) from scheduled_task_event_occurrences occurrence
              where occurrence.workspace_id = task.workspace_id and occurrence.task_id = task.id
                and occurrence.created_at > now() - interval '1 hour') as oldest_recent_occurrence_at
          from scheduled_task_event_settings settings
          join scheduled_tasks task on task.id = settings.task_id and task.workspace_id = settings.workspace_id
          where settings.workspace_id = ${workspaceId} and settings.task_id = ${taskId}`,
  );
  const failedStarts = await tx
    .select()
    .from(schema.scheduledTaskEventOccurrences)
    .where(
      and(
        eq(schema.scheduledTaskEventOccurrences.workspaceId, workspaceId),
        eq(schema.scheduledTaskEventOccurrences.taskId, taskId),
        eq(schema.scheduledTaskEventOccurrences.status, "pending"),
      ),
    )
    .orderBy(schema.scheduledTaskEventOccurrences.createdAt);
  const clearDue = () =>
    tx.execute(
      sql`update scheduled_task_event_settings set dispatch_due_at = null, updated_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
  const skipPending = () =>
    tx.execute(
      sql`update scheduled_task_event_inbox set status = 'skipped'
            where workspace_id = ${workspaceId} and task_id = ${taskId} and status = 'pending'`,
    );
  if (!facts || facts.task_deleted || facts.task_status !== "active") {
    // Events never wait for a paused or deleted automation, and an
    // unstarted run of one is dropped with them.
    await skipPending();
    if (failedStarts.length > 0) {
      await tx.delete(schema.scheduledTaskEventOccurrences).where(
        inArray(
          schema.scheduledTaskEventOccurrences.id,
          failedStarts.map((row) => row.id),
        ),
      );
    }
    await clearDue();
    return none;
  }
  const retry = failedStarts.map((row) => ({
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    startAttempts: row.startAttempts,
  }));
  if (facts.completed_at !== null || (facts.once && facts.consumed_since_armed)) {
    await skipPending();
    if (facts.completed_at === null) {
      await tx.execute(
        sql`update scheduled_task_event_settings set completed_at = now(), updated_at = now()
              where workspace_id = ${workspaceId} and task_id = ${taskId}`,
      );
    }
    await clearDue();
    return {
      start: retry,
      throttleNotice: null,
      chainLimitNotice: null,
      ownerOnlyNotice: null,
    };
  }
  const queued = await tx
    .select({
      inbox: schema.scheduledTaskEventInbox,
      event: {
        id: schema.inboundEvents.id,
        sourceId: schema.inboundEvents.sourceId,
        type: schema.inboundEvents.type,
        occurredAt: schema.inboundEvents.occurredAt,
        subject: schema.inboundEvents.subject,
        summary: schema.inboundEvents.summary,
        url: schema.inboundEvents.url,
        actorKind: schema.inboundEvents.actorKind,
        actorName: schema.inboundEvents.actorName,
        gapBefore: schema.inboundEvents.gapBefore,
        chainDepth: schema.inboundEvents.chainDepth,
        visibility: sql<string | null>`${schema.inboundEvents.data} ->> 'visibility'`,
      },
      sourceKind: schema.eventSources.kind,
      sourceVisibility: schema.eventSources.visibility,
      sourceOwner: schema.eventSources.ownerSubjectId,
    })
    .from(schema.scheduledTaskEventInbox)
    .innerJoin(
      schema.inboundEvents,
      eq(schema.inboundEvents.id, schema.scheduledTaskEventInbox.eventId),
    )
    .innerJoin(schema.eventSources, eq(schema.eventSources.id, schema.inboundEvents.sourceId))
    .where(
      and(
        eq(schema.scheduledTaskEventInbox.workspaceId, workspaceId),
        eq(schema.scheduledTaskEventInbox.taskId, taskId),
        eq(schema.scheduledTaskEventInbox.status, "pending"),
      ),
    )
    .orderBy(schema.scheduledTaskEventInbox.occurredAt, schema.scheduledTaskEventInbox.id);
  if (queued.length === 0) {
    await clearDue();
    return {
      start: retry,
      throttleNotice: null,
      chainLimitNotice: null,
      ownerOnlyNotice: null,
    };
  }
  // A run is one level deeper than its deepest event: leave out the
  // events that would take it past the limit, before the storm guard
  // counts anything, so a loop of automations stops here.
  const limited = queued.filter((entry) => entry.event.chainDepth >= maxChainDepth);
  // An event only the owner may see runs only in an Only me chat of the
  // owner. The chat the run lands in decides: a new chat per run is
  // created Only me; a kept chat (reusable or existing) must itself be
  // Only me, whatever the automation's visibility, as the worker checks
  // at dispatch; and an automation that has no kept chat yet creates one
  // with its own visibility. Any other automation leaves the event out
  // here, before it is batched or counted, with one skipped run receipt
  // and one notice to the owner per streak.
  const ownerOnlyHere =
    facts.task_run_mode === "new_session_per_run" ||
    (facts.kept_chat_visibility === null
      ? facts.task_visibility === "user_private"
      : facts.kept_chat_visibility === "user_private");
  const withheld = ownerOnlyHere
    ? []
    : queued.filter(
        (entry) =>
          entry.event.chainDepth < maxChainDepth &&
          workspaceEventOwnerOnly(entry.sourceKind, entry.event.visibility),
      );
  const pending = queued.filter(
    (entry) => entry.event.chainDepth < maxChainDepth && !withheld.includes(entry),
  );
  let ownerOnlyNotice: EventOwnerOnlyNotice | null = null;
  if (withheld.length > 0) {
    await tx
      .update(schema.scheduledTaskEventInbox)
      .set({ status: "skipped" })
      .where(
        inArray(
          schema.scheduledTaskEventInbox.id,
          withheld.map((entry) => entry.inbox.id),
        ),
      );
    const recorded = await recordSkippedEventRun(tx, {
      accountId: facts.account_id,
      workspaceId,
      taskId,
      authorityRevision: facts.authority_revision,
      executionDigest: facts.execution_digest,
      producerKey: eventOwnerOnlyProducerKey(withheld[0]!.inbox.id),
      reason: EVENT_OWNER_ONLY_REASON,
      oncePerStreak: true,
    });
    if (recorded && facts.session_id !== null) {
      ownerOnlyNotice = {
        taskId,
        taskName: facts.task_name,
        sessionId: facts.session_id,
        withheldEvents: withheld.length,
      };
    }
  }
  let chainLimitNotice: EventChainLimitNotice | null = null;
  if (limited.length > 0) {
    await tx
      .update(schema.scheduledTaskEventInbox)
      .set({ status: "skipped" })
      .where(
        inArray(
          schema.scheduledTaskEventInbox.id,
          limited.map((entry) => entry.inbox.id),
        ),
      );
    const recorded = await recordSkippedEventRun(tx, {
      accountId: facts.account_id,
      workspaceId,
      taskId,
      authorityRevision: facts.authority_revision,
      executionDigest: facts.execution_digest,
      producerKey: eventChainLimitProducerKey(limited[0]!.inbox.id),
      reason: "chain_limit",
    });
    if (recorded && !facts.chain_limit_engaged && facts.session_id !== null) {
      chainLimitNotice = {
        taskId,
        taskName: facts.task_name,
        sessionId: facts.session_id,
        maxChainDepth,
        limitedEvents: limited.length,
      };
    }
  }
  if (pending.length === 0) {
    await clearDue();
    return { start: retry, throttleNotice: null, chainLimitNotice, ownerOnlyNotice };
  }
  const nowMs = asDate(facts.now).getTime();
  const groups = eventRunGroups(pending, {
    // A once-automation finishes after one run, so it takes every event.
    runPerSubject: facts.run_per_subject && !facts.once,
    quietSeconds: facts.quiet_seconds,
  });
  const busy =
    facts.task_run_mode === "new_session_per_run"
      ? await busyEventSubjects(tx, {
          workspaceId,
          taskId,
          subjects: groups.flatMap((group) => (group.subject === null ? [] : [group.subject])),
        })
      : new Set<string>();
  const ready = groups.filter(
    (group) => group.readyAtMs <= nowMs && !(group.subject !== null && busy.has(group.subject)),
  );
  const waiting = groups.filter((group) => !ready.includes(group));
  // When the first group still waiting can run: once its quiet period
  // ends, or, while its subject's previous run is still working, after a
  // short recheck.
  const nextDue = waiting.reduce<number | null>((earliest, group) => {
    const at =
      group.subject !== null && busy.has(group.subject)
        ? Math.max(group.readyAtMs, nowMs + EVENT_SUBJECT_BUSY_RECHECK_MS)
        : group.readyAtMs;
    return earliest === null ? at : Math.min(earliest, at);
  }, null);
  if (ready.length === 0) {
    await tx.execute(
      sql`update scheduled_task_event_settings
            set dispatch_due_at = ${new Date(nextDue ?? nowMs).toISOString()}::timestamptz,
              updated_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
    return {
      start: retry,
      throttleNotice: null,
      chainLimitNotice,
      ownerOnlyNotice,
    };
  }
  const allowed = Math.max(0, facts.max_runs_per_hour - facts.recent_occurrences);
  const startable = ready.slice(0, allowed);
  if (startable.length < ready.length) {
    // The storm guard: the groups past the hour's allowance wait in the
    // inbox for the next allowed run (each its own run when runs are
    // per subject, otherwise all together).
    const oldest = facts.oldest_recent_occurrence_at
      ? asDate(facts.oldest_recent_occurrence_at)
      : new Date();
    const resumesAt = new Date(oldest.getTime() + 3_600_000);
    const notify = !facts.throttle_notified && facts.session_id !== null;
    const started: EventOccurrenceToStart[] = [];
    for (const group of startable) {
      started.push(await createEventOccurrence(tx, { workspaceId, taskId, facts }, group));
    }
    await tx.execute(
      sql`update scheduled_task_event_settings
            set throttled_since = coalesce(throttled_since, now()),
              throttle_notified = throttle_notified or ${notify},
              dispatch_due_at = ${resumesAt.toISOString()}::timestamptz, updated_at = now()
            where workspace_id = ${workspaceId} and task_id = ${taskId}`,
    );
    return {
      start: [...retry, ...started],
      throttleNotice: notify
        ? {
            taskId,
            taskName: facts.task_name,
            sessionId: facts.session_id!,
            maxRunsPerHour: facts.max_runs_per_hour,
            resumesAt,
          }
        : null,
      chainLimitNotice,
      ownerOnlyNotice,
    };
  }
  const started: EventOccurrenceToStart[] = [];
  for (const group of startable) {
    started.push(await createEventOccurrence(tx, { workspaceId, taskId, facts }, group));
  }
  await tx.execute(
    sql`update scheduled_task_event_settings
          set dispatch_due_at = ${nextDue === null ? null : new Date(nextDue).toISOString()}::timestamptz,
            throttled_since = null, throttle_notified = false,
            completed_at = case when once then now() else completed_at end, updated_at = now()
          where workspace_id = ${workspaceId} and task_id = ${taskId}`,
  );
  return {
    start: [...retry, ...started],
    throttleNotice: null,
    chainLimitNotice,
    ownerOnlyNotice,
  };
}

/**
 * A run history record of events an automation did not run on: a skipped
 * run with a retryable admission refusal, never started. Reasons:
 * `chain_limit` and `duplicate_agent_run` (another automation of the same
 * agent took the delivery; migration 1565). Recorded in a savepoint, so an
 * automation the refusal guard won't take (one that changed meanwhile)
 * still dispatches; returns whether it was recorded.
 */
async function recordSkippedEventRun(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    taskId: string;
    authorityRevision: number;
    executionDigest: string | null;
    producerKey: string;
    reason: string;
    /** Not when the automation's latest run is already this skip. */
    oncePerStreak?: boolean;
  },
): Promise<boolean> {
  const refusal = JSON.stringify({ version: 1, reason: input.reason, retryable: true });
  if (input.oncePerStreak) {
    const [latest] = await rawRows<{ error: string | null }>(
      tx,
      sql`select error from scheduled_task_runs
        where workspace_id = ${input.workspaceId} and task_id = ${input.taskId}
        order by created_at desc, id desc limit 1`,
    );
    if (latest?.error === input.reason) return false;
  }
  try {
    return await tx.transaction(async (savepoint) => {
      const rows = await rawRows<{ id: string }>(
        savepoint,
        sql`insert into scheduled_task_runs (account_id, workspace_id, task_id,
            task_authority_revision, task_execution_digest, trigger_type, producer_key,
            fired_at, completed_at, action_kind, status, error, admission_refusal)
          values (${input.accountId}, ${input.workspaceId}, ${input.taskId},
            ${input.authorityRevision}, ${input.executionDigest}, 'event', ${input.producerKey},
            now(), now(), 'agent_turn', 'skipped', ${input.reason}, ${refusal}::jsonb)
          on conflict do nothing
          returning id`,
      );
      return rows.length > 0;
    });
  } catch {
    return false;
  }
}

export async function markEventOccurrenceStarted(
  db: Database,
  workspaceId: string,
  occurrenceId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scoped) =>
    scoped.execute(
      sql`update scheduled_task_event_occurrences
        set status = 'started', started_at = now(), start_attempts = start_attempts + 1, last_error = null
        where workspace_id = ${workspaceId} and id = ${occurrenceId} and status = 'pending'`,
    ),
  );
}

/** A failed start is retried by the dispatcher with a growing delay, up to ten minutes. */
export async function recordEventOccurrenceStartFailure(
  db: Database,
  workspaceId: string,
  occurrenceId: string,
  error: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scoped) =>
    scoped.execute(
      sql`with failed as (
          update scheduled_task_event_occurrences
          set start_attempts = start_attempts + 1, last_error = left(${error}, 1000)
          where workspace_id = ${workspaceId} and id = ${occurrenceId} and status = 'pending'
          returning task_id, start_attempts
        )
        update scheduled_task_event_settings settings
        set dispatch_due_at = case
            -- A due time that is only the claim's start deadline gives way
            -- to the backoff, unless new events wait for it.
            when settings.dispatch_due_at = settings.dispatch_start_deadline_at
              and not exists (select 1 from scheduled_task_event_inbox inbox
                where inbox.workspace_id = settings.workspace_id
                  and inbox.task_id = settings.task_id and inbox.status = 'pending')
            then retry.at
            else least(coalesce(settings.dispatch_due_at, 'infinity'::timestamptz), retry.at) end,
          dispatch_start_deadline_at = null,
          updated_at = now()
        from failed
        cross join lateral (select now() + make_interval(
          secs => least(600, 5 * power(2, least(failed.start_attempts, 8)))::double precision) as at) retry
        where settings.workspace_id = ${workspaceId} and settings.task_id = failed.task_id`,
    ),
  );
}

/** The occurrence an event run carries, with full event data while the events are kept. */
export type EventOccurrenceForRun = {
  id: string;
  taskId: string;
  triggerIds: string[];
  eventCount: number;
  gapBefore: boolean;
  summaries: InboundEventSummary[];
  events: InboundEvent[];
};

const storedSummaries = z.array(InboundEventSummary);

/** What a run history keeps of an event its reader may not see: which event it was, never its content. */
const REDACTED_EVENT_SUMMARY = {
  subject: null,
  summary: "",
  url: null,
  actor: { kind: "unknown", name: null },
} as const;

/**
 * A "This workspace" event (one person's view of Opengeni itself) whose
 * `data.visibility` is not `workspace`: about their private meeting or chat,
 * an Only me App or a member's usage, so only the automation's owner may see
 * it. Its run is an Only me chat whatever the automation's visibility, and
 * other readers of the run history get it redacted. A missing value (data
 * cut down, or stored before the field existed) counts as private.
 */
export function workspaceEventOwnerOnly(sourceKind: string, visibility: unknown): boolean {
  return sourceKind === "workspace" && visibility !== "workspace";
}

/** Whether an occurrence's stored events include one only the automation's owner may see. */
function storedEventsOwnerOnly(events: unknown): boolean {
  // Exactly the database fences' rule (any stored event with ownerOnly
  // true), read from the raw JSON: the prompt loads events by id, so a
  // summary this release can't parse must still count.
  return (
    Array.isArray(events) &&
    events.some(
      (event) =>
        typeof event === "object" &&
        event !== null &&
        (event as { ownerOnly?: unknown }).ownerOnly === true,
    )
  );
}

/**
 * Whether the event run a producer key names carries an event only the
 * automation's owner may see. Such a run runs in an Only me chat of the
 * owner, or not at all (an automation that continues a shared chat).
 */
export async function eventProducerOwnerOnly(
  db: Database,
  workspaceId: string,
  producerKey: string | null | undefined,
): Promise<boolean> {
  const occurrenceId = eventOccurrenceIdFromProducerKey(producerKey);
  if (!occurrenceId) return false;
  const [row] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ events: unknown }>(
      scoped,
      sql`select events from scheduled_task_event_occurrences
        where workspace_id = ${workspaceId} and id = ${occurrenceId}::uuid`,
    ),
  );
  return row ? storedEventsOwnerOnly(row.events) : false;
}

/** Whether an automation run is an event run carrying an event only its owner may see. */
export async function scheduledTaskRunOwnerOnly(
  db: Database,
  workspaceId: string,
  runId: string,
): Promise<boolean> {
  const [run] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ producer_key: string | null }>(
      scoped,
      sql`select producer_key from scheduled_task_runs
        where workspace_id = ${workspaceId} and id = ${runId}::uuid and trigger_type = 'event'`,
    ),
  );
  return run ? await eventProducerOwnerOnly(db, workspaceId, run.producer_key) : false;
}

/**
 * A run's events as one reader may see them: an event only the automation's
 * owner may see keeps only which event it was for anyone else. A This
 * workspace event stored before `ownerOnly` was stated counts as one.
 */
export function eventSummariesForReader(
  events: readonly InboundEventSummary[],
  reader: { ownerSubjectId: string | null; readerSubjectId: string | null },
): InboundEventSummary[] {
  const owner = reader.ownerSubjectId !== null && reader.readerSubjectId === reader.ownerSubjectId;
  if (owner) return [...events];
  return events.map((event) =>
    event.ownerOnly === true || (event.sourceKind === "workspace" && event.ownerOnly !== false)
      ? { ...event, ...REDACTED_EVENT_SUMMARY }
      : event,
  );
}

export async function getEventOccurrenceForRun(
  db: Database,
  workspaceId: string,
  occurrenceId: string,
): Promise<EventOccurrenceForRun | null> {
  const [row] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    scoped
      .select()
      .from(schema.scheduledTaskEventOccurrences)
      .where(
        and(
          eq(schema.scheduledTaskEventOccurrences.workspaceId, workspaceId),
          eq(schema.scheduledTaskEventOccurrences.id, occurrenceId),
        ),
      )
      .limit(1),
  );
  if (!row) return null;
  const summaries = storedSummaries.safeParse(row.events);
  return {
    id: row.id,
    taskId: row.taskId,
    triggerIds: row.triggerIds,
    eventCount: row.eventCount,
    gapBefore: row.gapBefore,
    summaries: summaries.success ? summaries.data : [],
    events: await getInboundEvents(db, workspaceId, row.eventIds),
  };
}

const OCCURRENCE_PRODUCER_KEY = /^scheduled-task-event:([0-9a-f-]{36})$/u;

/** The occurrence id an event run's producer key names. */
export function eventOccurrenceIdFromProducerKey(
  producerKey: string | null | undefined,
): string | null {
  return producerKey ? (OCCURRENCE_PRODUCER_KEY.exec(producerKey)?.[1] ?? null) : null;
}

/** The occurrence an event run was started for, found through the run's producer key. */
export async function getEventOccurrenceForScheduledTaskRun(
  db: Database,
  workspaceId: string,
  runId: string,
): Promise<EventOccurrenceForRun | null> {
  const [run] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ producer_key: string | null }>(
      scoped,
      sql`select producer_key from scheduled_task_runs
        where workspace_id = ${workspaceId} and id = ${runId} and trigger_type = 'event'`,
    ),
  );
  const occurrenceId = eventOccurrenceIdFromProducerKey(run?.producer_key);
  return occurrenceId ? await getEventOccurrenceForRun(db, workspaceId, occurrenceId) : null;
}

/** The events each event run carried, keyed by run id. */
export async function getScheduledTaskRunEventOccurrences(
  db: Database,
  workspaceId: string,
  runIds: string[],
): Promise<Map<string, ScheduledTaskRunEventOccurrence>> {
  const result = new Map<string, ScheduledTaskRunEventOccurrence>();
  if (runIds.length === 0) return result;
  const rows = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ run_id: string; trigger_ids: string[]; event_count: number; events: unknown }>(
      scoped,
      sql`select run.id as run_id, occurrence.trigger_ids, occurrence.event_count, occurrence.events
        from scheduled_task_runs run
        join scheduled_task_event_occurrences occurrence
          on occurrence.workspace_id = run.workspace_id and occurrence.task_id = run.task_id
          and run.producer_key = 'scheduled-task-event:' || occurrence.id::text
        where run.workspace_id = ${workspaceId} and run.trigger_type = 'event'
          and run.id in (${sql.join(
            runIds.map((runId) => sql`${runId}::uuid`),
            sql`, `,
          )})`,
    ),
  );
  for (const row of rows) {
    const summaries = storedSummaries.safeParse(row.events);
    result.set(row.run_id, {
      triggerIds: row.trigger_ids,
      eventCount: row.event_count,
      events: summaries.success ? summaries.data : [],
    });
  }
  return result;
}

/** One event run's automation and the events it carried; null for any other run. */
export async function getEventRunOccurrence(
  db: Database,
  workspaceId: string,
  runId: string,
): Promise<{ taskId: string; occurrence: ScheduledTaskRunEventOccurrence } | null> {
  const [row] = await withWorkspaceRls(db, workspaceId, (scoped) =>
    rawRows<{ task_id: string; trigger_ids: string[]; event_count: number; events: unknown }>(
      scoped,
      sql`select run.task_id, occurrence.trigger_ids, occurrence.event_count, occurrence.events
        from scheduled_task_runs run
        join scheduled_task_event_occurrences occurrence
          on occurrence.workspace_id = run.workspace_id and occurrence.task_id = run.task_id
          and run.producer_key = 'scheduled-task-event:' || occurrence.id::text
        where run.workspace_id = ${workspaceId} and run.trigger_type = 'event'
          and run.id = ${runId}::uuid`,
    ),
  );
  if (!row) return null;
  const summaries = storedSummaries.safeParse(row.events);
  return {
    taskId: row.task_id,
    occurrence: {
      triggerIds: row.trigger_ids,
      eventCount: row.event_count,
      events: summaries.success ? summaries.data : [],
    },
  };
}

/** Retention: one bounded pass; returns how many rows changed so callers can repeat. */
export async function pruneEventIntake(
  db: Database,
  input: { bodyRetentionSeconds: number; eventRetentionSeconds: number; limit?: number },
): Promise<number> {
  const [row] = await rawRows<{ changed: number }>(
    db,
    sql`select opengeni_private.prune_event_intake_v1(
      ${Math.floor(input.bodyRetentionSeconds)}, ${Math.floor(input.eventRetentionSeconds)},
      ${Math.floor(input.limit ?? 500)}) as changed`,
  );
  return Number(row?.changed ?? 0);
}
