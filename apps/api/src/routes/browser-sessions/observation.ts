import { resolveStreamTokenSecret } from "@opengeni/config";
import {
  BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX,
  BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
  BrowserDiagnosticKind,
  BrowserDomReadRequest,
  BrowserDomReadResponse,
  BrowserSessionAttachment,
  BrowserSessionAttachmentRequest,
  BrowserTargetState,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { getSessionAuthorityEpoch } from "@opengeni/db";
import {
  type BrowserControlFrame,
  BrowserControlRequestError,
  type BrowserControlScreenshotOptions,
  BrowserControlUnsupportedError,
  buildStreamUrl,
  mintStreamToken,
} from "@opengeni/runtime/sandbox";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { randomUUID } from "node:crypto";
import { deriveBrowserViewGrantToken } from "../../browser-controller-authority";
import { ApiHttpError } from "../../http/api-error";
import { requireInteractionAttachmentAccess } from "../../http/interaction-attachment";
import { USER_CONTENT_SECURITY_HEADERS } from "../../http/user-content";
import {
  createInteractionFrameProxyAttachment,
  placementUsesInteractionFrameProxy,
} from "../../interaction-frame-proxy";
import {
  InteractionRouteStages,
  reportInteractionRouteStages,
} from "../../interaction-route-stages";
import { withBrowserClosingNotice } from "../../sandbox/agent-update";
import type { ActiveBrowserControllers } from "./active-controllers";
import { agentBrowserClosingNotice } from "./errors";
import type { BrowserPlacements } from "./placements";
import {
  agentObservationNotices,
  browserAuthorityRoot,
  optionalBoundedInteger,
  parseJsonBody,
  requireOpaqueParam,
  requireUuidParam,
} from "./requests";

export function registerBrowserObservationRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
): void {
  const { browserRoutePreamble } = placements;
  const { withActiveBrowserController } = controllers;
  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/observation",
    async (context) => {
      const stages = new InteractionRouteStages("observe");
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      stages.mark("auth");
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient, record }) => {
          stages.mark("placement");
          try {
            const [observation, notice] = await Promise.all([
              sessionClient.observe(targetId, agentObservationNotices(grant)),
              agentBrowserClosingNotice(deps.db, grant, workspaceId, record),
            ]);
            return withBrowserClosingNotice(observation, notice);
          } finally {
            stages.mark("dispatch");
          }
        },
        true,
        stages,
      );
      reportInteractionRouteStages(context, deps.observability, stages);
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/state",
    async (context) => {
      const stages = new InteractionRouteStages("target_state");
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      stages.mark("auth");
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient }) => {
          stages.mark("placement");
          try {
            return await sessionClient.targetState(targetId);
          } finally {
            stages.mark("dispatch");
          }
        },
        true,
        stages,
      );
      reportInteractionRouteStages(context, deps.observability, stages);
      return context.json(BrowserTargetState.parse(result));
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/dom-read",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      const request = await parseJsonBody(context, BrowserDomReadRequest);
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient }) => await sessionClient.readDom(targetId, request),
      );
      return context.json(BrowserDomReadResponse.parse(result));
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/screenshot",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      const captureOptions = parseBrowserScreenshotOptions(new URL(context.req.url).searchParams);
      const frame = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient, record }) => {
          if (!record.session.capabilities.screenshots) {
            throw new BrowserControlUnsupportedError(
              "This browser engine does not render page screenshots; use semantic observation",
            );
          }
          try {
            return await sessionClient.capture(targetId, captureOptions);
          } catch (error) {
            throw browserScreenshotError(error);
          }
        },
      );
      return browserScreenshotResponse(frame);
    },
  );
}

export function registerBrowserOperationRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
): void {
  const { browserRoutePreamble } = placements;
  const { withActiveBrowserController } = controllers;
  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/operations/:operationId",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const operationId = requireUuidParam(context, "operationId");
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient }) => await sessionClient.receipt(operationId),
      );
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/diagnostics",
    async (context) => {
      const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
        context,
        "sessions:read",
      );
      const targetId = requireOpaqueParam(context, "targetId");
      const kinds = diagnosticKinds(context.req.query("kinds"));
      const afterSequence = optionalBoundedInteger(context.req.query("after"), 0, 2 ** 53 - 1);
      const limit = optionalBoundedInteger(context.req.query("limit"), 1, 1_000);
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.read",
        "browser.read",
        async ({ sessionClient }) =>
          await sessionClient.diagnostics(targetId, {
            ...(kinds ? { kinds } : {}),
            ...(afterSequence === null ? {} : { afterSequence }),
            ...(limit === null ? {} : { limit }),
          }),
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/attachments",
    async (context) => {
      const { workspaceId, grant, origin } = await requireInteractionAttachmentAccess(
        context,
        deps,
      );
      const browserSessionId = requireUuidParam(context, "browserSessionId");
      const request = await parseJsonBody(context, BrowserSessionAttachmentRequest);
      const result = await withActiveBrowserController(
        context,
        grant,
        workspaceId,
        browserSessionId,
        "session.viewer.read",
        "browser.attach",
        async ({ client, sessionClient, record, binding, placement }) => {
          if (origin) await client.addAllowedOrigins([origin]);
          const targets = await sessionClient.listTargets();
          if (!targets.some((target) => target.id === request.targetId)) {
            throw new HTTPException(404, { message: "browser target does not exist" });
          }
          const grantId = randomUUID();
          const expiresAt = new Date(Date.now() + request.expiresInSeconds * 1_000).toISOString();
          const rootSecret = browserAuthorityRoot(deps);
          const relaySecret = placement.session.openBrowserFrames
            ? resolveStreamTokenSecret(deps.settings)
            : null;
          if (placement.session.openBrowserFrames && !relaySecret) {
            throw new BrowserControlUnsupportedError(
              "browser frame relay authority is unavailable",
            );
          }
          const token = deriveBrowserViewGrantToken({
            rootSecret,
            accountId: grant.accountId,
            workspaceId,
            placement: record.session.placement,
            placementInstanceId: placement.placementInstanceId,
            browserSessionId,
            controllerGeneration: binding.controllerGeneration,
            tokenGeneration: record.tokenGeneration,
            grantId,
            expiresAt,
          });
          const reference = {
            browserSessionId,
            controllerGeneration: binding.controllerGeneration,
          };
          const viewGrant = await client.createViewGrant(reference, {
            grantId,
            token,
            expiresAt,
          });
          const relayed = await client.openRelayedFrameStream({
            reference,
            targetId: request.targetId,
            viewToken: token,
            expiresAt,
            ...(request.stream ? { stream: request.stream } : {}),
          });
          const stream = relayed
            ? await (async () => {
                // 0281: stamp the authenticated viewer subject and the live
                // session authority epoch into the relay stream token.
                const relayAuthorityEpoch = await getSessionAuthorityEpoch(deps.db, {
                  accountId: grant.accountId,
                  workspaceId,
                  sessionId: record.sourceSessionId,
                });
                if (relayAuthorityEpoch === null) {
                  throw new BrowserControlUnsupportedError(
                    "stream authority is unavailable for this session",
                  );
                }
                // The machine may be enrolled in another workspace than this
                // chat; the token is for its exact relay channel.
                const relayToken = await mintStreamToken(relaySecret!, {
                  workspaceId,
                  relayChannel: {
                    workspaceId: relayed.channel.workspaceId,
                    agentId: relayed.channel.agentId,
                    channelId: relayed.channel.channelId,
                  },
                  sessionId: record.sourceSessionId,
                  viewerId: grantId,
                  leaseEpoch: record.tokenGeneration,
                  port: relayed.channel.port,
                  ttlSeconds: request.expiresInSeconds,
                  subjectId: grant.subjectId,
                  authorityEpoch: relayAuthorityEpoch,
                });
                return {
                  kind: "relay" as const,
                  url: buildStreamUrl(relayed.endpoint),
                  token: relayToken,
                  channel: {
                    channelId: relayed.channel.channelId,
                    workspaceId: relayed.channel.workspaceId,
                    agentId: relayed.channel.agentId,
                    kind: 3 as const,
                    port: relayed.channel.port,
                  },
                };
              })()
            : await (async () => {
                const protocols = [
                  BROWSER_CONTROL_WEBSOCKET_PROTOCOL,
                  `${BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX}${token}`,
                ] as const;
                const upstreamUrl = await client.frameStreamUrl(
                  reference,
                  request.targetId,
                  request.stream,
                );
                const attachment = placementUsesInteractionFrameProxy(placement.lease?.backend)
                  ? createInteractionFrameProxyAttachment({
                      requestUrl: context.req.url,
                      publicBaseUrl: deps.settings.publicBaseUrl,
                      webBaseUrl: deps.settings.webBaseUrl,
                      forwardedProto: context.req.header("x-forwarded-proto"),
                      forwardedHost:
                        context.req.header("x-forwarded-host") ?? context.req.header("host"),
                      rootSecret,
                      upstreamUrl,
                      upstreamProtocols: protocols,
                      origin,
                      expiresAt,
                    })
                  : { url: upstreamUrl, protocols };
                return {
                  kind: "direct_websocket" as const,
                  ...attachment,
                };
              })();
          return BrowserSessionAttachment.parse({
            browserSessionId,
            controllerGeneration: binding.controllerGeneration,
            targetId: request.targetId,
            stream,
            ...(viewGrant.fencedInputBatches === true ? { fencedInputBatches: true } : {}),
            ...(viewGrant.focusedInputObservations === true
              ? { focusedInputObservations: true }
              : {}),
            expiresAt,
          });
        },
      );
      return context.json(result, 201);
    },
  );
}

function diagnosticKinds(
  value: string | undefined,
): Array<ReturnType<typeof BrowserDiagnosticKind.parse>> | null {
  if (value === undefined || value === "") return null;
  const raw = [...new Set(value.split(","))];
  if (raw.length > BrowserDiagnosticKind.options.length || raw.some((entry) => !entry)) {
    throw new HTTPException(400, { message: "invalid diagnostic kinds" });
  }
  const parsed = raw.map((entry) => BrowserDiagnosticKind.safeParse(entry));
  if (parsed.some((entry) => !entry.success)) {
    throw new HTTPException(400, { message: "invalid diagnostic kinds" });
  }
  return parsed.map((entry) => entry.data!);
}

export function parseBrowserScreenshotOptions(
  query: URLSearchParams,
): BrowserControlScreenshotOptions {
  for (const key of ["fullPage", "format", "quality"]) {
    if (query.getAll(key).length > 1) {
      throw new HTTPException(400, { message: `duplicate browser screenshot ${key}` });
    }
  }
  const fullPage = query.get("fullPage");
  if (fullPage !== null && fullPage !== "true" && fullPage !== "false") {
    throw new HTTPException(400, { message: "invalid browser screenshot fullPage" });
  }
  const format = query.get("format");
  if (format !== null && format !== "jpeg" && format !== "png") {
    throw new HTTPException(400, { message: "invalid browser screenshot format" });
  }
  const quality = query.get("quality");
  const parsedQuality = quality === null ? null : optionalBoundedInteger(quality, 1, 100);
  if (quality !== null && parsedQuality === null) {
    throw new HTTPException(400, { message: "invalid browser screenshot quality" });
  }
  return {
    ...(fullPage === null ? {} : { fullPage: fullPage === "true" }),
    ...(format === null ? {} : { format }),
    ...(parsedQuality === null ? {} : { quality: parsedQuality }),
  };
}

/** Keep a definite read timeout useful without publishing driver diagnostics. */
export function browserScreenshotError(error: unknown): unknown {
  // The controller refuses at once while a JavaScript dialog blocks the page.
  if (
    error instanceof BrowserControlRequestError &&
    error.error.code === "invalid_action" &&
    error.error.message.startsWith("A JavaScript ")
  ) {
    const failure = new ApiHttpError(409, {
      code: "conflict",
      message:
        "A JavaScript dialog is open in this tab, so it cannot be captured. Handle it first with browser_act action {type:'handle_dialog'}.",
      retryable: false,
      outcomeUnknown: false,
    });
    failure.cause = error;
    return failure;
  }
  // The controller's own reasons a tab produced no capture (Chrome has not
  // drawn it yet, or a tab behind another one never drew) are fixed texts with
  // no page or host detail, and say what to do instead, so they are published.
  if (
    error instanceof BrowserControlRequestError &&
    error.error.code === "timeout" &&
    (error.error.message.startsWith("browser screenshot timed out: Chrome ") ||
      error.error.message.startsWith("browser screenshot stalled: Chrome "))
  ) {
    const failure = new ApiHttpError(504, {
      code: "upstream_unavailable",
      message: error.error.message,
      retryable: error.retryable,
      outcomeUnknown: false,
    });
    failure.cause = error;
    return failure;
  }
  if (error instanceof BrowserControlRequestError && error.error.code === "timeout") {
    const failure = new ApiHttpError(504, {
      code: "upstream_unavailable",
      message:
        "This tab did not produce a screenshot in time. Other browser operations may still work.",
      retryable: error.retryable,
      outcomeUnknown: false,
    });
    failure.cause = error;
    return failure;
  }
  return error;
}

export function browserScreenshotResponse(
  frame: Pick<
    BrowserControlFrame,
    "data" | "mediaType" | "metadataHeader" | "inexactScrollbars" | "hiddenScrolledHeight"
  >,
): Response {
  // Node Buffers can be views into a larger backing allocation. Copy exactly
  // the image bytes before constructing the Response.
  return new Response(new Uint8Array(frame.data).buffer, {
    status: 200,
    headers: {
      "cache-control": "no-store",
      "content-type": frame.mediaType,
      "x-opengeni-browser-frame": frame.metadataHeader,
      ...(frame.inexactScrollbars ? { "x-opengeni-browser-frame-note": "inexact-scrollbars" } : {}),
      ...(frame.hiddenScrolledHeight
        ? { "x-opengeni-browser-frame-hidden-scrolled-height": String(frame.hiddenScrolledHeight) }
        : {}),
      ...USER_CONTENT_SECURITY_HEADERS,
    },
  });
}
