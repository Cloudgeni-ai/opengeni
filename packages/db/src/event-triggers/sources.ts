import {
  type EventSourceKind,
  type EventSourceStatus,
  type EventSourceVisibility,
  type WebhookEventAdapter,
  WebhookFormat,
  currentWebhookAdapter,
  stableJson,
} from "@opengeni/contracts";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { createHash, createHmac } from "node:crypto";
import * as schema from "../schema";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { automationsListenTo } from "../event-trigger-listening";
import { type EventStatusReason, statusReasonFields, storedStatusReason } from "./status";

// Migration 0929. Event sources deliver into a workspace; each raw delivery is
// stored, verified and deduplicated, then normalized into events. Matching an
// event against active triggers queues it in its automation's inbox in the
// same transaction. The dispatcher folds an automation's inbox into one
// occurrence, which becomes one scheduled-task run with trigger type `event`.

type SourceRow = typeof schema.eventSources.$inferSelect;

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
  /**
   * A credential limited to selected workspaces set or received the current
   * secret, or last set the format or URL: deliveries it verifies are limited.
   */
  secretLimitedCredential: boolean;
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
    secretLimitedCredential: row.secretLimitedCredential === true,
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
  secretLimitedCredential?: boolean;
  /** Defaults to active; a pasted webhook waiting for its secret starts blocked. */
  status?: EventSourceStatus;
  statusReason?: EventStatusReason | null;
  externalKey?: string | null;
  mcpServerId?: string | null;
  mcpServerUrl?: string | null;
  connectionId?: string | null;
  /** A GitHub or "Slack (your DMs)" source's routes are keyed with this. */
  routeSecret?: Uint8Array | null;
  /** The Slack team a "Slack (your DMs)" source is routed by. */
  slackTeamId?: string | null;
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
        secretLimitedCredential: input.secretLimitedCredential ? true : null,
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
                  : and(
                      eq(schema.eventSources.externalKey, input.externalKey ?? ""),
                      // Each person has their own source, also for a Slack
                      // account two people connected.
                      ...(input.kind === "slack_personal"
                        ? [eq(schema.eventSources.ownerSubjectId, input.ownerSubjectId ?? "")]
                        : []),
                    ),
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
      // already resolved to their workspace (a person's direct messages aren't:
      // their source is routed by its Slack team), Gmail and "This workspace" are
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
      } else if (input.kind === "slack_personal") {
        if (!input.routeSecret || !input.slackTeamId) {
          throw new Error("a slack_personal source needs its Slack team and a route secret");
        }
        await tx.insert(schema.eventIngressRoutes).values({
          accountId: inserted.accountId,
          workspaceId: inserted.workspaceId,
          sourceId: inserted.id,
          kind: "slack",
          externalKey: slackPersonalTeamRouteKey(input.routeSecret, input.slackTeamId),
        });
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
 * "This workspace" reads Opengeni's own recording events the same way. Slack
 * sends a person's direct messages by itself; their source's feed only checks
 * that the person's connection still works, so its automations show as
 * blocked when it doesn't.
 */
export function eventSourceKindHasFeed(kind: EventSourceKind): boolean {
  return (
    kind === "gmail" ||
    kind === "workspace" ||
    kind === "github_personal" ||
    kind === "slack_personal"
  );
}

/**
 * The route key of the "Slack (your DMs)" sources of one Slack team, keyed
 * like a GitHub installation's (see githubInstallationRouteKey). A route is
 * only a candidate: intake proves that the source's owner takes part in the
 * conversation before anything is stored.
 */
export function slackPersonalTeamRouteKey(routeSecret: Uint8Array, teamId: string): string {
  return createHmac("sha256", routeSecret)
    .update(`slack direct messages of team ${teamId}`)
    .digest("hex");
}

/** A "Slack (your DMs)" source a runnable automation listens to. */
export type ListeningSlackPersonalSource = {
  id: string;
  accountId: string;
  workspaceId: string;
  ownerSubjectId: string;
  externalKey: string;
  connectionId: string | null;
};

/**
 * The active "Slack (your DMs)" sources of these Slack teams that a runnable
 * automation listens to, in every workspace.
 */
export async function listListeningSlackPersonalSources(
  db: Database,
  routeSecret: Uint8Array,
  teamIds: readonly string[],
): Promise<ListeningSlackPersonalSource[]> {
  if (teamIds.length === 0) return [];
  const routes = await db
    .select({
      workspaceId: schema.eventIngressRoutes.workspaceId,
      sourceId: schema.eventIngressRoutes.sourceId,
    })
    .from(schema.eventIngressRoutes)
    .where(
      and(
        eq(schema.eventIngressRoutes.kind, "slack"),
        inArray(
          schema.eventIngressRoutes.externalKey,
          teamIds.map((teamId) => slackPersonalTeamRouteKey(routeSecret, teamId)),
        ),
      ),
    );
  const byWorkspace = new Map<string, string[]>();
  for (const route of routes) {
    byWorkspace.set(route.workspaceId, [
      ...(byWorkspace.get(route.workspaceId) ?? []),
      route.sourceId,
    ]);
  }
  const found = await Promise.all(
    [...byWorkspace].map(([workspaceId, sourceIds]) =>
      withWorkspaceRls(db, workspaceId, async (scoped) =>
        scoped
          .select({
            id: schema.eventSources.id,
            accountId: schema.eventSources.accountId,
            workspaceId: schema.eventSources.workspaceId,
            ownerSubjectId: schema.eventSources.ownerSubjectId,
            externalKey: schema.eventSources.externalKey,
            connectionId: schema.eventSources.connectionId,
          })
          .from(schema.eventSources)
          .where(
            and(
              eq(schema.eventSources.workspaceId, workspaceId),
              inArray(schema.eventSources.id, sourceIds),
              eq(schema.eventSources.kind, "slack_personal"),
              eq(schema.eventSources.status, "active"),
              automationsListenTo(workspaceId, sql`${schema.eventSources.id}`),
            ),
          ),
      ),
    ),
  );
  return found
    .flat()
    .flatMap((source) =>
      source.ownerSubjectId && source.externalKey
        ? [{ ...source, ownerSubjectId: source.ownerSubjectId, externalKey: source.externalKey }]
        : [],
    );
}

/** Have the feed pump look at one source now. */
export async function wakeEventSourceFeed(
  db: Database,
  workspaceId: string,
  sourceId: string,
): Promise<void> {
  await withWorkspaceRls(db, workspaceId, (scoped) =>
    wakeEventSourceFeeds(scoped, workspaceId, [sourceId]),
  );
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
    /** True with a secret or format a limited credential sets; false with a new secret from anyone else. */
    secretLimitedCredential?: boolean;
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
        ...(patch.secretLimitedCredential !== undefined
          ? { secretLimitedCredential: patch.secretLimitedCredential ? true : null }
          : {}),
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
