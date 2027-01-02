import {
  CreateEventSourceRequest,
  CreateEventSourceResponse,
  EVENT_DELIVERY_BODY_MAX_BYTES,
  EventSource,
  ListEventDeliveriesResponse,
  ListEventSourcesResponse,
  ListEventTypesResponse,
  ListInboundEventsResponse,
  ListReadyEventSourcesResponse,
  ReplayEventDeliveryResponse,
  RotateEventSourceSecretResponse,
  SendTestEventRequest,
  SendTestEventResponse,
  UpdateEventSourceRequest,
} from "@opengeni/contracts";
import {
  acceptGitHubWebhook,
  callerHasLimitedCredential,
  createEventSourceForViewer,
  deleteEventSourceForViewer,
  eventSourceAccess,
  eventSourceForClient,
  GITHUB_WEBHOOK_PATH,
  inboundWebhookBaseUrl,
  listEventSourceTypes,
  listReadyEventSources,
  receiveEventWebhook,
  recordGitHubWebhook,
  replayEventDelivery,
  requireAccessGrant,
  requireEventSource,
  requireEventTriggersEnabled,
  resolveTurnBillingOrigin,
  rotateEventSourceSecret,
  scheduledTaskViewerForGrant,
  sendTestEvent,
  updateEventSourceForViewer,
  withSlackSourceSharing,
  changedSourceWithTriggerHealth,
  withTriggerHealth,
  type AcceptedGitHubWebhook,
  type ApiRouteDeps,
  type EventSourceViewer,
  type VerifiedGitHubDelivery,
} from "@opengeni/core";
import { listEventDeliveries, listEventSources, listInboundEvents } from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { githubAppWebhookPort } from "../github-access";
import { handleVerifiedGitHubAppDelivery } from "../github-installation-sync";
import { integrationBaseUrl } from "../integrations/oauth-client/state";
import { createGitHubWebhookBodyReader } from "../http/github-webhook-body";
import { parseRequestBody, parseRequestJson, readBoundedRawBody } from "../http/request-body";
import { requireAiProcessingConsent } from "./ai-processing-consent";

/**
 * Event sources: webhook endpoints and connected apps that deliver events into
 * a workspace, their delivery log and recent events, and the public webhook
 * intake. Automations point event triggers at a source.
 */
export function registerEventSourceRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db } = deps;
  const githubWebhookBody = createGitHubWebhookBodyReader({
    acceptLarge: Boolean(deps.settings.githubWebhookSecret?.trim()),
    observability: deps.observability,
  });
  const baseUrl = (c: Context): string =>
    integrationBaseUrl(inboundWebhookBaseUrl(deps.settings), c.req.url);

  async function viewerFor(
    c: Context,
    permission: "scheduled_tasks:run" | "scheduled_tasks:manage",
  ) {
    requireEventTriggersEnabled(deps.settings);
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, permission);
    const viewer = await scheduledTaskViewerForGrant(db, grant, deps.settings);
    return { grant, viewer, workspaceId };
  }

  // REST reads say what the reading person may do, so clients never re-derive it.
  function forViewer(viewer: EventSourceViewer, source: EventSource): EventSource {
    return {
      ...source,
      viewerAccess: eventSourceAccess(viewer, source) === "manage" ? "manage" : "use",
    };
  }

  function sourceIdParam(c: Context): string {
    const sourceId = c.req.param("sourceId") ?? "";
    if (!z.string().uuid().safeParse(sourceId).success) {
      throw new HTTPException(404, { message: "event source not found" });
    }
    return sourceId;
  }

  function pageQuery(c: Context): { limit: number; cursor: string | null } {
    const limit = Number(c.req.query("limit") ?? 50);
    const cursor = c.req.query("cursor") ?? null;
    if (cursor !== null && cursor.length > 200)
      throw new HTTPException(400, { message: "invalid cursor" });
    return {
      limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 50,
      cursor,
    };
  }

  app.get("/v1/workspaces/:workspaceId/event-sources", async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:run");
    const sources = await withTriggerHealth(
      db,
      workspaceId,
      await withSlackSourceSharing(
        db,
        { accountId: grant.accountId, workspaceId },
        await listEventSources(db, workspaceId, viewer.privateSubject),
      ),
    );
    return c.json(
      ListEventSourcesResponse.parse({
        sources: sources
          .filter((source) => eventSourceAccess(viewer, source) !== "none")
          .map((source) => forViewer(viewer, eventSourceForClient(source, baseUrl(c)))),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/event-sources", async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:manage");
    const request = await parseRequestJson(c, CreateEventSourceRequest);
    const { replayed, ...created } = await createEventSourceForViewer({
      db,
      settings: deps.settings,
      accountId: grant.accountId,
      workspaceId,
      createdBySubjectId: grant.subjectId,
      viewer,
      request,
      baseUrl: baseUrl(c),
      githubApp: request.kind === "github" ? githubAppWebhookPort(deps) : null,
      ...(deps.eventSourceFetch ? { fetch: deps.eventSourceFetch } : {}),
      // An API caller that sets or receives a webhook's secret, or names the
      // URL a workspace MCP source listens to, makes its deliveries API use.
      ...(request.kind === "webhook" || (request.kind === "mcp" && request.url !== undefined)
        ? {
            billingOrigin: await resolveTurnBillingOrigin(db, { grant }),
            limitedCredential: await callerHasLimitedCredential(db, grant),
          }
        : {}),
    });
    c.header("cache-control", "private, no-store");
    return c.json(
      CreateEventSourceResponse.parse({ ...created, source: forViewer(viewer, created.source) }),
      replayed ? 200 : 201,
    );
  });

  // Sources the caller can use without setting them up, listed by key until used.
  app.get("/v1/workspaces/:workspaceId/event-sources/ready", async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:run");
    const sources = await listReadyEventSources(
      {
        db,
        settings: deps.settings,
        ...(deps.eventSourceFetch ? { fetch: deps.eventSourceFetch } : {}),
      },
      { accountId: grant.accountId, workspaceId, ownerSubjectId: viewer.privateSubject },
    );
    c.header("cache-control", "private, no-store");
    return c.json(ListReadyEventSourcesResponse.parse({ sources }));
  });

  app.get("/v1/workspaces/:workspaceId/event-sources/:sourceId", async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:run");
    const [source] = await withSlackSourceSharing(db, { accountId: grant.accountId, workspaceId }, [
      await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "use"),
    ]);
    const [shown] = await withTriggerHealth(db, workspaceId, [source!]);
    return c.json(EventSource.parse(forViewer(viewer, eventSourceForClient(shown!, baseUrl(c)))));
  });

  app.patch("/v1/workspaces/:workspaceId/event-sources/:sourceId", async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:manage");
    const source = await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "manage");
    const request = await parseRequestJson(c, UpdateEventSourceRequest);
    const updated = await updateEventSourceForViewer({
      db,
      settings: deps.settings,
      source,
      request,
      baseUrl: baseUrl(c),
      // An API caller pasting a secret, or a format (how deliveries are
      // verified and read), makes the source's deliveries API use.
      ...(request.signingSecret !== undefined || request.format !== undefined
        ? {
            billingOrigin: await resolveTurnBillingOrigin(db, { grant }),
            limitedCredential: await callerHasLimitedCredential(db, grant),
          }
        : {}),
    });
    // A Slack source whose bot is no longer shared here reads as blocked, as
    // on GET and in the list.
    const [shared] = await withSlackSourceSharing(db, { accountId: grant.accountId, workspaceId }, [
      { ...source, status: updated.status },
    ]);
    const shown =
      shared!.status === updated.status
        ? updated
        : {
            ...updated,
            status: shared!.status,
            statusReason: shared!.statusReason,
            statusReasonCode: shared!.statusReasonCode,
            statusReasonDetail: shared!.statusReasonDetail,
          };
    return c.json(
      EventSource.parse(
        forViewer(viewer, await changedSourceWithTriggerHealth(db, workspaceId, source, shown)),
      ),
    );
  });

  app.delete("/v1/workspaces/:workspaceId/event-sources/:sourceId", async (c) => {
    const { viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:manage");
    const source = await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "manage");
    await deleteEventSourceForViewer({ db, source });
    return c.json({ ok: true });
  });

  app.post("/v1/workspaces/:workspaceId/event-sources/:sourceId/rotate-secret", async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:manage");
    const source = await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "manage");
    const rotated = await rotateEventSourceSecret({
      db,
      settings: deps.settings,
      source,
      billingOrigin: await resolveTurnBillingOrigin(db, { grant }),
      limitedCredential: await callerHasLimitedCredential(db, grant),
    });
    c.header("cache-control", "private, no-store");
    return c.json(RotateEventSourceSecretResponse.parse(rotated));
  });

  app.post("/v1/workspaces/:workspaceId/event-sources/:sourceId/test", async (c) => {
    const { grant, viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:manage");
    await requireAiProcessingConsent(c, deps);
    const source = await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "manage");
    const body = await c.req.json().catch(() => ({}));
    const request = parseRequestBody(SendTestEventRequest, body ?? {}, {
      status: 400,
      message: "invalid test event",
    });
    // An API caller's test makes the automations it fires API use.
    const billingOrigin = await resolveTurnBillingOrigin(db, { grant });
    const limitedCredential = await callerHasLimitedCredential(db, grant);
    const result = await sendTestEvent({
      db,
      viewer,
      source,
      request,
      billingOrigin,
      limitedCredential,
    });
    return c.json(SendTestEventResponse.parse(result), 201);
  });

  app.get("/v1/workspaces/:workspaceId/event-sources/:sourceId/deliveries", async (c) => {
    const { viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:run");
    const source = await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "use");
    const page = await listEventDeliveries(db, workspaceId, source.id, pageQuery(c));
    return c.json(ListEventDeliveriesResponse.parse(page));
  });

  app.post(
    "/v1/workspaces/:workspaceId/event-sources/:sourceId/deliveries/:deliveryId/replay",
    async (c) => {
      const { grant, viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:manage");
      await requireAiProcessingConsent(c, deps);
      const source = await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "manage");
      const deliveryId = c.req.param("deliveryId");
      if (!z.string().uuid().safeParse(deliveryId).success) {
        throw new HTTPException(404, { message: "event delivery not found" });
      }
      const delivery = await replayEventDelivery({
        db,
        settings: deps.settings,
        source,
        deliveryId,
        billingOrigin: await resolveTurnBillingOrigin(db, { grant }),
        limitedCredential: await callerHasLimitedCredential(db, grant),
      });
      return c.json(ReplayEventDeliveryResponse.parse({ delivery }), 201);
    },
  );

  app.get("/v1/workspaces/:workspaceId/event-sources/:sourceId/events", async (c) => {
    const { viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:run");
    const source = await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "use");
    const page = await listInboundEvents(db, workspaceId, {
      sourceIds: [source.id],
      ...pageQuery(c),
    });
    return c.json(ListInboundEventsResponse.parse(page));
  });

  app.get("/v1/workspaces/:workspaceId/event-sources/:sourceId/event-types", async (c) => {
    const { viewer, workspaceId } = await viewerFor(c, "scheduled_tasks:run");
    const source = await requireEventSource(db, viewer, workspaceId, sourceIdParam(c), "use");
    const eventTypes = await listEventSourceTypes({
      db,
      settings: deps.settings,
      source,
      githubApp: source.kind === "github" ? githubAppWebhookPort(deps) : null,
      ...(deps.eventSourceFetch ? { fetch: deps.eventSourceFetch } : {}),
    });
    return c.json(ListEventTypesResponse.parse({ sourceId: source.id, eventTypes }));
  });

  // The deployment's GitHub App sends every webhook here. The App's webhook
  // secret authenticates GitHub. Installation and repository events keep
  // bound workspaces' repository allowlists in line with GitHub; each
  // delivery also goes to the GitHub source of every workspace bound to its
  // installation and repository.
  app.post(GITHUB_WEBHOOK_PATH, async (c) => {
    const { headers } = c.req.raw;
    // The body is let go once accepted: a large one isn't held while recording.
    const accepted = await githubWebhookBody.read(c.req.raw, (body) =>
      acceptGitHubWebhook({ settings: deps.settings, headers, body, onVerified: true }),
    );
    const onVerified = async (delivery: VerifiedGitHubDelivery) =>
      await handleVerifiedGitHubAppDelivery(deps, delivery);
    const record = async ({ webhook }: { webhook: AcceptedGitHubWebhook }) =>
      deps.githubWebhookIntake
        ? await deps.githubWebhookIntake.receive({ db, webhook, onVerified })
        : {
            outcome: "received" as const,
            deliveries: await recordGitHubWebhook({
              db,
              settings: deps.settings,
              webhook,
              onVerified,
            }),
          };
    const result = accepted.outcome === "accepted" ? await record(accepted) : accepted;
    switch (result.outcome) {
      case "not_found":
        return c.json({ error: "not found" }, 404);
      case "rejected":
        return c.json({ error: result.reason }, 401);
      case "unreadable":
        return c.json({ error: result.reason }, 400);
      case "received":
        return c.json({ deliveries: result.deliveries }, 200);
      case "queued":
        // Kept, and recorded in the background.
        return c.json({ queued: true }, 202);
    }
  });

  // The public intake. The URL names the source; the signature (or, for an
  // app that can't sign, the secret in the URL's query) authenticates the
  // sender. Unknown URLs and a deployment without event triggers are 404.
  app.post("/v1/webhooks/events/:routeId", async (c) => {
    const routeId = c.req.param("routeId");
    if (!z.string().uuid().safeParse(routeId).success) {
      return c.json({ error: "not found" }, 404);
    }
    const body = await readBoundedRawBody(
      c.req.raw,
      EVENT_DELIVERY_BODY_MAX_BYTES,
      "webhook payload is too large",
    );
    const result = await receiveEventWebhook({
      db,
      settings: deps.settings,
      routeId,
      headers: c.req.raw.headers,
      body,
      query: new URL(c.req.url).searchParams,
    });
    switch (result.outcome) {
      case "not_found":
        return c.json({ error: "not found" }, 404);
      case "gone":
        // An MCP subscription that ended: the server must stop retrying.
        return c.json({ error: "subscription ended" }, 410);
      case "challenge":
        return c.json({ challenge: result.challenge }, 200);
      case "rejected":
        return c.json({ error: result.reason }, 401);
      case "stored":
        return result.delivery.status === "failed"
          ? c.json({ error: result.delivery.reason, deliveryId: result.delivery.id }, 400)
          : c.json({ deliveryId: result.delivery.id, status: result.delivery.status }, 200);
    }
  });
}
